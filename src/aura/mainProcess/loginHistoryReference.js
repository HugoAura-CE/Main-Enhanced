const fs = require("fs").promises;
const path = require("path");
const crypto = require("crypto");
const { runDpapi } = require("../utils/dpapi");
const { decodeReferencePackage, MAX_PACKAGE_BYTES } = require("./loginHistorySecurity");

const readBounded = async (filePath) => {
  const file = await fs.open(filePath, "r");
  try {
    if ((await file.stat()).size > MAX_PACKAGE_BYTES) throw new Error("参考项目文件超过 4MB");
    const buffer = Buffer.alloc(MAX_PACKAGE_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_PACKAGE_BYTES) throw new Error("参考项目文件超过 4MB");
    return buffer.subarray(0, bytesRead);
  } finally { await file.close(); }
};

// 仅处理用户在原生对话框中选择的配置及同目录密钥、会话文件。
// DPAPI 沿用原 Windows 用户和原项目 entropy。
const readReferenceAccounts = async (content, password, directory, unprotect = (data, entropy) => runDpapi(data, false, entropy)) => {
  let config;
  try { config = JSON.parse(content.toString("utf8").replace(/^\uFEFF/, "")); } catch { /* 二进制配置包 */ }
  if (!config || !Array.isArray(config.Accounts)) return decodeReferencePackage(content, password);
  if (config.Accounts.length > 1000) throw new Error("一次最多迁移 1000 个账号");
  let masterKey;
  const entries = [];
  for (const source of config.Accounts) {
    if (!source || typeof source !== "object") throw new Error("参考项目账号格式无效");
    const account = { ...source, Password: "", Token: "", Tags: Array.isArray(source.Tags) ? source.Tags.join(",") : source.Tags };
    const encrypted = source.Password;
    if (typeof encrypted === "string" && encrypted) {
      try {
        if (encrypted.startsWith("v2:")) {
          if (!masterKey) masterKey = await unprotect(await readBounded(path.join(directory, "credential.key")));
          if (masterKey.length !== 32) throw new Error();
          const bytes = Buffer.from(encrypted.slice(3), "base64");
          if (bytes.length < 28) throw new Error();
          const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, bytes.subarray(0, 12));
          decipher.setAuthTag(bytes.subarray(-16));
          account.Password = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString("utf8");
        } else if (encrypted.startsWith("dpapi:")) {
          account.Password = (await unprotect(Buffer.from(encrypted.slice(6), "base64"), Buffer.from("com.seewo-autologin/pwd/v2"))).toString("utf8");
        } else {
          // 无前缀的历史格式可能是 DPAPI 或明文。
          try { account.Password = (await unprotect(Buffer.from(encrypted, "base64"), Buffer.from("com.seewo-autologin/pwd/v2"))).toString("utf8"); }
          catch { if (!config.PasswordEncrypted) account.Password = encrypted; }
        }
      } catch { account.Password = ""; }
    }
    if (/^[a-f0-9]{32}$/i.test(source.QrCredentialId || "")) {
      try {
        const id = source.QrCredentialId;
        const payload = JSON.parse((await unprotect(await readBounded(path.join(directory, "Sessions", `${id}.bin`)),
          Buffer.from(`com.icc.seewo-autologin/qr-session/v1/${id}`))).toString("utf8"));
        if (payload.Version === 1 && typeof payload.Token === "string") account.Token = payload.Token;
      } catch { account.Token = ""; }
    }
    entries.push(account);
  }
  if (masterKey) masterKey.fill(0);
  return entries;
};

module.exports = { readReferenceAccounts };
