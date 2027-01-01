(() => {
  if (window.__HUGO_AURA_CONFIG__?.auraSettings?.liquidUnlockDock !== true ||
      window.__HUGO_AURA_UNLOCK_DOCK__) return;

  // 通过 CommonJS 加载上游 UMD，兼容 Electron 启用 nodeIntegration 的页面。
  const source = new URL("../../vendor/liquid-tabbar/liquid-tabbar.js", document.currentScript.src);
  const LiquidTabbar = require(require("url").fileURLToPath(source));
  const boxSelector = '[class*="authentication__select-box__"]';
  const itemSelector = '[class*="authentication__list__"]';
  const sliderSelector = '[class*="authentication__slider__"]';
  let mounted = null;
  let frame = null;
  let pendingSelection = null;
  let pendingSelectionTimer = null;

  const unmount = () => {
    if (!mounted) return;
    clearTimeout(pendingSelectionTimer);
    pendingSelectionTimer = null;
    pendingSelection = null;
    mounted.observer.disconnect();
    mounted.bar.destroy();
    mounted.nav.remove();
    mounted.box.inert = mounted.wasInert;
    mounted.parent.classList.remove("aura-liquid-unlock");
    mounted = null;
  };

  const sync = () => {
    frame = null;
    if (mounted && (!mounted.box.isConnected || !mounted.nav.isConnected)) unmount();
    const box = mounted?.box || document.querySelector(boxSelector);
    if (!box) return;
    const entries = Array.from(box.querySelectorAll(itemSelector));
    if (!entries.length) {
      unmount();
      return;
    }
    const items = entries.map((entry, index) => ({
      id: String(index),
      label: entry.textContent.trim(),
    }));
    const slider = box.querySelector(sliderSelector);
    const left = Number.parseFloat(slider?.style.left);
    const sliderLeft = Number.isFinite(left) ? left : slider?.offsetLeft;
    const selected = entries.findIndex((entry) => Math.abs(entry.offsetLeft - sliderLeft) < 1);
    const active = selected < 0 ? null : String(selected);

    if (!mounted) {
      const nav = document.createElement("nav");
      nav.className = "aura-unlock-dock";
      nav.setAttribute("aria-label", "解锁方式");
      const parent = box.parentElement;
      parent.appendChild(nav);
      let bar;
      // 转发至原控件的点击层，由原组件完成解锁方式切换。
      const choose = (item) => {
        const index = Number(item.id);
        const entry = box.querySelectorAll(itemSelector)[index];
        if (!entry) return schedule();
        pendingSelection = index;
        clearTimeout(pendingSelectionTimer);
        pendingSelectionTimer = setTimeout(() => {
          pendingSelection = null;
          pendingSelectionTimer = null;
          schedule();
        }, 900);
        (entry.firstElementChild || entry).click();
      };
      try {
        bar = new LiquidTabbar(nav, { items, active, onSelect: choose, onReselect: choose });
      } catch (error) {
        bar?.destroy();
        nav.remove();
        console.error("[HugoAura / Unlock Dock] 初始化失败", error);
        return;
      }
      const observer = new MutationObserver(schedule);
      observer.observe(box, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ["style"],
      });
      mounted = { box, parent, nav, bar, observer, wasInert: box.inert };
      box.inert = true;
      parent.classList.add("aura-liquid-unlock");
      bar.layout();
      return;
    }

    if (pendingSelection !== null) {
      if (selected === pendingSelection) {
        pendingSelection = null;
        clearTimeout(pendingSelectionTimer);
        pendingSelectionTimer = null;
      } else {
        mounted.bar.setActive(String(pendingSelection));
        return;
      }
    }

    const changed = JSON.stringify(items) !== JSON.stringify(mounted.bar.items);
    if (changed) mounted.bar.set({ items, active });
    else if (active !== null && mounted.bar.index !== Number(active)) mounted.bar.setActive(active);
    else if (active === null && mounted.bar.index !== -1) mounted.bar.setActive(active);
  };

  const schedule = () => {
    if (frame === null) frame = requestAnimationFrame(sync);
  };
  // 只处理原选择区的挂载与移除，避免 Dock 自身动画和测量触发循环。
  const observer = new MutationObserver((records) => {
    if (mounted && (!mounted.box.isConnected || !mounted.nav.isConnected)) return schedule();
    const containsBox = (node) => node.nodeType === 1 &&
      (node.matches(boxSelector) || node.querySelector(boxSelector));
    if (records.some((record) => Array.from(record.addedNodes).some(containsBox))) schedule();
  });
  observer.observe(document.body, { childList: true, subtree: true });
  const destroy = () => {
    observer.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    unmount();
    window.removeEventListener("pagehide", destroy);
    delete window.__HUGO_AURA_UNLOCK_DOCK__;
  };
  window.__HUGO_AURA_UNLOCK_DOCK__ = { destroy };
  window.addEventListener("pagehide", destroy);
  sync();
})();
