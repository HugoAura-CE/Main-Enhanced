const http = require("http");
const { createHash } = require("crypto");

const OWN_APP_ID = /^HugoAura[0-9a-f]{64}$/;
const NATIVE_APP_ID = "SeewoService";
const appIdFor = (userId) => `HugoAura${createHash("sha256").update(userId, "utf8").digest("hex")}`;

// easi_agent_client.dll 探测 24300～24304。连接回环地址，保留原生域名和 Referer。
const requestAgent = (port, method, route, data) => new Promise((resolve, reject) => {
  const body = data === undefined ? undefined : JSON.stringify(data);
  const request = http.request({ hostname: "127.0.0.1", port, method, path: route,
    agent: false, headers: { Host: `local.id.seewo.com:${port}`,
      Referer: "https://campus.seewo.com", "Content-Type": "application/json",
      ...(body === undefined ? {} : { "Content-Length": Buffer.byteLength(body) }) },
  }, (response) => {
    const chunks = [];
    let size = 0;
    response.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) response.destroy(new Error("SSO 响应超过限制"));
      else chunks.push(chunk);
    });
    response.on("error", () => reject(new Error("SSO 服务连接中断")));
    response.on("end", () => {
      try {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (response.statusCode === 200 && method === "GET" && route === "/getData/SSOLOGIN" &&
            String(result.statusCode) === "500" && result.message === "no available data") return resolve([]);
        if (response.statusCode !== 200 || String(result.statusCode) !== "200") throw new Error();
        if (method === "GET" && /^\/getData\/SSOLOGIN\/[A-Za-z0-9]+$/.test(route)) {
          const cookie = (response.headers["set-cookie"] || []).find((value) => /^pt_token=/.test(value));
          return resolve({ pt_token: cookie ? cookie.slice(9).split(";")[0] : "" });
        }
        resolve(result.data);
      } catch { reject(new Error("SSO 服务响应异常")); }
    });
  });
  const timeout = setTimeout(() => request.destroy(), 2000);
  request.on("close", () => clearTimeout(timeout));
  request.on("error", () => reject(new Error("无法连接本机 EasiAgent SSO 服务")));
  request.end(body);
});

class EasiAgentSso {
  constructor({ request = requestAgent } = {}) {
    this.request = request;
    this.port = null;
  }

  async readAccounts(port) {
    const accounts = await this.request(port, "GET", "/getData/SSOLOGIN");
    if (!Array.isArray(accounts) || accounts.some((entry) => !entry || typeof entry.pt_appid !== "string")) {
      throw new Error("SSO 账号列表格式异常");
    }
    return accounts;
  }

  async discover() {
    const ports = [this.port, 24300, 24301, 24302, 24303, 24304].filter((port, index, all) =>
      port !== null && all.indexOf(port) === index);
    for (const port of ports) {
      try {
        const accounts = await this.readAccounts(port);
        this.port = port;
        return { port, accounts };
      } catch { /* 继续原生客户端的端口探测顺序。 */ }
    }
    this.port = null;
    throw new Error("本机 EasiAgent SSO 服务未就绪");
  }

  async sync(selected, isCurrent) {
    if (selected.length > 6 || new Set(selected.map((entry) => entry.userId)).size !== selected.length) {
      throw new Error("SSO 分组最多支持 6 个独立账号");
    }
    const { port, accounts } = await this.discover();
    const desired = new Set(selected.map((entry) => appIdFor(entry.userId)));
    const publishedIds = new Map();
    let published = 0;
    for (const entry of selected) {
      if (!await isCurrent()) return { cancelled: true };
      if (entry.health !== "ok" || !entry.token || entry.needsCredentials || entry.userId.startsWith("password:")) continue;
      const appId = appIdFor(entry.userId);
      // 原生管家已发布同一身份和凭据时复用该条目，避免客户端显示重复账号。
      const native = accounts.find((account) => account.pt_appid === NATIVE_APP_ID &&
        String(account.pt_userid) === entry.userId) || accounts.find((account) => !OWN_APP_ID.test(account.pt_appid) &&
        /^[A-Za-z0-9]+$/.test(account.pt_appid) && String(account.pt_userid) === entry.userId);
      if (native) {
        const detail = await this.request(port, "GET", `/getData/SSOLOGIN/${native.pt_appid}`);
        if (detail?.pt_token === entry.token) {
          desired.delete(appId);
          publishedIds.set(entry.userId, native.pt_appid);
          published++;
          continue;
        }
        if (native.pt_appid === NATIVE_APP_ID) throw new Error("原生账号凭据尚未更新，请重试同步");
      }
      const existing = accounts.find((account) => account.pt_appid === appId);
      const detail = existing ? await this.request(port, "GET", `/getData/SSOLOGIN/${appId}`) : null;
      if (!existing || detail?.pt_token !== entry.token || existing.pt_photourl !== entry.photoUrl ||
          existing.pt_nickname !== entry.nickName || existing.pt_username !== entry.userName) {
        await this.request(port, "POST", "/saveData", {
          pt_type: "SSOLOGIN", pt_appid: appId, pt_userid: entry.userId, pt_token: entry.token,
          pt_nickname: entry.nickName, pt_username: entry.userName, pt_photourl: entry.photoUrl,
          pt_sysicourl: [], pt_timestamp: Date.now(),
        });
      }
      publishedIds.set(entry.userId, appId);
      published++;
    }
    // 只清理由本功能发布、且用户已从当前分组移除的条目。
    for (const entry of accounts) {
      if (!OWN_APP_ID.test(entry.pt_appid) || desired.has(entry.pt_appid)) continue;
      if (!await isCurrent()) return { cancelled: true };
      await this.request(port, "DELETE", "/deleteData", { pt_type: "SSOLOGIN", pt_appid: entry.pt_appid });
    }
    if (!await isCurrent()) return { cancelled: true };
    const confirmed = await this.readAccounts(port);
    if (confirmed.some((entry) => OWN_APP_ID.test(entry.pt_appid) && !desired.has(entry.pt_appid))) {
      throw new Error("多账号记录尚未清理完成");
    }
    for (const entry of selected.filter((account) => account.health === "ok" && account.token &&
      !account.needsCredentials && !account.userId.startsWith("password:"))) {
      const appId = publishedIds.get(entry.userId);
      const saved = confirmed.find((account) => account.pt_appid === appId);
      if (!saved || String(saved.pt_userid) !== entry.userId) throw new Error("SSO 账号写入后回读不匹配");
      const detail = await this.request(port, "GET", `/getData/SSOLOGIN/${appId}`);
      if (!detail || detail.pt_token !== entry.token) throw new Error("SSO 账号凭据回读不匹配");
    }
    return { published, selected: selected.length, port, checkedAt: Date.now() };
  }

