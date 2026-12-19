const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { LoginHistory } = require("../src/aura/mainProcess/loginHistory");
const { runDpapi } = require("../src/aura/utils/dpapi");

const user = { userId: "123", token: "private-token", nickName: "测试账号", userName: "test" };
async function setup(t, extra = {}) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "aura-history-"));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const options = {
    file: path.join(directory, "history.bin"),
    protect: async (data) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    },
    unprotect: async (data) => {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
    },
    validate: async (saved) => ({ ...saved, token: "validated-token" }),
    ...extra,
  };
  return { options, history: new LoginHistory(options) };
}

test("历史账号和加密备份迁入配置目录，多实例并发读取保留完整数据", async (t) => {
  const { history, options } = await setup(t);
  history.capture(user);
  await history.queue;
  const encrypted = await fsp.readFile(options.file);
  await history.backups.archive(encrypted, "manual", true);
  const legacyFile = options.file;
  const file = path.join(path.dirname(legacyFile), "Documents", "HugoAura", "login-history.bin");
  const first = new LoginHistory({ ...options, file, legacyFile });
  const second = new LoginHistory({ ...options, file, legacyFile });
  const results = await Promise.all([first.read(), second.read()]);
  assert.equal(results[0][0].userId, user.userId);
  assert.equal(results[1][0].token, user.token);
  assert.deepEqual(await fsp.readFile(file), encrypted);
  assert.equal((await first.backups.list()).length, 1);
  await assert.rejects(fsp.access(legacyFile), { code: "ENOENT" });
  await assert.rejects(fsp.access(history.backups.directory), { code: "ENOENT" });
});

test("配置目录已有历史账号时保留新文件，旧文件不覆盖", async (t) => {
  const { history, options } = await setup(t);
  history.capture(user);
  await history.queue;
  const legacyFile = path.join(path.dirname(options.file), "old-history.bin");
  await fsp.writeFile(legacyFile, "old-data");
  const migrated = new LoginHistory({ ...options, legacyFile });
  assert.equal((await migrated.read())[0].userId, user.userId);
  assert.equal(await fsp.readFile(legacyFile, "utf8"), "old-data");
});

test("旧路径无账号文件时直接在配置目录创建账号文件", async (t) => {
  const { options } = await setup(t);
  const history = new LoginHistory({ ...options,
    file: path.join(path.dirname(options.file), "Documents", "HugoAura", "login-history.bin"),
    legacyFile: options.file,
  });
  assert.equal((await history.read()).length, 0);
  history.capture(user);
  await history.queue;
  assert.equal((await history.read())[0].userId, user.userId);
  await assert.rejects(fsp.access(options.file), { code: "ENOENT" });
});

test("Cookie JSON 导入往返保留头像、跳过已有账号，格式错误时整份拒绝", async (t) => {
  const { history, options } = await setup(t);
  history.capture({ ...user, photoUrl: "https://example.invalid/avatar.png" });
  await history.queue;
  const content = await history.exportCookies({ userId: user.userId });
  const imported = new LoginHistory({ ...options, file: path.join(path.dirname(options.file), "imported.bin") });
  assert.equal((await imported.importCookies({ content })).added, 1);
  assert.equal((await imported.read())[0].photoUrl, "https://example.invalid/avatar.png");
  assert.equal((await imported.read())[0].health, "unknown");
  assert.equal((await imported.importCookies({ content })).skipped, 1);
  const invalid = JSON.parse(content);
  invalid.accounts.push({ userId: "456", cookies: [] });
  await assert.rejects(history.importCookies({ content: JSON.stringify(invalid) }), /格式无效/);
  assert.equal((await history.read()).length, 1);
  await assert.rejects(history.importCookies({ content: "{}" }), /本应用导出/);
});

test("禁用账号操作等待最新 SSO 列表回读后返回", async (t) => {
  let published = [];
  const sso = { async sync(selected) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    published = selected.map((entry) => entry.userId);
    return { selected: selected.length, published: selected.length };
  } };
  const { history } = await setup(t, { sso, isSsoEnabled: () => true });
  t.after(() => history.stop());
  history.capture(user);
  history.capture({ ...user, userId: "456" });
  await history.queue;
  await history.setPrimary({ userId: user.userId });
  await history.syncSso();
  assert.ok(published.includes("456"));
  await history.activation({ userId: "456", active: false });
  assert.deepEqual(published, [user.userId]);
});

test("多账号SSO默认关闭时执行单账号清理，切换时中断待发布快照", async (t) => {
  let calls = 0;
  let cleanups = 0;
  let enabled = false;
  let entered;
  let release;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const sso = { async sync(selected, isCurrent) {
    calls++;
    entered();
    await gate;
    assert.equal(await isCurrent(), false);
    return { cancelled: true };
  }, async restoreSingle(primary, restore, isCurrent) {
    assert.equal(await isCurrent(), true);
    cleanups++;
    return { published: primary ? 1 : 0, selected: primary ? 1 : 0 };
  } };
  const { history } = await setup(t, { sso });
  t.after(() => history.stop());
  history.capture(user);
  await history.queue;
  history.scheduleSsoSync();
  clearTimeout(history.ssoTimer);
  await history.syncSso();
  assert.equal(calls, 0);
  assert.equal(cleanups, 1);
  history.isSsoEnabled = () => enabled;
  enabled = true;
  const pending = history.syncSso();
  await started;
  enabled = false;
  release();
  await pending;
  await history.syncSso();
  assert.equal(calls, 1);
  assert.equal(cleanups, 2);
  assert.equal(history.ssoStatus.ok, true);
});

test("SSO接入复用历史分组，重启恢复六账号且不切换助手实际身份", async (t) => {
  const calls = [];
  const sso = { async sync(selected, isCurrent) {
    assert.equal(await isCurrent(), true);
    calls.push(selected);
    return { published: selected.length, selected: selected.length, checkedAt: Date.now() };
  } };
  const { history, options } = await setup(t, { sso, isSsoEnabled: () => true });
  t.after(() => history.stop());
  history.account = { handleLogin() { throw new Error("SSO同步不应切换当前登录身份"); } };
  for (let index = 0; index < 8; index++) history.capture({ ...user, userId: String(index) });
  await history.setPrimary({ userId: "3" });
  await history.syncSso();
  assert.equal(calls.at(-1).length, 6);
  assert.equal(calls.at(-1)[0].userId, "3");
  const restarted = new LoginHistory(options);
  t.after(() => restarted.stop());
  await restarted.syncSso();
  assert.equal(calls.at(-1).length, 6);
  const list = await restarted.list();
  assert.equal(list.sso.ok, true);
  assert.ok(!JSON.stringify(list).includes(user.token));
  assert.ok(!JSON.stringify(list).includes("password"));
});

test("单账号模式只选择主账号，多账号模式恢复已配置分组且历史账号保留", async (t) => {
  let multi = false;
  const modes = [];
  const { history, options } = await setup(t, { isSsoEnabled: () => multi, sso: {
    async sync(selected) { modes.push(selected.map((entry) => entry.userId));
      return { published: selected.length, selected: selected.length }; },
    async restoreSingle(primary) { modes.push([primary.userId]); return { published: 1, selected: 1 }; },
  } });
  t.after(() => history.stop());
  history.capture(user);
  history.capture({ ...user, userId: "456" });
  await history.setPrimary({ userId: "456" });
  await history.syncSso();
  assert.deepEqual(modes.at(-1), ["456"]);
  assert.deepEqual((await history.list()).group.effectiveIds, ["456"]);
  multi = true;
  await history.syncSso();
  assert.deepEqual(modes.at(-1), ["456", user.userId]);
  multi = false;
  await history.syncSso();
  assert.deepEqual(modes.at(-1), ["456"]);
  assert.equal((await history.read()).length, 2);
  const restarted = new LoginHistory(options);
  t.after(() => restarted.stop());
  await restarted.syncSso();
  assert.deepEqual(modes.at(-1), ["456"]);
});

