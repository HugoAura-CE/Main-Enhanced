(() => {
  const config = window.__HUGO_AURA_CONFIG__;
  if (config?.networkRewrite?.["appearance/keepLoginEntry"]?.enabled !== true ||
      config?.auraSettings?.loginEnhancement !== true) return;
  if (window.__auraAccountSwitcherInstalled) return;
  window.__auraAccountSwitcherInstalled = true;
  const ipc = require("electron").ipcRenderer;
  const mount = () => {
    document.querySelectorAll('[class*="loginEntry__login-modal__"]').forEach((menu) => {
      if (menu.querySelector(".aura-account-switch")) return;
      const logout = Array.from(menu.children).find((node) => node.textContent.trim() === "退出登录");
      if (!logout) return;
      // 原生退出按钮使用绝对定位的透明点击层，需要限制在退出行内。
      logout.style.position = "relative";
      const row = logout.cloneNode(false);
      row.style.cssText += ";position:relative;-webkit-app-region:no-drag";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "aura-account-switch";
      button.textContent = "切换账号";
      button.style.cssText = "display:block;position:relative;width:100%;height:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;line-height:inherit;-webkit-app-region:no-drag";
      button.onclick = async (event) => {
        event.stopPropagation();
        if (button.disabled) return;
        button.disabled = true;
        try {
          const result = await ipc.invoke("$aura.loginHistory.openPage");
          if (!result.success) throw new Error(result.error);
          ipc.send("windowMessage", {
            windowName: window.windowName,
            eventName: "windowControl",
            data: { typeName: "new", windowName: "login" },
            crossWindowName: null,
          });
        } catch (error) {
          console.error("[HugoAura / Login] Failed to open account switcher", error);
          window.alert("无法打开历史账号，请重试");
        } finally {
          button.disabled = false;
        }
      };
      row.appendChild(button);
      menu.insertBefore(row, logout);
    });
  };
  mount();
  new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
})();
