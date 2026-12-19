const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const enabledConfig = () => ({ networkRewrite: { "appearance/keepLoginEntry": { enabled: true } }, auraSettings: { loginEnhancement: true } });

test("头像菜单在用户名和退出登录之间插入切换账号，重复挂载和连点保持单次打开", async () => {
  const calls = [];
  let release;
  let observer;
  const menu = {
    children: [{ textContent: "用户：老师" }, { textContent: "退出登录", style: {}, cloneNode: () => ({ style: { cssText: "" }, appendChild(child) { this.button = child; } }) }],
    querySelector() { return this.children.find((row) => row.button)?.button; },
    insertBefore(row, next) { this.children.splice(this.children.indexOf(next), 0, row); },
  };
  const source = fs.readFileSync(path.join(__dirname, "../src/aura/ui/js/pageGlobal/accountSwitcher.js"), "utf8");
  const context = {
    window: { __HUGO_AURA_CONFIG__: enabledConfig() }, console,
    document: { body: {}, querySelectorAll: () => [menu], createElement: () => ({ style: {} }) },
    MutationObserver: class { constructor(callback) { observer = callback; } observe() {} },
    require: () => ({ ipcRenderer: {
      invoke(channel) { calls.push(channel); return new Promise((resolve) => { release = resolve; }); },
      send(channel, arg) { calls.push([channel, arg.eventName, arg.data.typeName, arg.data.windowName]); },
    } }),
  };
  vm.runInNewContext(source, context);
  observer();
  vm.runInNewContext(source, context);
  assert.equal(menu.children.length, 3);
  assert.equal(menu.children[0].textContent, "用户：老师");
  assert.equal(menu.children[1].button.textContent, "切换账号");
  assert.equal(menu.children[2].textContent, "退出登录");
  assert.equal(menu.children[2].style.position, "relative");
  assert.match(menu.children[1].style.cssText, /position:relative/);
  assert.match(menu.children[1].button.style.cssText, /app-region:no-drag/);
  const button = menu.children[1].button;
  const click = { stopPropagation() {} };
  const opened = button.onclick(click);
  await button.onclick(click);
  assert.equal(calls.length, 1);
  release({ success: true });
  await opened;
  assert.deepEqual(calls, ["$aura.loginHistory.openPage", ["windowMessage", "windowControl", "new", "login"]]);
  assert.equal(button.disabled, false);
});

test("切换账号导航在登录窗口就绪后消费，限制来源且不操作登录凭据", async () => {
  const filename = path.join(__dirname, "../src/aura/init/main/ipcModules/loginHistoryIpcHandler.js");
  const realRequire = createRequire(filename);
  const handlers = new Map();
  const notifications = [];
  const assistant = { mainFrame: {} };
  const login = { mainFrame: {}, isDestroyed: () => false, send: (channel) => notifications.push(channel) };
  const windows = new Map([["assistant", { webContents: assistant }]]);
  const context = {
    module: { exports: {} }, global: { __HUGO_AURA__: { hookedWindows: windows }, __HUGO_AURA_CONFIG__: enabledConfig() },
    require: (name) => name === "../../../mainProcess/loginHistory"
      ? { getLoginHistory() { throw new Error("导航不能访问账号凭据"); } } : realRequire(name),
  };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), context);
  context.module.exports.applyLoginHistoryIpcHandler({ handle: (name, handler) => handlers.set(name, handler) });
  const open = handlers.get("$aura.loginHistory.openPage");
  const take = handlers.get("$aura.loginHistory.takeNavigation");
  const event = (sender) => ({ sender, senderFrame: sender.mainFrame });
  assert.equal(open(event({ mainFrame: {} })).success, false);
  assert.equal(open(event(assistant)).success, true);
  assert.equal(take(event(assistant)).success, false);
  windows.set("login", { webContents: login });
  assert.equal(take({ sender: login, senderFrame: {} }).success, false);
  assert.equal(take(event(login)).data, true);
  assert.equal(take(event(login)).data, false);
  assert.equal(open(event(assistant)).success, true);
  assert.deepEqual(notifications, ["$aura.loginHistory.openPage"]);
  assert.equal(take(event(login)).data, true);
  windows.set("login", { get webContents() { throw new Error("Object has been destroyed"); } });
  assert.equal(open(event(assistant)).success, true);
  windows.set("login", { webContents: login });
  assert.equal(take(event(login)).data, true);
  context.global.__HUGO_AURA_CONFIG__.networkRewrite["appearance/keepLoginEntry"].enabled = false;
  assert.equal(open(event(assistant)).success, false);
  assert.equal(take(event(login)).success, false);
  assert.equal((await handlers.get("$aura.loginHistory.list")(event(login))).success, false);
});

