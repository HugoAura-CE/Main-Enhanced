const type = "localResource";
const urlPattern = "vendor.js";

const ruleFn = (originalContent, ruleConfig) => {
  if (!ruleConfig.enabled) return originalContent;

  // 仅移除登录组件的显示条件, 沿用原有登录窗口和用户状态处理。
  const entryGuard = /window\.CUSTOM_CONFIG\.hideLogin\s*\?\s*null\s*:\s*[$\w]+\s*&&\s*(?=[$\w]+(?:\.[$\w]+)*\.createElement\(\s*["']div["']\s*,\s*\{\s*className\s*:\s*["']loginEntry__login-entry__)/g;
  const content = originalContent.replace(entryGuard, "");
  if (content === originalContent) {
    console.warn(
      "[HugoAura / KeepLoginEntry] Login entry anchor not found in vendor.js."
    );
  }
  return content;
};

module.exports = { type, urlPattern, ruleFn };
