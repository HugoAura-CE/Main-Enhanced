// @ts-check

const fs = require("fs");
const path = require("path");
const os = require("os");
const { dialog } = require("electron");
const { normalizeImportedConfig } = require("../../shared/importConfig");

const __SCOPE = "main";

/** 导出文件大小上限 (4MB) 与标记字段 */
const EXPORT_MAX_BYTES = 4 * 1024 * 1024;
const EXPORT_KIND = "HugoAura-Config-Export";

/**
 *
 * @param {import("../../../types/main/electron").AuraIPCMain} ipcMain
 */
const applyConfigIpcHandler = (ipcMain) => {
  const methodBase = "$aura.config";

  const mainEventBus = global.__HUGO_AURA_EVENT_BUS__;

  const ConfigManager = require("../../shared/configManager");
  const configManager = global.__HUGO_AURA_CONFIG_MGR__
    ? global.__HUGO_AURA_CONFIG_MGR__
    : new ConfigManager();

  ipcMain.on(`${methodBase}.refreshMainConfig`, (_event) => {
    mainEventBus.emit("$aura.config.refreshConfig");
  });

  ipcMain.handle(
    `${methodBase}.setConfigEncSettings`,
    (
      /** @type {import("electron").IpcMainInvokeEvent} */ _event,
      /** @type {{ target: boolean }} */ arg
    ) => {
      mainEventBus.emit("$aura.config.updateConfigEncSettings", arg.target);
      return {
        success: true,
      };
    }
  );

  ipcMain.on(`${methodBase}.getConfigFromMainSync`, (event, _arg) => {
    if (
      global.__HUGO_AURA_CONFIG__ &&
      Object.keys(global.__HUGO_AURA_CONFIG__).length !== 0
    ) {
      event.returnValue = {
        success: true,
        data: global.__HUGO_AURA_CONFIG__,
      };
    } else {
      console.warn(
        "[HugoAura / Main / IPC / Config / WARN] Global config var not found!"
      );
      event.returnValue = {
        success: false,
        data: {},
      };
    }
  });

  ipcMain.handle(
    `${methodBase}.dispatchConfigFromRenderer`,
    async (_event, /** @type {{data: string, writeConfig?: boolean}} */ arg) => {
      const parsedData = JSON.parse(arg.data);

      if (arg.writeConfig) {
        const result = await configManager.writeConfig(parsedData);
        if (!result) {
          return {
            success: false,
          };
        }
      }

      global.__HUGO_AURA_CONFIG__ = parsedData;
      return {
        success: true,
      };
    }
  );

  // ---- 配置导出 / 导入 (批量部署与迁移) ----

  // 导出: 渲染层递交完整配置 JSON, 主进程经保存框写盘。
  // 加密标志由渲染层强制置 false (目标设备需重新开启加密以生成自己的
  // DPAPI 凭据, 直接带入会因注册表口令缺失而无法解密)。
  ipcMain.handle(
    `${methodBase}.exportToFile`,
    async (_event, /** @type {{dataJson?: string}} */ arg) => {
      try {
        const dataJson = arg && typeof arg.dataJson === "string" ? arg.dataJson : "";
        if (!dataJson || dataJson.length > EXPORT_MAX_BYTES) {
          return { success: false, error: "INVALID_PAYLOAD" };
        }
        let payload;
        try {
          payload = JSON.parse(dataJson);
        } catch {
          return { success: false, error: "INVALID_JSON" };
        }
        if (!payload || payload.kind !== EXPORT_KIND || !payload.config) {
          return { success: false, error: "INVALID_PAYLOAD" };
        }

        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
          now.getDate()
        )}-${pad(now.getHours())}${pad(now.getMinutes())}`;
        const save = await dialog.showSaveDialog({
          title: "导出 HugoAura 配置",
          defaultPath: path.join(
            os.homedir(), "Desktop",
            `HugoAura-config-${stamp}.json`
          ),
          filters: [{ name: "HugoAura 配置", extensions: ["json"] }],
        });
        if (save.canceled || !save.filePath) {
          return { success: false, error: "CANCELED" };
        }
        fs.writeFileSync(save.filePath, JSON.stringify(payload, null, 2), "utf8");
        return {
          success: true,
          data: {
            path: save.filePath,
          },
        };
      } catch (err) {
        console.error("[HugoAura / Config / Export] Failed:", err);
        return { success: false, error: String(err && err.message ? err.message : err) };
      }
    }
  );

  // 导入: 打开框读文件并解析校验, 返回载荷由渲染层确认后应用
  ipcMain.handle(`${methodBase}.importFromFile`, async () => {
    try {
      const open = await dialog.showOpenDialog({
        title: "导入 HugoAura 配置",
        filters: [{ name: "HugoAura 配置", extensions: ["json"] }],
        properties: ["openFile"],
      });
      if (open.canceled || !open.filePaths.length) {
        return { success: false, error: "CANCELED" };
      }
      const file = open.filePaths[0];
      if ((await fs.promises.stat(file)).size > EXPORT_MAX_BYTES) {
        return { success: false, error: "FILE_TOO_LARGE" };
      }
      const raw = await fs.promises.readFile(file, "utf8");
      if (Buffer.byteLength(raw, "utf8") > EXPORT_MAX_BYTES) {
        return { success: false, error: "FILE_TOO_LARGE" };
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return { success: false, error: "INVALID_JSON" };
      }
      if (
        !payload ||
        payload.kind !== EXPORT_KIND ||
        !payload.config ||
        (payload.version !== undefined && payload.version !== 1)
      ) {
        return { success: false, error: "NOT_A_CONFIG_EXPORT" };
      }
      payload.config = normalizeImportedConfig(payload.config);
      return {
        success: true,
        data: {
          payload,
          path: open.filePaths[0],
        },
      };
    } catch (err) {
      console.error("[HugoAura / Config / Import] Failed:", err);
      return { success: false, error: String(err && err.message ? err.message : err) };
    }
  });
};

module.exports = { applyConfigIpcHandler };
