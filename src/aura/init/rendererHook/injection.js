(() => {
  if (window.__HUGO_AURA_LOADER__) return;
  const findElement = (selectors) => {
    const selectorList = Array.isArray(selectors) ? selectors : [selectors];

    for (const selector of selectorList) {
      if (!selector) continue;

      // "prefix:index__xxx__" => 按 CSS Module 类名前缀模糊匹配,
      // 末尾 hash 随版本变化时依旧命中 (仅遍历含 "index__" 的元素, 开销可控)
      if (selector.startsWith("prefix:")) {
        const prefix = selector.slice("prefix:".length);
        const candidates = document.querySelectorAll("[class*='index__']");
        for (const el of candidates) {
          const cls = String(el.className || "").split(/\s+/);
          if (cls.some((c) => c.startsWith(prefix))) return el;
        }
        continue;
      }

      const element = document.querySelector(selector);
      if (element) return element;
    }

    return null;
  };

  const waitForElement = (selectors, timeout = 5000) => {
    return new Promise((resolve, reject) => {
      const currentElement = findElement(selectors);
      if (currentElement) {
        return resolve(currentElement);
      }

      const observer = new MutationObserver(() => {
        const element = findElement(selectors);
        if (element) {
          observer.disconnect();
          clearTimeout(timer);
          resolve(element);
        }
      });

      observer.observe(document.body, {
        childList: true,
        subtree: true,
      });

      const timer = setTimeout(() => {
        observer.disconnect();
        reject("[HugoAura / UI / Injection] Timeout waiting for element");
      }, timeout);
    });
  };

  const createUILoader = () => {
    const modules = "__TEMPLATE_TARGETS__";
    const containers = new Map();
    const observers = new Map();
    const moduleResources = new Map();
    const pendingLoads = new Map();
    const globalScripts = new Set();
    let globalReady = Promise.resolve();

    const flattenTargets = (targets, parentKey = "") => {
      const flattened = {};

      for (const [key, config] of Object.entries(targets)) {
        const fullKey = parentKey ? `${parentKey}.${key}` : key;
        flattened[fullKey] = { ...config };

        if (
          config.childs &&
          typeof config.childs === "object" &&
          !Array.isArray(config.childs)
        ) {
          const childTargets = flattenTargets(config.childs, fullKey);
          Object.assign(flattened, childTargets);
          delete flattened[fullKey].childs;
        }
      }

      return flattened;
    };

    const flatModules = flattenTargets(modules);

    const createAccessProxy = (originalModules, flatModules) => {
      const createNestedProxy = (target, path = []) => {
        return new Proxy(target, {
          get(target, prop) {
            const currentPath = [...path, prop].join(".");

            if (flatModules[currentPath]) {
              return flatModules[currentPath];
            }

            const value = Reflect.get(target, prop);
            if (typeof value === "object" && value !== null) {
              return createNestedProxy(value, [...path, prop]);
            }

            return value;
          },
          set(target, prop, value) {
            const currentPath = [...path, prop].join(".");

            if (flatModules[currentPath]) {
              flatModules[currentPath] = value;
            }

            return Reflect.set(target, prop, value);
          },
        });
      };

      return createNestedProxy(originalModules);
    };

    const accessibleModules = createAccessProxy(modules, flatModules);

    const insertElement = (target, element, mode = "appendChild") => {
      const elementId = element.id;
      if (document.getElementById(elementId)) {
        console.log(
          `[HugoAura / UI / Warning] Element ${elementId} already exists, skipping insertion`
        );
        return;
      }

      switch (mode) {
        case "insertBefore":
          target.parentNode.insertBefore(element, target);
          break;
        case "insertAfter":
          target.parentNode.insertBefore(element, target.nextSibling);
          break;
        case "appendChild":
        default:
          target.appendChild(element);
      }
    };

    const loadGlobalJS = async () => {
      const scripts = "__TEMPLATE_GLOBAL_JS__";
      await Promise.all(scripts.map(async (scriptPath) => {
        try {
          const script = document.createElement("script");
          script.async = false;
          script.src = `../../aura/${scriptPath}`;
          globalScripts.add(script);
          await new Promise((resolve, reject) => {
            script.onload = resolve;
            script.onerror = reject;
            document.body.appendChild(script);
          });
          console.log(
            `[HugoAura / UI / Global] Loaded global script: ${scriptPath}`
          );
        } catch (err) {
          console.error(
            `[HugoAura / UI / Error] Failed to load global script ${scriptPath}:`,
            err
          );
        }
      }));
    };

    const loadResources = async (resources, type, moduleKey, owned) => {
      if (!resources) return;

      const resourceArray = Array.isArray(resources) ? resources : [resources];

      for (const resource of resourceArray) {
        if (moduleResources.get(moduleKey) !== owned) return;
        if (type === "css") {
          const element = document.createElement("link");
          element.rel = "stylesheet";
          element.href = `../../aura/${resource}`;
          owned.add(element);
          document.head.appendChild(element);
        } else {
          const element = document.createElement("script");
          element.src = `../../aura/${resource}`;
          owned.add(element);
          await new Promise((resolve, reject) => {
            element.onload = resolve;
            element.onerror = () => reject(new Error(`Failed to load ${resource}`));
            document.body.appendChild(element);
          });
        }
        console.log(`[HugoAura / UI / ${moduleKey}] Loaded ${type}: ${resource}`);
      }
    };

    const loader = {
      async loadModule(moduleKey, isRevive = false) {
        const config = flatModules[moduleKey];
        const previous = containers.get(moduleKey);
        if (!config?.active || pendingLoads.has(moduleKey) ||
            (previous && document.contains(previous))) return;

        const token = {};
        pendingLoads.set(moduleKey, token);
        const isCurrent = () => pendingLoads.get(moduleKey) === token && config.active;
        let checkMount;

        try {
          const elementId = `aura-container-${moduleKey.replace(/\./g, "-")}`;
          const container = document.createElement("div");
          container.id = elementId;
          const resources = (isRevive && moduleResources.get(moduleKey)) || new Set();
          moduleResources.set(moduleKey, resources);

          if (config.pageCSS && !isRevive) {
            await loadResources(config.pageCSS, "css", moduleKey, resources);
          }
          if (!isCurrent()) return;

          const response = await fetch(`../../aura/${config.pageURI}`);
          if (!response.ok) throw new Error(`HTTP ${response.status} loading ${config.pageURI}`);
          container.innerHTML = await response.text();
          if (!isCurrent()) return;

          // Navigation can replace the host while the resources are loading.
          let target = await waitForElement(config.pageSelector);
          while (isCurrent() && !document.contains(target)) {
            target = await waitForElement(config.pageSelector);
          }
          if (!isCurrent()) return;
          containers.set(moduleKey, container);
          insertElement(target, container, config.selectorMode);

          if (config.pageScript && !isRevive) {
            if (!config.early) await globalReady;
            if (!isCurrent()) return;
            await loadResources(config.pageScript, "js", moduleKey, resources);
          }
          if (!isCurrent()) return;

          if (isRevive) {
            const onReviveEvent = new CustomEvent(
              `onLoaderElRevive:${moduleKey}`
            );
            document.dispatchEvent(onReviveEvent);
          }

          checkMount = () => {
            if (document.contains(container) || !config.active || pendingLoads.has(moduleKey)) return;
            if (config.revive) {
              this.loadModule(moduleKey, true);
            } else {
              config.active = false;
              this.unloadModule(moduleKey);
            }
          };

          observers.get(moduleKey)?.disconnect();
          const observer = new MutationObserver(checkMount);

          observer.observe(document.body, {
            childList: true,
            subtree: true,
          });

          observers.set(moduleKey, observer);
        } catch (err) {
          if (!isCurrent()) return;
          console.error(
            `[HugoAura / UI / Error] Failed to load module ${moduleKey}:`,
            err
          );
          config.active = false;
          this.unloadModule(moduleKey);
        } finally {
          if (pendingLoads.get(moduleKey) === token) {
            pendingLoads.delete(moduleKey);
            checkMount?.();
          }
        }
      },

      unloadModule(moduleKey) {
        pendingLoads.delete(moduleKey);
        const container = containers.get(moduleKey);
        const observer = observers.get(moduleKey);
        const resources = moduleResources.get(moduleKey);

        if (observer) {
          observer.disconnect();
          observers.delete(moduleKey);
        }

        if (container) {
          container.remove();
          containers.delete(moduleKey);
        }

        if (resources) {
          resources.forEach((element) => element.remove());
          moduleResources.delete(moduleKey);
        }
      },

      handleModuleChange(moduleKey, path = []) {
        const fullPath = [...path, moduleKey].join(".");
        if (path.length === 0 && flatModules[moduleKey].active) {
          this.loadModule(moduleKey);
        } else if (path.length === 0) {
          this.unloadModule(moduleKey);
        } else {
          if (moduleKey === "active") {
            if (flatModules[path[0]].active) {
              this.loadModule(path[0]);
            } else {
              this.unloadModule(path[0]);
            }
          } else {
            this.unloadModule(path[0]);
            this.loadModule(path[0]);
          }
        }
      },
    };

    const createDeepProxy = (target, handler, path = []) => {
      return new Proxy(target, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value === "object" && value !== null) {
            return createDeepProxy(value, handler, [...path, prop]);
          }
          return value;
        },
        set(target, prop, value) {
          console.debug(
            `[HugoAura / UI / Debug] Setting property: ${[...path, prop].join(
              "."
            )}`
          );
          const result = Reflect.set(target, prop, value);
          if (result) {
            handler([...path], prop, value);
          }
          return result;
        },
        deleteProperty(target, prop) {
          console.debug(
            `[HugoAura / UI / Debug] Deleting property: ${[...path, prop].join(
              "."
            )}`
          );
          const result = Reflect.deleteProperty(target, prop);
          if (result) {
            handler([...path], prop, undefined);
          }
          return result;
        },
      });
    };

    const initialLoad = async () => {
      try {
        globalReady = loadGlobalJS();
        await Promise.all(Object.entries(flatModules).filter(([, config]) => config.active)
          .map(([key]) => loader.loadModule(key)));
        await globalReady;
      } catch (err) {
        console.error("[HugoAura / UI / Error] Initial load failed:", err);
      }
    };

    initialLoad();

    return createDeepProxy(accessibleModules, (path, prop, value) => {
      loader.handleModuleChange(prop, path);
    });
  };

  window.__HUGO_AURA_LOADER__ = createUILoader();

  const loadGlobalStyles = async () => {
    const styles = "__TEMPLATE_GLOBAL_STYLES__";
    styles.forEach((style) => {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = `../../aura/${style}`;
      document.head.appendChild(link);
    });
  };

  const init = async () => {
    await loadGlobalStyles();
    __TEMPLATE_ON_LOADED__;
  };

  init().catch((err) =>
    console.error("[HugoAura / UI / Error] Initialization failed:", err)
  );
})();
