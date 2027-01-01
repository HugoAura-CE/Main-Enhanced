/// Rewrite rules basic config section begins ///

const type = "networkRequest";

const urlPattern = "api/v1/serviceUpgrade/upgradeLastVersion";

/// End of the rewrite rules basic config section ///

const requestHook = () => {
  if (global.__HUGO_AURA_CONFIG__?.auraSettings?.disableUpdate !== true) return;
  return { redirectURL: "https://127.0.255.255:1145/" };
};

module.exports = { type, urlPattern, requestHook };
