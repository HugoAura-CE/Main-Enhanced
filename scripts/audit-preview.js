// @ts-check

/**
 * 审计页离线预览 (只读, 仅用于设计评审)
 *
 * 用法:
 *   node scripts/audit-preview.js [日志路径] [输出目录] [宽] [高]
 *
 * 为什么需要它: 管家窗口固定 880x600 且不可拉伸, 而仓库里没有前端测试框架,
 * 光靠读 CSS 无法判断"到底好不好看、会不会溢出"。本脚本把**真实的**样式表
 * (bootstrap + form.css + preferences.css) 与**真实的**渲染函数
 * (auditPageTemplate / rowHtml / detailPaneHtml) 拼成一个静态页面,
 * 再用 Electron 截图, 可同时加载 app.asar 里的默认壁纸。
 *
 * 渲染函数直接从源码 require —— 预览与线上页面不会出现两套 HTML。
 */

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const ui = require("../src/aura/ui/pages/configSubPages/preferences/settings/auditLog.js");

const root = path.join(__dirname, "..");
const cssFiles = [
  "src/aura/ui/bootstrap/bootstrap.min.css",
  "src/aura/ui/css/global.css",
  "src/aura/ui/css/form.css",
  "src/aura/ui/pages/config/css/general.css",
  "src/aura/ui/pages/config/css/operation.css",
  "src/aura/ui/pages/configSubPages/preferences/preferences.css",
];

const DEFAULT_LOG = "C:\\Users\\Administrator\\Desktop\\cloudCommandAudit.log";

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[c]);