test("零刻登录分组迁移原开关并约束增强开关的前置条件", () => {
  const { easiLoginSettings } = require("../src/aura/ui/pages/configSubPages/disableLimitations/settings/easiLogin");
  const previous = global.__HUGO_AURA_CONFIG__;
  global.__HUGO_AURA_CONFIG__ = enabledConfig();
  try {
    const [entry, keepLogin, enhancement, multiSso, startupLogin] = easiLoginSettings[0].child;
    const defaults = JSON.parse(fs.readFileSync(path.join(__dirname, "../src/aura/init/shared/default.json"), "utf8"));
    assert.equal(defaults.auraSettings.autoLoginOnStartup, false);
    assert.equal(startupLogin.name, "启动程序自动登录");
    assert.equal(startupLogin.defaultValue, false);
    assert.equal(startupLogin.valueGetter(), false);
    startupLogin.callbackFn(true);
    assert.equal(startupLogin.valueGetter(), true);
    startupLogin.callbackFn("false");
    assert.equal(startupLogin.valueGetter(), true);
    startupLogin.callbackFn(false);
    assert.equal(startupLogin.valueGetter(), false);
    assert.equal(multiSso.defaultValue, false);
    assert.equal(multiSso.valueGetter(), false);
    multiSso.callbackFn(true);
    assert.equal(multiSso.valueGetter(), true);
    multiSso.callbackFn(false);
    assert.equal(multiSso.valueGetter(), false);
    assert.equal(enhancement.valueGetter(), true);
    assert.equal(enhancement.auraDisable().value, false);
    keepLogin.callbackFn(true);
    entry.callbackFn(false);
    assert.equal(enhancement.valueGetter(), false);
    assert.equal(enhancement.auraDisable().value, true);
    assert.equal(global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement, false);
    assert.equal(global.__HUGO_AURA_CONFIG__.auraSettings.keepLoginOnLock, true);
    assert.throws(() => enhancement.callbackFn(true), /请先开启/);
    assert.throws(() => multiSso.callbackFn(true), /请先开启/);
    entry.callbackFn(true);
    assert.equal(enhancement.valueGetter(), false);
    enhancement.callbackFn(true);
    assert.equal(enhancement.valueGetter(), true);
    const appearance = fs.readFileSync(path.join(__dirname, "../src/aura/ui/pages/configSubPages/disableLimitations/settings/uxAppearance.js"), "utf8");
    assert.ok(!appearance.includes('id: "keepLoginEntry"'));
    assert.ok(!appearance.includes('id: "keepLoginOnLock"'));
    const html = fs.readFileSync(path.join(__dirname, "../src/aura/ui/pages/configSubPages/disableLimitations/disableLimitations.html"), "utf8");
    assert.ok(html.indexOf('id="easi-login-config-tab"') > html.indexOf('id="appearance-ctl-tab"'));
    assert.ok(html.includes('id="easi-login-config-subpage"'));
  } finally { global.__HUGO_AURA_CONFIG__ = previous; }
});

test("关闭增强或保留登录入口时不会挂载头像菜单和历史账号页面", () => {
  const enhancementOff = enabledConfig();
  enhancementOff.auraSettings.loginEnhancement = false;
  const entryOff = enabledConfig();
  entryOff.networkRewrite["appearance/keepLoginEntry"].enabled = false;
  for (const config of [undefined, enhancementOff, entryOff]) {
    for (const file of ["accountSwitcher", "loginHistory", "primaryAccountDisplay"]) {
      vm.runInNewContext(fs.readFileSync(path.join(__dirname, `../src/aura/ui/js/pageGlobal/${file}.js`), "utf8"), {
        window: { __HUGO_AURA_CONFIG__: config },
      });
    }
  }
});
