const { getLoginHistory } = require("../../../mainProcess/loginHistory");
const fs = require("fs").promises;
const { randomBytes } = require("crypto");
const { MAX_PACKAGE_BYTES } = require("../../../mainProcess/loginHistorySecurity");
const { TextDecoder } = require("util");
const path = require("path");
const { isLoginEnhancementEnabled } = require("../../../utils/easiLogin");

const readSelectedFile = async (window, filters, sizeError = "文件超过 4MB") => {
  const { dialog } = require("electron");
  const result = await dialog.showOpenDialog(window, { filters, properties: ["openFile"] });
  if (result.canceled || !result.filePaths?.[0]) return null;
  const file = await fs.open(result.filePaths[0], "r");
  try {
    if ((await file.stat()).size > MAX_PACKAGE_BYTES) throw new Error(sizeError);
    // 同时限制选择后被其它进程扩大的文件。
    const buffer = Buffer.alloc(MAX_PACKAGE_BYTES + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_PACKAGE_BYTES) throw new Error(sizeError);
    return { buffer: buffer.subarray(0, bytesRead), directory: path.dirname(result.filePaths[0]) };
  } finally { await file.close(); }
};

const writeExport = async (filePath, content, unique = false) => {
  const temporary = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await fs.writeFile(temporary, content, { flag: "wx", mode: 0o600 });
    if (unique) {
      const { dir, name, ext } = path.parse(filePath);
      for (let index = 0; ; index++) {
        filePath = path.join(dir, `${name}${index ? ` (${index + 1})` : ""}${ext}`);
        try { await fs.copyFile(temporary, filePath, require("fs").constants.COPYFILE_EXCL); break; }
        catch (error) { if (!["EEXIST", "EISDIR"].includes(error.code)) throw error; }
      }
    } else await fs.rename(temporary, filePath);
  } finally { await fs.unlink(temporary).catch(() => {}); }
  return { exported: true, filePath };
};

const importOtherAccounts = async (method, history, arg, window) => {
  await history.authorize(arg.pin);
  const filters = method === "importCsv" ? [{ name: "CSV 账号表", extensions: ["csv"] }]
    : [{ name: "SeewoAutoLogin 加密账号包", extensions: ["swalcfg", "json"] }];
  const selected = await readSelectedFile(window, filters);
  if (!selected) return { canceled: true };
  const { buffer, directory } = selected;
  let content = buffer;
  if (method === "importCsv") {
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
    catch { content = new TextDecoder("gb18030", { fatal: true }).decode(buffer); }
  }
  return history[method]({ ...arg, content, directory });
};

const exportDiagnostics = async (history, arg, window) => {
  const report = await history.diagnose(arg);
  const { dialog } = require("electron");
  const result = await dialog.showSaveDialog(window, { defaultPath: "HugoAura-login-diagnostics.json",
    filters: [{ name: "快捷登录脱敏诊断", extensions: ["json"] }] });
  if (result.canceled || !result.filePath) return { canceled: true };
  return writeExport(result.filePath, JSON.stringify(report, null, 2));
};

const accountId = (value) => {
  if (typeof value !== "string" || !value || value.length > 16384) throw new Error("账号参数无效");
  return value;
};

const transferAccounts = async (method, history, arg, window) => {
  const { dialog } = require("electron");
  const cookieExport = method === "exportCookies";
  const options = { filters: cookieExport ? [{ name: "账号 Cookie JSON", extensions: ["json"] }]
    : [{ name: "HugoAura 加密账号包", extensions: ["auraaccounts"] }] };
  if (method === "export" || cookieExport) {
    const content = cookieExport ? await history.exportCookies(arg) : await history.exportAccounts(arg);
    let defaultPath = "HugoAura.auraaccounts";
    if (cookieExport) {
      const account = JSON.parse(content).accounts[0];
      let name = arg.userId === undefined ? "全部账号" : account.nickName || account.userName || account.userId;
      name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "").slice(0, 100) || "账号";
      const directory = require("electron").app.getPath("documents");
      await fs.mkdir(directory, { recursive: true });
      return writeExport(path.join(directory, `${name}_cookie.json`), content, true);
    }
    const result = await dialog.showSaveDialog(window, { ...options,
      defaultPath });
    if (result.canceled || !result.filePath) return { canceled: true };
    return writeExport(result.filePath, content);
  }
  // 在文件选择前验证本机口令，避免无权限调用触发文件读取。
  await history.authorize(arg.pin);
  const selected = await readSelectedFile(window, options.filters, "账号包超过 4MB");
  if (!selected) return { canceled: true };
  return history.importAccounts({ ...arg, content: selected.buffer.toString("utf8") });
};