/** 读真机日志; 读不到就用内置样本, 保证预览永远可生成 */
const loadEntries = (logPath) => {
  try {
    if (logPath && fs.existsSync(logPath)) {
      const entries = fs
        .readFileSync(logPath, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      if (entries.length > 0) {
        console.log(`样本: 真机日志 ${logPath} (${entries.length} 条)`);
        return entries;
      }
    }
  } catch (err) {
    console.error("读取日志失败, 改用内置样本:", err.message);
  }
  console.log("样本: 内置");
  return [
    {
      ts: new Date().toISOString(),
      source: "wss://127.0.0.1/forward/SeewoHugoHttp/SeewoHugoService",
      channel: "hugoServiceWebsocket",
      channelId: 399,
      url: "/serviceUpgrade/status",
      key: "/serviceUpgrade/status",
      data: { latestVersion: "", localVersion: "1.6.7.4010", status: 0 },
      action: "blocked",
      blocked: true,
      durationMs: 0.14,
      _logType: "cloud",
    },
    {
      ts: new Date(Date.now() - 4000).toISOString(),
      source: "wss://127.0.0.1:51270/forward/SeewoHugoHttp/SeewoWindowBlock",
      channel: "ADBlockWebSocket",
      channelId: 397,
      url: "/record",
      key: "/record",
      data: { blockList: [], suspiciousList: [{ displayName: "LingYun_Class_Widgets" }] },
      action: "logged",
      durationMs: 0.09,
      _logType: "cloud",
    },
    {
      ts: new Date(Date.now() - 9000).toISOString(),
      source: "wss://127.0.0.1/SeewoProxy",
      channel: "proxyWebsocketHost",
      channelId: 390,
      url: null,
      messageType: 1211,
      key: "messageType:1211",
      data: { operationLogId: "1332203055344435200", screenLockStatus: 0 },
      action: "blocked",
      blocked: true,
      durationMs: 0.11,
      _logType: "cloud",
    },
    {
      ts: new Date(Date.now() - 15000).toISOString(),
      source: "wss://127.0.0.1/forward/SeewoHugoHttp/SeewoHugoService",
      channel: "hugoServiceWebsocket",
      channelId: 399,
      url: null,
      messageType: 1004,
      key: "messageType:1004",
      data: { vaildType: 0 },
      action: "logged",
      durationMs: 0.07,
      _logType: "cloud",
    },
    {
      ts: new Date(Date.now() - 21000).toISOString(),
      channel: "screenPeek",
      source: "screenCapture.exe",
      action: "peek_start",
      blocked: false,
      durationMs: 0.06,
      _logType: "peek",
    },
    {
      ts: new Date(Date.now() - 30000).toISOString(),
      source: "screenLockController",
      channel: "screenLockController",
      action: "unlock",
      method: "remote",
      actionOperator: 1,
      operationLogId: "1332203055344435200",
      hadLock: false,
      durationMs: 0.05,
      _logType: "unlock",
    },
    {
      ts: new Date(Date.now() - 45000).toISOString(),
      source: "127.0.0.1:8899",
      channel: "SeewoProxyHTTP",
      url: "/forward/SeewoHugoHttp/api/v1/device/id",
      key: "/forward/SeewoHugoHttp/api/v1/device/id",
      method: "GET",
      httpStatus: 200,
      data: { code: "000000", data: { deviceId: "1202005298766430208" } },
      action: "logged",
      durationMs: 142.35,
      _logType: "http",
    },
    {
      ts: new Date(Date.now() - 60000).toISOString(),
      source: "wss://127.0.0.1/forward/SeewoHugoHttp/SeewoHugoLightAudio",
      channel: "audioWebsocket",
      channelId: 407,
      url: "/lightAudio/device",
      key: "/lightAudio/device",
      data: null,
      action: "logged",
      durationMs: 0.04,
      _logType: "cloud",
    },
  ];
};

const main = () => {
  const logPath = process.argv[2] || DEFAULT_LOG;
  const outDir = process.argv[3] || path.join(root, "Artifacts", "preview");
  const width = Number(process.argv[4] || 864);
  const height = Number(process.argv[5] || 580);

  const entries = loadEntries(logPath);
  // 与线上一致: 旧记录的 URL 形态通道名先归一化
  for (const e of entries) e.channel = ui.shortChannelOf(e.channel);
  entries.sort((a, b) => (new Date(b.ts).getTime() || 0) - (new Date(a.ts).getTime() || 0));

  const mode = process.argv[6] || "audit";
  const shown = entries;
  const showDetail = mode === "detail" && shown.length > 0;
  const rows = shown
    .map((e, i) => ui.rowHtml(e, i, showDetail && i === 0))
    .join("");

  // 第 6 个参数: detail / settings / modal / about，默认预览完整列表。
  const modal =
    mode === "modal" && entries[1] ? ui.detailModalHtml(entries[1]) : "";

  let page;
  if (mode === "about") {
    // 关于子页: 需要 window.process 提供版本号 (真实环境由 Electron 注入)
    global.window = {
      process: { versions: { node: "20.18.3", electron: "31.3.0" } },
    };
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, "package.json"), "utf8")
    );
    global.__HUGO_AURA__ = { version: pkg.version || "dev" };
    const about = require(
      "../src/aura/ui/pages/configSubPages/preferences/settings/about.js"
    );
    page = about.aboutContent;
  } else {
    const channels = Array.from(
      new Set(entries.map((e) => e.channel || e._logType).filter(Boolean))
    ).sort();

    page = ui
      .auditPageTemplate()
      .replace(
        '<select id="auditChannelFilter" class="aura-audit-select" title="按通道筛选">\n            <option value="all">全部通道</option>\n          </select>',
        `<select id="auditChannelFilter" class="aura-audit-select" title="按通道筛选">
            <option value="all">全部通道</option>
            ${channels
              .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
              .join("")}
          </select>`
      )
      .replace('id="auditLiveStatus" hidden', 'id="auditLiveStatus"')
      .replace('id="auditSettingsPanel" class="aura-audit-settings" hidden',
        `id="auditSettingsPanel" class="aura-audit-settings"${mode === "settings" ? "" : " hidden"}`)
      .replace('<span id="auditEventCount">0</span>', `<span id="auditEventCount">${entries.length}</span>`)
      .replace('class="aura-audit-split"', `class="aura-audit-split${showDetail ? " is-detail-open" : ""}"`)
      .replace('aria-labelledby="auditDetailHeading" aria-hidden="true"',
        `aria-labelledby="auditDetailHeading" aria-hidden="${!showDetail}"`)
      .replace(
        '<div id="auditEventList" class="aura-audit-pane-scroll" tabindex="0" aria-label="审计事件列表"></div>',
        `<div id="auditEventList" class="aura-audit-pane-scroll" tabindex="0" aria-label="审计事件列表">${rows || ui.emptyStateHtml()}</div>`
      )
      .replace(
        '<div id="auditDetailBody" class="aura-audit-pane-scroll"></div>',
        `<div id="auditDetailBody" class="aura-audit-pane-scroll">${showDetail ? ui.detailPaneHtml(shown[0]) : ""}</div>`
      )
      .replace(
        '<span id="auditDetailActions" hidden>',
        showDetail ? '<span id="auditDetailActions">' : '<span id="auditDetailActions" hidden>'
      )
      .replace(
        '<span id="auditCountHint" class="aura-audit-count">共 0 条</span>',
        `<span id="auditCountHint" class="aura-audit-count">共 ${entries.length} 条</span>`
      );
  }

  // 预览环境无法用相对路径解析 aura.svg, 改为内联 data URI
  const logoPath = path.join(root, "src", "aura", "ui", "static", "aura.svg");
  const logoDataUri = fs.existsSync(logoPath)
    ? `data:image/svg+xml;base64,${fs.readFileSync(logoPath).toString("base64")}`
    : "";
  if (logoDataUri) {
    page = page.replace(
      /src="\.\.\/\.\.\/aura\/ui\/static\/aura\.svg"/g,
      `src="${logoDataUri}"`
    );
  }

  const css = cssFiles
    .map((f) => {
      const text = fs.readFileSync(path.join(root, f), "utf8").replace(
        /url\("(?:\.\.\/)+(app\.asar\/[^"\r\n]+)"\)/g,
        (_, asset) => `url("${pathToFileURL(path.join(root, asset)).href}")`
      );
      return `<style>\n/* ${f} */\n${text}\n</style>`;
    })
    .join("\n");
  const tabId = mode === "about" ? "about-subpage" : "audit-subpage";
  const preferences = fs.readFileSync(path.join(root,
    "src/aura/ui/pages/configSubPages/preferences/preferences.html"), "utf8");
  const nav = preferences.match(/<ul\b[\s\S]*?<\/ul>/)[0]
    .replace(/class="nav-link active"/, 'class="nav-link"')
    .replace(/aria-selected="true"/, 'aria-selected="false"')
    .replace(new RegExp(`class="nav-link"(\\s+id="${tabId}-tab")`), 'class="nav-link active"$1')
    .replace(new RegExp(`(id="${tabId}-tab"[\\s\\S]*?aria-selected=")false`), "$1true");

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>审计页预览 ${width}x${height}${modal ? " (弹窗打开)" : ""}</title>
${css}
<style>
  /* 模拟管家窗口: 固定尺寸、不可拉伸 */
  html, body { margin: 0; padding: 0; background: #fff; }
  body {
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    font-family: system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  #preview-scroll { height: 100%; opacity: 1; overflow-x: hidden; }
  /* 静态截图: 关掉入场动画, 否则会截到半透明中间态 */
  .aura-audit-modal, .aura-audit-modal-card { animation: none !important; }
</style>
</head>
<body>
<div id="preview-root" class="aura-config-page-root">
  <div id="preview-scroll" class="aura-config-page-subpage-container">${nav}<div id="${tabId}">${page}</div></div>
  ${modal}
</div>
</body>
</html>`;

  fs.mkdirSync(outDir, { recursive: true });
  const suffix = mode === "audit" ? "" : `-${mode}`;
  const outFile = path.join(
    outDir,
    `audit-preview-${width}x${height}${suffix}.html`
  );
  fs.writeFileSync(outFile, html, "utf8");
  console.log(`已生成: ${outFile}`);
};

main();
