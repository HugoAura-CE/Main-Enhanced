const isLoginEnhancementEnabled = (config = global.__HUGO_AURA_CONFIG__) =>
  config?.networkRewrite?.["appearance/keepLoginEntry"]?.enabled === true &&
  config?.auraSettings?.loginEnhancement === true;

module.exports = { isLoginEnhancementEnabled };