const applyLoginHistoryIpcHandler = (ipcMain) => {
  let historyPagePending = false;
  const findTrustedWindow = (event, names) => {
    if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) return undefined;
    const match = [...(global.__HUGO_AURA__?.hookedWindows || new Map())].find(([name, window]) => {
      try { return names.includes(name.split("_")[0]) && window.webContents === event.sender; }
      catch { return false; }
    });
    return match?.[1];
  };
  ipcMain.handle("$aura.loginHistory.primaryProfile", async (event) => {
    if (!isLoginEnhancementEnabled(global.__HUGO_AURA_CONFIG__) ||
        !findTrustedWindow(event, ["assistant", "desktopAssistant"])) return { success: false };
    try {
      const data = await getLoginHistory().list();
      const entry = data.mode === "multi"
        ? data.accounts.find((account) => account.userId === data.settings.primaryUserId) : null;
      return { success: true, data: entry ? {
        nickName: entry.nickName || entry.userName || entry.userId, photoUrl: entry.photoUrl,
      } : null };
    } catch { return { success: false }; }
  });
  ipcMain.handle("$aura.loginHistory.openPage", (event) => {
    if (!isLoginEnhancementEnabled(global.__HUGO_AURA_CONFIG__)) return { success: false, error: "请先启用登录功能增强并重启" };
    if (!findTrustedWindow(event, ["assistant", "desktopAssistant"])) {
      return { success: false, error: "窗口无效，请重新打开" };
    }
    historyPagePending = true;
    for (const [name, window] of global.__HUGO_AURA__.hookedWindows) {
      if (name.split("_")[0] !== "login") continue;
      try {
        if (!window.webContents.isDestroyed()) window.webContents.send("$aura.loginHistory.openPage");
      } catch { /* 新窗口挂载后会读取待处理的导航。 */ }
    }
    return { success: true };
  });
  ipcMain.handle("$aura.loginHistory.takeNavigation", (event) => {
    if (!isLoginEnhancementEnabled(global.__HUGO_AURA_CONFIG__) || !findTrustedWindow(event, ["login"])) return { success: false };
    const pending = historyPagePending;
    historyPagePending = false;
    return { success: true, data: pending };
  });
  for (const method of ["list", "login", "remove", "edit", "move", "clearRecords", "check", "settings", "export", "import",
    "reorder", "activation", "nextGroup", "importCsv", "importReference", "pasteCsv",
    "listBackups", "createBackup", "restoreBackup", "diagnose", "exportDiagnostics", "setPrimary", "exportCookies", "importCookies"]) {
    ipcMain.handle(`$aura.loginHistory.${method}`, async (event, input) => {
      if (!isLoginEnhancementEnabled(global.__HUGO_AURA_CONFIG__)) return { success: false, error: "请先启用登录功能增强并重启" };
      // 仅允许已安装登录界面 hook 的窗口使用历史凭据。
      const trusted = findTrustedWindow(event, ["login"]);
      if (!trusted) {
        return { success: false, error: "登录窗口无效，请重新打开" };
      }
      try {
        const arg = typeof input === "string" ? { userId: input } : (input || {});
        if (typeof arg !== "object" || Array.isArray(arg)) throw new Error("操作参数无效");
        if (["login", "remove", "edit", "move", "activation", "setPrimary"].includes(method)) accountId(arg.userId);
        if (method === "exportCookies" && arg.userId !== undefined) accountId(arg.userId);
        if (method === "check") {
          if (arg.userId !== undefined) accountId(arg.userId);
          if (arg.refresh !== undefined && typeof arg.refresh !== "boolean") throw new Error("刷新参数无效");
        }
        const history = getLoginHistory();
        let data;
        if (method === "importCookies") {
          await history.authorize(arg.pin);
          const selected = await readSelectedFile(trusted, [{ name: "账号登录信息 JSON", extensions: ["json"] }]);
          data = selected ? await history.importCookies({ pin: arg.pin, content: selected.buffer.toString("utf8") }) : { canceled: true };
        }
        else if (["importCsv", "importReference"].includes(method)) data = await importOtherAccounts(method, history, arg, trusted);
        else if (method === "exportDiagnostics") data = await exportDiagnostics(history, arg, trusted);
        else if (method === "pasteCsv") {
          if (typeof arg.content !== "string") throw new Error("请输入 CSV 账号数据");
          data = await history.importCsv(arg);
        }
        else if (["export", "import", "exportCookies"].includes(method)) data = await transferAccounts(method, history, arg, trusted);
        else if (method === "settings") data = await history.setSettings(arg);
        else if (method === "login") data = await history.login(arg.userId, arg.pin);
        else if (method === "remove") {
          await history.authorize(arg.pin);
          data = await history.remove(arg.userId);
        } else data = await history[method](arg);
        if (["setPrimary", "remove", "activation", "login", "edit", "check", "restoreBackup"].includes(method)) {
          for (const [name, window] of global.__HUGO_AURA__.hookedWindows) {
            if (!["assistant", "desktopAssistant"].includes(name.split("_")[0])) continue;
            try { window.webContents.send("$aura.loginHistory.primaryChanged"); } catch {}
          }
        }
        return { success: true, data };
      } catch (error) {
        // 只返回固定错误或本地生成的提示，服务端原始响应及令牌不进入日志和页面。
        return { success: false, error: error.code ? "历史账号操作失败，请检查本机存储" : error.message };
      }
    });
  }
};

module.exports = { applyLoginHistoryIpcHandler };
