// @ts-check

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { auraSettings } = require("../src/aura/ui/pages/configSubPages/preferences/settings/aura");
const { verifyPassword } = require("../src/aura/utils/passwordHash");

const REAL_DEFAULT_JSON = path.join(
  __dirname,
  "..",
  "src",
  "aura",
  "init",
  "shared",
  "default.json"
);

const readDefaultHash = () =>
  JSON.parse(fs.readFileSync(REAL_DEFAULT_JSON, "utf8")).auraSettings
    .settingsPasswordWithSalt;

const makeEl = () => {
  const classes = new Set();
  return {
    style: "",
    textContent: "",
    value: "",
    checked: false,
    onclick: null,
    classes,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      contains: (n) => classes.has(n),
    },
  };
};

const els = {
  "aura-config-page-auth-dialog-area": makeEl(),
  "aura-config-page-header-area": makeEl(),
  "acp-auth-dialog-title": makeEl(),
  "acp-auth-confirm-btn": makeEl(),
  "acp-auth-cancel-btn": makeEl(),
  input: makeEl(),
  toggle: makeEl(),
  auraSettingsPasswd: makeEl(),
  descHint: makeEl(),
};

const savedGlobals = {};
/** 加密刷新流程的调用记录, 用于断言赋值时序 */
let encCalls = [];

const installStubs = () => {
  savedGlobals.document = global.document;
  savedGlobals.window = global.window;
  savedGlobals.config = global.__HUGO_AURA_CONFIG__;
  savedGlobals.uiFunctions = global.__HUGO_AURA_UI_FUNCTIONS__;
  savedGlobals.configMgr = global.__HUGO_AURA_CONFIG_MGR__;
  savedGlobals.ipcRenderer = global.ipcRenderer;

  els.toggle.checked = false;
  els.toggle.textContent = "";
  els.descHint.textContent = "";
  els.input.value = "";

  global.document = {
    getElementsByClassName: (cls) => (els[cls] ? [els[cls]] : []),
    getElementById: (id) => {
      if (id === "acp-auth-user-input") return els.input;
      if (id === "enableAuraSettingsPasswd") return els.toggle;
      if (id === "auraSettingsPasswd") return els.auraSettingsPasswd;
      return null;
    },
  };
  global.window = {
    __HUGO_AURA_GLOBAL__: { utils: { sleep: () => Promise.resolve() } },
  };
  global.__HUGO_AURA_CONFIG__ = {
    auraSettings: {
      settingsPasswordEnabled: false,
      settingsPasswordWithSalt: readDefaultHash(),
      encryptConfig: false,
    },
  };
  global.__HUGO_AURA_UI_FUNCTIONS__ = {
    config: {
      resetAuthDialogInputElOnSubmit: () => {},
      hideAndResetAuthDialog: async () => {},
      handleNavBack: () => {},
    },
  };

  encCalls = [];
  const record = (fn, config) => {
    encCalls.push({ fn, ...config.auraSettings });
  };

  global.__HUGO_AURA_CONFIG_MGR__ = {
    getDefaultConfig: () =>
      JSON.parse(fs.readFileSync(REAL_DEFAULT_JSON, "utf8")),
    useEncConfig: false,
    switchToDecConfig: async (config) => {
      record("switchToDecConfig", config);
      global.__HUGO_AURA_CONFIG_MGR__.useEncConfig = false;
      return { success: true };
    },
    writeConfig: async (config) => {
      record("writeConfig", config);
      return true;
    },
  };

  global.ipcRenderer = { invoke: async () => ({ success: true }) };
};