test("Cookie支持单账号和全量导出，受口令保护且文件不包含密码", async (t) => {
  const { history } = await setup(t);
  history.capture(user);
  history.capture({ ...user, userId: "456", token: "second-token" });
  await history.queue;
  await history.setSettings({ newPin: "secret-pin" });
  await assert.rejects(history.exportCookies({ pin: "wrong-pin" }), /口令/);
  const single = JSON.parse(await history.exportCookies({ pin: "secret-pin", userId: user.userId }));
  assert.equal(single.accounts.length, 1);
  assert.deepEqual(single.accounts[0].cookies[0], { name: "pt_token", value: user.token,
    domain: ".seewo.com", path: "/", httpOnly: true, secure: false, session: true });
  const all = await history.exportCookies({ pin: "secret-pin" });
  assert.equal(JSON.parse(all).accounts.length, 2);
  assert.ok(!all.includes("password"));
  await assert.rejects(history.exportCookies({ pin: "secret-pin", userId: "missing" }), /已移除/);
});

test("SSO同步期间分组变化取消旧快照，关闭增强后停止发布", async (t) => {
  let release;
  let entered;
  let enabled = true;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const snapshots = [];
  const { history } = await setup(t, { isEnabled: () => enabled, isSsoEnabled: () => true,
    sso: { async sync(selected, isCurrent) {
      snapshots.push(selected.map((entry) => entry.userId));
      if (snapshots.length === 1) { entered(); await gate; }
      if (!await isCurrent()) return { cancelled: true };
      return { published: selected.length, selected: selected.length, checkedAt: Date.now() };
    } } });
  t.after(() => history.stop());
  history.capture(user);
  history.capture({ ...user, userId: "456" });
  await history.queue;
  const pending = history.syncSso();
  await started;
  const changing = history.activation({ userId: "456", active: false });
  while ((await history.read()).find((entry) => entry.userId === "456").active !== false) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  release();
  await changing;
  await pending;
  await history.syncSso();
  assert.deepEqual(snapshots.at(-1), [user.userId]);
  const count = snapshots.length;
  enabled = false;
  await history.syncSso();
  assert.equal(snapshots.length, count);
});

