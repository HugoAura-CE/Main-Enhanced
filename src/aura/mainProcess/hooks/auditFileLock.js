const fs = require("fs").promises;
const crypto = require("crypto");

const unlink = async (file) => {
  try { await fs.unlink(file); } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
};

const isDead = (pid) => {
  try { process.kill(pid, 0); } catch (error) { return error.code === "ESRCH"; }
  return false;
};

const reapDeadOwner = async (lock) => {
  let owner;
  try { owner = await fs.readFile(lock, "utf8"); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const match = /^(\d+)-[0-9a-f]{16}$/.exec(owner);
  if (!match || !isDead(Number(match[1]))) return;
  // Only one reaper for this token may remove it. Recheck under that guard
  // so a delayed waiter cannot remove a replacement lock.
  const guardPath = `${lock}.reap-${owner}`;
  let guard;
  try { guard = await fs.open(guardPath, "wx"); } catch (error) {
    if (error.code === "EEXIST") return;
    throw error;
  }
  try {
    if ((await fs.readFile(lock, "utf8")) === owner) {
      await unlink(lock);
      await unlink(`${lock}.${owner}`);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  } finally {
    await guard.close();
    await unlink(guardPath);
  }
};

const withAuditFileLock = async (filePath, operation) => {
  const lock = `${filePath}.lock`;
  const owner = `${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  const token = `${lock}.${owner}`;
  await fs.writeFile(token, owner, { flag: "wx" });
  let acquired = false;
  try {
    const deadline = Date.now() + 3000;
    for (;;) {
      try {
        // Linking publishes the fully written owner token atomically.
        await fs.link(token, lock);
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== "EEXIST" || Date.now() >= deadline) throw error;
        await reapDeadOwner(lock);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    return await operation();
  } finally {
    try {
      if (acquired) await unlink(lock);
    } finally {
      await unlink(token);
    }
  }
};

module.exports = { withAuditFileLock, unlink };
