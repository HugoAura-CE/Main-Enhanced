const fs = require("fs").promises;
const path = require("path");
const https = require("https");
const { randomBytes } = require("crypto");
const { runDpapi } = require("../utils/dpapi");
const { withAuditFileLock } = require("./hooks/auditFileLock");
const { createPin, verifyPin, encodePackage, decodePackage } = require("./loginHistorySecurity");
const { readReferenceAccounts } = require("./loginHistoryReference");
const { MAX_ACCOUNTS, PASSWORD_REFRESH_INTERVAL, passwordFields, passwordLogin, parseCsv, selectGroup, probeAccountService } = require("./loginHistoryAccounts");
const { LoginHistoryBackups } = require("./loginHistoryBackups");
const { isLoginEnhancementEnabled } = require("../utils/easiLogin");

const REFRESH_INTERVAL = 15 * 60 * 1000;
const failureState = (error) => /失效|不匹配|401|403/.test(error?.message) ? "expired" : "error";
const describeFailure = (error) => {
  if (failureState(error) === "expired") return "凭据失效，请重新登录";
  if (/口令/.test(error?.message)) return "账号切换口令校验未通过";
  if (/状态已改变|历史账号已改变/.test(error?.message)) return "账号状态已改变，本次操作已取消";
  if (/连接|网络/.test(error?.message)) return "无法连接账号服务，请检查网络后重试";
  if (/响应/.test(error?.message)) return "账号服务响应异常，请稍后重试";
  if (/登录功能增强已关闭/.test(error?.message)) return "登录功能增强已关闭";
  if (/正在登录或检查账号/.test(error?.message)) return "正在登录或检查账号，请稍候";
  if (/账号服务尚未就绪/.test(error?.message)) return "账号服务尚未就绪";
  if (/生效区|分组/.test(error?.message)) return "账号未在当前生效分组";
  if (/账号已移除/.test(error?.message)) return "历史账号已移除";
  return "账号操作未完成，请重试或重新登录";
};

const normalizeUser = (user) => {
  if (!user || typeof user.token !== "string" || !user.token.trim() ||
      !["string", "number"].includes(typeof user.userId) || !String(user.userId).trim()) {
    throw new Error("账号信息不完整，请重新登录");
  }
  const result = {};
  for (const key of ["userId", "token", "nickName", "userName", "photoUrl"]) {
    result[key] = String(user[key] ?? (key === "photoUrl" ? user.photoURL || user.avatarUrl || user.pt_photourl : "") ?? "");
    if (result[key].length > 16384) throw new Error("账号信息格式异常");
  }
  result.userId = result.userId.trim();
  return result;
};

const normalizeEntry = (entry) => {
  const password = typeof entry.password === "string" ? entry.password : "";
  const loginName = typeof entry.loginName === "string" ? entry.loginName : "";
  const pending = !entry.token && loginName && (password || entry.needsCredentials === true);
  const user = normalizeUser(pending ? { ...entry, token: "pending" } : entry);
  if (password && (!loginName || password.length > 128 || loginName.length > 256)) throw new Error("密码账号格式无效");
  return { ...user, token: pending ? "" : user.token, password, loginName,
    needsCredentials: entry.needsCredentials === true, active: entry.active !== false,
    activationRevision: Number.isSafeInteger(entry.activationRevision) && entry.activationRevision >= 0 ? entry.activationRevision : 0,
    lastUsed: Number(entry.lastUsed) || 0,
    remark: typeof entry.remark === "string" ? entry.remark.slice(0, 80) : "",
    tags: Array.isArray(entry.tags) ? entry.tags.filter((tag) => typeof tag === "string").slice(0, 10) : [],
    health: ["ok", "expired", "error"].includes(entry.health) ? entry.health : "unknown",
    checkedAt: Number(entry.checkedAt) || 0, refreshedAt: Number(entry.refreshedAt) || 0,
    credentialSavedAt: Number(entry.credentialSavedAt) || 0,
    nextRetryAt: Number(entry.nextRetryAt) || 0, failures: Math.min(10, Number(entry.failures) || 0),
    lifetime: entry.lifetime && typeof entry.lifetime === "object" ? {
      successAge: Math.max(0, Number(entry.lifetime.successAge) || 0),
      failedAge: Math.max(0, Number(entry.lifetime.failedAge) || 0),
      samples: Math.max(0, Number(entry.lifetime.samples) || 0),
    } : {},
  };
};

// 所有校验均经过服务端，返回的账号 ID 必须与本地记录一致。
const validateToken = (saved) => new Promise((resolve, reject) => {
  const body = JSON.stringify({ token: saved.token });
  const request = https.request("https://id.seewo.com/auth/checkToken", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      Cookie: "x-auth-app=EasiNote5; x-auth-brand=",
    },
  }, (response) => {
    const chunks = [];
    let size = 0;
    response.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) response.destroy(new Error("响应过大"));
      else chunks.push(chunk);
    });
    response.on("error", () => reject(new Error("账号校验连接中断，请重试")));
    response.on("end", () => {
      if ([401, 403].includes(response.statusCode)) return reject(new Error("登录凭据已失效，请重新登录"));
      if (response.statusCode !== 200) return reject(new Error("账号校验服务异常，请稍后重试"));
      try {
        const root = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const payload = root.data && typeof root.data === "object" ? root.data : root;
        const user = payload.UserInfo || payload.userInfo || root.UserInfo || root.userInfo;
        if (Number(payload.statusCode) !== 200 || !user?.tokenId) {
          throw new Error("登录凭据已失效，请重新扫码或登录");
        }
        if (saved.userId && String(user.resourceid) !== saved.userId) throw new Error("账号校验结果不匹配，请重新登录");
        resolve(normalizeUser({
          userId: user.resourceid, token: user.tokenId,
          userName: user.userName ?? saved.userName,
          nickName: user.cnName ?? saved.nickName,
          photoUrl: user.photoUrl || user.photoURL || user.avatarUrl || saved.photoUrl,
        }));
      } catch (error) {
        reject(new Error(error instanceof SyntaxError ? "账号校验响应异常，请重试" : error.message));
      }
    });
  });
  const timeout = setTimeout(() => request.destroy(new Error("timeout")), 20000);
  request.on("close", () => clearTimeout(timeout));
  request.on("error", () => reject(new Error("无法连接账号服务，请检查网络后重试")));
  request.end(body);
});

const exchangeToken = (saved) => new Promise((resolve, reject) => {
  const url = `https://account.seewo.com/seewo-account/api/v1/auth/${encodeURIComponent(saved.token)}/exchange`;
  const request = https.request(url, { method: "GET", headers: {
    "User-Agent": "okhttp/3.12.12", "x-auth-app": "EasiNote5",
    Cookie: "x-auth-app=EasiNote5", Accept: "application/json",
  } }, (response) => {
    const chunks = [];
    let size = 0;
    response.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) response.destroy(new Error("response too large"));
      else chunks.push(chunk);
    });
    response.on("error", () => reject(new Error("凭据刷新连接中断，请重试")));
    response.on("end", () => {
      if ([401, 403].includes(response.statusCode)) return reject(new Error("凭据已失效，请重新登录"));
      if (response.statusCode !== 200) return reject(new Error("凭据刷新服务异常，请稍后重试"));
      try {
        const root = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const token = (root.data || root).token;
        if (typeof token !== "string" || !token.trim() || token.length > 16384) {
          return reject(new Error("凭据已失效或无法换发，请重新登录"));
        }
        resolve({ ...saved, token });
      } catch { reject(new Error("凭据刷新响应异常，请重试")); }
    });
  });
  const timeout = setTimeout(() => request.destroy(new Error("timeout")), 20000);
  request.on("close", () => clearTimeout(timeout));
  request.on("error", () => reject(new Error("无法连接凭据刷新服务，请检查网络")));
  request.end();
});

