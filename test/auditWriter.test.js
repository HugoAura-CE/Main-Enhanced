// @ts-check
"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once, EventEmitter } = require("node:events");

const auditWriter = require("../src/aura/mainProcess/hooks/auditWriter.js");

const DAY = 24 * 3600 * 1000;

/** 建立临时 aura 目录并把 global.__HUGO_AURA__ 指过去 (支持异步用例) */
const withTempAuraDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aura-writer-"));
  const prev = global.__HUGO_AURA__;
  global.__HUGO_AURA__ = { auraDir: dir };
  const restore = () => {
    global.__HUGO_AURA__ = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const result = fn(dir);
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
};

const logPath = (dir, fileName) => path.join(dir, "logs", fileName);

const writeLines = (dir, fileName, lines) => {
  fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
  fs.writeFileSync(logPath(dir, fileName), lines.join("\n") + "\n", "utf8");
};

const readLines = (dir, fileName) =>
  fs
    .readFileSync(logPath(dir, fileName), "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0);

const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

test("filterExpired: 保留未过期行, 删除过期行, 损坏行一律保留", () => {
  const cutoff = Date.now();
  const content = [
    JSON.stringify({ ts: new Date(cutoff - DAY).toISOString(), n: "old" }),
    JSON.stringify({ ts: new Date(cutoff + DAY).toISOString(), n: "fresh" }),
    "{ 这不是 JSON",
    "",
    JSON.stringify({ n: "no-ts" }),
  ].join("\n");

  const { kept, removed } = auditWriter.filterExpired(content, cutoff);
  assert.strictEqual(removed, 1);
  const names = kept.map((line) => {
    try {
      return JSON.parse(line).n;
    } catch {
      return "<corrupt>";
    }
  });
  assert.deepStrictEqual(names, ["fresh", "<corrupt>", "no-ts"]);
  // 损坏行被原样保留 (宁可留着也不能因一行解析失败删掉整段历史)
  assert.ok(kept.includes("{ 这不是 JSON"));
});

test("cleanupExpired: 按保留天数重写文件并返回删除数", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "cleanup-a.log";
    writeLines(dir, file, [
      JSON.stringify({ ts: iso(-10 * DAY), n: "old" }),
      JSON.stringify({ ts: iso(-2 * DAY), n: "recent" }),
      JSON.stringify({ ts: iso(0), n: "now" }),
    ]);

    const removed = await auditWriter.cleanupExpired(file, 7);
    assert.strictEqual(removed, 1);

    const left = readLines(dir, file).map((l) => JSON.parse(l).n);
    assert.deepStrictEqual(left, ["recent", "now"]);
  });
});

test("cleanupExpired: 1 小时内重复调用被节流", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "cleanup-b.log";
    writeLines(dir, file, [
      JSON.stringify({ ts: iso(-30 * DAY), n: "old" }),
    ]);

    // 第一次清理 (注入 now, 避免依赖真实时钟)
    const now = Date.now();
    assert.strictEqual(await auditWriter.cleanupExpired(file, 7, now), 1);
    assert.strictEqual(readLines(dir, file).length, 0);

    // 再写一条过期记录, 节流窗口内不应再次清理
    fs.appendFileSync(
      logPath(dir, file),
      JSON.stringify({ ts: iso(-30 * DAY), n: "old2" }) + "\n"
    );
    assert.strictEqual(await auditWriter.cleanupExpired(file, 7, now + 1000), 0);
    assert.strictEqual(readLines(dir, file).length, 1);

    // 超过节流窗口后恢复清理
    assert.strictEqual(
      await auditWriter.cleanupExpired(file, 7, now + auditWriter.CLEANUP_INTERVAL_MS + 1),
      1
    );
    assert.strictEqual(readLines(dir, file).length, 0);
  });
});

test("cleanupExpired: retentionDays 非法时不动文件", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "cleanup-c.log";
    writeLines(dir, file, [JSON.stringify({ ts: iso(-100 * DAY) })]);

    assert.strictEqual(await auditWriter.cleanupExpired(file, 0), 0);
    assert.strictEqual(await auditWriter.cleanupExpired(file, -1), 0);
    assert.strictEqual(await auditWriter.cleanupExpired(file, NaN), 0);
    assert.strictEqual(await auditWriter.cleanupExpired(file, undefined), 0);
    assert.strictEqual(readLines(dir, file).length, 1);
  });
});

