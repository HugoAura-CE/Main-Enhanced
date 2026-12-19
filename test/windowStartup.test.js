const { test } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(file, overrides) {
  const ctx = { module: { exports: {} }, ...overrides };
  ctx.global = ctx;
  const filename = path.join(__dirname, "..", file);
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), ctx, { filename });
  return ctx;
}

test("multiple windows share one configuration manager and one watchdog", () => {
  const app = new EventEmitter();
  const warnings = [];
  const counts = { registry: 0, config: 0, reads: 0, watchdog: 0, windowHooks: 0 };
  class ConfigManager {
    constructor() { counts.config++; }
    migrateOldConfigFile() {}
    ensureConfigExists() {}
    loadConfig() {
      counts.reads++;
      return { revision: counts.reads };
    }
  }
  class RegistryManager {
    readRegKeySync() {
      counts.registry++;
      return { success: true, data: "fake-documents" };
    }
  }
  class WindowHooksManager {
    loadHooks() {}
    initHookForWindow() { counts.windowHooks++; }
  }
  class RendererHooksManager {
    loadHooks() { return new Map(); }
  }
  const modules = {
    "./preload": {},
    "../aura/init/main/windowHooksManager": WindowHooksManager,
    "../aura/init/rendererHook/uiHooksManager": RendererHooksManager,
    "../aura/utils/eventBus": require("../src/aura/utils/eventBus"),
    "../aura/init/rendererHook/networkHook": class { installHook() {} },
    "../aura/init/shared/configManager": ConfigManager,
    "../aura/init/shared/registryManager": RegistryManager,
    "../aura/init/main/ipcHandler": { buildIpcMain() {} },
    "../aura/init/main/logger": { initLogger() {} },
    "../aura/utils/pls": { createWsWindow() {} },
    "../aura/utils/string": { checkIfNonAscii: () => false },
    "../aura/mainProcess/hooks/auditWriter": { flushAll() {}, installAuditShutdownHook() {} },
  };
  const ctx = load("src/core/hook.js", {
    process: { env: {}, stdout: {}, stderr: {} },
    console: { log() {}, debug() {}, info() {}, warn: (line) => warnings.push(line) },
    setInterval() { counts.watchdog++; return { unref() {} }; },
    require(name) {
      if (name in modules) return modules[name];
      if (name.startsWith("../aura/mainProcess/hooks/")) return { hookFunc() {} };
      return require(name);
    },
  });

  for (const windowName of ["assistant", "fastToolbar", "desktopAssistant", "screenLock_0"]) {
    const dispose = ctx.module.exports({ central: () => ({ app }), windowName, config: {} });
    const win = new EventEmitter();
    win.id = counts.windowHooks + 1;
    app.emit("web-contents-created", {}, { session: {} });
    app.emit("browser-window-created", {}, win);
    win.emit("unresponsive");
    dispose();
  }
  assert.deepEqual(counts, { registry: 1, config: 1, reads: 1, watchdog: 1, windowHooks: 4 });
  assert.match(warnings[3], /窗口无响应: screenLock_0 \(#4\)/);

  ctx.__HUGO_AURA_EVENT_BUS__.emit("$aura.config.refreshConfig");
  assert.equal(counts.reads, 2);
  assert.equal(ctx.__HUGO_AURA_CONFIG__.revision, 2);

  ctx.__HUGO_AURA_CONFIG_MGR__.isConfigReadFailed = true;
  ctx.__HUGO_AURA_EVENT_BUS__.emit("$aura.config.refreshConfig");
  assert.equal(counts.reads, 3);
  assert.equal(ctx.__HUGO_AURA_CONFIG__.revision, 2);
});

test("restart does not add a Node inspector listener", async () => {
  await require("node:assert/strict").doesNotReject(async () => {
    const source = fs.readFileSync(path.join(__dirname, "../src/core/hook.js"), "utf8");
    const restart = source.match(/global\.reloadApp = (async \(\) => \{[\s\S]*?\n  \});/);
    assert.ok(restart);
    const calls = [];
    const run = vm.runInNewContext(`(${restart[1]})`, {
      flushAll: async () => calls.push(["flush"]),
      require(name) {
        assert.equal(name, "../aura/mainProcess/loginHistory");
        return { flushLoginHistory: async () => calls.push(["history-flush"]) };
      },
      app: {
        relaunch: (...args) => calls.push(["relaunch", ...args]),
        exit: (code) => calls.push(["exit", code]),
      },
    });
    await run();
    assert.deepEqual(calls, [["flush"], ["history-flush"], ["relaunch"], ["exit", 0]]);
  });
});

test("window startup uses a single log stream and cleanup only touches old daily logs", async () => {
  const stream = new EventEmitter();
  const lines = [];
  const inspected = [];
  const removed = [];
  let opened = 0;
  let consoleCalls = 0;
  stream.write = (line) => { lines.push(line); return true; };
  const fakeFs = {
    mkdirSync() {},
    createWriteStream() { opened++; return stream; },
    promises: {
      async readdir() { return ["HugoAura-SSA-2000-01-01.log", "screenPeekAudit.log", "cloudCommandAudit.log"]; },
      async lstat(file) { inspected.push(path.basename(file)); return { mtimeMs: 0, isFile: () => true }; },
      async unlink(file) { removed.push(path.basename(file)); },
    },
  };
  const ctx = load("src/aura/init/main/logger.js", {
    __HUGO_AURA__: { auraDir: "fake-documents" },
    console: { log() { consoleCalls++; }, error() {}, warn() {}, info() {}, debug() {} },
    process: { pid: 42, argv: [], on() {} },
    require: (name) => name === "fs" ? fakeFs : require(name),
  });
  for (const name of ["assistant", "fastToolbar", "desktopAssistant", "screenLock_0"]) {
    ctx.module.exports.initLogger(name);
  }
  ctx.console.log("once");
  await new Promise(setImmediate);
  assert.equal(opened, 1);
  assert.equal(lines.length, 5);
  assert.match(lines[4], /^\[\d{4}-\d{2}-\d{2}T.*Z\] \[LOG\] \[pid=42\] once\n$/);
  assert.equal(consoleCalls, 1);
  assert.deepEqual(inspected, ["HugoAura-SSA-2000-01-01.log"]);
  assert.deepEqual(removed, inspected);
});
