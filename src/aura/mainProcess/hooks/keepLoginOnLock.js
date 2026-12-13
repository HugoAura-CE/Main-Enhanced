// @ts-check

const { withRetry, resolveModule, resolveByScan } = require("./retryHook");

const isAccountController = (value) =>
  value && ["handleLogin", "handleLogout", "handlePostLoginMessage", "onMessage"]
    .every((name) => typeof value[name] === "function");

// 沿用旧配置键, 使已经开启锁屏保留登录的配置直接获得完整保护。
const hookFunc = (central) => {
  const isEnabled = () => {
    try {
      return global.__HUGO_AURA_CONFIG_MGR__.loadConfig()
        ?.auraSettings?.keepLoginOnLock === true;
    } catch (err) {
      return false;
    }
  };

  withRetry(() => {
    let account = resolveModule(central, 60);
    if (!isAccountController(account)) {
      account = resolveByScan(central, ["/message/user/login/info"], isAccountController)?.mod;
    }
    if (!account) return false;
    if (account.__auraKeepLoginOnLock) return true;

    // 页面退出走 pcUserLogout, 锁屏和计时器则直接调用 handleLogout。
    const context = resolveModule(central, 278);
    if (typeof context?.resolve !== "function") return false;
    const manualId = context.resolve("./pcUserLogout.js");
    const manualLogout = resolveModule(central, manualId);
    const cached = central.c && central.c[manualId];
    if (typeof manualLogout !== "function" || cached?.exports !== manualLogout ||
        !String(manualLogout).includes(".handleLogout()")) return false;

    const originalLogout = account.handleLogout;
    const originalOnMessage = account.onMessage;
    const originalPost = account.handlePostLoginMessage;
    let manualDepth = 0;

    cached.exports = function (...args) {
      manualDepth++;
      try {
        return manualLogout.apply(this, args);
      } finally {
        manualDepth--;
      }
    };
    account.handleLogout = function (...args) {
      if (isEnabled() && manualDepth === 0) return;
      return originalLogout.apply(this, args);
    };
    account.handlePostLoginMessage = function (operation, ...args) {
      if (operation === "logout" && isEnabled() && manualDepth === 0) return;
      return originalPost.call(this, operation, ...args);
    };
    account.onMessage = function (message, ...args) {
      if (message?.url === "/message/user/login/info" &&
          message.data?.operation === "logout" && isEnabled() && manualDepth === 0) return;
      return originalOnMessage.call(this, message, ...args);
    };
    account.__auraKeepLoginOnLock = true;
    return true;
  }, { label: "KeepLoginOnLock" })();
};

module.exports = { hookFunc };
