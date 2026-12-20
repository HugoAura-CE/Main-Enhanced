const prerequisitePath = "networkRewrite.appearance/keepLoginEntry.enabled";
const enhancementPath = "auraSettings.loginEnhancement";
const keepEntryEnabled = () => global.__HUGO_AURA_CONFIG__.networkRewrite["appearance/keepLoginEntry"].enabled === true;

const easiLoginSettings = [{
  id: 0,
  categoryName: "零刻登录 · EasiLogin",
  child: [
    {
      index: 0,
      id: "keepLoginEntry",
      type: "switch",
      name: "保留登录入口",
      description: "启用后，即使定制配置隐藏登录或设备尚未绑定学校，仍显示管家原有登录入口",
      restart: true,
      reload: false,
      associateVal: [prerequisitePath],
      auraIf: () => true,
      defaultValue: false,
      valueGetter: keepEntryEnabled,
      callbackFn: (value) => {
        if (typeof value !== "boolean") return;
        if (!value) global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement = false;
        global.__HUGO_AURA_CONFIG__.networkRewrite["appearance/keepLoginEntry"].enabled = value;
      },
    },
    {
      index: 1,
      id: "keepLoginOnLock",
      type: "switch",
      name: "保留单点登录，仅手动退出",
      description: "开启后拦截管家的自动注销、锁屏注销和下发的注销消息，仅允许页面手动退出。云端或独立服务使令牌失效时仍需重新登录",
      restart: false,
      reload: false,
      associateVal: ["auraSettings.keepLoginOnLock"],
      auraIf: () => true,
      defaultValue: false,
      valueGetter: () => global.__HUGO_AURA_CONFIG__.auraSettings.keepLoginOnLock,
      callbackFn: (value) => {
        if (typeof value === "boolean") global.__HUGO_AURA_CONFIG__.auraSettings.keepLoginOnLock = value;
      },
    },
    {
      index: 2,
      id: "loginEnhancement",
      type: "switch",
      name: "登录功能增强",
      description: "启用历史账号、快捷登录、账号管理和健康诊断等增强功能。请先开启“保留登录入口”，更改后重启生效",
      restart: true,
      reload: false,
      associateVal: [prerequisitePath, enhancementPath],
      auraIf: () => true,
      auraDisable: () => ({ value: !keepEntryEnabled(), tooltip: "请先开启保留登录入口" }),
      defaultValue: false,
      valueGetter: () => keepEntryEnabled() && global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement === true,
      callbackFn: (value) => {
        if (typeof value !== "boolean") return;
        if (value && !keepEntryEnabled()) throw new Error("请先开启保留登录入口");
        global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement = value;
      },
    },
    {
      index: 3,
      id: "multiAccountSso",
      type: "switch",
      name: "多账号单点登录",
      description: "开启后通过 EasiAgent 同步当前分组最多 6 个账号。关闭时退出全部生效账号并清理单点登录记录，历史账号保留供手动快捷登录。更改即时生效",
      restart: false,
      reload: false,
      associateVal: [prerequisitePath, "auraSettings.loginEnhancement", "auraSettings.multiAccountSso"],
      auraIf: () => true,
      auraDisable: () => ({
        value: !keepEntryEnabled() || global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement !== true,
        tooltip: "请先开启保留登录入口和登录功能增强",
      }),
      defaultValue: false,
      valueGetter: () => global.__HUGO_AURA_CONFIG__.auraSettings.multiAccountSso === true,
      callbackFn: (value) => {
        if (typeof value !== "boolean") return;
        if (value && (!keepEntryEnabled() || global.__HUGO_AURA_CONFIG__.auraSettings.loginEnhancement !== true)) {
          throw new Error("请先开启保留登录入口和登录功能增强");
        }
        global.__HUGO_AURA_CONFIG__.auraSettings.multiAccountSso = value;
      },
    },
    {
      index: 4,
      id: "autoLoginOnStartup",
      type: "switch",
      name: "启动程序自动登录",
      description: "默认关闭。关闭时启动程序会将全部历史账号设为可添加，并清理原有登录状态。开启时恢复上次生效的账号。手动快捷登录仍可使用",
      restart: false,
      reload: false,
      associateVal: ["auraSettings.autoLoginOnStartup"],
      auraIf: () => true,
      defaultValue: false,
      valueGetter: () => global.__HUGO_AURA_CONFIG__.auraSettings.autoLoginOnStartup === true,
      callbackFn: (value) => {
        if (typeof value === "boolean") global.__HUGO_AURA_CONFIG__.auraSettings.autoLoginOnStartup = value;
      },
    },
  ],
}];

module.exports = { easiLoginSettings };
