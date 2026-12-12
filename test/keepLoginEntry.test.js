const test = require("node:test");
const assert = require("node:assert/strict");
const { ruleFn } = require("../src/aura/jsRewrite/network/appearance/keepLoginEntry");

const sample = `return window.CUSTOM_CONFIG.hideLogin?null:r&&M.a.createElement("div",{className:"loginEntry__login-entry__1w8w-c6N"},userInfo?"用户":"登录")`;

const render = (source, hideLogin, hasSchool, userInfo = null) =>
  new Function("window", "r", "M", "userInfo", source)(
    { CUSTOM_CONFIG: { hideLogin } },
    hasSchool,
    { a: { createElement: (tag, props, text) => ({ tag, props, text }) } },
    userInfo
  );

test("关闭时保留原生隐藏和学校绑定条件", () => {
  const source = ruleFn(sample, { enabled: false });
  assert.equal(source, sample);
  assert.equal(render(source, true, true), null);
  assert.equal(render(source, false, false), false);
});

test("开启后所有隐藏和学校绑定组合均显示登录入口", () => {
  const source = ruleFn(sample, { enabled: true });
  for (const hideLogin of [false, true]) {
    for (const hasSchool of [false, true]) {
      assert.equal(render(source, hideLogin, hasSchool).text, "登录");
      assert.equal(render(source, hideLogin, hasSchool, {}).text, "用户");
    }
  }
});

test("兼容压缩变量变化和空白", () => {
  const source = sample
    .replace("?null:r&&", " ? null : schoolBound && ")
    .replace("M.a.createElement", "React.createElement");
  const rewritten = ruleFn(source, { enabled: true });
  assert.equal(rewritten.includes("hideLogin"), false);
  assert.equal(rewritten.includes("schoolBound"), false);
  new Function("React", "userInfo", rewritten);
});

test("不改写其他组件的显示条件", () => {
  const source = sample.replace("loginEntry__login-entry__", "other__entry__");
  assert.equal(ruleFn(source, { enabled: true }), source);
});
