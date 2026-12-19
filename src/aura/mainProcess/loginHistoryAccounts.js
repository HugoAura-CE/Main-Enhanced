const https = require("https");
const { createHash, randomBytes } = require("crypto");

const MAX_ACCOUNTS = 1000;
const PASSWORD_REFRESH_INTERVAL = 6 * 60 * 60 * 1000;

const passwordFields = ({ loginName, password }) => {
  if (typeof loginName !== "string" || !loginName.trim() || loginName.length > 256 ||
      typeof password !== "string" || !password || password.length > 128) {
    throw new Error("请输入账号和密码，账号最多 256 字，密码最多 128 字");
  }
  return { loginName: loginName.trim(), password };
};

// 使用与参考项目一致的正常密码登录接口。验证码等交互交回原登录页面。
const passwordLogin = async (credentials) => {
  const { loginName, password } = passwordFields(credentials);
  const body = JSON.stringify({ username: loginName,
    password: createHash("md5").update(password, "utf8").digest("hex"),
    captcha: null, phoneCountryCode: "" });
  return new Promise((resolve, reject) => {
    const request = https.request("https://edu.seewo.com/api/v1/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body), "User-Agent": "okhttp/3.12.12",
        "X-APM-TraceId": randomBytes(16).toString("hex"),
        Cookie: "x-auth-app=EasiNote5; x-auth-token=" },
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) response.destroy(new Error("response size"));
        else chunks.push(chunk);
      });
      response.on("error", () => reject(new Error("密码登录连接中断，请重试")));
      response.on("end", () => {
        if ([401, 403].includes(response.statusCode)) return reject(new Error("账号或密码已失效，请更新密码"));
        if (response.statusCode !== 200) return reject(new Error("密码登录服务暂不可用，请稍后重试"));
        let root;
        try { root = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reject(new Error("密码登录响应异常")); }
        const code = Number(root.error_code ?? root.code ?? 0);
        if (code) {
          if (code === 4906) return reject(new Error("需要验证码，请使用原登录页面完成验证"));
          if ([4908, 4909].includes(code)) return reject(new Error("账号或密码已失效，请在原登录页面核实或更新密码"));
          return reject(new Error("密码登录未完成，请稍后重试或使用原登录页面"));
        }
        const token = (root.data || root).token;
        if (typeof token !== "string" || !token || token.length > 16384) return reject(new Error("密码登录响应缺少凭据"));
        resolve({ token, userName: loginName });
      });
    });
    const timer = setTimeout(() => request.destroy(), 20000);
    request.on("close", () => clearTimeout(timer));
    request.on("error", () => reject(new Error("无法连接密码登录服务，请检查网络")));
    request.end(body);
  });
};

// RFC4180 引号、逗号、CRLF 和字段内换行。
const parseCsv = (text) => {
  if (typeof text !== "string" || Buffer.byteLength(text) > 4 * 1024 * 1024) throw new Error("CSV 超过 4MB");
  const rows = [];
  let row = [], field = "", quoted = false, closed = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index++; }
      else if (char === '"') { quoted = false; closed = true; }
      else field += char;
    } else if (char === '"' && !field && !closed) quoted = true;
    else if (char === "," || char === "\r" || char === "\n") {
      row.push(field); field = ""; closed = false;
      if (char !== ",") {
        if (char === "\r" && text[index + 1] === "\n") index++;
        if (row.some((value) => value.trim())) rows.push(row);
        row = [];
      }
    } else {
      if (closed || char === '"') throw new Error("CSV 引号格式错误");
      field += char;
    }
  }
  if (quoted) throw new Error("CSV 引号未闭合");
  row.push(field);
  if (row.some((value) => value.trim())) rows.push(row);
  if (rows.length && /^(账号|用户名|username|account)$/i.test(rows[0][0].trim()) &&
      /^(密码|password)$/i.test((rows[0][1] || "").trim())) rows.shift();
  if (rows.length > MAX_ACCOUNTS) throw new Error("一次最多导入 1000 个账号");
  return rows.map((values, index) => {
    if (values.length < 2 || values.length > 3) throw new Error(`CSV 第 ${index + 1} 行应为账号、密码、可选备注`);
    const entry = passwordFields({ loginName: values[0], password: values[1] });
    if (/^(v2:|dpapi:)/.test(entry.password)) throw new Error(`CSV 第 ${index + 1} 行需要填写原始密码`);
    if ((values[2] || "").length > 80) throw new Error(`CSV 第 ${index + 1} 行备注超过 80 字`);
    return { ...entry, remark: (values[2] || "").trim(), tags: [] };
  });
};

const selectGroup = (state) => {
  const size = state.settings.groupSize === 4 ? 4 : 6;
  const primary = state.accounts.find((entry) => entry.userId === state.settings.primaryUserId);
  const candidates = state.accounts.filter((entry) => entry !== primary && entry.active !== false);
  const capacity = size - (primary ? 1 : 0);
  const count = state.settings.rotationEnabled ? Math.max(1, Math.ceil(candidates.length / capacity)) : 1;
  const index = (Math.max(0, Number(state.settings.groupIndex) || 0) % count);
  const selected = candidates.slice(index * capacity, (index + 1) * capacity);
  return { size, count, index, activeIds: (primary ? [primary, ...selected] : selected).map((entry) => entry.userId) };
};

const probeAccountService = (hostname) => new Promise((resolve) => {
  const started = Date.now();
  const request = https.request({ hostname, path: "/", method: "HEAD" }, (response) => {
    response.resume();
    resolve({ host: hostname, reachable: true, status: response.statusCode, elapsed: Date.now() - started });
  });
  const timer = setTimeout(() => request.destroy(), 8000);
  request.on("close", () => clearTimeout(timer));
  request.on("error", () => resolve({ host: hostname, reachable: false, elapsed: Date.now() - started }));
  request.end();
});

module.exports = { MAX_ACCOUNTS, PASSWORD_REFRESH_INTERVAL, passwordFields, passwordLogin, parseCsv, selectGroup, probeAccountService };
