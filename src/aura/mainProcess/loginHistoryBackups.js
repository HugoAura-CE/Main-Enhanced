const fs = require("fs").promises;
const path = require("path");
const { randomBytes } = require("crypto");

const MAX_BACKUP_BYTES = 8 * 1024 * 1024;

class LoginHistoryBackups {
  constructor(file) { this.directory = `${file}.backups`; }

  async list() {
    let names;
    try { names = await fs.readdir(this.directory); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    const result = [];
    for (const name of names.filter((value) => /^\d{13}-[a-z]+-[a-f0-9]{8}\.bin$/.test(value))) {
      try {
        const stat = await fs.stat(path.join(this.directory, name));
        if (stat.isFile()) result.push({ name, at: Number(name.slice(0, 13)), reason: name.split("-")[1], size: stat.size });
      } catch (error) {
        // 其他助手进程可能已在枚举后完成备份裁剪。
        if (error.code !== "ENOENT") throw error;
      }
    }
    return result.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  }

  async archive(data, reason = "change", force = false) {
    if (!Buffer.isBuffer(data) || data.length > MAX_BACKUP_BYTES) throw new Error("历史账号备份过大");
    const entries = await this.list();
    // DPAPI 密文每次不同，节流负责约束自动备份频率。
    if (!force && entries[0] && Date.now() - entries[0].at < 60000) return;
    await fs.mkdir(this.directory, { recursive: true });
    const name = `${Date.now()}-${reason}-${randomBytes(4).toString("hex")}.bin`;
    const target = path.join(this.directory, name);
    const temporary = `${target}.tmp`;
    try {
      await fs.writeFile(temporary, data, { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, target);
    } finally { await fs.unlink(temporary).catch(() => {}); }
    const all = await this.list();
    for (const entry of all.filter((item, index) => index >= 12 || Date.now() - item.at > 30 * 86400000)) {
      await fs.unlink(path.join(this.directory, entry.name)).catch((error) => { if (error.code !== "ENOENT") throw error; });
    }
    return name;
  }

  async read(name) {
    if (typeof name !== "string" || !/^\d{13}-[a-z]+-[a-f0-9]{8}\.bin$/.test(name)) throw new Error("备份名称无效");
    const file = await fs.open(path.join(this.directory, name), "r");
    try {
      if ((await file.stat()).size > MAX_BACKUP_BYTES) throw new Error("备份文件过大");
      const buffer = Buffer.alloc(MAX_BACKUP_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > MAX_BACKUP_BYTES) throw new Error("备份文件过大");
      return buffer.subarray(0, bytesRead);
    } finally { await file.close(); }
  }
}

module.exports = { LoginHistoryBackups, MAX_BACKUP_BYTES };