class LoginHistory {
  constructor({ file, legacyFile, protect, unprotect, validate = validateToken, exchange = exchangeToken,
    authenticate = passwordLogin, probe = probeAccountService, isEnabled = () => true,
    isSsoEnabled = () => false, isAutoLoginEnabled = () => false, sso = null }) {
    this.isEnabled = isEnabled;
    this.isSsoEnabled = isSsoEnabled;
    this.isAutoLoginEnabled = isAutoLoginEnabled;
    this.lastSsoMode = isSsoEnabled();
    this.sessionResetVersion = 0;
    this.sessionResetApplied = 0;
    this.sessionResetCount = 0;
    this.file = file;
    this.legacyFile = legacyFile;
    this.migrationPromise = null;
    this.protect = protect;
    this.unprotect = unprotect;
    this.validate = validate;
    this.exchange = exchange;
    this.authenticate = authenticate;
    this.probe = probe;
    this.sso = sso;
    this.ssoStatus = null;
    this.ssoGeneration = 0;
    this.ssoPromise = null;
    this.backups = new LoginHistoryBackups(file);
    this.queue = Promise.resolve();
    this.account = null;
    this.revision = 0;
    this.pendingLogin = false;
    this.removingAccounts = new Set();
    this.lastError = "";
    this.pendingOperations = 0;
    this.refreshPromise = null;
    this.timer = null;
    this.stopped = false;
  }

  enqueue(operation) {
    this.pendingOperations++;
    const pending = this.queue.then(operation);
    this.queue = pending.catch(() => {}).finally(() => { this.pendingOperations--; });
    return pending;
  }

  async migrateStorage() {
    if (!this.legacyFile || path.resolve(this.legacyFile) === path.resolve(this.file)) return;
    if (!this.migrationPromise) {
      this.migrationPromise = (async () => {
        try { await fs.access(this.file); return; }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        try { await fs.access(this.legacyFile); }
        catch (error) { if (error.code === "ENOENT") return; throw error; }
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await withAuditFileLock(`${this.file}.migration`, () => withAuditFileLock(this.legacyFile, async () => {
          try { await fs.access(this.file); return; }
          catch (error) { if (error.code !== "ENOENT") throw error; }
          let encrypted;
          try { encrypted = await fs.readFile(this.legacyFile); }
          catch (error) { if (error.code === "ENOENT") return; throw error; }
          const oldBackups = new LoginHistoryBackups(this.legacyFile);
          for (const entry of await oldBackups.list()) {
            const source = path.join(oldBackups.directory, entry.name);
            const target = path.join(this.backups.directory, entry.name);
            await fs.mkdir(this.backups.directory, { recursive: true });
            try { await fs.copyFile(source, target, require("fs").constants.COPYFILE_EXCL); }
            catch (error) {
              if (error.code !== "EEXIST" || !(await fs.readFile(source)).equals(await fs.readFile(target))) throw error;
            }
            await fs.unlink(source);
          }
          const temporary = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
          try {
            await fs.writeFile(temporary, encrypted, { flag: "wx", mode: 0o600 });
            await fs.link(temporary, this.file);
          } finally { await fs.unlink(temporary).catch(() => {}); }
          await fs.unlink(this.legacyFile);
          await fs.rmdir(oldBackups.directory).catch((error) => {
            if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
          });
        }));
      })().catch((error) => {
        this.migrationPromise = null;
        throw error;
      });
    }
    await this.migrationPromise;
  }

  async readState() {
    await this.migrateStorage();
    let encrypted;
    try { encrypted = await fs.readFile(this.file); }
    catch (error) {
      if (error.code === "ENOENT") return { version: 1, accounts: [], records: [], settings: {} };
      throw new Error("读取历史账号失败");
    }
    try {
      const data = JSON.parse((await this.unprotect(encrypted)).toString("utf8"));
      if (data.version !== 1 || !Array.isArray(data.accounts) || data.accounts.length > MAX_ACCOUNTS) throw new Error();
      const state = {
        version: 1,
        accounts: data.accounts.map(normalizeEntry),
        records: Array.isArray(data.records) ? data.records.slice(-200) : [],
        settings: data.settings && typeof data.settings === "object" ? data.settings : {},
      };
      const unique = new Map();
      for (const entry of state.accounts) {
        const previous = unique.get(entry.userId);
        const updatedAt = (value) => Math.max(value.credentialSavedAt, value.lastUsed, value.checkedAt);
        const latest = previous && updatedAt(previous) > updatedAt(entry) ? previous : entry;
        unique.set(entry.userId, { ...previous, ...latest,
          photoUrl: latest.photoUrl || previous?.photoUrl || entry.photoUrl });
      }
      state.accounts = [...unique.values()];
      for (const key of ["primaryUserId", "nativeUserId"]) {
        if (typeof state.settings[key] === "string") state.settings[key] = state.settings[key].trim();
      }
      this.ensurePrimary(state.accounts, state.settings);
      return state;
    } catch {
      throw new Error("历史账号无法解密或文件已损坏，请使用原 Windows 用户登录");
    }
  }

  async read() {
    return (await this.readState()).accounts;
  }

  ensurePrimary(accounts, settings) {
    if (!this.isSsoEnabled()) return;
    const primary = accounts.find((entry) => entry.userId === settings.primaryUserId && entry.active !== false)
      || accounts.find((entry) => entry.active !== false);
    settings.primaryUserId = primary?.userId || "";
  }

