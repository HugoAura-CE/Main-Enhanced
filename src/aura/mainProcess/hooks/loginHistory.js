const { withRetry, resolveModule, resolveByScan } = require("./retryHook");
const { getLoginHistory } = require("../loginHistory");
const { createHash } = require("crypto");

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
    // 在本次进程内保留操作摘要，迟到或重复回执仍属于原操作。
    const localOperations = new Set();
    const operationKey = (user, operation) => createHash("sha256")
      .update(JSON.stringify([operation, String(user?.userId).trim(), user?.token || ""])).digest("hex");
    const rememberOperation = (user, operation) => {
      if (user?.userId != null) localOperations.add(operationKey(user, operation));
    };
    const sendNativeSso = (user, operation) => {
      let send = resolveModule(central, 351);
      const isSender = (value) => typeof value === "function" &&
        String(value).includes("/forward/SeewoHugoHttp/api/v1/login/info");
      if (!isSender(send)) send = resolveByScan(central,
        ["/forward/SeewoHugoHttp/api/v1/login/info"], isSender)?.mod;
      if (!isSender(send)) throw new Error("原生单账号登录接口尚未就绪");
      rememberOperation(user, operation);
      return send({ operation, userId: user.userId, token: user.token,
        nickName: user.nickName, userName: user.userName, photoUrl: user.photoUrl || "", extend: "" });
    };
    history.restoreNativeSso = (user) => sendNativeSso(user, "login");
    history.logoutNativeSso = (user) => sendNativeSso(user, "logout");
    history.logoutCurrentAccount = () => {
      const context = resolveModule(central, 278);
      if (typeof context?.resolve !== "function") throw new Error("页面退出登录接口尚未就绪");
      const manualLogout = resolveModule(central, context.resolve("./pcUserLogout.js"));
      if (typeof manualLogout !== "function") throw new Error("页面退出登录接口尚未就绪");
      rememberOperation(account.message, "logout");
      return manualLogout();
    };
    history.onSessionReset = (users) => {
      rememberOperation(account.message, "login");
      for (const user of users) rememberOperation(user, "login");
    };
    if (history.isAutoLoginEnabled?.() === false) rememberOperation(account.message, "login");
    history.start(account.message);
    const eventBus = typeof global === "undefined" ? null : global.__HUGO_AURA_EVENT_BUS__;
    eventBus?.on("$aura.config.refreshConfig", () => {
      history.refreshConfig();
    });
    const originalLogin = account.handleLogin;
    const originalLogout = account.handleLogout;
    const originalMessage = account.onMessage;
    history.restoreAccountDisplay = (user) => {
      if (["userId", "token", "nickName", "userName", "photoUrl"].every((key) =>
        String(account.message?.[key] || "") === String(user[key] || ""))) return;
      return originalMessage.call(account, { url: "/message/user/login/info", data: { ...user, operation: "login" } });
    };
    const deactivateLoggedOutAccount = (userId, current) => {
      if (!userId || current || !history.isEnabled()) return;
      if (history.removingAccounts?.has(String(userId))) return;
      // 被登录保护拦截时仍保留 message，实际退出只停用账号并清理 SSO。
      void history.remove(String(userId)).catch(() => {
        history.lastError = "清理已退出账号失败，请在历史账号中重试";
      });
    };
    account.handleLogin = function (...args) {
      rememberOperation(args[0], "login");
      const result = originalLogin.apply(this, args);
      history.capture(this.message);
      return result;
    };
    account.handleLogout = function (...args) {
      // 包在保留登录 hook 外面，实际退出或正在校验时都取消待完成的快捷登录。
      history.revision++;
      const userId = this.message?.userId;
      rememberOperation(this.message, "logout");
      const result = originalLogout.apply(this, args);
      deactivateLoggedOutAccount(userId, this.message);
      return result;
    };
    account.onMessage = function (message, ...args) {
      const accountMessage = message?.url === "/message/user/login/info";
      const operation = message?.data?.operation;
      if (accountMessage && localOperations.has(operationKey(message.data, operation))) return;
      if (accountMessage && operation === "login") {
        const user = message.data;
        if (typeof user.token !== "string" || !user.token.trim() ||
            !["string", "number"].includes(typeof user.userId) || !String(user.userId).trim()) return;
        // 外部认证接管页面时，清除上一次本地登录留下的自动退出计时。
        let timers = resolveModule(central, 28);
        const isTimer = (value) => typeof value?.add === "function" && typeof value?.delete === "function";
        if (!isTimer(timers)) timers = resolveByScan?.(central, ["timingList"], isTimer)?.mod;
        if (isTimer(timers)) timers.delete("user-login");
        else console.warn("[HugoAura / LoginHistory] Native login timer unavailable");
      }
      // 原生控制器会无条件处理 logout，先隔离其他身份的退出通知。
      if (accountMessage && operation === "logout" && message.data.userId != null &&
          String(message.data.userId).trim() !== String(this.message?.userId).trim()) return;
      const userId = this.message?.userId;
      const result = originalMessage.call(this, message, ...args);
      if (message?.url === "/message/user/login/info") {
        if (message.data?.operation === "login") history.capture(this.message, "cloud");
        if (message.data?.operation === "logout") {
          history.revision++;
          deactivateLoggedOutAccount(userId, this.message);
        }
      }
      return result;
    };
    account.__auraLoginHistory = true;
    return true;
  }, { label: "LoginHistory" })();
};

module.exports = { hookFunc };
