const path = require("path");
const fs = require("fs");
const util = require("util");

const LOG_RETENTION_MS = 15 * 24 * 60 * 60 * 1000;
const DAILY_LOG_NAME = /^HugoAura-SSA-\d{4}-\d{2}-\d{2}\.log$/;
let writeLine;

const cleanupOldLogs = async (logDir, activeFile, warn) => {
  const cutoff = Date.now() - LOG_RETENTION_MS;
  for (const file of await fs.promises.readdir(logDir)) {
    if (file === activeFile || !DAILY_LOG_NAME.test(file)) continue;
    const filePath = path.join(logDir, file);
    try {
      const stats = await fs.promises.lstat(filePath);
      if (stats.isFile() && stats.mtimeMs < cutoff) {
        await fs.promises.unlink(filePath);
      }
    } catch (err) {
      if (err.code !== "ENOENT") warn("[HugoAura / Logger] Log cleanup failed:", err);
    }
  }
};

const initLogger = (windowName) => {
  if (!writeLine) {
    const logDir = path.join(global.__HUGO_AURA__.auraDir, "logs");
    global.__HUGO_AURA__.logDir = logDir;
    const date = new Date().toISOString().slice(0, 10);
    const file = `HugoAura-SSA-${date}.log`;
    const warn = console.warn.bind(console);
    let logStream;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      logStream = fs.createWriteStream(path.join(logDir, file), { flags: "a" });
    } catch (err) {
      warn("[HugoAura / Logger] Could not open diagnostic log:", err);
      return;
    }

    let paused = false;
    let failed = false;
    let dropped = 0;
    writeLine = (level, message) => {
      if (failed) return;
      if (paused) {
        dropped++;
        return;
      }
      paused = !logStream.write(`[${new Date().toISOString()}] [${level}] [pid=${process.pid}] ${message}\n`);
    };
    logStream.on("error", (err) => {
      failed = true;
      warn("[HugoAura / Logger] Diagnostic log write failed:", err);
    });
    logStream.on("drain", () => {
      paused = false;
      if (!dropped) return;
      const count = dropped;
      dropped = 0;
      writeLine("WARN", `[HugoAura / Logger] Skipped ${count} lines while the log stream was busy.`);
    });

    for (const level of ["log", "error", "warn", "info", "debug"]) {
      const original = console[level].bind(console);
      console[level] = (...args) => {
        if (level === "debug" && !process.argv.includes("--aura-debug")) return;
        if (!failed && !paused) writeLine(level.toUpperCase(), util.format(...args));
        else if (paused && !failed) dropped++;
        original(...args);
      };
    }
    process.on("uncaughtExceptionMonitor", (err) => {
      writeLine("ERROR", util.format("[CRITICAL] UNCAUGHT EXCEPTION:", err));
    });
    void cleanupOldLogs(logDir, file, warn).catch((err) => {
      warn("[HugoAura / Logger] Log cleanup failed:", err);
    });
  }

  writeLine("INFO", `HugoAura 窗口启动: ${windowName}`);
};

module.exports = { initLogger };
