const defaults = require("./default.json");
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const forbidden = new Set(["__proto__", "constructor", "prototype"]);

function copyJson(value) {
  if (Array.isArray(value)) return value.map(copyJson);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !forbidden.has(key))
    .map(([key, entry]) => [key, copyJson(entry)]));
}

function merge(defaultValue, value) {
  if (isObject(defaultValue)) {
    if (!isObject(value)) throw new Error("INVALID_CONFIG_STRUCTURE");
    const entries = Object.entries(defaultValue);
    if (!entries.length) return copyJson(value); // Dynamic maps, e.g. plugin permissions.
    return Object.fromEntries(entries.map(([key, entry]) => [
      key, has(value, key) ? merge(entry, value[key]) : copyJson(entry),
    ]));
  }
  if (Array.isArray(defaultValue)) {
    if (!Array.isArray(value) || value.some((item) => defaultValue.length && typeof item !== typeof defaultValue[0])) {
      throw new Error("INVALID_CONFIG_STRUCTURE");
    }
  } else if (typeof value !== typeof defaultValue) {
    throw new Error("INVALID_CONFIG_STRUCTURE");
  }
  return copyJson(value);
}

function normalizeImportedConfig(config) {
  const result = merge(defaults, config);
  const { settingsPasswordEnabled, settingsPasswordWithSalt } = result.auraSettings;
  if (settingsPasswordEnabled &&
      (!has(config.auraSettings, "settingsPasswordWithSalt") ||
       settingsPasswordWithSalt === defaults.auraSettings.settingsPasswordWithSalt ||
       !(/^[a-f\d]{128}$/i.test(settingsPasswordWithSalt) ||
         /^pbkdf2:v1:(?:[1-9]\d{5}|1000000):[\w-]{22}:[\w-]{43}$/.test(settingsPasswordWithSalt)))) {
    throw new Error("INVALID_CONFIG_STRUCTURE");
  }
  return result;
}

module.exports = { normalizeImportedConfig };