const restoreGlobals = () => {
  global.document = savedGlobals.document;
  global.window = savedGlobals.window;
  global.__HUGO_AURA_CONFIG__ = savedGlobals.config;
  global.__HUGO_AURA_UI_FUNCTIONS__ = savedGlobals.uiFunctions;
  global.__HUGO_AURA_CONFIG_MGR__ = savedGlobals.configMgr;
  global.ipcRenderer = savedGlobals.ipcRenderer;
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

const getEntry = (id) => {
  for (const category of auraSettings) {
    const entry = category.child.find((e) => e.id === id);
    if (entry) return entry;
  }
  return null;
};

/** 走完整链路: 设置密码 → 二次确认通过 (返回 callbackFn 的结果) */
const setPassword = async (passwd) => {
  const passwdEntry = getEntry("auraSettingsPasswd");
  const pending = passwdEntry.callbackFn(passwd);
  await flush();
  els.input.value = passwd;
  await els["acp-auth-confirm-btn"].onclick();
  await flush();
  const result = await pending;
  await flush();
  return result;
};

test("加密配置开启时: 新密码和启用标志一次保存，不切回明文", async () => {
  installStubs();
  try {
    global.__HUGO_AURA_CONFIG__.auraSettings.encryptConfig = true;
    global.__HUGO_AURA_CONFIG_MGR__.useEncConfig = true;

    const result = await setPassword("CorrectPass123");
    assert.deepEqual(result, { valid: true });

    assert.deepEqual(encCalls.map((c) => c.fn), ["writeConfig"]);
    assert.equal(encCalls[0].encryptConfig, true);
    assert.equal(encCalls[0].settingsPasswordEnabled, true);

    const { auraSettings: cfg } = global.__HUGO_AURA_CONFIG__;
    assert.equal(cfg.settingsPasswordEnabled, true);
    assert.equal(
      verifyPassword("CorrectPass123", cfg.settingsPasswordWithSalt).valid,
      true
    );
    assert.equal(els.toggle.checked, true);
  } finally {
    restoreGlobals();
  }
});

test("加密配置关闭时: 走明文即时写路径, 启用标志与哈希一致", async () => {
  installStubs();
  try {
    const result = await setPassword("CorrectPass123");
    assert.deepEqual(result, { valid: true });

    assert.deepEqual(encCalls.map((c) => c.fn), ["writeConfig"]);
    assert.equal(encCalls[0].encryptConfig, false);

    const { auraSettings: cfg } = global.__HUGO_AURA_CONFIG__;
    assert.equal(cfg.settingsPasswordEnabled, true);
    assert.notEqual(cfg.settingsPasswordWithSalt, readDefaultHash());
    assert.equal(
      verifyPassword("CorrectPass123", cfg.settingsPasswordWithSalt).valid,
      true
    );
    assert.equal(els.toggle.checked, true);
  } finally {
    restoreGlobals();
  }
});

test("关闭访问密码同步复位加密标记，重新设置仍能启用", async () => {
  installStubs();
  try {
    global.__HUGO_AURA_CONFIG__.auraSettings.encryptConfig = true;
    global.__HUGO_AURA_CONFIG__.auraSettings.settingsPasswordEnabled = true;
    global.__HUGO_AURA_CONFIG_MGR__.useEncConfig = true;

    const switchEntry = getEntry("enableAuraSettingsPasswd");
    await switchEntry.callbackFn(false, els.toggle, null, els.descHint);
    await flush();
    assert.equal(
      global.__HUGO_AURA_CONFIG__.auraSettings.settingsPasswordEnabled,
      false
    );
    assert.equal(
      global.__HUGO_AURA_CONFIG__.auraSettings.encryptConfig,
      false
    );
    assert.deepEqual(encCalls.map((c) => c.fn), ["switchToDecConfig"]);
    assert.equal(encCalls[0].encryptConfig, false);

    // ② 重新设置密码 → 必须重新启用 (不能回弹)
    encCalls = [];
    const result = await setPassword("AnotherPass456");
    assert.deepEqual(result, { valid: true });

    assert.deepEqual(encCalls.map((c) => c.fn), ["writeConfig"]);
    assert.equal(encCalls[0].settingsPasswordEnabled, true);

    const { auraSettings: cfg } = global.__HUGO_AURA_CONFIG__;
    assert.equal(cfg.settingsPasswordEnabled, true);
    assert.equal(
      verifyPassword("AnotherPass456", cfg.settingsPasswordWithSalt).valid,
      true
    );
    assert.equal(els.toggle.checked, true);
  } finally {
    restoreGlobals();
  }
});

test("访问密码保存失败时不更新哈希和启用状态", async () => {
  installStubs();
  try {
    global.__HUGO_AURA_CONFIG_MGR__.writeConfig = async () => false;
    const result = await setPassword("CorrectPass123");
    assert.equal(result.valid, false);
    assert.match(result.hint, /保存.*失败/);
    const { auraSettings: cfg } = global.__HUGO_AURA_CONFIG__;
    assert.equal(cfg.settingsPasswordEnabled, false);
    assert.equal(cfg.settingsPasswordWithSalt, readDefaultHash());
    assert.equal(els.toggle.checked, false);
  } finally {
    restoreGlobals();
  }
});
