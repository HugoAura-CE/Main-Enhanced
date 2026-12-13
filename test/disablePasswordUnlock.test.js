const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../src/aura/jsRewrite/vendor/screenLock"), "utf8");
const start = source.indexOf("          function n(e) {", source.indexOf('var L = "passwordEmpty"'));
const end = source.indexOf("          return (", source.indexOf("\n          }", start));
const constructorSource = source.slice(start, end).trim();

const build = (disabled, type = "SCREEN_LOCK") => {
  const titles = [], submissions = [], registrations = [], messages = [];
  const config = { enabled: true, disablePasswordUnlock: disabled };
  const context = {
    __config: config, clearTimeout, console, require,
    s: () => () => {}, z: Object.assign,
    t: function (props) {
      this.props = props;
      this.state = { inputPassword: [1, 2, 3, 4, 5, 6], forbid: false, checking: false };
      this.setState = (update) => Object.assign(this.state, update);
      this.handleReset = () => this.setState({ forbid: false });
      this.passwordCheckFail = () => this.setState({ passwordError: true });
      return this;
    },
    _ACCEPT_DATA: { getAndRegister: (...args) => registrations.push(args) },
    M: () => (value) => value,
    g: { a: {
      on: (...args) => registrations.push(args),
      send: (...args) => messages.push(args),
    } },
  };
  const Constructor = vm.runInNewContext("(" + constructorSource + ")", context);
  const component = new Constructor({ type, actions: {}, onSetTitle: (title) => titles.push(title), onPasswordInputOver: (value) => submissions.push(value) });
  return { component, titles, submissions, registrations, config, messages };
};

test("开启后锁屏密码页使用禁用状态和指定文案，并拒绝提交", () => {
  const { component, titles, submissions, registrations } = build(true);
  assert.equal(component.state.forbid, true);
  assert.equal(component.state.checking, true);
  assert.equal(component.state.passwordText, "此解锁方式已被管理员禁用，请使用其他解锁方式");
  component.componentDidMountFunc();
  assert.equal(titles.at(-1), "密码已禁用");
  component.checkPasswordCorrect();
  assert.equal(submissions.length, 0);
  assert.equal(registrations.length, 0);
  component.handleLockTimeFeedBack(0);
  assert.equal(component.state.forbid, true);
  assert.equal(titles.at(-1), "密码已禁用");
});

test("本地密码覆写只接受已配置密码并跳过核心鉴权及旧锁定反馈", () => {
  const { component, config, submissions, messages, registrations } = build(false);
  config.passwordOverrideEnabled = true;
  config.passwordOverrideHash = require("crypto").createHash("sha256").update("123456").digest("hex");
  component.componentDidMountFunc();
  component.handleLockTimeFeedBack(600);
  assert.equal(component.state.forbid, false);
  assert.equal(registrations.length, 0);
  component.state.inputPassword = [6, 5, 4, 3, 2, 1];
  component.checkPasswordCorrect();
  assert.equal(component.state.passwordError, true);
  assert.equal(messages.length, 0);
  component.state.inputPassword = [1, 2, 3, 4, 5, 6];
  component.checkPasswordCorrect();
  assert.deepEqual(messages, [["stopScreenLock", false]]);
  assert.equal(submissions.length, 0);
  config.passwordOverrideHash = "";
  component.checkPasswordCorrect();
  assert.equal(messages.length, 1);
  config.disablePasswordUnlock = true;
  component.checkPasswordCorrect();
  assert.equal(messages.length, 1);
});

test("自定义锁屏密码框校验六位数字并保存摘要", () => {
  const { authSettings } = require("../src/aura/ui/pages/configSubPages/disableLimitations/settings/auth");
  const items = authSettings.flatMap((category) => category.child);
  const field = items.find((item) => item.id === "passwordOverridePassword");
  const previous = global.__HUGO_AURA_CONFIG__;
  global.__HUGO_AURA_CONFIG__ = structuredClone(require("../src/aura/init/shared/default.json"));
  try {
    assert.equal(field.callbackFn("123").valid, false);
    assert.equal(field.callbackFn("abcdef").valid, false);
    assert.equal(field.callbackFn("012345").valid, true);
    const config = global.__HUGO_AURA_CONFIG__.rewrite["vendor/screenLock"];
    const hash = require("crypto").createHash("sha256").update("012345").digest("hex");
    assert.equal(config.passwordOverrideHash, hash);
    field.callbackFn("");
    assert.equal(config.passwordOverrideHash, hash);
    assert.equal(field.valueGetter(), "");
  } finally {
    global.__HUGO_AURA_CONFIG__ = previous;
  }
});

test("密码开关双向互斥且受屏幕锁覆写总开关控制", () => {
  const { authSettings } = require("../src/aura/ui/pages/configSubPages/disableLimitations/settings/auth");
  const items = authSettings.flatMap((category) => category.child);
  const disabled = items.find((item) => item.id === "disablePasswordUnlock");
  const overridden = items.find((item) => item.id === "passwordOverrideEnabled");
  const field = items.find((item) => item.id === "passwordOverridePassword");
  const previous = global.__HUGO_AURA_CONFIG__;
  global.__HUGO_AURA_CONFIG__ = structuredClone(require("../src/aura/init/shared/default.json"));
  try {
    overridden.callbackFn(true);
    assert.equal(overridden.valueGetter(), true);
    assert.equal(disabled.valueGetter(), false);
    disabled.callbackFn(true);
    assert.equal(disabled.valueGetter(), true);
    assert.equal(overridden.valueGetter(), false);
    assert.equal(field.auraIf(), false);
    overridden.callbackFn(true);
    assert.equal(disabled.valueGetter(), false);
    assert.equal(field.auraIf(), true);
    global.__HUGO_AURA_CONFIG__.rewrite["vendor/screenLock"].enabled = false;
    for (const setting of [disabled, overridden, field]) assert.equal(setting.auraIf(), false);
    const { component, config, submissions } = build(true);
    config.enabled = false;
    config.passwordOverrideEnabled = true;
    component.checkPasswordCorrect();
    assert.deepEqual(submissions, ["123456"]);
  } finally {
    global.__HUGO_AURA_CONFIG__ = previous;
  }
});

test("关闭开关或其他认证页面保留密码提交和锁定反馈", () => {
  for (const [enabled, type] of [[false, "SCREEN_LOCK"], [true, "OTHER_AUTH"]]) {
    const { component, submissions, registrations } = build(enabled, type);
    assert.equal(component.state.forbid, false);
    component.componentDidMountFunc();
    assert.equal(registrations.length, 3);
    component.checkPasswordCorrect();
    assert.equal(submissions[0], "123456");
  }
});