test("登录钩子在实际退出后清除持久化账号，被拦截的自动退出保留记录", async () => {
  let allowLogout = false;
  const removed = [];
  const account = {
    message: null,
    handleLogin(value) { this.message = value; },
    handleLogout() { if (allowLogout) this.message = null; return "original-result"; },
    onMessage(message) { if (allowLogout && message.data?.operation === "logout") this.message = null; },
  };
  const history = { sso: {}, revision: 0, isEnabled: () => true, start() {}, capture() {},
    async remove(userId) { removed.push(userId); } };
  const context = { module: { exports: {} }, require(name) {
    if (name === "./retryHook") return { withRetry: (fn) => fn, resolveModule: () => account };
    if (name === "../loginHistory") return { getLoginHistory: () => history };
    throw new Error(`Unexpected dependency ${name}`);
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/hooks/loginHistory.js"), "utf8"), context);
  context.module.exports.hookFunc(() => account);
  account.handleLogin(user);
  assert.equal(account.handleLogout(), "original-result");
  account.onMessage({ url: "/message/user/login/info", data: { operation: "logout" } });
  assert.deepEqual(removed, []);
  allowLogout = true;
  account.handleLogout();
  assert.deepEqual(removed, [user.userId]);
  account.handleLogin({ ...user, userId: "456" });
  account.onMessage({ url: "/message/user/login/info", data: { operation: "logout" } });
  assert.deepEqual(removed, [user.userId, "456"]);
});

test("主账号恢复复用SeewoProxyHTTP原生发送模块，配置刷新立即重新调度", () => {
  const EventEmitter = require("node:events");
  const events = new EventEmitter();
  const sent = [];
  const history = { start() {}, capture() {}, ssoGeneration: 0,
    scheduleSsoSync() { this.scheduled = true; } };
  const account = { handleLogin() { assert.fail("恢复SSO不调用助手handleLogin"); },
    handleLogout() {}, onMessage() {} };
  function sender(payload) {
    sent.push({ route: "/forward/SeewoHugoHttp/api/v1/login/info", payload });
  }
  const context = { module: { exports: {} }, global: { __HUGO_AURA_EVENT_BUS__: events },
    require(name) {
      if (name === "../loginHistory") return { getLoginHistory: () => history };
      return { withRetry: (fn) => fn, resolveModule: (central, id) => id === 60 ? account : sender };
    } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/hooks/loginHistory.js"), "utf8"), context);
  context.module.exports.hookFunc(() => {});
  history.restoreNativeSso(user);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.operation, "login");
  assert.equal(sent[0].payload.userId, user.userId);
  assert.equal(account.message, undefined);
  events.emit("$aura.config.refreshConfig");
  assert.equal(history.scheduled, true);
  assert.equal(history.ssoGeneration, 1);
});

test("账号校验返回空头像时保留已保存头像", async (t) => {
  const { history } = await setup(t, { validate: async (saved) => ({ ...saved, photoUrl: "" }) });
  history.capture({ ...user, photoUrl: "https://example.invalid/avatar.png" });
  await history.queue;
  await history.check({ userId: user.userId });
  assert.equal((await history.list()).accounts[0].photoUrl, "https://example.invalid/avatar.png");
});

test("历史账号加密落盘、重启可读、更新去重且列表不包含令牌", async (t) => {
  const { history, options } = await setup(t);
  history.capture({ ...user, password: "never-save-password" });
  history.capture({ ...user, nickName: "新昵称", token: "new-private-token" });
  const restarted = new LoginHistory(options);
  await history.queue;
  const list = await restarted.list();
  assert.equal(list.accounts.length, 1);
  assert.equal(list.accounts[0].nickName, "新昵称");
  assert.ok(!JSON.stringify(list).includes("token"));
  const encrypted = await fsp.readFile(options.file);
  assert.ok(!encrypted.includes(Buffer.from("private-token")));
  assert.ok(!(await options.unprotect(encrypted)).includes(Buffer.from("never-save-password")));
  const loggedIn = [];
  restarted.account = { handleLogin: (value) => loggedIn.push(value) };
  await restarted.login(user.userId);
  assert.equal(loggedIn[0].token, "validated-token");
  assert.equal((await restarted.read())[0].token, "validated-token");
  await restarted.remove(user.userId);
  assert.deepEqual((await new LoginHistory(options).list()).accounts, []);
});

test("主账号展示设置持久化置顶，六个名额始终包含主账号且不会触发登录", async (t) => {
  const { history, options } = await setup(t);
  for (let index = 0; index < 9; index++) history.capture({ ...user, userId: String(index) });
  await history.queue;
  const loggedIn = [];
  history.account = { handleLogin: (value) => loggedIn.push(value.userId) };
  await history.setPrimary({ userId: "4" });
  assert.deepEqual(loggedIn, []);
  const restarted = new LoginHistory(options);
  let list = await restarted.list();
  assert.equal(list.settings.primaryUserId, "4");
  assert.equal(list.accounts[0].userId, "4");
  assert.equal(list.group.activeIds.length, 6);
  assert.equal(list.group.activeIds[0], "4");
  await restarted.setSettings({ rotationEnabled: true });
  await restarted.nextGroup();
  list = await restarted.list();
  assert.equal(list.group.activeIds[0], "4");
  assert.ok(list.group.activeIds.length <= 6);
  await assert.rejects(restarted.activation({ userId: "4", active: false }), /主账号/);
  await restarted.setSettings({ rotationEnabled: false });
  await restarted.activation({ userId: "0", active: true });
  list = await restarted.list();
  assert.ok(list.group.activeIds.includes("0"));
  assert.equal(list.group.activeIds[0], "4");
  await restarted.reorder({ userIds: list.accounts.map((entry) => entry.userId).reverse() });
  assert.equal((await restarted.list()).accounts[0].userId, "4");
  await restarted.remove("4");
  assert.equal((await restarted.list()).settings.primaryUserId, "");
});

test("快捷登录与主账号展示设置独立，移除账号不能再设为主账号", async (t) => {
  let fail = false;
  const { history } = await setup(t, { validate: async (saved) => {
    if (fail) throw new Error("凭据失效");
    return saved;
  } });
  history.capture(user);
  history.capture({ ...user, userId: "456" });
  history.account = { handleLogin() {} };
  await history.setPrimary({ userId: user.userId });
  await history.login("456");
  assert.equal((await history.list()).settings.primaryUserId, user.userId);
  fail = true;
  await assert.rejects(history.login("456"), /凭据失效/);
  assert.equal((await history.list()).settings.primaryUserId, user.userId);
  await history.remove("456");
  await assert.rejects(history.setPrimary({ userId: "456" }), /已移除/);
});

test("校验失败保留历史记录且不会调用原版登录", async (t) => {
  const { history } = await setup(t, { validate: async () => { throw new Error("凭据失效"); } });
  history.capture(user);
  history.account = { handleLogin: () => assert.fail("失效令牌不得登录") };
  await assert.rejects(history.login(user.userId), /凭据失效/);
  assert.equal((await history.list()).accounts.length, 1);
  assert.equal(history.pendingLogin, false);
});

test("历史列表返回真实头像，缺少头像的同步保留已保存头像且不泄露凭据", async (t) => {
  const { history, options } = await setup(t);
  const photoUrl = "https://example.com/teacher.png";
  history.capture({ ...user, photoUrl });
  history.capture(user);
  await history.queue;
  const account = (await new LoginHistory(options).list()).accounts[0];
  assert.equal(account.photoUrl, photoUrl);
  assert.equal(account.token, undefined);
  assert.equal(account.password, undefined);
});

test("校验中移除账号或手动退出，会取消正在进行的快捷登录", async (t) => {
  for (const action of ["remove", "logout"]) {
    let finish;
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    const { history } = await setup(t, { validate: () => { started(); return new Promise((resolve) => { finish = resolve; }); } });
    history.capture(user);
    history.account = { handleLogin: () => assert.fail("状态已改变，不得恢复登录") };
    const pending = history.login(user.userId);
    await ready;
    await assert.rejects(history.login(user.userId), /正在登录/);
    if (action === "remove") await history.remove(user.userId);
    else history.revision++;
    finish(user);
    await assert.rejects(pending, /状态已改变/);
    if (action === "remove") assert.equal((await history.list()).accounts.length, 0);
  }
});

test("损坏文件与加密失败不会覆盖历史账号或写出明文", async (t) => {
  const { history, options } = await setup(t);
  await fsp.writeFile(options.file, "damaged-original");
  history.capture(user);
  await history.queue;
  assert.equal(await fsp.readFile(options.file, "utf8"), "damaged-original");
  await assert.rejects(history.list(), /无法解密/);
  await fsp.unlink(options.file);
  history.protect = async () => { throw new Error("encryption unavailable"); };
  history.capture(user);
  await history.queue;
  assert.ok(!fs.existsSync(options.file));
  assert.match((await history.list()).warning, /保存历史账号失败/);
});

test("真实 Windows DPAPI 历史文件可由新实例解密", { skip: process.platform !== "win32" }, async (t) => {
  const { history, options } = await setup(t, {
    protect: (data) => runDpapi(data, true),
    unprotect: (data) => runDpapi(data, false),
  });
  history.capture(user);
  await history.queue;
  const encrypted = await fsp.readFile(options.file);
  assert.ok(!encrypted.includes(Buffer.from(user.token)));
  assert.equal((await new LoginHistory(options).read())[0].token, user.token);
});

test("增强关闭后停止采集和刷新，并取消正在校验的快捷登录", async (t) => {
  let enabled = true;
  let release;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const validation = new Promise((resolve) => { release = resolve; });
  const { history, options } = await setup(t, { isEnabled: () => enabled,
    validate: async () => { started(); return validation; } });
  const logins = [];
  history.account = { handleLogin: (value) => logins.push(value) };
  history.capture(user);
  await history.queue;
  const before = await fsp.readFile(options.file);
  const pending = history.login(user.userId);
  await ready;
  enabled = false;
  release(user);
  await assert.rejects(pending, /账号状态已改变/);
  assert.equal(logins.length, 0);
  const afterCanceled = await fsp.readFile(options.file);
  assert.ok(before.length > 0);
  history.capture({ ...user, nickName: "关闭后不应记录" });
  await history.queue;
  assert.deepEqual(await fsp.readFile(options.file), afterCanceled);
  history.start();
  assert.equal(history.timer, null);
  await assert.rejects(history.check({ refresh: true }), /增强已关闭/);
  await assert.rejects(history.login(user.userId), /增强已关闭/);
  await history.finalRefresh();
  assert.equal((await history.read())[0].nickName, user.nickName);
});

test("普通登录和扫码同步都保存账号，重复安装保持幂等", () => {
  const captured = [];
  let starts = 0;
  const history = { capture: (value) => captured.push(value), revision: 0, start: () => { starts++; } };
  const account = {
    message: null,
    handleLogin(value) { this.message = value; },
    handleLogout() { this.message = null; },
    onMessage(value) { this.message = value.data.operation === "login" ? value.data : null; },
  };
  const context = {
    module: { exports: {} },
    require(name) {
      if (name === "../loginHistory") return { getLoginHistory: () => history };
      return {
        withRetry: (fn) => fn,
        resolveModule: () => account,
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/hooks/loginHistory.js"), "utf8"), context);
  context.module.exports.hookFunc(() => {});
  const installed = account.handleLogin;
  context.module.exports.hookFunc(() => {});
  assert.equal(account.handleLogin, installed);
  account.handleLogin(user);
  account.onMessage({ url: "/message/user/login/info", data: { ...user, operation: "login" } });
  assert.equal(captured.length, 2);
  assert.equal(starts, 1);
  assert.equal(history.account, account);
  account.handleLogout();
  assert.equal(history.revision, 1);
  assert.equal(account.message, null);
});

test("历史账号 IPC 拒绝其他窗口和子 frame", async () => {
  const { applyLoginHistoryIpcHandler } = require("../src/aura/init/main/ipcModules/loginHistoryIpcHandler");
  const handlers = new Map();
  applyLoginHistoryIpcHandler({ handle: (name, fn) => handlers.set(name, fn) });
  const saved = global.__HUGO_AURA__;
  const sender = { mainFrame: {} };
  global.__HUGO_AURA__ = { hookedWindows: new Map([["login", { webContents: sender }]]) };
  try {
    const list = handlers.get("$aura.loginHistory.list");
    assert.equal((await list({ sender: {} })).success, false);
    assert.equal((await list({ sender, senderFrame: {} })).success, false);
    const login = handlers.get("$aura.loginHistory.login");
    assert.equal((await login({ sender, senderFrame: sender.mainFrame }, {})).success, false);
  } finally { global.__HUGO_AURA__ = saved; }
});

test("多个进程实例并发保存不会丢账号，校验中被另一实例移除不会复活", async (t) => {
  let finish;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { history, options } = await setup(t, {
    validate: () => { started(); return new Promise((resolve) => { finish = resolve; }); },
  });
  const other = new LoginHistory(options);
  history.capture(user);
  other.capture({ ...user, userId: "456" });
  await Promise.all([history.queue, other.queue]);
  assert.equal((await history.list()).accounts.length, 2);
  history.account = { handleLogin: () => assert.fail("不得恢复已移除的历史账号") };
  const pending = history.login(user.userId);
  await ready;
  await other.remove(user.userId);
  finish({ ...user, token: "new-token" });
  await assert.rejects(pending, /历史账号已改变/);
  assert.equal((await history.list()).accounts.length, 1);
});

test("参考项目的校验协议只发送固定 HTTPS 请求，失效或错号不会通过", async () => {
  const EventEmitter = require("node:events");
  let responseBody;
  const context = {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name !== "https") return require(name.startsWith(".")
        ? path.resolve(__dirname, "../src/aura/mainProcess", name) : name);
      return {
        request(url, options, callback) {
          assert.equal(url, "https://id.seewo.com/auth/checkToken");
          assert.equal(options.method, "POST");
          assert.equal(options.headers.Cookie, "x-auth-app=EasiNote5; x-auth-brand=");
          const request = new EventEmitter();
          request.end = (body) => {
            assert.deepEqual(JSON.parse(body), { token: user.token });
            queueMicrotask(() => {
              const response = new EventEmitter();
              response.statusCode = 200;
              callback(response);
              response.emit("data", Buffer.from(JSON.stringify(responseBody)));
              response.emit("end");
              request.emit("close");
            });
          };
          return request;
        },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistory.js"), "utf8"), context);
  const validate = context.module.exports.validateToken;
  responseBody = { data: { statusCode: 200, UserInfo: { resourceid: "123", tokenId: "new-token", cnName: "昵称" } } };
  assert.equal((await validate(user)).token, "new-token");
  responseBody.data.UserInfo.resourceid = "wrong-user";
  await assert.rejects(validate(user), /不匹配/);
  responseBody = { statusCode: 401 };
  await assert.rejects(validate(user), /已失效/);
});

test("旧版 DOM 登录页在右侧挂载，页签可切换，单击登录并可移除账号", async () => {
  class Element {
    constructor(tag) {
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.value = "";
      this.classList = { toggle() {} };
    }
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text || ""; }
    setAttribute(key, value) { this.attributes[key] = value; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    click() { if (this.onclick) this.onclick(); }
    querySelectorAll(tag) {
      const tags = tag.split(",").map((value) => value.trim());
      return this.children.flatMap((child) => [ ...(tags.includes(child.tag) ? [child] : []), ...child.querySelectorAll(tag) ]);
    }
  }
  const body = new Element("body");
  const background = new Element("div");
  const content = new Element("div");
  body.append(background, content);
  const calls = [];
  let accounts = [user];
  let loginSuccess = false;
  let closed = false;
  let pendingNavigation = false;
  const listeners = new Map();
  const ipc = {
    on(channel, listener) { listeners.set(channel, listener); },
    removeListener(channel) { listeners.delete(channel); },
    async invoke(channel, id) {
      if (channel.endsWith("takeNavigation")) {
        const pending = pendingNavigation;
        pendingNavigation = false;
        return { success: true, data: pending };
      }
      calls.push([channel, id]);
      if (channel.endsWith("list")) return { success: true, data: { accounts } };
      if (channel.endsWith("login")) return { success: loginSuccess, error: "凭据已失效" };
      if (channel.endsWith("importCookies")) return { success: true, data: { added: 0, skipped: 1 } };
      accounts = [];
      return { success: true };
    },
    send(channel, data) {
      assert.equal(channel, "windowMessage");
      assert.equal(data.eventName, "windowControl");
      assert.equal(data.data.typeName, "close");
      closed = true;
    },
  };
  const context = {
    document: {
      body,
      getElementById: () => null,
      querySelector: () => content,
      createElement: (tag) => new Element(tag),
    },
    require: () => ({ ipcRenderer: ipc }),
    window: { windowName: "login", addEventListener() {}, __HUGO_AURA_CONFIG__: {
      networkRewrite: { "appearance/keepLoginEntry": { enabled: true } }, auraSettings: { loginEnhancement: true },
    } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/ui/js/pageGlobal/loginHistory.js"), "utf8"), context);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  assert.equal(background.children.length, 0);
  assert.equal(body.children.length, 2);
  const tabs = content.children.find((element) => element.id === "aura-login-tabs");
  const panel = content.children.find((element) => element.id === "aura-login-history");
  assert.equal(panel.hidden, true);
  assert.equal(calls.length, 0);
  pendingNavigation = true;
  await listeners.get("$aura.loginHistory.openPage")();
  await settle();
  assert.equal(panel.hidden, false);
  assert.equal(pendingNavigation, false);
  assert.ok(calls.every(([channel]) => channel.endsWith("list")));
  tabs.children[0].onclick();
  tabs.children[1].onclick();
  assert.equal(panel.hidden, false);
  assert.ok(body.querySelectorAll("button").find((element) => element.textContent === "功能与设置"));
  await settle();
  const importEntry = body.querySelectorAll("button").find((element) => element.textContent === "导入数据");
  assert.ok(importEntry);
  importEntry.onclick();
  await settle();
  assert.equal(calls.filter(([channel]) => channel.endsWith("importCookies")).length, 1);
  assert.equal(panel.children[0].dataset.pageKey, "accounts");
  const button = body.querySelectorAll("button").find((element) => element.textContent === "快捷登录");
  assert.ok(button);
  button.onclick();
  button.onclick();
  await settle();
  assert.equal(calls.filter(([channel]) => channel.endsWith("login")).length, 1);
  assert.equal(panel.children.find((element) => element.attributes.role === "status").textContent, "凭据已失效");
  assert.equal(button.disabled, false);
  assert.equal(closed, false);
  loginSuccess = true;
  button.onclick();
  await settle();
  assert.equal(closed, true);
  assert.ok(!body.querySelectorAll("button").some((element) => element.textContent === "账号详情"));
  assert.ok(!body.querySelectorAll("button").some((element) => ["上移", "下移"].includes(element.attributes["aria-label"])));
  assert.ok(body.querySelectorAll("button").some((element) => element.attributes["aria-label"] === "不加入分组"));
  body.querySelectorAll("button").find((element) => element.title === "退出登录").onclick();
  await settle();
  assert.ok(!body.querySelectorAll("button").some((element) => element.textContent === "快捷登录"));
  tabs.children[0].onclick();
  assert.equal(panel.hidden, true);
});

test("正常退出等待未完成的历史账号保存", async (t) => {
  const EventEmitter = require("node:events");
  const { options } = await setup(t);
  let release;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const app = new EventEmitter();
  app.getPath = () => path.dirname(options.file);
  let quitCount = 0;
  app.quit = () => { quitCount++; };
  const context = {
    module: { exports: {} }, Buffer, console, setTimeout, clearTimeout, setInterval, clearInterval,
    global: { __HUGO_AURA_CONFIG__: { networkRewrite: { "appearance/keepLoginEntry": { enabled: true } }, auraSettings: { loginEnhancement: true } } },
    require(name) {
      if (name === "electron") return { app };
      if (name === "../utils/dpapi") return {
        runDpapi: async (data, protect) => {
          if (protect) { started(); await gate; return options.protect(data); }
          return options.unprotect(data);
        },
      };
      return require(name.startsWith(".") ? path.resolve(__dirname, "../src/aura/mainProcess", name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistory.js"), "utf8"), context);
  const history = context.module.exports.getLoginHistory();
  history.capture(user);
  await ready;
  let prevented = false;
  app.emit("will-quit", { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(quitCount, 0);
  release();
  await context.module.exports.flushLoginHistory();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(quitCount, 1);
  assert.equal((await history.read())[0].userId, user.userId);
});

test("旧历史文件可升级，备注标签与排序在重新登录和检查后保留", async (t) => {
  const { history, options } = await setup(t);
  await fsp.writeFile(options.file, await options.protect(Buffer.from(JSON.stringify({
    version: 1, accounts: [user, { ...user, userId: "456" }],
  }))));
  await history.edit({ userId: user.userId, remark: "数学老师", tags: "数学，常用,数学; 班级" });
  await history.move({ userId: user.userId, direction: 1 });
  history.capture({ ...user, nickName: "新昵称" });
  await history.queue;
  await history.check({ userId: user.userId });
  const restarted = new LoginHistory(options);
  const list = await restarted.list();
  assert.deepEqual(list.accounts.map((entry) => entry.userId), ["456", "123"]);
  assert.equal(list.accounts[1].remark, "数学老师");
  assert.deepEqual(list.accounts[1].tags, ["数学", "常用", "班级"]);
  assert.equal(list.accounts[1].nickName, "新昵称");
  assert.equal(list.accounts[1].health, "ok");
  assert.throws(() => history.move({ userId: "123", direction: 0 }), /参数无效/);
  assert.throws(() => history.edit({ userId: "123", remark: "a".repeat(81), tags: "" }), /最多/);
});

test("账号检查区分凭据失效和连接异常，日志保留且不含令牌", async (t) => {
  const { history } = await setup(t, { validate: async (saved) => {
    if (saved.userId === "123") throw new Error("凭据已失效");
    throw new Error("无法连接账号服务");
  } });
  history.capture(user);
  history.capture({ ...user, userId: "456" });
  const result = await history.check();
  assert.equal(result.failed, 2);
  const list = await history.list();
  assert.equal(list.accounts.find((entry) => entry.userId === "123").health, "expired");
  assert.equal(list.accounts.find((entry) => entry.userId === "456").health, "error");
  assert.equal(list.records.filter((entry) => entry.source === "check" && !entry.success).length, 2);
  assert.ok(!JSON.stringify(list).includes(user.token));
  await history.clearRecords();
  assert.deepEqual((await history.list()).records, []);
  assert.equal((await history.list()).accounts.length, 2);
});

test("手动刷新持久化服务端换发令牌并保留当前登录状态", async (t) => {
  let exchanges = 0;
  const { history, options } = await setup(t, {
    exchange: async (saved) => { exchanges++; return { ...saved, token: "exchanged-token" }; },
    validate: async (saved) => {
      assert.equal(saved.token, "exchanged-token");
      return { ...saved, token: "checked-new-token" };
    },
  });
  history.account = { handleLogin: () => assert.fail("刷新操作不应切换账号") };
  history.capture(user);
  const result = await history.check({ refresh: true });
  assert.equal(result.success, 1);
  assert.equal(exchanges, 1);
  const saved = (await new LoginHistory(options).read())[0];
  assert.equal(saved.token, "checked-new-token");
  assert.ok(saved.refreshedAt > 0);
});

test("换发成功后校验网络中断，重启仍保留服务端新凭据用于重试", async (t) => {
  const { history, options } = await setup(t, {
    exchange: async (saved) => ({ ...saved, token: "rotated-token" }),
    validate: async () => { throw new Error("连接中断"); },
  });
  history.capture(user);
  assert.equal((await history.check({ refresh: true })).failed, 1);
  const restarted = new LoginHistory({ ...options, validate: async (saved) => {
    assert.equal(saved.token, "rotated-token");
    return saved;
  } });
  assert.equal((await restarted.list()).accounts[0].health, "error");
  let logins = 0;
  restarted.account = { handleLogin: () => { logins++; } };
  await restarted.login(user.userId);
  assert.equal(logins, 1);
});

test("凭据换发使用参考项目固定 HTTPS 接口，拒绝无令牌和错误响应", async () => {
  const EventEmitter = require("node:events");
  let body = { data: { token: "rotated-token" } };
  let statusCode = 200;
  const context = {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name !== "https") return require(name.startsWith(".")
        ? path.resolve(__dirname, "../src/aura/mainProcess", name) : name);
      return { request(url, options, callback) {
        assert.equal(url, "https://account.seewo.com/seewo-account/api/v1/auth/token%2Fwith%3Fchars/exchange");
        assert.equal(options.method, "GET");
        assert.equal(options.headers["x-auth-app"], "EasiNote5");
        const request = new EventEmitter();
        request.end = () => queueMicrotask(() => {
          const response = new EventEmitter();
          response.statusCode = statusCode;
          callback(response);
          response.emit("data", Buffer.from(JSON.stringify(body)));
          response.emit("end");
          request.emit("close");
        });
        return request;
      } };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistory.js"), "utf8"), context);
  const exchange = context.module.exports.exchangeToken;
  const saved = { ...user, token: "token/with?chars" };
  assert.equal((await exchange(saved)).token, "rotated-token");
  body = { data: {} };
  await assert.rejects(exchange(saved), /失效/);
  statusCode = 503;
  await assert.rejects(exchange(saved), /服务异常/);
  statusCode = 401;
  await assert.rejects(exchange(saved), /失效/);
});

test("刷新期间账号被删除或重新登录，旧结果不会覆盖更新", async (t) => {
  for (const action of ["remove", "capture"]) {
    let finish;
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    const { history } = await setup(t, { exchange: async (saved) => {
      started();
      await new Promise((resolve) => { finish = resolve; });
      return saved;
    } });
    history.capture(user);
    const pending = history.check({ refresh: true });
    await ready;
    if (action === "remove") await history.remove(user.userId);
    else { history.capture({ ...user, token: "latest-login-token" }); await history.queue; }
    finish();
    assert.equal((await pending).skipped, 1);
    const entries = await history.read();
    if (action === "remove") assert.equal(entries.length, 0);
    else assert.equal(entries[0].token, "latest-login-token");
  }
});

test("切换口令持久化，错误口令不登录，连续错误会临时限制", async (t) => {
  const { history, options } = await setup(t);
  history.capture(user);
  await history.setSettings({ newPin: "test-pin-123" });
  const restarted = new LoginHistory(options);
  let logins = 0;
  restarted.account = { handleLogin: () => { logins++; } };
  for (let index = 0; index < 5; index++) await assert.rejects(restarted.login(user.userId, "wrong"), /口令不正确/);
  assert.equal(logins, 0);
  await assert.rejects(new LoginHistory(options).authorize("test-pin-123"), /1 分钟/);
  await restarted.enqueue(() => restarted.change((state) => { state.settings.pinRetryAt = Date.now() - 1; }));
  await restarted.login(user.userId, "test-pin-123");
  assert.equal(logins, 1);
  await assert.rejects(restarted.setSettings({ pin: "wrong", newPin: "" }), /口令不正确/);
  await restarted.setSettings({ pin: "test-pin-123", newPin: "" });
  assert.equal((await restarted.list()).settings.pinEnabled, false);
  const plain = (await options.unprotect(await fsp.readFile(options.file))).toString("utf8");
  assert.ok(!plain.includes("test-pin-123"));
});

test("其他进程在校验时启用切换口令，会阻止待完成登录", async (t) => {
  let finish;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { history, options } = await setup(t, { validate: async (saved) => {
    started(); await new Promise((resolve) => { finish = resolve; }); return saved;
  } });
  history.capture(user);
  history.account = { handleLogin: () => assert.fail("待完成登录必须重新鉴权") };
  const pending = history.login(user.userId);
  await ready;
  await new LoginHistory(options).setSettings({ newPin: "another-pin" });
  finish();
  await assert.rejects(pending, /口令已改变/);
});

test("加密账号包可跨本地加密上下文迁移，重复导入保留本机凭据", async (t) => {
  const source = await setup(t);
  source.history.capture(user);
  await source.history.edit({ userId: "123", remark: "常用", tags: "数学" });
  await source.history.setSettings({ newPin: "local-pin" });
  await assert.rejects(source.history.exportAccounts({ password: "package-password" }), /口令不正确/);
  const content = await source.history.exportAccounts({ pin: "local-pin", password: "package-password" });
  assert.ok(!content.includes(user.token));
  assert.ok(!content.includes("local-pin"));
  const target = await setup(t);
  await assert.rejects(target.history.importAccounts({ password: "wrong-password", content }), /口令不正确/);
  assert.equal((await target.history.read()).length, 0);
  assert.equal((await target.history.importAccounts({ password: "package-password", content })).added, 1);
  assert.equal((await target.history.list()).settings.pinEnabled, false);
  assert.equal((await target.history.list()).accounts[0].remark, "常用");
  target.history.capture({ ...user, token: "local-new-token" });
  const again = await target.history.importAccounts({ password: "package-password", content });
  assert.equal(again.skipped, 1);
  assert.equal((await target.history.read())[0].token, "local-new-token");
  const envelope = JSON.parse(content);
  const bytes = Buffer.from(envelope.data, "base64");
  bytes[0] ^= 1;
  envelope.data = bytes.toString("base64");
  await assert.rejects(target.history.importAccounts({ password: "package-password", content: JSON.stringify(envelope) }), /损坏/);
  assert.equal((await target.history.read())[0].token, "local-new-token");
});

test("后台刷新默认关闭，开启后按间隔执行，关闭和停止后停止调度", async (t) => {
  const { options } = await setup(t, { exchange: async (saved) => saved });
  let tick;
  let cleared = 0;
  const context = {
    module: { exports: {} }, Buffer, console, setTimeout, clearTimeout,
    setInterval: (callback, delay) => { assert.equal(delay, 60000); tick = callback; return { unref() {} }; },
    clearInterval: () => { cleared++; },
    require: (name) => require(name.startsWith(".") ? path.resolve(__dirname, "../src/aura/mainProcess", name) : name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistory.js"), "utf8"), context);
  const history = new context.module.exports.LoginHistory(options);
  history.capture(user);
  history.start();
  await tick();
  assert.equal((await history.list()).records.filter((record) => record.source === "background").length, 0);
  await history.setSettings({ autoRefresh: true });
  await history.enqueue(() => history.change((state) => { state.accounts[0].checkedAt = 0; }));
  await tick();
  assert.equal((await history.list()).records.filter((record) => record.source === "background").length, 1);
  await tick();
  assert.equal((await history.list()).records.filter((record) => record.source === "background").length, 1);
  await history.setSettings({ autoRefresh: false });
  await tick();
  history.stop();
  assert.equal(cleared, 1);
  assert.equal(history.timer, null);
});

test("登录窗口正常 IPC 入口可编辑和迁移账号包，文件路径由原生对话框决定", async (t) => {
  const { history, options } = await setup(t);
  history.capture(user);
  const handlers = new Map();
  const sender = { mainFrame: {} };
  const window = { webContents: sender };
  const filePath = path.join(path.dirname(options.file), "accounts.auraaccounts");
  let canceled = false;
  let dialogCalls = 0;
  const context = {
    module: { exports: {} },
    global: { __HUGO_AURA__: { hookedWindows: new Map([["login", window]]) }, __HUGO_AURA_CONFIG__: { networkRewrite: { "appearance/keepLoginEntry": { enabled: true } }, auraSettings: { loginEnhancement: true } } },
    Buffer,
    require(name) {
      if (name === "../../../mainProcess/loginHistory") return { getLoginHistory: () => history };
      if (name === "electron") return { dialog: {
        showSaveDialog: async (parent) => {
          assert.equal(parent, window);
          dialogCalls++;
          return { canceled, filePath };
        },
        showOpenDialog: async (parent) => {
          assert.equal(parent, window);
          dialogCalls++;
          return { canceled, filePaths: [filePath] };
        },
      } };
      return require(name.startsWith(".") ? path.resolve(__dirname, "../src/aura/init/main/ipcModules", name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/init/main/ipcModules/loginHistoryIpcHandler.js"), "utf8"), context);
  context.module.exports.applyLoginHistoryIpcHandler({ handle: (name, handler) => handlers.set(name, handler) });
  const invoke = (method, arg) => handlers.get(`$aura.loginHistory.${method}`)({ sender, senderFrame: sender.mainFrame }, arg);
  for (const handler of handlers.values()) {
    assert.equal((await handler({ sender: {} }, {})).success, false);
    assert.equal((await handler({ sender, senderFrame: {} }, {})).success, false);
  }
  assert.equal(dialogCalls, 0);
  assert.equal((await invoke("edit", { userId: "123", remark: "教室账号", tags: "常用" })).success, true);
  assert.equal((await invoke("list")).data.accounts[0].remark, "教室账号");
  assert.equal((await invoke("export", { password: "package-pass", filePath: "ignored-path" })).success, true);
  assert.ok((await fsp.readFile(filePath, "utf8")).includes("HugoAura-Accounts"));
  assert.equal((await invoke("remove", "123")).success, true);
  assert.equal((await invoke("import", { password: "package-pass", content: "ignored-content" })).data.added, 1);
  assert.equal((await history.read())[0].token, user.token);
  canceled = true;
  assert.equal((await invoke("import", { password: "package-pass" })).data.canceled, true);
  canceled = false;
  await fsp.writeFile(filePath, Buffer.alloc(4 * 1024 * 1024 + 1));
  assert.equal((await invoke("import", { password: "package-pass" })).success, false);
  assert.equal((await history.list()).accounts.length, 1);
  assert.equal((await invoke("check", { refresh: "true" })).success, false);
});

test("拖拽排序完整校验列表，生效区与分组轮换在重启后保留", async (t) => {
  const { history, options } = await setup(t);
  for (let index = 0; index < 8; index++) history.capture({ ...user, userId: String(index) });
  await history.queue;
  const ids = (await history.read()).map((entry) => entry.userId).reverse();
  await history.reorder({ userIds: ids });
  await assert.rejects(history.reorder({ userIds: ids.slice(1) }), /已变化/);
  assert.throws(() => history.reorder({ userIds: ["1", "1"] }), /无效/);
  await history.setSettings({ groupSize: 4, rotationEnabled: true });
  assert.deepEqual((await history.list()).group.activeIds, ids.slice(0, 4));
  await history.nextGroup();
  const restarted = new LoginHistory(options);
  assert.deepEqual((await restarted.list()).group.activeIds, ids.slice(4));
  await restarted.nextGroup();
  assert.deepEqual((await restarted.list()).group.activeIds, ids.slice(0, 4));
  await restarted.activation({ userId: ids[7], active: true });
  assert.ok((await restarted.list()).group.activeIds.includes(ids[7]));
  await restarted.activation({ userId: ids[7], active: false });
  restarted.account = { handleLogin() { assert.fail("非生效区不能快捷登录"); } };
  await assert.rejects(restarted.login(ids[7]), /生效区/);
  await restarted.setSettings({ rotationEnabled: false });
  await restarted.activation({ userId: ids[7], active: true });
  assert.equal((await restarted.list()).group.activeIds.length, 4);
  assert.ok((await restarted.list()).group.activeIds.includes(ids[7]));
});

test("凭据保存时间和有效性观测持久化，失效账号后台降频", async (t) => {
  let expired = false, calls = 0;
  const { history, options } = await setup(t, { exchange: async (saved) => { calls++; return saved; },
    validate: async (saved) => { if (expired) throw new Error("凭据已失效"); return saved; } });
  history.capture(user);
  await history.setSettings({ autoRefresh: true });
  await history.enqueue(() => history.change((state) => {
    state.accounts[0].credentialSavedAt = Date.now() - 3600000;
    state.accounts[0].checkedAt = 0;
  }));
  await history.check();
  assert.ok((await history.list()).accounts[0].lifetime.successAge >= 3600000);
  expired = true;
  await history.check({ refresh: true });
  const failed = (await history.list()).accounts[0];
  assert.equal(failed.health, "expired");
  assert.ok(failed.nextRetryAt > Date.now() + 5 * 3600000);
  await history.enqueue(() => history.change((state) => { state.accounts[0].checkedAt = 0; }));
  await history.check({ refresh: true }, true);
  assert.equal(calls, 1);
  assert.equal((await new LoginHistory(options).list()).accounts[0].lifetime.samples, 2);
});

test("加密滚动备份可恢复账号，恢复保持当前口令并保留恢复前快照", async (t) => {
  const { history, options } = await setup(t);
  history.capture(user);
  const name = await history.createBackup({});
  await history.setSettings({ newPin: "keep-current-pin", autoRefresh: true });
  await history.remove(user.userId);
  assert.equal((await history.list()).accounts.length, 0);
  await assert.rejects(history.restoreBackup({ name, pin: "wrong" }), /口令/);
  assert.equal((await history.restoreBackup({ name, pin: "keep-current-pin" })).restored, 1);
  assert.equal((await history.list()).accounts[0].userId, user.userId);
  assert.equal((await history.list()).settings.autoRefresh, true);
  await history.authorize("keep-current-pin");
  const backups = await history.listBackups({ pin: "keep-current-pin" });
  assert.ok(backups.some((entry) => entry.reason === "restore"));
  for (const entry of backups) assert.ok(!(await fsp.readFile(path.join(`${options.file}.backups`, entry.name))).includes(Buffer.from(user.token)));
  await assert.rejects(history.restoreBackup({ name: "../history.bin", pin: "keep-current-pin" }), /备份/);
  for (let index = 0; index < 13; index++) await history.createBackup({ pin: "keep-current-pin" });
  assert.equal((await history.listBackups({ pin: "keep-current-pin" })).length, 12);
});

test("CSV 引号换行和表头兼容，批量导入更新重复账号且整份校验后保存", async (t) => {
  const { parseCsv } = require("../src/aura/mainProcess/loginHistoryAccounts");
  const entries = parseCsv('账号,密码,备注\r\n"teacher,one","p""ass","数学\n老师"\r\nsecond,password2,英语');
  assert.equal(entries[0].loginName, "teacher,one");
  assert.equal(entries[0].password, 'p"ass');
  assert.equal(entries[0].remark, "数学\n老师");
  assert.throws(() => parseCsv('"bad,password'), /引号/);
  assert.throws(() => parseCsv("teacher,dpapi:cipher"), /原始密码/);
  const { history, options } = await setup(t);
  assert.equal((await history.importCsv({ content: "teacher,secret1,数学" })).added, 1);
  const original = (await history.read())[0];
  assert.equal((await history.importCsv({ content: "teacher,secret2,数学组" })).updated, 1);
  assert.equal((await history.read())[0].userId, original.userId);
  await assert.rejects(history.importCsv({ content: 'new,password\n"bad' }), /引号/);
  assert.equal((await history.read()).length, 1);
  const restarted = new LoginHistory(options);
  assert.equal((await restarted.read())[0].password, "secret2");
  const listing = JSON.stringify(await restarted.list());
  assert.ok(!listing.includes("secret2"));
  assert.equal((await restarted.list()).accounts[0].hasPassword, true);
  assert.ok(!(await fsp.readFile(options.file)).includes(Buffer.from("secret2")));
});

test("新令牌的有效性观测使用本次签发时间，缺失凭据不产生失效样本", async (t) => {
  const { history } = await setup(t, {
    exchange: async (saved) => ({ ...saved, token: "new-token" }),
    validate: async (saved) => saved,
  });
  history.capture(user);
  await history.queue;
  await history.enqueue(() => history.change((state) => {
    state.accounts[0].credentialSavedAt = Date.now() - 24 * 3600000;
  }));
  await history.check({ refresh: true });
  assert.ok(((await history.read())[0].lifetime.successAge || 0) < 60000);
  await history.enqueue(() => history.change((state) => {
    Object.assign(state.accounts[0], { needsCredentials: true, lifetime: {}, credentialSavedAt: Date.now() - 24 * 3600000 });
  }));
  await history.check();
  assert.equal((await history.read())[0].lifetime.samples || 0, 0);
  await history.enqueue(() => history.change((state) => {
    Object.assign(state.accounts[0], { needsCredentials: false, loginName: "teacher", password: "old-password" });
  }));
  history.authenticate = async () => { throw new Error("账号或密码已失效"); };
  await history.check({ refresh: true });
  assert.equal((await history.read())[0].lifetime.samples || 0, 0);
});

test("并发清理已枚举备份时仍可列出其余备份", async () => {
  const valid = "1797119999999-change-1234abcd.bin";
  const context = {
    module: { exports: {} },
    require(name) {
      if (name === "fs") return { promises: {
        readdir: async () => ["1797119999998-change-1234abcd.bin", valid],
        stat: async (file) => {
          if (file.endsWith(valid)) return { isFile: () => true, size: 100 };
          const error = new Error("removed"); error.code = "ENOENT"; throw error;
        },
      } };
      return require(name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistoryBackups.js"), "utf8"), context);
  const entries = await new context.module.exports.LoginHistoryBackups("history.bin").list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, valid);
});

test("密码账号验证保存，令牌失效后正常密码登录并关联原有账号", async (t) => {
  let authentications = 0;
  const { history, options } = await setup(t, {
    authenticate: async ({ loginName, password }) => {
      authentications++; assert.equal(loginName, "teacher"); assert.equal(password, "saved-secret");
      return { token: "fresh-password-token" };
    },
    validate: async (saved) => {
      if (saved.token === "expired-token") throw new Error("凭据已失效");
      return { ...user, token: saved.token, userName: "teacher" };
    },
  });
  history.account = { handleLogin: () => assert.fail("保存密码不应直接切换当前账号") };
  await history.savePassword({ loginName: "teacher", password: "saved-secret", remark: "教师" });
  assert.equal(authentications, 1);
  await history.enqueue(() => history.change((state) => { state.accounts[0].token = "expired-token"; }));
  let loggedIn;
  const restarted = new LoginHistory(options);
  restarted.account = { handleLogin: (value) => { loggedIn = value; } };
  await restarted.login(user.userId);
  assert.equal(loggedIn.userId, user.userId);
  assert.equal(authentications, 2);
  assert.equal((await restarted.read())[0].password, "saved-secret");
  assert.ok(!JSON.stringify(loggedIn).includes("saved-secret"));
});

test("批量密码账号首次校验用服务端身份替换临时 ID，保留备注和凭据", async (t) => {
  const { history } = await setup(t, { authenticate: async () => ({ token: "server-token" }),
    validate: async () => ({ ...user, token: "canonical-token", userName: "teacher" }) });
  await history.importCsv({ content: "teacher,password123,常用" });
  const id = (await history.read())[0].userId;
  assert.ok(id.startsWith("password:"));
  history.account = { handleLogin: (value) => assert.equal(value.userId, user.userId) };
  await history.login(id);
  const entries = await history.read();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].userId, user.userId);
  assert.equal(entries[0].password, "password123");
  assert.equal(entries[0].remark, "常用");
});

test("密码验证期间另一实例删除账号，保存操作不会恢复已删除账号", async (t) => {
  let release, started;
  const ready = new Promise((resolve) => { started = resolve; });
  const { history, options } = await setup(t, {
    authenticate: async () => { started(); await new Promise((resolve) => { release = resolve; }); return { token: user.token }; },
    validate: async () => user,
  });
  history.capture(user);
  await history.queue;
  const pending = history.savePassword({ userId: user.userId, loginName: "teacher", password: "password123" });
  await ready;
  await new LoginHistory(options).remove(user.userId);
  release();
  await assert.rejects(pending, /已改变/);
  assert.equal((await history.read()).length, 0);
});

test("参考项目二进制和 JSON 账号包正常口令迁移，缺失扫码凭据明确标记", async (t) => {
  const { history } = await setup(t);
  const encode = (accounts, binary) => {
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
    const key = crypto.pbkdf2Sync("reference-pass", salt, 200000, 32, "sha256");
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const payload = binary ? { Kind: "SeewoAutoLogin.ConfigPackage", Version: 1, Accounts: accounts } : accounts;
    const data = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
    if (!binary) return Buffer.from(JSON.stringify({ Version: 1, Salt: salt.toString("base64"), Nonce: iv.toString("base64"),
      Tag: cipher.getAuthTag().toString("base64"), Payload: data.toString("base64") }));
    const header = Buffer.alloc(12); header.write("SWALCFG1"); header.writeUInt32LE(1, 8);
    return Buffer.concat([header, salt, iv, cipher.getAuthTag(), data]);
  };
  const accounts = [{ Username: "teacher", Password: "reference-secret", DisplayName: "数学", Tags: "常用,数学" },
    { Username: "qr-teacher", Password: "", DisplayName: "扫码老师" }, { Username: "fake", IsPlaceholder: true }];
  const content = encode(accounts, true);
  await assert.rejects(history.importReference({ content, password: "wrong-pass" }), /口令/);
  const result = await history.importReference({ content, password: "reference-pass" });
  assert.deepEqual(result, { added: 2, updated: 0, skipped: 1, needsCredentials: 1 });
  assert.equal((await history.read()).find((entry) => entry.loginName === "qr-teacher").needsCredentials, true);
  assert.equal((await history.importReference({ content: encode(accounts, false), password: "reference-pass" })).updated, 2);
  assert.ok(!JSON.stringify(await history.list()).includes("reference-secret"));
  content[content.length - 1] ^= 1;
  await assert.rejects(history.importReference({ content, password: "reference-pass" }), /损坏/);
});

test("快捷登录诊断覆盖加密与服务状态，导出模型不含账号或凭据", async (t) => {
  const { history } = await setup(t, { probe: async (host) => ({ host, reachable: true, status: 200, elapsed: 1 }),
    validate: async (saved) => saved });
  history.capture(user);
  history.account = { handleLogin() {} };
  const report = await history.diagnose();
  assert.equal(report.items.length, 6);
  assert.ok(report.items.every((entry) => entry.ok));
  const text = JSON.stringify(report);
  assert.ok(!text.includes(user.token)); assert.ok(!text.includes(user.userName)); assert.ok(!text.includes(user.nickName));
  assert.equal(report.states[0].account, "账号 1");
});

test("参考项目原配置使用原用户密钥迁移，错误上下文标记重新登录", async (t) => {
  const { readReferenceAccounts } = require("../src/aura/mainProcess/loginHistoryReference");
  const { options } = await setup(t);
  const directory = path.dirname(options.file);
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update("source-password", "utf8"), cipher.final()]);
  await fsp.writeFile(path.join(directory, "credential.key"), "protected-key");
  const id = "a".repeat(32);
  await fsp.mkdir(path.join(directory, "Sessions"));
  await fsp.writeFile(path.join(directory, "Sessions", `${id}.bin`), "protected-session");
  const input = Buffer.from(JSON.stringify({ PasswordEncrypted: true, Accounts: [
    { Username: "v2-account", Password: "v2:" + Buffer.concat([iv, data, cipher.getAuthTag()]).toString("base64"), Tags: ["数学"] },
    { Username: "old-account", Password: "dpapi:" + Buffer.from("old-password").toString("base64") },
    { Username: "qr-account", QrCredentialId: id },
  ] }));
  const entries = await readReferenceAccounts(input, "", directory, async (bytes, entropy) => {
    if (bytes.toString() === "protected-key") { assert.equal(entropy, undefined); return key; }
    if (bytes.toString() === "protected-session") {
      assert.equal(entropy.toString(), `com.icc.seewo-autologin/qr-session/v1/${id}`);
      return Buffer.from(JSON.stringify({ Version: 1, Token: "source-qr-token" }));
    }
    assert.equal(entropy.toString(), "com.seewo-autologin/pwd/v2");
    return bytes;
  });
  assert.equal(entries[0].Password, "source-password");
  assert.equal(entries[0].Tags, "数学");
  assert.equal(entries[1].Password, "old-password");
  assert.equal(entries[2].Token, "source-qr-token");
  const wrong = await readReferenceAccounts(input, "", directory, async () => { throw new Error("different user"); });
  assert.ok(wrong.every((entry) => !entry.Password && !entry.Token));
});

test("密码登录协议使用固定 HTTPS 请求，验证码与错号失败保持交互提示", async () => {
  const EventEmitter = require("node:events");
  let body, status = 200, responseBody = { data: { token: "password-token" } };
  const context = {
    module: { exports: {} }, Buffer, setTimeout, clearTimeout,
    require(name) {
      if (name !== "https") return require(name);
      return { request(url, options, callback) {
        assert.equal(url, "https://edu.seewo.com/api/v1/auth/login");
        assert.equal(options.method, "POST");
        assert.equal(options.headers.Cookie, "x-auth-app=EasiNote5; x-auth-token=");
        const request = new EventEmitter();
        request.end = (value) => {
          body = JSON.parse(value);
          queueMicrotask(() => {
            const response = new EventEmitter(); response.statusCode = status;
            callback(response);
            response.emit("data", Buffer.from(JSON.stringify(responseBody)));
            response.emit("end"); request.emit("close");
          });
        };
        return request;
      } };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistoryAccounts.js"), "utf8"), context);
  const authenticate = context.module.exports.passwordLogin;
  assert.equal((await authenticate({ loginName: "teacher", password: "secret" })).token, "password-token");
  assert.equal(body.password, crypto.createHash("md5").update("secret").digest("hex"));
  assert.equal(body.captcha, null);
  responseBody = { error_code: 4906, message: "ignored" };
  await assert.rejects(authenticate({ loginName: "teacher", password: "secret" }), /验证码/);
  responseBody = { error_code: 4909 };
  await assert.rejects(authenticate({ loginName: "teacher", password: "secret" }), /密码已失效/);
  status = 503;
  await assert.rejects(authenticate({ loginName: "teacher", password: "secret" }), /暂不可用/);
});

test("启动首检在 20 秒调度，退出前刷新尊重开关与密码账号间隔", async (t) => {
  let exchanges = 0, passwords = 0;
  const { history, options } = await setup(t, { exchange: async (entry) => { exchanges++; return entry; },
    authenticate: async () => { passwords++; return { token: user.token }; } });
  let startup, interval;
  const context = {
    module: { exports: {} }, Buffer, console,
    setTimeout: (callback, delay) => { assert.equal(delay, 20000); startup = callback; return { unref() {} }; },
    clearTimeout() {}, setInterval: (callback) => { interval = callback; return { unref() {} }; }, clearInterval() {},
    require: (name) => require(name.startsWith(".") ? path.resolve(__dirname, "../src/aura/mainProcess", name) : name),
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/mainProcess/loginHistory.js"), "utf8"), context);
  const scheduled = new context.module.exports.LoginHistory(options);
  scheduled.capture(user); await scheduled.queue;
  scheduled.start(); assert.equal(typeof startup, "function"); assert.equal(typeof interval, "function");
  await scheduled.setSettings({ autoRefresh: true });
  await scheduled.enqueue(() => scheduled.change((state) => { state.accounts[0].checkedAt = 0; }));
  startup();
  await new Promise((resolve) => setTimeout(resolve, 40));
  if (scheduled.refreshPromise) await scheduled.refreshPromise;
  assert.equal(exchanges, 1); scheduled.stop();
  await history.setSettings({ autoRefresh: false });
  await history.enqueue(() => history.change((state) => { state.accounts[0].checkedAt = 0; state.accounts[0].refreshedAt = 0; }));
  await history.finalRefresh(); assert.equal(exchanges, 1);
  await history.setSettings({ autoRefresh: true });
  await history.finalRefresh(); assert.equal(exchanges, 2);
  await history.enqueue(() => history.change((state) => {
    state.accounts[0].password = "password123"; state.accounts[0].loginName = "teacher";
    state.accounts[0].checkedAt = Date.now() - 3600000; state.accounts[0].refreshedAt = 0;
  }));
  await history.finalRefresh(); assert.equal(passwords, 0);
});

test("新增 IPC 文件入口导入 GBK CSV、参考配置并导出脱敏诊断", async (t) => {
  const { history, options } = await setup(t, { probe: async (host) => ({ host, reachable: true, status: 200, elapsed: 1 }) });
  history.capture(user); await history.queue;
  const handlers = new Map(), sender = { mainFrame: {} }, window = { webContents: sender };
  let filePath = path.join(path.dirname(options.file), "source.csv");
  let saveOptions;
  const context = { module: { exports: {} }, Buffer,
    global: { __HUGO_AURA__: { hookedWindows: new Map([["login", window]]) }, __HUGO_AURA_CONFIG__: { networkRewrite: { "appearance/keepLoginEntry": { enabled: true } }, auraSettings: { loginEnhancement: true } } },
    require(name) {
      if (name === "../../../mainProcess/loginHistory") return { getLoginHistory: () => history };
      if (name === "electron") return { dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [filePath] }),
        showSaveDialog: async (window, options) => { saveOptions = options; return { canceled: false, filePath }; },
      } };
      return require(name.startsWith(".") ? path.resolve(__dirname, "../src/aura/init/main/ipcModules", name) : name);
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/aura/init/main/ipcModules/loginHistoryIpcHandler.js"), "utf8"), context);
  context.module.exports.applyLoginHistoryIpcHandler({ handle: (name, handler) => handlers.set(name, handler) });
  const invoke = (method, arg = {}) => handlers.get(`$aura.loginHistory.${method}`)({ sender, senderFrame: sender.mainFrame }, arg);
  await fsp.writeFile(filePath, Buffer.concat([Buffer.from("teacher,secret,"), Buffer.from([0xca, 0xfd, 0xd1, 0xa7])]));
  assert.equal((await invoke("importCsv")).data.added, 1);
  assert.equal((await history.read()).find((entry) => entry.loginName === "teacher").remark, "数学");
  filePath = path.join(path.dirname(options.file), "config.json");
  await fsp.writeFile(filePath, JSON.stringify({ Accounts: [{ Username: "ref-account", Password: "ref-secret" }] }));
  assert.equal((await invoke("importReference")).data.added, 1);
  assert.equal((await invoke("pasteCsv", { content: "teacher,new-secret,新备注" })).data.updated, 1);
  assert.equal((await invoke("createBackup")).success, true);
  assert.ok((await invoke("listBackups")).data.length);
  filePath = path.join(path.dirname(options.file), "diagnostics.json");
  // 待验证密码账号使用测试服务返回固定身份。
  history.authenticate = async () => ({ token: user.token });
  history.validate = async () => user;
  assert.equal((await invoke("exportDiagnostics")).success, true);
  const diagnostic = await fsp.readFile(filePath, "utf8");
  assert.ok(!diagnostic.includes("new-secret")); assert.ok(!diagnostic.includes("ref-secret"));
  assert.ok(!diagnostic.includes(user.token)); assert.ok(!diagnostic.includes("teacher"));
  filePath = path.join(path.dirname(options.file), "cookies.json");
  const exported = await invoke("exportCookies", { userId: user.userId });
  assert.equal(exported.success, true);
  assert.equal(exported.data.exported, true);
  assert.equal(saveOptions.defaultPath, "测试账号_cookie.json");
  assert.ok(!JSON.stringify(exported).includes(user.token));
  const cookies = JSON.parse(await fsp.readFile(filePath, "utf8"));
  assert.equal(cookies.accounts.length, 1);
  assert.equal(cookies.accounts[0].cookies[0].value, user.token);
  await history.remove(user.userId);
  const imported = await invoke("importCookies");
  assert.equal(imported.success, true);
  assert.equal(imported.data.added, 1);
  assert.equal((await history.read()).find((entry) => entry.userId === user.userId).token, user.token);
  assert.equal((await handlers.get("$aura.loginHistory.exportCookies")({ sender: {} }, {})).success, false);
  assert.equal((await invoke("exportCookies", { userId: [] })).success, false);
});