test("writeAudit: 传 retentionDays 时顺带清理过期记录", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "write-a.log";
    writeLines(dir, file, [JSON.stringify({ ts: iso(-30 * DAY), n: "old" })]);

    assert.strictEqual(
      auditWriter.writeAudit(file, { ts: iso(0), n: "new" }, { retentionDays: 7 }),
      true
    );
    await auditWriter.flushAudit(file);

    const left = readLines(dir, file).map((l) => JSON.parse(l).n);
    assert.deepStrictEqual(left, ["new"]);
  });
});

test("writeAudit: 不传 retentionDays 时只追加, 不清理", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "write-b.log";
    writeLines(dir, file, [JSON.stringify({ ts: iso(-30 * DAY), n: "old" })]);

    assert.strictEqual(auditWriter.writeAudit(file, { ts: iso(0), n: "new" }), true);
    await auditWriter.flushAudit(file);

    const left = readLines(dir, file).map((l) => JSON.parse(l).n);
    assert.deepStrictEqual(left, ["old", "new"]);
  });
});

test("writeAudit: 首次写入 (文件不存在) 也能成功", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "write-c.log";
    assert.strictEqual(auditWriter.writeAudit(file, { ts: iso(0), n: 1 }), true);
    await auditWriter.flushAudit(file);
    assert.strictEqual(readLines(dir, file).length, 1);
  });
});

test("concurrent cleanup and appends retain all unexpired records", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "concurrent.log";
    writeLines(dir, file, [JSON.stringify({ ts: iso(-30 * DAY), n: "old" })]);
    const cleanup = auditWriter.cleanupExpired(file, 7);
    const writes = Array.from({ length: 20 }, (_, n) => {
      auditWriter.writeAudit(file, { ts: iso(0), n });
      return auditWriter.flushAudit(file);
    });
    await Promise.all([cleanup, ...writes]);
    assert.deepStrictEqual(readLines(dir, file).map((line) => JSON.parse(line).n),
      Array.from({ length: 20 }, (_, n) => n));
  });
});

test("cross-process clear drops buffered old records; normal exit flushes new records", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "clear.log";
    const writer = require.resolve("../src/aura/mainProcess/hooks/auditWriter");
    const child = spawn(process.execPath, ["-e", `
      const writer = require(process.argv[1]);
      global.__HUGO_AURA__ = { auraDir: process.argv[2] };
      writer.writeAudit(process.argv[3], { n: 'before' });
      process.send('ready');
      process.once('message', () => {
        writer.writeAudit(process.argv[3], { n: 'after' });
        process.disconnect();
      });
    `, writer, dir, file], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const closed = once(child, "close");
    try {
      await once(child, "message");
      await auditWriter.clearAudit(file);
      child.send("continue");
      assert.strictEqual((await closed)[0], 0);
      assert.deepStrictEqual(readLines(dir, file).map((line) => JSON.parse(line).n), ["after"]);
    } finally {
      if (child.exitCode === null) child.kill();
      await closed;
    }
  });
});

test("Electron will-quit waits for queued audit writes", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "quit.log";
    const app = new EventEmitter();
    app.quit = () => app.emit("done");
    auditWriter.installAuditShutdownHook(app);
    assert.ok(auditWriter.writeAudit(file, { n: 1 }));
    const done = once(app, "done");
    let prevented = false;
    app.emit("will-quit", { preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    await done;
    assert.strictEqual(readLines(dir, file).length, 1);
  });
});

test("a dead process does not leave the audit file permanently locked", async () => {
  await withTempAuraDir(async (dir) => {
    const file = "dead.log";
    const pid = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim();
    writeLines(dir, file, []);
    fs.writeFileSync(logPath(dir, file) + ".lock", `${pid}-0123456789abcdef`);
    auditWriter.writeAudit(file, { n: 1 });
    await auditWriter.flushAll();
    assert.strictEqual(readLines(dir, file).length, 1);
  });
});
