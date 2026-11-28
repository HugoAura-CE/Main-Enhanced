const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = (file) => fs.readFileSync(path.join(__dirname, "../src/aura", file), "utf8");
const configKey = "Aura.UI.Assistant.Config";
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const requests = [];
  const scripts = [];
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
          queueMicrotask(() => child.onload());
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
    }))
    .replace('"__TEMPLATE_GLOBAL_JS__"', "[]")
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
    document, requests, scripts, errors,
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
