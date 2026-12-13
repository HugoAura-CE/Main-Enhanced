const test = require("node:test");
const assert = require("node:assert/strict");
const { hookFunc } = require("../src/aura/mainProcess/hooks/keepLoginOnLock");

const exerciseController = (factory) => {
  let config = { auraSettings: { keepLoginOnLock: true } };
  const sent = [], shared = [], timers = new Map();
  const modules = {
    2: { share: (key, value) => shared.push([key, value]) },
    7: { error() {} },
    351: (message) => sent.push(message),
    3: { checkWindowExist: () => false },
    28: { delete: (key) => timers.delete(key), add: (key, cron, count, fn) => timers.set(key, fn) },
  };
  const central = (id) => {
    if (modules[id]) return modules[id];
    if (!central.c[id]) {
      const module = { exports: {} };
      central.c[id] = module;
      central.m[id](module, module.exports, central);
    }
    return central.c[id].exports;
  };
  central.c = {};
  central.m = {
    60: factory,
    278: (module) => {
      module.exports = Object.assign(() => {}, { resolve: () => 352 });
    },
    352: (module, exports, require) => {
      const account = require(60);
      module.exports = () => { account.handleLogout(); };
    },
  };
  const previous = global.__HUGO_AURA_CONFIG_MGR__;
  global.__HUGO_AURA_CONFIG_MGR__ = { loadConfig: () => config };
  try {
    hookFunc(central);
    const account = central(60);
    const user = { userId: "test-user", token: "test-token" };
    account.handleLogin(user);
    assert.equal(sent.at(-1).operation, "login");
    // 真实自动退出回调和锁屏调用相同方法。
    timers.get("user-login")(0);
    account.handleLogout();
    account.handlePostLoginMessage("logout");
    account.onMessage({ url: "/message/user/login/info", data: { operation: "logout" } });
    assert.equal(account.message, user);
    assert.equal(sent.length, 1);
    assert.equal(shared.at(-1)[1], user);
    // 后台登录同步继续接受。
    const nextUser = { operation: "login", userId: "next-user", token: "next-token" };
    account.onMessage({ url: "/message/user/login/info", data: nextUser });
    assert.equal(account.message, nextUser);
    const wrapped = central(352);
    hookFunc(central);
    assert.equal(central(352), wrapped);
    // 页面手动退出必须清除账号、计时器并发送注销。
    central(352)();
    assert.equal(account.message, null);
    assert.equal(sent.at(-1).operation, "logout");
    assert.equal(timers.size, 0);
    assert.equal(shared.at(-1)[1], null);
    account.handleLogin(user);
    account.handleLogout();
    assert.equal(account.message, user);
    // 关闭开关后原生自动退出和消息退出恢复。
    config.auraSettings.keepLoginOnLock = false;
    account.handleLogout();
    assert.equal(account.message, null);
    account.handleLogin(user);
    account.onMessage({ url: "/message/user/login/info", data: { operation: "logout" } });
    assert.equal(account.message, null);
    // 老配置缺字段和读取失败按关闭处理。
    config = {};
    account.handleLogin(user);
    account.handleLogout();
    assert.equal(account.message, null);
    account.handleLogin(user);
    global.__HUGO_AURA_CONFIG_MGR__.loadConfig = () => { throw Error("read failed"); };
    account.handleLogout();
    assert.equal(account.message, null);
  } finally {
    global.__HUGO_AURA_CONFIG_MGR__ = previous;
  }
};

test("原版账号控制器仅允许页面手动退出", () => {
  // 依据命令提取的原版模块 60 展开排版, 保留账号与计时器行为。
  const factory = function (module, exports, require) {
    const bus = require(2), logger = require(7), post = require(351);
    const windows = require(3), timer = require(28);
    module.exports = new class {
      constructor() {
        this.message = {};
        this.handleLogin = this.handleLogin.bind(this);
        this.handleLogout = this.handleLogout.bind(this);
      }
      onMessage(message) {
        if (message.url !== "/message/user/login/info") return;
        if (message.data.operation === "login") {
          this.message = message.data;
          if (windows.checkWindowExist("login")) windows.close("login");
        }
        if (message.data.operation === "logout") {
          this.message = null;
          timer.delete("user-login");
        }
        bus.share("userInfo", this.message);
      }
      handlePostLoginMessage(operation) {
        if (this.message) {
          post({
            operation, userId: this.message.userId, token: this.message.token,
            nickName: this.message.nickName, userName: this.message.userName,
            photoUrl: this.message.photoUrl || "", extend: "",
          });
        } else {
          logger.error("发送数据失败，不存在用户信息");
        }
      }
      handleLogin(user) {
        this.message = user;
        timer.delete("user-login");
        timer.add("user-login", "* * * * * *", 3000, (remaining) => {
          if (remaining === 0) this.handleLogout();
        });
        this.handlePostLoginMessage("login");
        bus.share("userInfo", this.message);
      }
      handleLogout() {
        timer.delete("user-login");
        this.handlePostLoginMessage("logout");
        this.message = null;
        bus.share("userInfo", this.message);
      }
    }();
  };
  exerciseController(factory);
});

test("设置开关默认关闭并可读写", () => {
  const config = require("../src/aura/init/shared/default.json");
  const { uxAndAppearanceSettings } = require("../src/aura/ui/pages/configSubPages/disableLimitations/settings/uxAppearance");
  const setting = uxAndAppearanceSettings.flatMap((category) => category.child)
    .find((item) => item.id === "keepLoginOnLock");
  const previous = global.__HUGO_AURA_CONFIG__;
  global.__HUGO_AURA_CONFIG__ = structuredClone(config);
  try {
    assert.equal(setting.valueGetter(), false);
    setting.callbackFn(true);
    assert.equal(setting.valueGetter(), true);
    setting.callbackFn("false");
    assert.equal(setting.valueGetter(), true);
  } finally {
    global.__HUGO_AURA_CONFIG__ = previous;
  }
});
