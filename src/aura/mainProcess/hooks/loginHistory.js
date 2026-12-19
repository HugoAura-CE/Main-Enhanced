const { withRetry, resolveModule, resolveByScan } = require("./retryHook");
const { getLoginHistory } = require("../loginHistory");

const isAccount = (value) => value &&
  ["handleLogin", "handleLogout", "onMessage"].every((name) => typeof value[name] === "function");

const hookFunc = (central) => {
  withRetry(() => {
    let account = resolveModule(central, 60);
    if (!isAccount(account)) account = resolveByScan(central, ["/message/user/login/info"], isAccount)?.mod;
    if (!account) return false;
    if (account.__auraLoginHistory) return true;
    const history = getLoginHistory();
    history.account = account;
    history.restoreNativeSso = (user) => {
      let send = resolveModule(central, 351);
      const isSender = (value) => typeof value === "function" &&
        String(value).includes("/forward/SeewoHugoHttp/api/v1/login/info");
      if (!isSender(send)) send = resolveByScan(central,
        ["/forward/SeewoHugoHttp/api/v1/login/info"], isSender)?.mod;
      if (!isSender(send)) throw new Error("原生单账号登录接口尚未就绪");
      send({ operation: "login", userId: user.userId, token: user.token,
        nickName: user.nickName, userName: user.userName, photoUrl: user.photoUrl || "", extend: "" });
    };
    history.start();
    const eventBus = typeof global === "undefined" ? null : global.__HUGO_AURA_EVENT_BUS__;
    eventBus?.on("$aura.config.refreshConfig", () => {
      history.ssoGeneration++;
      history.scheduleSsoSync();
    });
    const originalLogin = account.handleLogin;
    const originalLogout = account.handleLogout;
    const originalMessage = account.onMessage;
    const removeLoggedOutAccount = (userId, current) => {
      if (!userId || current || !history.sso || !history.isEnabled()) return;
      // 保留登录钩子拦截的自动退出仍有 message。页面实际退出后清除记录，避免重新发布。
      void history.remove(String(userId)).catch(() => {
        history.lastError = "清理已退出账号失败，请在历史账号中重试";
      });
    };
    account.handleLogin = function (...args) {
      const result = originalLogin.apply(this, args);
      history.capture(this.message);
      return result;
    };
    account.handleLogout = function (...args) {
      // 包在保留登录 hook 外面，实际退出或正在校验时都取消待完成的快捷登录。
      history.revision++;
      const userId = this.message?.userId;
      const result = originalLogout.apply(this, args);
      removeLoggedOutAccount(userId, this.message);
      return result;
    };
    account.onMessage = function (message, ...args) {
      const userId = this.message?.userId;
      const result = originalMessage.call(this, message, ...args);
      if (message?.url === "/message/user/login/info") {
        if (message.data?.operation === "login") history.capture(this.message);
        if (message.data?.operation === "logout") {
          history.revision++;
          removeLoggedOutAccount(userId, this.message);
        }
      }
      return result;
    };
    account.__auraLoginHistory = true;
    if (account.message?.token) history.capture(account.message);
    return true;
  }, { label: "LoginHistory" })();
};

module.exports = { hookFunc };
