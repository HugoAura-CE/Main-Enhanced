(() => {
  const config = window.__HUGO_AURA_CONFIG__;
  if (config?.networkRewrite?.["appearance/keepLoginEntry"]?.enabled !== true ||
      config?.auraSettings?.loginEnhancement !== true || window.__auraPrimaryDisplayInstalled) return;
  window.__auraPrimaryDisplayInstalled = true;
  const ipc = require("electron").ipcRenderer;
  const originalValues = new WeakMap();
  let profile = null;
  let requestVersion = 0;
  const replaceValue = (node, read, write, value) => {
    const current = read(node);
    let previous = originalValues.get(node);
    if (!previous || current !== previous.applied) previous = { original: current };
    const next = value === null ? previous.original : value;
    if (current !== next) write(node, next);
    previous.applied = next;
    originalValues.set(node, previous);
  };
  const render = () => {
    document.querySelectorAll('[class*="loginEntry__login-entry__"]').forEach((entry) => {
      const label = entry.querySelector('[class*="loginEntry__login-modal__"] > p');
      if (label) {
        const texts = Array.from(label.childNodes).filter((node) => node.nodeType === 3);
        const name = texts[texts.length - 1];
        if (name) replaceValue(name, (node) => node.nodeValue, (node, value) => { node.nodeValue = value; },
          profile ? (texts.length === 1 ? "用户：" : "") + profile.nickName : null);
      }
      const avatar = entry.querySelector('[class*="loginEntry__avatar__"] img');
      if (avatar) replaceValue(avatar, (node) => node.getAttribute("src"),
        (node, value) => { if (value === null) node.removeAttribute("src"); else node.setAttribute("src", value); },
        /^https?:\/\//i.test(profile?.photoUrl || "") ? profile.photoUrl : null);
    });
  };
  const refresh = async () => {
    const version = ++requestVersion;
    try {
      const result = await ipc.invoke("$aura.loginHistory.primaryProfile");
      if (!result.success || version !== requestVersion) return;
      profile = result.data;
      render();
    } catch (error) {
      console.error("[HugoAura / Login] Failed to load primary profile", error);
    }
  };
  const observer = new MutationObserver(render);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["src"] });
  ipc.on("$aura.loginHistory.primaryChanged", refresh);
  window.addEventListener("unload", () => {
    observer.disconnect();
    ipc.removeListener("$aura.loginHistory.primaryChanged", refresh);
  }, { once: true });
  refresh();
})();
