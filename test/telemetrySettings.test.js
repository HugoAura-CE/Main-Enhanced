const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const defaults = require("../src/aura/init/shared/default.json");
const { debugSettings, showTelemetryDeviceId } = require("../src/aura/ui/pages/configSubPages/preferences/settings/debug");

const toggle = debugSettings.flatMap(({ child }) => child)
  .find(({ id }) => id === "enableAuraTelemetry");

test("telemetry agreement is a preview and cannot enable telemetry", (t) => {
  const previous = [global.window, global.__HUGO_AURA_CONFIG__];
  t.after(() => { [global.window, global.__HUGO_AURA_CONFIG__] = previous; });
  assert.equal(defaults.auraSettings.telemetry.enabled, false);
  const config = JSON.parse(JSON.stringify(defaults));
  config.auraSettings.errorReporting = { enabled: true };
  config.auraSettings.telemetry.enabled = true;
  global.__HUGO_AURA_CONFIG__ = config;
  const snapshot = JSON.stringify(config);
  assert.equal(toggle.valueGetter(), false);

  const switchEl = { checked: true };
  for (const answer of [true, false]) {
    let shown = 0;
    global.window = { confirm: (message) => {
      shown++;
      assert.match(message, /软件配置、错误信息和使用情况/);
      assert.match(message, /匿名上传/);
      assert.equal(switchEl.checked, false);
      return answer;
    } };
    switchEl.checked = true;
    toggle.callbackFn(true, switchEl);
    assert.equal(shown, 1);
    assert.equal(switchEl.checked, false);
    toggle.callbackFn(false, switchEl);
    assert.equal(shown, 1);
    assert.equal(JSON.stringify(config), snapshot);
  }
});

test("device ID is local, stable across renders and distinct for separate installations", async (t) => {
  const previous = global.__HUGO_AURA__;
  t.after(() => { global.__HUGO_AURA__ = previous; });
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "aura-telemetry-test-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const value = { textContent: "" };
  const root = { querySelector: (selector) => {
    assert.equal(selector, "#auraTelemetryDeviceId");
    return value;
  } };
  global.__HUGO_AURA__ = { auraDir: base };
  await showTelemetryDeviceId(root);
  const first = value.textContent;
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.equal(await fs.readFile(path.join(base, ".telemetry-device-id"), "utf8"), first);
  await showTelemetryDeviceId(root);
  assert.equal(value.textContent, first);

  global.__HUGO_AURA__.auraDir = await fs.mkdtemp(path.join(base, "second-"));
  await showTelemetryDeviceId(root);
  assert.match(value.textContent, /^[0-9a-f]{32}$/);
  assert.notEqual(value.textContent, first);
  global.__HUGO_AURA__.auraDir = path.join(base, "missing");
  await showTelemetryDeviceId(root);
  assert.equal(value.textContent, "暂不可用");
});
