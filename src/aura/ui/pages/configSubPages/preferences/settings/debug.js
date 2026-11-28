const path = require("path");
const { promises: fs } = require("fs");
const { randomBytes } = require("crypto");

const TELEMETRY_SCOPE = "软件配置、错误信息和使用情况";
const TELEMETRY_AGREEMENT = [
  "HugoAura 遥测协议（预览）",
  `计划在你明确同意启用后，以不关联账号的方式匿名上传${TELEMETRY_SCOPE}，用于排查错误和改进功能。`,
  "计划仅上报经筛选的配置选项、脱敏后的错误信息和功能使用统计，不上传密码、激活码或完整日志。若使用随机设备 ID，同一安装的多次上报可以被关联。",
  "此版本尚未接入遥测服务。点击确定只关闭协议，不启用遥测，也不会记录同意或发送数据。",
].join("\n\n");

const readTelemetryDeviceId = async (auraDir) => {
  const file = path.join(auraDir, ".telemetry-device-id");
  const read = async () => {
    const id = (await fs.readFile(file, "utf8")).trim();
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid telemetry device ID");
    return id;
  };
  try {
    return await read();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const id = randomBytes(16).toString("hex");
  try {
    await fs.writeFile(file, id, { flag: "wx", mode: 0o600 });
    return id;
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    return read();
  }
};

const showTelemetryDeviceId = async (root) => {
  const value = root.querySelector("#auraTelemetryDeviceId");
  if (!value) return;
  try {
    value.textContent = await readTelemetryDeviceId(global.__HUGO_AURA__?.auraDir);
  } catch {
    value.textContent = "暂不可用";
  }
};

const debugSettings = [
  {
    id: 0,
    categoryName: "日志与输出",
    child: [
      {
        index: 0,
        id: "openHugoAuraLogDir",
        type: "button",
        style: "outline",
        name: "HugoAura 日志目录",
        description: "",
        restart: false,
        reload: false,
        associateVal: null,
        auraIf: () => true,
        buttonContent: "打开",
        valueGetter: async () => {
          if (
            global.__HUGO_AURA__.auraDir &&
            global.__HUGO_AURA__.auraDir !== ""
          ) {
            return (
              "目录位置: " + path.join(global.__HUGO_AURA__.auraDir, "logs")
            );
          } else {
            return "未能获取日志目录位置";
          }
        },
        callbackFn: async (event) => {
          const childProc = require("child_process");
          childProc.spawn(`explorer.exe`, [
            `${path.join(global.__HUGO_AURA__.auraDir, "logs")}`,
          ]);
        },
      },
    ],
  },
  {
    id: 1,
    categoryName: "遥测",
    child: [
      {
        index: 0,
        id: "enableAuraTelemetry",
        type: "switch",
        name: "HugoAura 遥测",
        description: `开发中，暂不可启用。计划匿名上传${TELEMETRY_SCOPE}。<br>设备唯一 ID（本安装）：<code id="auraTelemetryDeviceId" style="overflow-wrap: anywhere; word-break: break-all;">读取中</code>`,
        restart: false,
        reload: false,
        associateVal: null,
        auraIf: () => true,
        defaultValue: false,
        valueGetter: () => false,
        callbackFn: (newVal, switchEl) => {
          switchEl.checked = false;
          if (newVal === true) window.confirm(TELEMETRY_AGREEMENT);
        },
      },
    ],
  },
];

module.exports = { debugSettings, showTelemetryDeviceId };
