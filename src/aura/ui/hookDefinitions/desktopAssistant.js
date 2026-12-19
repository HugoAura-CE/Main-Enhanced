// @ts-check

/**
 * @type {import("../../types/render/uiHook").UIHookConfig}
 */
const def = {
  targets: {},
  globalStyles: ["ui/css/global.css"],
  globalJS: ["ui/js/global.js", "ui/js/pageGlobal/desktopAssistant.js", "ui/js/pageGlobal/accountSwitcher.js", "ui/js/pageGlobal/primaryAccountDisplay.js"],
  onLoaded: `
    console.log('[HugoAura / UI / Hooks / Desktop Assistant] Page loaded.');
  `,
};

module.exports = def;
