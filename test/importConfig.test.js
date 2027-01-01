const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { normalizeImportedConfig } = require("../src/aura/init/shared/importConfig");

test("old imports receive nested defaults and discard retired options", () => {
  const config = normalizeImportedConfig({ auraSettings: {
    disableScreenSaver: true,
    customScreenSaver: { enabled: true },
  } });
  assert.equal(config.auraSettings.disableScreenSaver, true);
  assert.equal(config.auraSettings.appearance.appBar.actionBtnsOnRight, false);
  assert.equal(config.auraSettings.customScreenSaver, undefined);
  assert.equal(config.networkRewrite["appearance/customScreenLockBg"].enabled, false);
});

test("invalid configuration structure and unusable enabled password are rejected", () => {
  for (const malformed of [[], { networkRewrite: null }, { auraSettings: { appearance: [] } },
    { auraSettings: { settingsPasswordEnabled: true, settingsPasswordWithSalt: "bad" } }]) {
    assert.throws(() => normalizeImportedConfig(malformed), /INVALID_CONFIG_STRUCTURE/);
  }
});

test("导入旧配置时移除未合并功能的设置", () => {
  const config = normalizeImportedConfig({
    auraSettings: { plugins: { enabled: { example: true } } },
  });
  assert.equal(Object.hasOwn(config.auraSettings, "plugins"), false);
});

test("导入旧更新设置时迁移拦截开关，清理旧规则并保留默认关闭", () => {
  for (const [legacy, enabled] of [
    [{ auraSettings: { disableUpdate: true } }, true],
    [{ auraSettings: { cloudUpdateIntercept: { enabled: true, mode: "block" } } }, true],
    [{ networkRewrite: { disableAppUpdate: { enabled: true } } }, true],
    [{ auraSettings: { cloudUpdateIntercept: { enabled: true, mode: "log" } } }, false],
    [{}, false],
  ]) {
    const config = normalizeImportedConfig(legacy);
    assert.equal(config.auraSettings.disableUpdate, enabled);
    assert.equal(config.auraSettings.cloudUpdateIntercept, undefined);
    assert.equal(config.networkRewrite.disableAppUpdate, undefined);
  }
});

test("preload imports once and only updates the live config after disk success", async () => {
  const live = normalizeImportedConfig({ devTools: false });
  const imported = normalizeImportedConfig({ devTools: true });
  let success = false;
  let writes = 0;
  const window = {};
  const context = {
    window, module: { exports: {} }, console: { log() {} }, __dirname: "preload",
    require(name) {
      if (name === "electron") return { ipcRenderer: { sendSync: () => ({ data: "test" }), on() {} } };
      if (name.endsWith("earlyInjection")) return require("../src/aura/init/rendererHook/earlyInjection");
      if (name.endsWith("eventBus")) return class {};
      if (name.endsWith("webpackHook")) return class { installHook() {} };
      if (name.endsWith("configManager")) return class {
        useEncConfig = true;
        readConfig() { return live; }
        async writeConfig(config) {
          writes++;
          assert.equal(config.auraSettings.encryptConfig, true);
          assert.equal(window.__HUGO_AURA_CONFIG__.devTools, false);
          return success;
        }
      };
      throw new Error(name);
    },
  };
  context.global = context;
  vm.runInNewContext(fs.readFileSync(require.resolve("../src/core/preload"), "utf8"), context);
  const manager = context.__HUGO_AURA_CONFIG_MGR__;
  assert.equal(await manager.applyImportedConfig(imported), false);
  assert.equal(window.__HUGO_AURA_CONFIG__.devTools, false);
  success = true;
  assert.equal(await manager.applyImportedConfig(imported), true);
  assert.equal(window.__HUGO_AURA_CONFIG__.devTools, true);
  assert.equal(writes, 2);
});