  async ensureNativePrimary(primary, restoreNative, isCurrent, force = false) {
    const { port, accounts } = await this.discover();
    if (!await isCurrent()) return { cancelled: true };
    if (primary) {
      const matchesPrimary = async (entries) => {
        for (const entry of entries) {
          if (entry.pt_appid !== NATIVE_APP_ID || String(entry.pt_userid) !== primary.userId) continue;
          const detail = await this.request(port, "GET", `/getData/SSOLOGIN/${entry.pt_appid}`);
          if (detail?.pt_token === primary.token) return true;
        }
        return false;
      };
      if ((force && accounts.some((entry) => OWN_APP_ID.test(entry.pt_appid))) || !await matchesPrimary(accounts)) {
        if (typeof restoreNative !== "function") throw new Error("原生单账号登录接口尚未就绪");
        if (!await isCurrent()) return { cancelled: true };
        await restoreNative(primary);
        let confirmed = false;
        for (let attempt = 0; attempt < 10; attempt++) {
          if (!await isCurrent()) return { cancelled: true };
          if (await matchesPrimary(await this.readAccounts(port))) { confirmed = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!confirmed) throw new Error("原生主账号尚未同步，请稍后重试");
      }
    }
    return { port, accounts };
  }

  async restoreSingle(primary, restoreNative, isCurrent) {
    const restored = await this.ensureNativePrimary(primary, restoreNative, isCurrent, true);
    if (restored.cancelled) return restored;
    const { port, accounts } = restored;
    for (const entry of accounts) {
      if (!OWN_APP_ID.test(entry.pt_appid)) continue;
      if (!await isCurrent()) return { cancelled: true };
      await this.request(port, "DELETE", "/deleteData", { pt_type: "SSOLOGIN", pt_appid: entry.pt_appid });
    }
    if (!await isCurrent()) return { cancelled: true };
    if ((await this.readAccounts(port)).some((entry) => OWN_APP_ID.test(entry.pt_appid))) {
      throw new Error("多账号记录尚未清理完成");
    }
    return { published: primary ? 1 : 0, selected: primary ? 1 : 0, checkedAt: Date.now() };
  }

  async removeAccount(userId, logoutNative) {
    const { port, accounts } = await this.discover();
    if (accounts.some((entry) => entry.pt_appid === NATIVE_APP_ID && String(entry.pt_userid) === userId)) {
      if (typeof logoutNative !== "function") throw new Error("原生退出登录接口尚未就绪");
      await logoutNative();
      let cleared = false;
      for (let attempt = 0; attempt < 10; attempt++) {
        if (!(await this.readAccounts(port)).some((entry) =>
          entry.pt_appid === NATIVE_APP_ID && String(entry.pt_userid) === userId)) {
          cleared = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!cleared) throw new Error("原生账号尚未退出，请稍后重试");
    }
    if (accounts.some((entry) => entry.pt_appid === appIdFor(userId))) {
      await this.request(port, "DELETE", "/deleteData", { pt_type: "SSOLOGIN", pt_appid: appIdFor(userId) });
    }
    if ((await this.readAccounts(port)).some((entry) =>
      entry.pt_appid === appIdFor(userId) ||
      (entry.pt_appid === NATIVE_APP_ID && String(entry.pt_userid) === userId))) {
      throw new Error("账号单点登录信息尚未清理完成，请重试");
    }
  }

  async clearNative(logoutNative, isCurrent) {
    const { port, accounts } = await this.discover();
    if (!await isCurrent()) return { cancelled: true };
    const native = accounts.find((entry) => entry.pt_appid === NATIVE_APP_ID);
    if (!native) return {};
    if (typeof logoutNative !== "function") throw new Error("原生退出登录接口尚未就绪");
    const detail = await this.request(port, "GET", `/getData/SSOLOGIN/${NATIVE_APP_ID}`);
    if (!await isCurrent()) return { cancelled: true };
    await this.removeAccount(String(native.pt_userid), () => logoutNative({
      userId: String(native.pt_userid), token: detail.pt_token,
      nickName: native.pt_nickname || "", userName: native.pt_username || "", photoUrl: native.pt_photourl || "",
    }));
    return {};
  }
}

module.exports = { EasiAgentSso, appIdFor, requestAgent };
