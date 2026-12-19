const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = (file) => fs.readFileSync(path.join(__dirname, "../src/aura", file), "utf8");
const configKey = "Aura.UI.Assistant.Config";
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup({ globalScripts = [], modules = {}, manualScripts = false } = {}) {
  const requests = [];
  const scripts = [];
  const scriptElements = [];
  const errors = [];
  const observers = new Set();
  const body = node();
  const head = node();
  let root = node();
  body.appendChild(root);

  function node(tagName) {
    return {
      children: [],
      parentNode: null,
      appendChild(child) {
        child.remove();
        child.parentNode = this;
        this.children.push(child);
        if (child.tagName === "script") {
          scripts.push(child.src);
          scriptElements.push(child);
          if (!manualScripts) queueMicrotask(() => child.onload());
        }
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
        this.parentNode = null;
      },
      tagName,
    };
  }

  const contains = (element) => {
    while (element && element !== body && element !== head) element = element.parentNode;
    return !!element;
  };
  const document = {
    body, head, contains,
    createElement: node,
    querySelector: () => contains(root) ? root : null,
    getElementById: (id) => root.children.find((child) => child.id === id),
  };
  const window = {};
  vm.runInNewContext(source("init/rendererHook/injection.js")
    .replace('"__TEMPLATE_TARGETS__"', JSON.stringify({
      [configKey]: {
        active: false, pageSelector: "#root", pageURI: "config.html",
        pageCSS: "config.css", pageScript: "config.js",
      },
      ...modules,
    }))
    .replace('"__TEMPLATE_GLOBAL_JS__"', JSON.stringify(globalScripts))
    .replace('"__TEMPLATE_GLOBAL_STYLES__"', "[]")
    .replace("__TEMPLATE_ON_LOADED__", ""), {
    document, window, setTimeout, clearTimeout,
    console: { log() {}, debug() {}, error(...args) { errors.push(args); } },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    fetch: () => new Promise((resolve) => requests.push((ok = true) =>
      resolve({ ok, status: ok ? 200 : 404, text: async () => "<main>Settings</main>" }))),
  });

  const global = { __HUGO_AURA_UI_FUNCTIONS__: {}, __HUGO_AURA_LOADER__: window.__HUGO_AURA_LOADER__ };
  vm.runInNewContext(source("ui/pages/headerIcon/headerIcon.js"), {
    global: Object.assign(global, { __HUGO_AURA_CONFIG__: { auraSettings: {
      uiAccessMethod: { showEntryIcon: true, fallbackAccessMethods: {} },
    } } }),
    document: { addEventListener() {} },
  });
  return {
    open: global.__HUGO_AURA_UI_FUNCTIONS__.headerIcon.showAuraConfig,
    config: window.__HUGO_AURA_LOADER__[configKey],
    document, requests, scripts, scriptElements, errors,
    movePage() {
      const previous = root;
      previous.remove();
      root = node();
      body.appendChild(root);
      for (const observer of [...observers]) observer.callback();
      return previous;
    },
    get root() { return root; },
  };
}

test("opening Aura settings during navigation uses the replacement root and mounts once", async () => {
  const ui = setup();
  ui.open();
  await flush();
  const oldRoot = ui.movePage();
  ui.open();
  ui.config.active = true;
  assert.equal(ui.requests.length, 1);
  ui.requests[0]();
  await flush();
  assert.equal(oldRoot.children.length, 0);
  assert.equal(ui.root.children.length, 1);
  assert.equal(ui.document.head.children.length, 1);
  assert.deepEqual(ui.scripts, ["../../aura/config.js"]);
  assert.deepEqual(ui.errors, []);
});

test("a detached or failed settings mount does not block opening again", async () => {
  const ui = setup();
  ui.open();
  await flush();
  ui.requests[0](false);
  await flush();
  assert.equal(ui.config.active, false);
  assert.equal(ui.document.head.children.length, 0);
  ui.open();
  await flush();
  ui.requests[1]();
  await flush();
  ui.movePage();
  assert.equal(ui.config.active, false);
  ui.open();
  await flush();
  ui.requests[2]();
  await flush();
  assert.equal(ui.root.children.length, 1);
  assert.equal(ui.document.head.children.length, 1);
  assert.equal(ui.scripts.length, 2);
});

test("a superseded load cannot overwrite a newer settings mount", async () => {
  const ui = setup();
  ui.open();
  await flush();
  ui.config.active = false;
  ui.open();
  await flush();
  ui.requests[1]();
  await flush();
  ui.requests[0]();
  await flush();
  assert.equal(ui.root.children.length, 1);
  assert.equal(ui.document.head.children.length, 1);
  assert.equal(ui.scripts.length, 1);
});

