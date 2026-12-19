const installEarlyInjection = (ipcRenderer, execute) => {
  ipcRenderer.on("$aura.ui.initialize", (_event, source) => {
    if (typeof source !== "string") return;
    try { execute(source); }
    catch (error) {
      console.error("[HugoAura / UI] Early initialization failed, awaiting fallback", error);
    }
  });
};

module.exports = { installEarlyInjection };