  async write(accounts, state) {
    if (!state) state = await this.readState();
    this.ensurePrimary(accounts, state.settings);
    if (this.isSsoEnabled()) state.settings.nativeUserId = state.settings.primaryUserId;
    const primary = accounts.find((entry) => entry.userId === state.settings.primaryUserId);
    if (primary) accounts = [primary, ...accounts.filter((entry) => entry !== primary)];
    const plain = Buffer.from(JSON.stringify({ ...state, version: 1, accounts }), "utf8");
    if (plain.length > 4 * 1024 * 1024) throw new Error("历史账号数据超过 4MB，请清理部分账号或记录");
    const encrypted = await this.protect(plain);
    const temporary = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try { await this.backups.archive(await fs.readFile(this.file)); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    try {
      await fs.writeFile(temporary, encrypted, { flag: "wx", mode: 0o600 });
      await fs.rename(temporary, this.file);
      this.ssoGeneration++;
      this.scheduleSsoSync();
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  async change(operation) {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    return withAuditFileLock(this.file, async () => {
      const state = await this.readState();
      const result = await operation(state);
      await this.write(state.accounts, state);
      return result;
    });
  }

  addRecord(state, user, source, success, detail) {
    state.records.push({ at: Date.now(), userId: user.userId, name: user.remark || user.nickName || user.userName || user.userId,
      source, success, detail });
    state.records = state.records.slice(-200);
  }

  async save(user, expectedToken, source = "capture", pinSignature, expectedId = user.userId, expectedActive, expectedActivationRevision) {
    const normalized = normalizeUser(user);
    expectedId = String(expectedId).trim();
    await this.change((state) => {
      const accounts = state.accounts;
      if (pinSignature !== undefined && pinSignature !== JSON.stringify(state.settings.pin || null)) {
        throw new Error("账号口令已改变，请重新登录");
      }
      if (expectedToken !== undefined &&
          !accounts.some((entry) => entry.userId === expectedId && entry.token === expectedToken &&
            (expectedActive === undefined || entry.active === expectedActive) &&
            (expectedActivationRevision === undefined || entry.activationRevision === expectedActivationRevision))) {
        throw new Error("历史账号已改变，请刷新列表重试");
      }
      if (source === "quick" && this.isSsoEnabled() && !selectGroup(state).activeIds.includes(expectedId)) {
        throw new Error("账号生效状态已改变，请重新选择账号");
      }
      const index = accounts.findIndex((entry) => entry.userId === expectedId || entry.userId === normalized.userId ||
        (entry.userId.startsWith("password:") && entry.loginName === normalized.userName));
      const previous = accounts[index];
      const entry = { ...previous, ...normalized, lastUsed: Date.now(), health: "ok", checkedAt: Date.now(),
        photoUrl: normalized.photoUrl || previous?.photoUrl || "",
        credentialSavedAt: previous?.token === normalized.token ? (previous.credentialSavedAt || Date.now()) : Date.now(),
        needsCredentials: false, nextRetryAt: 0, failures: 0 };
      if (index < 0 && accounts.length >= MAX_ACCOUNTS) throw new Error("最多保存 1000 个账号");
      if (index < 0) accounts.unshift(entry);
      else accounts[index] = entry;
      if (previous && state.settings.primaryUserId === previous.userId) {
        state.settings.primaryUserId = entry.userId;
      }
      if (source === "capture" || source === "cloud") {
        entry.activationRevision = (previous?.activationRevision || 0) + 1;
        entry.active = true;
        if (!this.isSsoEnabled()) {
          for (const account of accounts) {
            if (account !== entry && account.active) account.activationRevision++;
            account.active = account === entry;
          }
          state.settings.nativeUserId = entry.userId;
          state.settings.primaryUserId = entry.userId;
        }
      }
      if (source === "cloud") {
        state.settings.primaryUserId = entry.userId;
        state.settings.groupIndex = 0;
      }
      state.accounts = accounts.filter((account) => account === entry || account.userId !== normalized.userId);
      const recent = state.records[state.records.length - 1];
      if (source !== "capture" || !recent || recent.userId !== entry.userId ||
          !recent.success || Date.now() - recent.at > 10000) {
        this.addRecord(state, entry, source, true, "登录成功");
      }
    });
  }

  capture(user, source = "capture") {
    if (!this.isEnabled()) return;
    this.revision++;
    try { user = normalizeUser(user); } catch { return; }
    this.enqueue(() => this.isEnabled() &&
      (source === "cloud" || !this.removingAccounts.has(user.userId)) ? this.save(user, undefined, source) : undefined).then(() => {
      this.lastError = "";
      const windows = typeof global === "undefined" ? [] : global.__HUGO_AURA__?.hookedWindows || [];
      for (const [name, window] of windows) {
        if (!["assistant", "desktopAssistant"].includes(name.split("_")[0])) continue;
        try { window.webContents.send("$aura.loginHistory.primaryChanged"); } catch {}
      }
    }, () => {
      this.lastError = "保存历史账号失败，请检查本机凭据存储";
      console.warn("[HugoAura / LoginHistory] Failed to save encrypted account history");
    });
  }

  list() {
    return this.enqueue(async () => {
      const state = await this.readState();
      const multi = this.isSsoEnabled();
      return {
        mode: multi ? "multi" : "native",
        currentUserId: this.isEnabled() ? this.ssoAccounts(state, false)[0]?.userId || "" : "",
        accounts: state.accounts.map(({ token, password, ...entry }) => ({ ...entry, hasPassword: !!password }))
          .sort((a, b) => Number(b.userId === state.settings.primaryUserId) - Number(a.userId === state.settings.primaryUserId)),
        records: state.records.slice().reverse(),
        settings: { pinEnabled: !!state.settings.pin, autoRefresh: state.settings.autoRefresh === true,
          rotationEnabled: state.settings.rotationEnabled === true, groupSize: selectGroup(state).size,
          primaryUserId: state.settings.primaryUserId || "" },
        group: { ...selectGroup(state), effectiveIds: this.isEnabled() ? this.ssoAccounts(state,
          this.isSsoEnabled()).map((entry) => entry.userId) : [] },
        sso: this.ssoStatus,
        warning: this.lastError,
      };
    });
  }

  reorder({ userIds }) {
    if (!Array.isArray(userIds) || userIds.some((id) => typeof id !== "string") || new Set(userIds).size !== userIds.length) {
      throw new Error("排序参数无效");
    }
    return this.enqueue(() => this.change((state) => {
      if (userIds.length !== state.accounts.length || userIds.some((id) => !state.accounts.some((entry) => entry.userId === id))) {
        throw new Error("账号列表已变化，请刷新后重试");
      }
      const entries = new Map(state.accounts.map((entry) => [entry.userId, entry]));
      state.accounts = userIds.map((id) => entries.get(id));
    }));
  }

  async setPrimary({ userId, pin }) {
    const signature = await this.authorize(pin);
    await this.enqueue(() => this.change((state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      const entry = state.accounts.find((account) => account.userId === userId);
      if (!entry) throw new Error("该账号已移除，请刷新列表");
      entry.activationRevision++;
      entry.active = true;
      state.settings.primaryUserId = entry.userId;
      state.settings.groupIndex = 0;
    }));
    this.revision++;
  }

  async activation({ userId, active, pin }) {
    if (typeof active !== "boolean") throw new Error("生效状态无效");
    const signature = await this.authorize(pin);
    await this.enqueue(() => this.change((state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      const account = state.accounts.find((entry) => entry.userId === userId);
      if (!account) throw new Error("该账号已移除");
      account.activationRevision++;
      if (!active && userId === state.settings.primaryUserId) state.settings.primaryUserId = "";
      if (userId === state.settings.primaryUserId) {
        account.active = true;
        return;
      }
      if (active && !state.settings.rotationEnabled) {
        const size = selectGroup(state).size;
        // 选中的账号移到生效区末尾，原末位进入暂未生效区。
        const primary = state.accounts.find((entry) => entry.userId === state.settings.primaryUserId);
        const others = state.accounts.filter((entry) => entry !== account && entry !== primary);
        const activeAccounts = others.filter((entry) => entry.active !== false).slice(0, size - (primary ? 2 : 1));
        const selected = new Set(activeAccounts);
        state.accounts = [...(primary && primary !== account ? [primary] : []), ...activeAccounts, account,
          ...others.filter((entry) => !selected.has(entry))];
      } else if (active) {
        state.accounts = [account, ...state.accounts.filter((entry) => entry !== account)];
      }
      account.active = active;
      state.settings.groupIndex = 0;
    }));
    this.revision++;
    if (!active) return this.clearLogin(userId);
    if (this.sso && !this.stopped) {
      if (this.ssoPromise) await this.ssoPromise;
      await this.syncSso();
    }
  }

  nextGroup() {
    return this.enqueue(() => this.change((state) => {
      if (!state.settings.rotationEnabled) throw new Error("请先开启账号分组轮换");
      const group = selectGroup(state);
      state.settings.groupIndex = (group.index + 1) % group.count;
    }));
  }

  async mergePasswordAccounts(entries, signature) {
    return this.enqueue(() => this.change((state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      let added = 0, updated = 0;
      for (const entry of entries) {
        const target = state.accounts.find((account) => account.loginName === entry.loginName || account.userName === entry.loginName);
        if (target) {
          Object.assign(target, entry, { health: "unknown", checkedAt: 0, refreshedAt: 0, nextRetryAt: 0,
            needsCredentials: !entry.password && !entry.token, credentialSavedAt: Date.now() });
          updated++;
        } else {
          if (state.accounts.length >= MAX_ACCOUNTS) throw new Error("最多保存 1000 个账号");
          state.accounts.push(normalizeEntry({ ...entry, userId: `password:${randomBytes(16).toString("hex")}`,
            userName: entry.loginName, token: entry.token || "", needsCredentials: !entry.password && !entry.token,
            credentialSavedAt: Date.now(), health: "unknown", active: false }));
          added++;
        }
      }
      return { added, updated };
    }));
  }

  async importCsv({ pin, content }) {
    if (typeof content !== "string") throw new Error("请输入 CSV 账号数据");
    const entries = parseCsv(content.replace(/^\uFEFF/, ""));
    const signature = await this.authorize(pin);
    const result = await this.mergePasswordAccounts(entries, signature);
    this.revision++;
    return result;
  }

  async importReference({ pin, password, content, directory }) {
    const signature = await this.authorize(pin);
    const accounts = await readReferenceAccounts(content, password, directory);
    let skipped = 0, needsCredentials = 0;
    const entries = [];
    for (const account of accounts) {
      if (!account || account.IsPlaceholder || !account.Username) { skipped++; continue; }
      const loginName = String(account.Username).trim();
      const secret = typeof account.Password === "string" ? account.Password : "";
      if (secret) passwordFields({ loginName, password: secret });
      else if (!account.Token) needsCredentials++;
      if (loginName.length > 256) throw new Error("参考项目账号名称过长");
      const token = typeof account.Token === "string" ? account.Token : "";
      if (token.length > 16384) throw new Error("参考项目令牌格式无效");
      entries.push({ loginName, password: secret, token,
        remark: String(account.DisplayName || "").slice(0, 80),
        tags: String(account.Tags || "").split(/[,，]/).map((value) => value.trim()).filter(Boolean).slice(0, 10) });
    }
    const result = await this.mergePasswordAccounts(entries, signature);
    this.revision++;
    return { ...result, skipped, needsCredentials };
  }

  async listBackups({ pin }) {
    await this.authorize(pin);
    return this.backups.list();
  }

  async createBackup({ pin }) {
    const signature = await this.authorize(pin);
    return this.enqueue(async () => {
      const state = await this.readState();
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      return this.backups.archive(await fs.readFile(this.file), "manual", true);
    });
  }

  async restoreBackup({ name, pin }) {
    const signature = await this.authorize(pin);
    let restored;
    try {
      restored = JSON.parse((await this.unprotect(await this.backups.read(name))).toString("utf8"));
      if (restored.version !== 1 || !Array.isArray(restored.accounts) || restored.accounts.length > MAX_ACCOUNTS) throw new Error();
      restored.accounts = restored.accounts.map(normalizeEntry);
      if (new Set(restored.accounts.map((entry) => entry.userId)).size !== restored.accounts.length) throw new Error();
    } catch { throw new Error("备份无法读取或已损坏，请确认使用原 Windows 用户"); }
    await this.enqueue(() => this.change(async (state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      const restoredIds = new Set(restored.accounts.map((entry) => entry.userId));
      const accounts = [...restored.accounts, ...state.accounts.filter((entry) => !restoredIds.has(entry.userId))];
      if (accounts.length > MAX_ACCOUNTS) throw new Error("合并恢复后超过 1000 个账号，请先手动整理历史账号");
      await this.backups.archive(await fs.readFile(this.file), "restore", true);
      state.accounts = accounts;
      state.records = Array.isArray(restored.records) ? restored.records.slice(-200) : [];
      state.settings.groupIndex = 0;
    }));
    this.revision++;
    return { restored: restored.accounts.length };
  }

  async diagnose({ pin } = {}) {
    await this.authorize(pin);
    const state = await this.enqueue(() => this.readState());
    const items = [];
    try {
      const marker = randomBytes(32);
      const decoded = await this.unprotect(await this.protect(marker));
      if (!marker.equals(decoded)) throw new Error();
      items.push({ name: "本机凭据加密", ok: true, detail: "Windows 当前用户加解密正常" });
    } catch { items.push({ name: "本机凭据加密", ok: false, detail: "请确认使用原 Windows 用户并检查本机权限" }); }
    items.push({ name: "快捷登录账号服务", ok: !!this.account,
      detail: this.account ? "已连接原程序账号模块" : "账号模块尚未就绪，请重新打开登录窗口" });
    const services = await Promise.all(["id.seewo.com", "account.seewo.com", "edu.seewo.com"].map((host) => this.probe(host)));
    services.forEach((service) => items.push({ name: service.host, ok: service.reachable,
      detail: service.reachable ? `HTTPS 可达，响应 ${service.status}，耗时 ${service.elapsed}ms` : "HTTPS 连接失败，请检查网络和代理设置" }));
    let summary;
    if (services.find((service) => service.host === "id.seewo.com")?.reachable) {
      try { summary = await this.check(); }
      catch { items.push({ name: "凭据检查", ok: false, detail: "当前正在处理账号，请稍后重试" }); }
    }
    if (summary) items.push({ name: "凭据检查", ok: summary.failed === 0,
      detail: `通过 ${summary.success}，失败 ${summary.failed}，跳过 ${summary.skipped}。失败账号请在列表中检查或重新登录。` });
    if (this.sso) {
      await this.syncSso();
      items.push({ name: "原生 SSO 登录同步", ok: this.ssoStatus?.ok === true,
        detail: this.ssoStatus?.detail || "SSO 同步尚未完成" });
    }
    const current = await this.enqueue(() => this.readState());
    const report = { generatedAt: Date.now(), platform: process.platform,
      runtime: process.versions.electron || process.versions.node, accounts: current.accounts.length,
      autoRefresh: state.settings.autoRefresh === true, items,
      states: current.accounts.map((entry, index) => ({ account: `账号 ${index + 1}`, health: entry.health,
        hasPassword: !!entry.password, needsCredentials: entry.needsCredentials,
        checkedAt: entry.checkedAt, refreshedAt: entry.refreshedAt })) };
    return report;
  }

  async finalRefresh() {
    if (!this.isEnabled()) return;
    const state = await this.enqueue(() => this.readState());
    if (!state.settings.autoRefresh || this.stopped || this.pendingLogin) return;
    let timeout;
    try {
      await Promise.race([
        this.refreshPromise || this.check({ refresh: true }, "shutdown"),
        new Promise((resolve) => { timeout = setTimeout(resolve, 12000); }),
      ]);
    } finally { clearTimeout(timeout); }
  }

  edit({ userId, remark, tags }) {
    if (typeof remark !== "string" || remark.length > 80 || typeof tags !== "string" || tags.length > 300) {
      throw new Error("备注最多 80 字，标签最多 300 字");
    }
    return this.enqueue(() => this.change((state) => {
      const account = state.accounts.find((entry) => entry.userId === userId);
      if (!account) throw new Error("该账号已移除，请刷新列表");
      account.remark = remark.trim();
      account.tags = [...new Set(tags.split(/[,，;；]/).map((tag) => tag.trim()).filter(Boolean))].slice(0, 10);
    }));
  }

  move({ userId, direction }) {
    if (![1, -1].includes(direction)) throw new Error("排序参数无效");
    return this.enqueue(() => this.change((state) => {
      const index = state.accounts.findIndex((entry) => entry.userId === userId);
      if (index < 0) throw new Error("该账号已移除，请刷新列表");
      const target = index + direction;
      if (target < 0 || target >= state.accounts.length) return;
      [state.accounts[index], state.accounts[target]] = [state.accounts[target], state.accounts[index]];
    }));
  }

  clearRecords() {
    return this.enqueue(() => this.change((state) => { state.records = []; }));
  }

  async authorize(pin) {
    const result = await this.enqueue(() => this.change(async (state) => {
      if (state.settings.pinRetryAt > Date.now()) return { error: "口令连续错误，请 1 分钟后重试" };
      try { await verifyPin(pin, state.settings.pin); }
      catch {
        state.settings.pinFailures = (Number(state.settings.pinFailures) || 0) + 1;
        if (state.settings.pinFailures >= 5) {
          state.settings.pinRetryAt = Date.now() + 60000;
          state.settings.pinFailures = 0;
        }
        return { error: "账号切换口令不正确" };
      }
      state.settings.pinFailures = 0;
      state.settings.pinRetryAt = 0;
      return { signature: JSON.stringify(state.settings.pin || null) };
    }));
    if (result.error) throw new Error(result.error);
    return result.signature;
  }

  async setSettings({ pin, newPin, autoRefresh, rotationEnabled, groupSize }) {
    const signature = await this.authorize(pin);
    let replacement;
    if (newPin !== undefined) replacement = newPin === "" ? null : await createPin(newPin);
    await this.enqueue(() => this.change((state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重新操作");
      if (newPin !== undefined) state.settings.pin = replacement;
      if (autoRefresh !== undefined) {
        if (typeof autoRefresh !== "boolean") throw new Error("刷新设置无效");
        state.settings.autoRefresh = autoRefresh;
      }
      if (rotationEnabled !== undefined) {
        if (typeof rotationEnabled !== "boolean") throw new Error("轮换设置无效");
        state.settings.rotationEnabled = rotationEnabled;
        state.settings.groupIndex = 0;
      }
      if (groupSize !== undefined) {
        if (![4, 6].includes(groupSize)) throw new Error("每组账号数应为 4 或 6");
        state.settings.groupSize = groupSize;
        state.settings.groupIndex = 0;
      }
    }));
    this.revision++;
  }

  async exportAccounts({ pin, password }) {
    const signature = await this.authorize(pin);
    const state = await this.enqueue(() => this.readState());
    if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
    return encodePackage(state.accounts, password);
  }

  async exportCookies({ pin, userId }) {
    const signature = await this.authorize(pin);
    const state = await this.enqueue(() => this.readState());
    if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
    const accounts = state.accounts.filter((entry) => userId === undefined || entry.userId === userId);
    if (userId !== undefined && !accounts.length) throw new Error("该账号已移除，请刷新列表");
    const available = accounts.filter((entry) => entry.token && !entry.needsCredentials && !entry.userId.startsWith("password:"));
    if (!available.length) throw new Error("没有可导出 Cookie 的账号，请先登录");
    return JSON.stringify({ kind: "HugoAura-Account-Cookies", version: 1,
      accounts: available.map((entry) => ({ userId: entry.userId, userName: entry.userName,
        nickName: entry.nickName, photoUrl: entry.photoUrl, cookies: [{ name: "pt_token", value: entry.token,
          domain: ".seewo.com", path: "/", httpOnly: true, secure: false, session: true }] })),
    }, null, 2);
  }

  async importCookies({ pin, content }) {
    const signature = await this.authorize(pin);
    if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > 4 * 1024 * 1024) {
      throw new Error("登录信息文件无效或超过 4MB");
    }
    let data;
    try { data = JSON.parse(content.replace(/^\uFEFF/, "")); }
    catch { throw new Error("登录信息 JSON 格式无效"); }
    if (!data || data.kind !== "HugoAura-Account-Cookies" || data.version !== 1 ||
        !Array.isArray(data.accounts) || !data.accounts.length || data.accounts.length > MAX_ACCOUNTS) {
      throw new Error("请选择本应用导出的登录信息 JSON 文件");
    }
    const accounts = data.accounts.map((entry) => {
      if (!entry || !Array.isArray(entry.cookies)) throw new Error("登录信息格式无效");
      const cookies = entry.cookies.filter((cookie) => cookie && cookie.name === "pt_token");
      if (cookies.length !== 1 || cookies[0].domain !== ".seewo.com" || cookies[0].path !== "/") {
        throw new Error("登录信息 Cookie 格式无效");
      }
      const user = normalizeUser({ userId: entry.userId, userName: entry.userName,
        nickName: entry.nickName, photoUrl: entry.photoUrl, token: cookies[0].value });
      if (user.userId.startsWith("password:")) throw new Error("请选择已登录账号的登录信息");
      return normalizeEntry({ ...user, credentialSavedAt: Date.now() });
    });
    return this.mergeImportedAccounts(accounts, signature);
  }

  async importAccounts({ pin, password, content }) {
    const signature = await this.authorize(pin);
    const entries = await decodePackage(content, password);
    // 整包验证完成才合并，避免部分导入。
    const accounts = entries.map((entry) => normalizeEntry({ ...entry,
      health: "unknown", checkedAt: 0, refreshedAt: 0, nextRetryAt: 0, failures: 0,
    }));
    return this.mergeImportedAccounts(accounts, signature);
  }

  async mergeImportedAccounts(accounts, signature) {
    const result = await this.enqueue(() => this.change((state) => {
      if (signature !== JSON.stringify(state.settings.pin || null)) throw new Error("账号口令已改变，请重试");
      const existing = new Set(state.accounts.map((entry) => entry.userId));
      const added = [];
      for (const entry of accounts) {
        // 保留本机已有账号及其更新的凭据。
        if (existing.has(entry.userId)) continue;
        existing.add(entry.userId);
        added.push({ ...entry, active: false });
      }
      if (state.accounts.length + added.length > MAX_ACCOUNTS) throw new Error("最多保存 1000 个账号");
      state.accounts.push(...added);
      return { added: added.length, skipped: accounts.length - added.length };
    }));
    this.revision++;
    return result;
  }

  async checkAccount(userId, refresh, source) {
    // 助手的不同主进程可能共用同一历史文件，凭据换发需跨进程串行。
    return withAuditFileLock(`${this.file}.credentials`, () => this.checkCredential(userId, refresh, source));
  }

  async checkCredential(userId, refresh, source) {
    const snapshot = await this.enqueue(() => this.readState());
    const saved = snapshot.accounts.find((entry) => entry.userId === userId);
    if (!saved) return { skipped: true };
    const automatic = ["background", "shutdown"].includes(source);
    const interval = saved.password ? PASSWORD_REFRESH_INTERVAL : (source === "shutdown" ? 5 * 60000 : REFRESH_INTERVAL);
    if (automatic && (this.stopped || !snapshot.settings.autoRefresh || saved.nextRetryAt > Date.now() ||
        Date.now() - Math.max(saved.checkedAt || 0, saved.refreshedAt || 0) < interval)) {
      return { skipped: true };
    }
    let validated;
    let failure;
    let expectedToken = saved.token;
    let observedAt = saved.credentialSavedAt;
    try {
      if (saved.needsCredentials && !saved.password) {
        observedAt = 0;
        throw new Error("凭据已失效，请重新登录或更新密码");
      }
      let credential = saved;
      if (refresh || !saved.token) {
        if (saved.password || !saved.token) observedAt = 0;
        credential = saved.password ? await this.authenticate(saved) : await this.exchange(saved);
      }
      if (refresh || !saved.token) {
        observedAt = Date.now();
        // 换发可能使旧令牌失效，先落盘新凭据，再进行身份校验。
        // 快捷登录始终会重新校验账号 ID，尚未验证的凭据仅存于主进程。
        const stored = await this.enqueue(() => this.change((state) => {
          const account = state.accounts.find((entry) => entry.userId === userId);
          if (!account || account.activationRevision !== saved.activationRevision || account.active !== saved.active || account.token !== saved.token || account.password !== saved.password || account.loginName !== saved.loginName) return false;
          account.token = credential.token;
          account.credentialSavedAt = observedAt;
          account.health = "unknown";
          return true;
        }));
        if (!stored) return { skipped: true };
        expectedToken = credential.token;
      }
      try {
        validated = await this.validate({ ...credential,
          userId: saved.userId.startsWith("password:") ? undefined : saved.userId });
      } catch (error) {
        if (refresh || !saved.password || failureState(error) !== "expired") throw error;
        credential = await this.authenticate(saved);
        observedAt = Date.now();
        const stored = await this.enqueue(() => this.change((state) => {
          const account = state.accounts.find((entry) => entry.userId === userId);
          if (!account || account.activationRevision !== saved.activationRevision || account.active !== saved.active || account.token !== expectedToken || account.password !== saved.password || account.loginName !== saved.loginName) return false;
          account.token = credential.token; account.credentialSavedAt = observedAt;
          return true;
        }));
        if (!stored) return { skipped: true };
        expectedToken = credential.token;
        validated = await this.validate({ ...credential, userId: saved.userId.startsWith("password:") ? undefined : saved.userId });
      }
      validated = normalizeUser(validated);
      if (!saved.userId.startsWith("password:") && validated.userId !== saved.userId) throw new Error("账号校验结果不匹配");
    } catch (error) { failure = error; validated = undefined; }
    return this.enqueue(() => this.change((state) => {
      const account = state.accounts.find((entry) => entry.userId === userId);
      if (!account || account.activationRevision !== saved.activationRevision || account.active !== saved.active || account.token !== expectedToken || account.password !== saved.password || account.loginName !== saved.loginName) return { skipped: true };
      account.checkedAt = Date.now();
      account.health = failure ? failureState(failure) : "ok";
      const age = observedAt ? Math.max(0, Date.now() - observedAt) : 0;
      account.lifetime = account.lifetime || {};
      if (age && (!failure || failureState(failure) === "expired")) {
        account.lifetime.samples = (account.lifetime.samples || 0) + 1;
        if (!failure) account.lifetime.successAge = Math.max(account.lifetime.successAge || 0, age);
        else account.lifetime.failedAge = Math.min(account.lifetime.failedAge || Infinity, age);
      }
      account.failures = failure ? (account.failures || 0) + 1 : 0;
      account.nextRetryAt = failure ? Date.now() + (failureState(failure) === "expired" ? 6 * 3600000 :
        Math.min(6 * 3600000, REFRESH_INTERVAL * 2 ** Math.min(account.failures - 1, 5))) : 0;
      if (validated) {
        validated.photoUrl = validated.photoUrl || account.photoUrl;
        if (state.settings.primaryUserId === account.userId) {
          state.settings.primaryUserId = validated.userId;
        }
        if (state.settings.nativeUserId === account.userId) state.settings.nativeUserId = validated.userId;
        Object.assign(account, normalizeUser(validated));
        account.needsCredentials = false;
        if (account.token !== expectedToken) account.credentialSavedAt = Date.now();
        if (refresh) account.refreshedAt = Date.now();
        const duplicate = state.accounts.find((entry) => entry !== account && entry.userId === account.userId);
        if (duplicate) {
          Object.assign(duplicate, account);
          state.accounts = state.accounts.filter((entry) => entry !== account);
        }
      }
      const detail = failure ? describeFailure(failure)
        : (refresh ? "凭据刷新成功" : "凭据检查通过");
      this.addRecord(state, account, source, !failure, detail);
      return { success: !failure, health: account.health };
    }));
  }

  check({ userId, refresh = false } = {}, background = false) {
    if (!this.isEnabled()) return Promise.reject(new Error("登录功能增强已关闭"));
    if (this.refreshPromise || this.pendingLogin) return Promise.reject(new Error("正在处理账号，请稍候重试"));
    this.refreshPromise = (async () => {
      const state = await this.enqueue(() => this.readState());
      const accounts = state.accounts.filter((entry) => !userId || entry.userId === userId);
      const summary = { success: 0, failed: 0, skipped: 0 };
      for (const entry of accounts) {
        if (!this.isEnabled()) break;
        if (background) {
          const current = await this.enqueue(() => this.readState());
          if (this.stopped || !current.settings.autoRefresh) break;
          const interval = background === "shutdown" ? 5 * 60000 : REFRESH_INTERVAL;
          if (Date.now() - Math.max(entry.checkedAt || 0, entry.refreshedAt || 0) < interval) continue;
        }
        const source = background === "shutdown" ? "shutdown" : (background ? "background" : (refresh ? "refresh" : "check"));
        const result = await this.checkAccount(entry.userId, refresh, source);
        if (result.skipped) summary.skipped++;
        else if (result.success) summary.success++;
        else summary.failed++;
      }
      this.lastError = "";
      return summary;
    })().finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  scheduleSsoSync() {
    if (!this.sso || this.stopped) return;
    clearTimeout(this.ssoTimer);
    this.ssoTimer = setTimeout(() => { void this.syncSso(); }, 150);
    this.ssoTimer.unref?.();
  }

  ssoAccounts(state, multi) {
    const entries = new Map(state.accounts.map((entry) => [entry.userId, entry]));
    if (multi) return selectGroup(state).activeIds.map((id) => entries.get(id));
    const primary = !this.isSsoEnabled() && typeof state.settings.nativeUserId === "string"
      ? entries.get(state.settings.nativeUserId)
      : entries.get(state.settings.primaryUserId) ||
        [entries.get(String(this.account?.message?.userId)), ...state.accounts]
          .find((entry) => entry && entry.active !== false);
    return primary?.active !== false && primary?.token && !primary.needsCredentials ? [primary] : [];
  }

  observeSsoMode() {
    const multi = this.isSsoEnabled();
    if (this.lastSsoMode && !multi) {
      this.sessionResetVersion++;
      this.revision++;
    }
    this.lastSsoMode = multi;
  }

  async prepareSessionState() {
    const version = this.sessionResetVersion;
    const current = await this.readState();
    const multi = this.isSsoEnabled();
    const reset = this.sessionResetApplied !== version || (current.settings.lastSsoMode === true && !multi);
    if (reset || current.settings.lastSsoMode !== multi) {
      await this.change((state) => {
        if (reset) {
          this.onSessionReset?.(state.accounts);
          for (const entry of state.accounts) {
            entry.active = false;
            entry.activationRevision++;
          }
          state.settings.primaryUserId = "";
          state.settings.nativeUserId = "";
          state.settings.groupIndex = 0;
        }
        state.settings.lastSsoMode = multi;
      });
      this.sessionResetApplied = version;
      if (reset) this.sessionResetCount++;
    }
    return this.readState();
  }

  refreshConfig() {
    this.observeSsoMode();
    this.ssoGeneration++;
    const pending = this.enqueue(() => this.prepareSessionState());
    pending.catch(() => {
      this.lastError = "重置账号生效状态失败，程序将自动重试";
      console.warn("[HugoAura / LoginHistory] Failed to reset active accounts");
    });
    this.scheduleSsoSync();
    return pending;
  }

  syncSso() {
    this.observeSsoMode();
    if (!this.sso || this.stopped) {
      this.ssoStatus = null;
      return Promise.resolve();
    }
    if (this.pendingLogin) return Promise.resolve();
    if (this.ssoPromise) return this.ssoPromise;
    const generation = this.ssoGeneration;
    const enabled = this.isEnabled();
    const multi = enabled && this.isSsoEnabled();
    const selectedAccounts = (state) => enabled ? this.ssoAccounts(state, multi) : [];
    const signature = (accounts) => JSON.stringify(accounts.map((entry) => [entry.userId, entry.token,
      entry.nickName, entry.userName, entry.photoUrl, entry.health, entry.needsCredentials]));
    this.ssoPromise = (async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await withAuditFileLock(`${this.file}.sso`, async () => {
        const state = await this.enqueue(async () => {
          let current = await this.prepareSessionState();
          if (enabled && multi && current.settings.nativeUserId !== current.settings.primaryUserId) {
            await this.change(() => {});
            current = await this.readState();
          }
          return current;
        });
        const selected = selectedAccounts(state);
        const expected = signature(selected);
        const isCurrent = async () => !this.stopped && !this.pendingLogin && enabled === this.isEnabled() &&
          multi === (this.isEnabled() && this.isSsoEnabled()) &&
          expected === signature(selectedAccounts(await this.enqueue(() => this.readState())));
        if (!await isCurrent()) { this.scheduleSsoSync(); return; }
        if (enabled && selected.length === 0) {
          const currentId = this.account?.message?.userId;
          if (currentId != null) {
            if (typeof this.logoutCurrentAccount !== "function") throw new Error("页面退出登录接口尚未就绪");
            this.removingAccounts.add(String(currentId));
            try { await this.logoutCurrentAccount(); }
            finally { this.removingAccounts.delete(String(currentId)); }
            if (this.account?.message) throw new Error("当前账号尚未退出，请重试");
          }
          if (typeof this.sso.clearNative === "function") {
            const cleared = await this.sso.clearNative(this.logoutNativeSso, isCurrent);
            if (cleared?.cancelled) { this.scheduleSsoSync(); return; }
          }
        }
        if (multi && this.restoreNativeSso && typeof this.sso.ensureNativePrimary === "function") {
          const state = await this.enqueue(() => this.readState());
          const primary = this.ssoAccounts(state, false)[0];
          const restored = await this.sso.ensureNativePrimary(primary, this.restoreNativeSso, isCurrent);
          if (restored?.cancelled) { this.scheduleSsoSync(); return; }
        }
        const result = multi || !enabled ? await this.sso.sync(selected, isCurrent)
          : await this.sso.restoreSingle(selected[0], this.restoreNativeSso, isCurrent);
        if (result.cancelled || !await isCurrent()) {
          this.scheduleSsoSync();
          return;
        }
        if (enabled && selected.length && typeof this.restoreAccountDisplay === "function") {
          await this.restoreAccountDisplay(selected[0]);
        }
        this.ssoStatus = { ok: result.published === result.selected, published: result.published,
          selected: result.selected, checkedAt: result.checkedAt,
          detail: !enabled ? "登录功能增强已关闭，已清理增强发布的账号"
            : multi ? `原生 SSO 已回读确认 ${result.published}/${result.selected} 个账号`
              : selected.length ? "已同步原生单账号登录并清理多账号记录" : "已退出全部账号并清理单点登录记录" };
      });
    })().catch(() => {
      this.ssoStatus = { ok: false, detail: !enabled ? "增强账号清理未完成，请检查 EasiAgent 服务，程序将自动重试"
        : multi ? "原生 SSO 同步未完成，请检查 EasiAgent 服务和账号凭据"
        : "主账号恢复或多账号记录清理未完成，请检查原生登录和 EasiAgent 服务，程序将自动重试" };
    }).finally(() => {
      this.ssoPromise = null;
      if (generation !== this.ssoGeneration) this.scheduleSsoSync();
    });
    return this.ssoPromise;
  }

  start(initialUser) {
    if (this.timer || (!this.isEnabled() && !this.sso)) return;
    this.stopped = false;
    if (!this.isAutoLoginEnabled()) {
      this.sessionResetVersion++;
      this.revision++;
    }
    this.observeSsoMode();
    const resetCount = this.sessionResetCount;
    const revision = this.revision;
    this.enqueue(async () => {
      await this.prepareSessionState();
      if (this.isEnabled() && this.isAutoLoginEnabled() && initialUser?.token &&
          resetCount === this.sessionResetCount && revision === this.revision) {
        await this.save(initialUser, undefined, "cloud");
      }
    }).catch(() => {
      this.lastError = "初始化登录状态失败，程序将自动重试";
      console.warn("[HugoAura / LoginHistory] Failed to initialize login state");
    });
    this.scheduleSsoSync();
    const tick = async () => {
      try {
        const state = await this.enqueue(() => this.readState());
        if (this.isEnabled() && state.settings.autoRefresh && !this.pendingLogin && !this.refreshPromise) await this.check({ refresh: true }, true);
        await this.syncSso();
      } catch { this.lastError = "后台凭据刷新未完成，请打开历史账号查看"; }
    };
    this.timer = setInterval(tick, 60000);
    this.timer.unref?.();
    this.startupTimer = setTimeout(() => { void tick(); }, 20000);
    this.startupTimer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.startupTimer);
    clearTimeout(this.ssoTimer);
    this.timer = null;
    this.revision++;
  }

  async remove(userId) {
    await this.deactivate(userId);
    await this.clearLogin(userId);
  }

  async clearLogin(userId) {
    this.revision++;
    const remove = async () => {
      const saved = (await this.enqueue(() => this.readState())).accounts.find((entry) => entry.userId === userId);
      this.removingAccounts.add(userId);
      try {
        if (String(this.account?.message?.userId) === userId) {
          if (typeof this.logoutCurrentAccount !== "function") throw new Error("页面退出登录接口尚未就绪，请重试");
          await this.logoutCurrentAccount();
          if (String(this.account?.message?.userId) === userId) throw new Error("当前账号尚未退出，请重试");
        }
        if (this.sso) await this.sso.removeAccount(userId,
          saved && this.logoutNativeSso ? () => this.logoutNativeSso(saved) : undefined);
      } finally { this.removingAccounts.delete(userId); }
    };
    if (this.sso) {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await withAuditFileLock(`${this.file}.sso`, remove);
      if (this.ssoPromise) await this.ssoPromise;
      await this.syncSso();
      if (this.ssoStatus?.ok === false) throw new Error(this.ssoStatus.detail);
    } else await remove();
  }

  deactivate(userId) {
    this.revision++;
    return this.enqueue(async () => {
      await this.change((state) => {
        const account = state.accounts.find((entry) => entry.userId === userId);
        if (account) {
          account.active = false;
          account.activationRevision++;
        }
        if (state.settings.primaryUserId === userId) {
          state.settings.primaryUserId = "";
          state.settings.groupIndex = 0;
        }
        if (state.settings.nativeUserId === userId) state.settings.nativeUserId = "";
      });
    });
  }

  async login(userId, pin) {
    let started = false;
    let stage = "prepare";
    let checkedUser;
    try {
      if (!this.isEnabled()) throw new Error("登录功能增强已关闭");
      if (this.pendingLogin || this.refreshPromise) throw new Error("正在登录或检查账号，请稍候");
      if (!this.account) throw new Error("账号服务尚未就绪，请稍后重试");
      const revision = this.revision;
      const multi = this.isSsoEnabled();
      this.pendingLogin = true;
      started = true;
      stage = "authorize";
      const signature = await this.authorize(pin);
      stage = "read-account";
      await withAuditFileLock(`${this.file}.credentials`, async () => {
        const user = await this.enqueue(async () => {
          const state = await this.readState();
          if (multi && !selectGroup(state).activeIds.includes(userId)) throw new Error("请先将该账号移入生效区或切换到对应分组");
          return state.accounts.find((entry) => entry.userId === userId);
        });
        if (!user) throw new Error("该账号已移除，请刷新列表");
        checkedUser = user;
        if (user.needsCredentials && !user.password) throw new Error("凭据已失效，请重新登录或更新密码");
        let credential = user;
        if (!user.token) {
          stage = "password-login";
          credential = await this.authenticate(user);
        }
        let validated;
        const expectedId = user.userId.startsWith("password:") ? undefined : user.userId;
        stage = "validate";
        try { validated = await this.validate({ ...credential, userId: expectedId }); }
        catch (error) {
          if (!user.password || failureState(error) !== "expired") throw error;
          stage = "password-login";
          credential = await this.authenticate(user);
          stage = "validate";
          validated = await this.validate({ ...credential, userId: expectedId });
        }
        if (expectedId && validated.userId !== expectedId) throw new Error("账号校验结果不匹配");
        if (!this.isEnabled() || multi !== this.isSsoEnabled() || revision !== this.revision) throw new Error("账号状态已改变，请重新选择登录账号");
        // 先保存校验后的令牌，避免令牌更新后重启仍使用旧令牌。
        stage = "save-credentials";
        await this.enqueue(async () => {
          if (!this.isEnabled() || multi !== this.isSsoEnabled() || revision !== this.revision) throw new Error("账号状态已改变，请重试");
          await this.save(validated, user.token, "quick", signature, user.userId, user.active, user.activationRevision);
        });
        stage = "apply-login";
        if (!this.isEnabled() || multi !== this.isSsoEnabled() || revision !== this.revision) throw new Error("账号状态已改变，请重试");
        await this.account.handleLogin(validated);
        if (!multi) await this.enqueue(() => this.change((state) => {
          const entry = state.accounts.find((account) => account.userId === validated.userId);
          if (!entry || entry.token !== validated.token) throw new Error("历史账号已改变，请刷新列表重试");
          entry.active = true;
          state.settings.nativeUserId = entry.userId;
          state.settings.primaryUserId = entry.userId;
          for (const account of state.accounts) account.active = account === entry;
        }));
      });
    } catch (error) {
      const code = ["ENOENT", "EACCES", "EPERM", "ENOSPC", "EIO", "EBUSY", "EEXIST", "EISDIR",
        "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(error?.code) ? error.code : undefined;
      console.warn("[HugoAura / LoginHistory / QuickLogin] Failed", JSON.stringify({ stage, reason: describeFailure(error), code }));
      if (started) await this.enqueue(() => this.change((state) => {
        const user = state.accounts.find((entry) => entry.userId === userId);
        if (user) {
          if (checkedUser?.token === user.token && failureState(error) === "expired") {
            user.health = "expired";
            user.checkedAt = Date.now();
          }
          this.addRecord(state, user, "quick", false, describeFailure(error));
        }
      })).catch(() => {
        console.warn("[HugoAura / LoginHistory / QuickLogin] Failed to save failure record");
      });
      throw error;
    } finally {
      if (started) {
        this.pendingLogin = false;
        this.scheduleSsoSync();
      }
    }
  }
}

let instance;
const flushLoginHistory = async () => {
  if (!instance) return;
  await instance.finalRefresh().catch(() => {});
  instance.stop();
  while (instance.pendingOperations) await instance.queue;
};
const getLoginHistory = () => {
  if (!instance) {
    const { app } = require("electron");
    instance = new LoginHistory({
      file: path.join(global.__HUGO_AURA__?.auraDir || path.join(app.getPath("documents"), "HugoAura"), "login-history.bin"),
      legacyFile: path.join(app.getPath("userData"), "HugoAura", "login-history.bin"),
      protect: (data) => runDpapi(data, true),
      unprotect: (data) => runDpapi(data, false),
      isEnabled: () => isLoginEnhancementEnabled(global.__HUGO_AURA_CONFIG__),
      isSsoEnabled: () => global.__HUGO_AURA_CONFIG__?.auraSettings?.multiAccountSso === true,
      isAutoLoginEnabled: () => global.__HUGO_AURA_CONFIG__?.auraSettings?.autoLoginOnStartup === true,
      sso: new (require("./easiAgentSso").EasiAgentSso)(),
    });
    let quitting = false;
    let flushed = false;
    app.on("will-quit", (event) => {
      if (flushed) return;
      event.preventDefault();
      if (quitting) return;
      quitting = true;
      void flushLoginHistory().finally(() => { flushed = true; quitting = false; app.quit(); });
    });
  }
  return instance;
};

module.exports = { LoginHistory, getLoginHistory, validateToken, exchangeToken, flushLoginHistory };