test("settings script can be injected twice in the same document", () => {
  const stopAtMount = new Error("stop at DOM initialization");
  const context = vm.createContext({
    global: {
      __HUGO_AURA_UI_FUNCTIONS__: {}, __HUGO_AURA_UI_REACTIVES__: {},
      __HUGO_AURA_CONFIG__: { auraSettings: { appearance: { appBar: {} } } },
    },
    document: {
      getElementsByClassName: () => [],
      getElementById(id) {
        if (id === "auraConfigPageAppBarVerticalHr") return null;
        throw stopAtMount;
      },
    },
  });
  const script = new vm.Script(source("ui/pages/config/config.js"));
  for (let i = 0; i < 2; i++) {
    assert.throws(() => script.runInContext(context), (error) => error === stopAtMount);
  }
});

test("enhancement entry mounts while global resources load, dependent scripts await them", async () => {
  const ui = setup({
    globalScripts: ["global.js", "bootstrap.js"], manualScripts: true,
    modules: {
      Entry: { active: true, early: true, pageSelector: "#root", pageURI: "entry.html", pageScript: "entry.js" },
      Dependent: { active: true, pageSelector: "#root", pageURI: "dependent.html", pageScript: "dependent.js" },
    },
  });
  assert.deepEqual(ui.scripts, ["../../aura/global.js", "../../aura/bootstrap.js"]);
  assert.ok(ui.scriptElements.every((script) => script.async === false));
  assert.equal(ui.requests.length, 2);
  ui.requests.forEach((resolve) => resolve());
  await flush();
  assert.equal(ui.root.children.length, 2);
  assert.ok(ui.scripts.includes("../../aura/entry.js"));
  assert.ok(!ui.scripts.includes("../../aura/dependent.js"));
  ui.scriptElements[0].onload();
  await flush();
  assert.ok(!ui.scripts.includes("../../aura/dependent.js"));
  ui.scriptElements[1].onload();
  await flush();
  assert.ok(ui.scripts.includes("../../aura/dependent.js"));
  for (const script of ui.scriptElements.slice(2)) script.onload();
  await flush();
  assert.deepEqual(ui.errors, []);
});

test("preload accepts early initialization and standard injection remains idempotent", () => {
  const EventEmitter = require("node:events");
  const { installEarlyInjection } = require("../src/aura/init/rendererHook/earlyInjection");
  const ipc = new EventEmitter();
  const received = [];
  installEarlyInjection(ipc, (script) => received.push(script));
  ipc.emit("$aura.ui.initialize", {}, "trusted-main-script");
  ipc.emit("$aura.ui.initialize", {}, { unexpected: true });
  assert.deepEqual(received, ["trusted-main-script"]);
  const context = {
    window: { __HUGO_AURA_LOADER__: {} },
    document: new Proxy({}, { get() { assert.fail("duplicate injection must leave the mounted UI intact"); } }),
  };
  vm.runInNewContext(source("init/rendererHook/injection.js"), context);
});

test("DOM-ready initializes the preload loader before the standard injection resolves", async () => {
  const EventEmitter = require("node:events");
  const { installEarlyInjection } = require("../src/aura/init/rendererHook/earlyInjection");
  const ipc = new EventEmitter();
  let styleCount = 0;
  const renderer = vm.createContext({
    window: {},
    document: { createElement: () => ({}), head: { appendChild() { styleCount++; } } },
    console: { log() {}, debug() {}, error() { assert.fail("renderer initialization failed"); } },
  });
  installEarlyInjection(ipc, (script) => vm.runInContext(script, renderer));
  const main = vm.createContext({
    module: { exports: {} }, require,
    __dirname: path.join(__dirname, "../src/aura/init/rendererHook"),
    console: { log() {}, debug() {}, error() { assert.fail("main initialization failed"); } },
  });
  main.global = main;
  let flushed = 0;
  main.__HUGO_AURA__ = { hookedWindows: new Map(), flushPendingIpcMessages() { flushed++; } };
  vm.runInContext(source("init/rendererHook/uiHooksManager.js"), main);
  const webContents = new EventEmitter();
  let finishStandard;
  webContents.send = (channel, script) => ipc.emit(channel, {}, script);
  webContents.executeJavaScript = (script) => new Promise((resolve) => {
    finishStandard = () => { vm.runInContext(script, renderer); resolve(); };
  });
  const manager = new main.module.exports();
  manager.handleWindowHook(webContents, { targets: {}, globalStyles: ["global.css"] }, "assistant");
  webContents.emit("dom-ready");
  assert.ok(renderer.window.__HUGO_AURA_LOADER__);
  assert.equal(styleCount, 1);
  assert.equal(flushed, 0);
  const firstLoader = renderer.window.__HUGO_AURA_LOADER__;
  finishStandard();
  await flush();
  assert.equal(renderer.window.__HUGO_AURA_LOADER__, firstLoader);
  assert.equal(styleCount, 1);
  assert.equal(flushed, 1);
});
