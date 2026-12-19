const crypto = require("crypto");
const { promisify } = require("util");

const derive = promisify(crypto.pbkdf2);
const ITERATIONS = 210000;
const MAX_PACKAGE_BYTES = 4 * 1024 * 1024;

const checkPassword = (password) => {
  if (typeof password !== "string" || password.length < 6 || password.length > 128) {
    throw new Error("口令长度应为 6 至 128 位");
  }
};

const createPin = async (password) => {
  checkPassword(password);
  const salt = crypto.randomBytes(16);
  const hash = await derive(password, salt, ITERATIONS, 32, "sha256");
  return { salt: salt.toString("base64"), hash: hash.toString("base64") };
};

const verifyPin = async (password, pin) => {
  if (!pin) return;
  if (typeof password !== "string" || password.length > 128) throw new Error("请输入账号切换口令");
  const expected = Buffer.from(pin.hash, "base64");
  const hash = await derive(password, Buffer.from(pin.salt, "base64"), ITERATIONS, 32, "sha256");
  if (expected.length !== hash.length || !crypto.timingSafeEqual(expected, hash)) {
    throw new Error("账号切换口令不正确");
  }
};

const encodePackage = async (accounts, password) => {
  checkPassword(password);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await derive(password, salt, ITERATIONS, 32, "sha256");
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify({ accounts }), "utf8"), cipher.final()]);
  const output = JSON.stringify({ kind: "HugoAura-Accounts", version: 1,
    salt: salt.toString("base64"), iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
  if (Buffer.byteLength(output) > MAX_PACKAGE_BYTES) throw new Error("账号包超过 4MB，无法导出");
  return output;
};

const decodePackage = async (input, password) => {
  checkPassword(password);
  if (typeof input !== "string" || Buffer.byteLength(input) > MAX_PACKAGE_BYTES) throw new Error("账号包过大或格式错误");
  let envelope;
  try { envelope = JSON.parse(input); } catch { throw new Error("账号包格式错误"); }
  if (!envelope || typeof envelope !== "object" || envelope.kind !== "HugoAura-Accounts" || envelope.version !== 1 ||
      ["salt", "iv", "tag", "data"].some((key) => typeof envelope[key] !== "string")) {
    throw new Error("账号包格式或版本不支持");
  }
  const salt = Buffer.from(envelope.salt, "base64");
  const iv = Buffer.from(envelope.iv, "base64");
  const tag = Buffer.from(envelope.tag, "base64");
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw new Error("账号包格式错误");
  try {
    const key = await derive(password, salt, ITERATIONS, 32, "sha256");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.data, "base64")), decipher.final()]);
    const payload = JSON.parse(plain.toString("utf8"));
    if (!Array.isArray(payload.accounts) || payload.accounts.length > 1000) throw new Error();
    return payload.accounts;
  } catch {
    throw new Error("账号包口令不正确或文件已损坏");
  }
};

// 兼容参考项目的 .swalcfg 二进制包与旧版 JSON 加密账号包。
// 只使用用户提供的包口令进行正常解密，保留 GCM 认证校验。
const decodeReferencePackage = async (input, password) => {
  checkPassword(password);
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  if (buffer.length > MAX_PACKAGE_BYTES) throw new Error("参考项目账号包超过 4MB");
  let salt, iv, tag, data, binary = false;
  try {
    if (buffer.subarray(0, 8).toString("ascii") === "SWALCFG1") {
      binary = true;
      if (buffer.length < 57 || buffer.readUInt32LE(8) !== 1) throw new Error();
      salt = buffer.subarray(12, 28); iv = buffer.subarray(28, 40);
      tag = buffer.subarray(40, 56); data = buffer.subarray(56);
    } else {
      const envelope = JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, ""));
      if (envelope.Version !== 1) throw new Error();
      salt = Buffer.from(envelope.Salt, "base64"); iv = Buffer.from(envelope.Nonce, "base64");
      tag = Buffer.from(envelope.Tag, "base64"); data = Buffer.from(envelope.Payload, "base64");
    }
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw new Error();
  } catch { throw new Error("参考项目账号包格式或版本不支持"); }
  try {
    const key = await derive(password, salt, 200000, 32, "sha256");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const payload = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8"));
    if (binary && (payload.Kind !== "SeewoAutoLogin.ConfigPackage" || payload.Version !== 1)) throw new Error();
    const accounts = binary ? payload.Accounts : payload;
    if (!Array.isArray(accounts) || accounts.length > 1000) throw new Error();
    return accounts;
  } catch { throw new Error("参考项目账号包口令不正确或文件已损坏"); }
};

module.exports = { createPin, verifyPin, encodePackage, decodePackage, decodeReferencePackage, MAX_PACKAGE_BYTES };
