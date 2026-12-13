const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { authSettings } = require("../src/aura/ui/pages/configSubPages/disableLimitations/settings/auth");

test("互斥密码开关经配置通知刷新后，单次点击即可开关并切换模式", async () => {
  const elements = [];
  const document = {
    createElement(tagName) {
      const element = {
        tagName, children: [], listeners: {},
        classList: { add() {}, remove() {} },
        appendChild(child) { this.children.push(child); },
        addEventListener(name, callback) { this.listeners[name] = callback; },
        querySelector() { return this.children.find((child) => child.type === "checkbox"); },
      };
      elements.push(element);
      return element;
    },
  };
  const context = {
    document, module: { exports: {} }, console,
    global: { __HUGO_AURA_GLOBAL__: { utils: { createOnLeaveEvtListener() {} } } },
    notifyConfigUpdate(path, value) {
      for (const element of elements) {
        element.listeners.onHugoAuraConfigUpdate?.({ detail: { path, value } });
      }
    },
    configManager: { useEncConfig: false, writeConfig() {} },
    window: {},
  };
  vm.createContext(context);
  const preload = fs.readFileSync(require.resolve("../src/core/preload"), "utf8");
  const proxySource = preload.slice(preload.indexOf("  const createConfigProxy ="), preload.indexOf("  const getConfig ="));
  vm.runInContext(proxySource + "\nthis.createConfigProxy = createConfigProxy;", context);
  context.global.__HUGO_AURA_CONFIG__ = context.createConfigProxy(
    structuredClone(require("../src/aura/init/shared/default.json"))
  );
  const previous = global.__HUGO_AURA_CONFIG__;
  global.__HUGO_AURA_CONFIG__ = context.global.__HUGO_AURA_CONFIG__;
  try {
    const renderer = fs.readFileSync(require.resolve("../src/aura/ui/composables/settingsRenderer"), "utf8");
    vm.runInContext(renderer + "\nthis.renderItem = renderNormalSettingsItem;", context);
    const ids = ["disablePasswordUnlock", "passwordOverrideEnabled"];
    const entries = authSettings.flatMap((category) => category.child).filter((entry) => ids.includes(entry.id));
    const form = document.createElement("form");
    for (const entry of entries) context.renderItem(entry, form);
    const inputs = ids.map((id) => elements.find((element) => element.id === id));
    // 包含首次开启、关闭、双向互斥切换与重复切换。
    for (const index of [0, 0, 1, 0, 1, 1, 0, 1]) {
      const input = inputs[index];
      const requested = !input.checked;
      input.checked = requested;
      await input.listeners.change({ target: input });
      assert.equal(input.checked, requested, "点击后的显示状态必须与本次操作一致");
      for (let i = 0; i < ids.length; i++) {
        assert.equal(inputs[i].checked, global.__HUGO_AURA_CONFIG__.rewrite["vendor/screenLock"][ids[i]]);
      }
      assert.equal(inputs.every((element) => element.checked), false);
    }
  } finally {
    global.__HUGO_AURA_CONFIG__ = previous;
  }
});
