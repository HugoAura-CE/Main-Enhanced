(() => {
  const config = window.__HUGO_AURA_CONFIG__;
  if (config?.networkRewrite?.["appearance/keepLoginEntry"]?.enabled !== true ||
      config?.auraSettings?.loginEnhancement !== true) return;
  const mount = () => {
    if (document.getElementById("aura-login-history")) return;
    const content = document.querySelector('[class*="login__content__"]');
    if (!content) return false;
    content.classList.toggle("aura-login-content", true);
    const ipc = require("electron").ipcRenderer;
    const element = (tag, text, className) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      if (className) node.className = className;
      return node;
    };
    const button = (text, action, className) => {
      const node = element("button", text, className);
      node.type = "button";
      node.onclick = action;
      return node;
    };
    const field = (parent, title, type = "text") => {
      const label = element("label", title, "aura-history-field");
      const input = element("input");
      input.type = type;
      input.maxLength = type === "password" ? 128 : 300;
      if (type === "password") input.autocomplete = "off";
      label.appendChild(input);
      if (type === "search") label.className += " aura-search";
      parent.appendChild(label);
      return input;
    };
    const iconButton = (label, icon, action) => {
      const node = button(label, action, "aura-history-icon-action");
      node.dataset.icon = icon;
      node.title = label;
      node.setAttribute("aria-label", label);
      return node;
    };
    const choice = (parent, title, options) => {
      const label = element("label", title, "aura-history-field");
      const select = element("select");
      options.forEach(([value, text]) => {
        const option = element("option", text); option.value = value; select.appendChild(option);
      });
      label.appendChild(select); parent.appendChild(label);
      return select;
    };
    const panel = element("section");
    panel.id = "aura-login-history";
    panel.setAttribute("aria-label", "历史账号");
    const status = element("p", "", "aura-history-status");
    status.setAttribute("role", "status");
    const heading = element("div", "", "aura-history-heading");
    heading.dataset.pageKey = "accounts";
    const pageTitle = element("h2", "历史账号");
    const viewport = element("div", "", "aura-history-viewport");
    const pages = new Map();
    const navigation = [];
    let currentPage = "accounts";
    const createPage = (key, title) => {
      const page = element("section", "", "aura-history-page");
      page.dataset.page = key;
      page.setAttribute("aria-label", title);
      page.hidden = key !== "accounts";
      pages.set(key, { page, title });
      viewport.appendChild(page);
      return page;
    };
    const showPage = (key, remember = true) => {
      if (key === currentPage) return;
      if (remember) navigation.push(currentPage);
      const previous = pages.get(currentPage).page;
      previous.querySelectorAll('input[type="password"], textarea').forEach((input) => { input.value = ""; });
      currentPage = key;
      heading.dataset.pageKey = key;
      pages.forEach(({ page }, pageKey) => { page.hidden = pageKey !== key; });
      pageTitle.textContent = pages.get(key).title;
      back.hidden = key === "accounts";
      featureEntry.hidden = key !== "accounts";
      viewport.scrollTop = 0;
    };
    const back = button("返回", () => showPage(navigation.pop() || "accounts", false), "aura-history-back");
    back.hidden = true;
    back.dataset.navigation = "true";
    const featureEntry = button("功能与设置", () => showPage("features"), "aura-history-menu");
    featureEntry.dataset.navigation = "true";
    heading.append(back, pageTitle, featureEntry);
    panel.append(heading, status, viewport);
    const accountsPage = createPage("accounts", "历史账号");
    const features = createPage("features", "功能与设置");
    features.className += " aura-history-feature-grid";
    const toolbar = element("div", "", "aura-history-actions");
    const list = element("div");
    const search = field(accountsPage, "搜索账号、备注或标签", "search");
    search.placeholder = "搜索账号、备注或标签";
    search.setAttribute("aria-label", search.placeholder);
    const importActions = element("div", "", "aura-history-actions");
    importActions.appendChild(iconButton("导入数据", "import", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      const result = await invoke("importCookies", { pin });
      if (result.canceled) return;
      await load();
      status.textContent = `已导入 ${result.added} 个账号，跳过 ${result.skipped} 个已有账号，请检查后使用。`;
    })));
    accountsPage.appendChild(importActions);
    accountsPage.append(toolbar, list);
    const pinDialog = element("form", "", "aura-history-pin-dialog");
    pinDialog.hidden = true;
    pinDialog.setAttribute("role", "dialog");
    pinDialog.setAttribute("aria-modal", "true");
    pinDialog.setAttribute("aria-label", "账号切换口令");
    pinDialog.appendChild(element("h2", "账号切换口令"));
    const pinInput = field(pinDialog, "请输入口令", "password");
    const pinActions = element("div", "", "aura-history-actions");
    const pinSubmit = button("确定", () => {});
    pinSubmit.type = "submit";
    pinActions.append(pinSubmit, button("取消", () => finishPin(null)));
    pinDialog.appendChild(pinActions);
    let resolvePin;
    let focusBeforePin;
    const finishPin = (value) => {
      pinDialog.hidden = true;
      pinInput.value = "";
      if (focusBeforePin) focusBeforePin.focus();
      const resolve = resolvePin;
      resolvePin = null;
      if (resolve) resolve(value);
    };
    pinDialog.onsubmit = (event) => { event.preventDefault(); finishPin(pinInput.value); };
    pinDialog.onkeydown = (event) => { if (event.key === "Escape") finishPin(null); };

    const tabs = element("div");
    tabs.id = "aura-login-tabs";
    tabs.setAttribute("role", "tablist");
    const showHistory = (show) => {
      panel.hidden = !show;
      content.classList.toggle("aura-show-login-history", show);
      standardTab.setAttribute("aria-selected", String(!show));
      historyTab.setAttribute("aria-selected", String(show));
    };
    const standardTab = button("扫码 / 账号登录", () => showHistory(false));
    let historyOpened = false;
    const historyTab = button("历史账号", () => {
      showHistory(true);
      navigation.length = 0;
      showPage("accounts", false);
      run(async () => {
        if (historyOpened && data.settings.rotationEnabled) await invoke("nextGroup");
        historyOpened = true;
        await load();
      });
    });
    standardTab.setAttribute("role", "tab");
    historyTab.setAttribute("role", "tab");
    tabs.append(standardTab, historyTab);
    content.append(tabs, panel, pinDialog);
    showHistory(false);

    let data = { accounts: [], records: [], settings: {} };
    let busy = false;
    const setBusy = (value) => {
      busy = value;
      panel.querySelectorAll("button, input, select, textarea").forEach((node) => {
        if (node.dataset.navigation === "true") return;
        node.disabled = value || node.dataset.boundary === "true";
      });
      panel.setAttribute("aria-busy", String(value));
    };
    const invoke = async (method, arg) => {
      const result = await ipc.invoke(`$aura.loginHistory.${method}`, arg);
      if (!result?.success) throw new Error(result?.error || "历史账号操作失败");
      return result.data;
    };
    const run = async (operation) => {
      if (busy) return;
      setBusy(true);
      status.classList.toggle("is-error", false);
      try { await operation(); }
      catch (error) {
        status.classList.toggle("is-error", true);
        status.textContent = error.message || "操作失败，请重试";
      }
      finally { setBusy(false); }
    };
    const askPin = () => {
      if (!data.settings.pinEnabled) return Promise.resolve("");
      focusBeforePin = document.activeElement;
      pinDialog.hidden = false;
      pinInput.focus();
      return new Promise((resolve) => { resolvePin = resolve; });
    };
    const time = (value) => value ? new Date(value).toLocaleString() : "尚无记录";
    const healthText = { ok: "上次检查可用", expired: "需要重新登录", error: "检查异常，可重试", unknown: "待检查" };
    const renderAccounts = () => {
      list.textContent = "";
      const query = search.value.trim().toLowerCase();
      const accounts = data.accounts.filter((account) =>
        [account.userId, account.nickName, account.userName, account.remark, ...(account.tags || [])]
          .join(" ").toLowerCase().includes(query));
      const activeIds = new Set(data.group?.activeIds || data.accounts.slice(0, 6).map((account) => account.userId));
      const effectiveIds = new Set(data.group?.effectiveIds || [...activeIds]);
      const primaryId = data.settings.primaryUserId;
      accounts.sort((a, b) => Number(effectiveIds.has(b.userId)) - Number(effectiveIds.has(a.userId)) ||
        Number(b.userId === primaryId) - Number(a.userId === primaryId));
      let section;
      if (!accounts.length) list.appendChild(element("p", data.accounts.length ? "没有匹配的账号" : "暂无历史账号，请先切换到扫码 / 账号登录。", "aura-history-empty"));
      accounts.forEach((account) => {
        const active = activeIds.has(account.userId);
        const effective = effectiveIds.has(account.userId);
        if (section !== effective) {
          section = effective;
          list.appendChild(element("h3", effective ? "已生效" : "可添加账号", "aura-history-divider"));
        }
        const row = element("article", "", "aura-history-row");
        row.draggable = true;
        row.dataset.userId = account.userId;
        row.ondragstart = (event) => {
          if (busy || event.target.closest("button, input, select, textarea")) { event.preventDefault(); return; }
          event.dataTransfer.setData("text/plain", account.userId);
          event.dataTransfer.effectAllowed = "move";
        };
        row.ondragover = (event) => { if (!busy) event.preventDefault(); };
        row.ondrop = (event) => {
          event.preventDefault();
          const id = event.dataTransfer.getData("text/plain");
          if (id === account.userId || !data.accounts.some((entry) => entry.userId === id)) return;
          run(async () => {
            const userIds = data.accounts.map((entry) => entry.userId).filter((value) => value !== id);
            const after = event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
            userIds.splice(userIds.indexOf(account.userId) + Number(after), 0, id);
            await invoke("reorder", { userIds }); await load();
          });
        };
        const name = account.remark || account.nickName || account.userName || account.userId;
        const profile = element("div", "", "aura-history-profile");
        const avatar = element("span", "", "aura-history-avatar");
        const initials = element("span", Array.from(String(name).trim())[0], "aura-history-avatar-initials");
        avatar.appendChild(initials);
        avatar.setAttribute("aria-hidden", "true");
        const photoUrl = String(account.photoUrl || "").trim().replace(/^\/\//, "https://");
        if (/^https?:\/\//i.test(photoUrl)) {
          const image = element("img");
          image.alt = "";
          image.referrerPolicy = "no-referrer";
          image.draggable = false;
          image.onload = () => { avatar.classList.add("has-image"); initials.hidden = true; };
          image.onerror = () => { image.remove(); avatar.classList.remove("has-image"); initials.hidden = false; };
          avatar.appendChild(image);
          image.src = photoUrl;
        }
        const identity = element("div", "", "aura-history-identity");
        identity.appendChild(element("strong", name, "aura-history-name"));
        if (account.userId === primaryId) identity.appendChild(element("span", "主账号", "aura-history-health"));
        const identifier = account.userName || account.userId;
        if (identifier !== name) identity.appendChild(element("p", identifier));
        if (account.tags?.length) identity.appendChild(element("p", account.tags.join(" · "), "aura-history-tags"));
        const health = element("span", healthText[account.health] || healthText.unknown, "aura-history-health");
        health.dataset.state = account.health;
        profile.append(avatar, identity, health);
        row.appendChild(profile);
        if (account.checkedAt) row.appendChild(element("p", "上次检查 " + time(account.checkedAt)));
        const detail = element("div");
        detail.className = "aura-history-account-details";
        detail.appendChild(element("p", `凭据保存 ${time(account.credentialSavedAt)}\n最近续期 ${time(account.refreshedAt)}`, "aura-history-times"));
        if (account.nextRetryAt > Date.now()) detail.appendChild(element("p", `下次后台重试 ${time(account.nextRetryAt)}`));
        if (account.lifetime?.samples) {
          const hours = (value) => (value / 3600000).toFixed(1);
          detail.appendChild(element("p", `本机观测 ${account.lifetime.samples} 次` +
            (account.lifetime.successAge ? `，曾在 ${hours(account.lifetime.successAge)} 小时后校验成功` : "，尚无成功观测") +
            (account.lifetime.failedAge ? `，曾在 ${hours(account.lifetime.failedAge)} 小时后失效` : "") + "。服务端有效期以实际校验为准。"));
        }
        const actions = element("div", "", "aura-history-actions");
        const loginAccount = () => run(async () => {
          const pin = await askPin();
          if (pin === null) return;
          status.textContent = "正在校验账号，请稍候…";
          await invoke("login", { userId: account.userId, pin });
          status.textContent = "已同步登录账号";
          ipc.send("windowMessage", { windowName: window.windowName, eventName: "windowControl",
            data: { typeName: "close", windowName: window.windowName }, crossWindowName: null });
        });
        actions.appendChild(button("快捷登录", loginAccount, "aura-history-login"));
        const loginButton = actions.children[actions.children.length - 1];
        loginButton.dataset.boundary = String(!active);
        loginButton.disabled = !active;
        if (account.userId !== primaryId) {
          actions.appendChild(iconButton("设为主账号", "primary", () => run(async () => {
            const pin = await askPin(); if (pin === null) return;
            await invoke("setPrimary", { userId: account.userId, pin });
            await load();
          })));
        }
        const detailActions = element("div", "", "aura-history-actions");
        detailActions.appendChild(iconButton("检查", "check", () => run(() => checkAccounts(account.userId, false))));
        detailActions.appendChild(iconButton("刷新凭据", "refresh", () => run(() => checkAccounts(account.userId, true))));
        detailActions.appendChild(iconButton("导出 Cookie", "export", () => run(() => exportCookies(account.userId))));
        detailActions.appendChild(iconButton("重新登录", "reauth", () => {
          showHistory(false);
          status.textContent = `请登录 ${name}，同一账号登录成功后会更新原记录。`;
          reauth.textContent = status.textContent;
          reauth.hidden = false;
        }));
        const editor = element("div", "", "aura-history-editor");
        editor.hidden = true;
        const remark = field(editor, "账号备注");
        remark.maxLength = 80;
        remark.value = account.remark || "";
        const tagsInput = field(editor, "标签，用逗号分隔");
        tagsInput.value = (account.tags || []).join("，");
        const editActions = element("div", "", "aura-history-actions");
        editActions.append(button("保存", () => run(async () => {
          await invoke("edit", { userId: account.userId, remark: remark.value, tags: tagsInput.value });
          await load();
        })), button("取消", () => { editor.hidden = true; }));
        editor.appendChild(editActions);
        detailActions.appendChild(iconButton("编辑备注与标签", "edit", () => { editor.hidden = !editor.hidden; }));
        const membership = button(active ? "−" : "+", () => run(async () => {
          const pin = await askPin(); if (pin === null) return;
          await invoke("activation", { userId: account.userId, active: !active, pin }); await load();
        }), "aura-history-membership");
        membership.title = active ? "不加入分组" : "添加进分组";
        membership.setAttribute("aria-label", membership.title);
        membership.dataset.boundary = String(account.userId === primaryId);
        membership.disabled = account.userId === primaryId;
        row.appendChild(membership);
        detailActions.appendChild(iconButton(account.hasPassword ? "更新保存密码" : "保存账号密码", "password", () => {
          passwordTarget = account.userId;
          passwordName.value = account.loginName || account.userName || "";
          passwordRemark.value = account.remark || "";
          showPage("password");
          passwordValue.focus();
        }));
        const remove = iconButton("退出登录", "remove", () => run(async () => {
          const pin = await askPin();
          if (pin === null) return;
          await invoke("remove", { userId: account.userId, pin });
          await load();
        }));
        remove.setAttribute("aria-label", `退出登录 ${name}`);
        detailActions.appendChild(remove);
        row.append(detail, actions, detailActions, editor);
        list.appendChild(row);
      });
    };
    search.value = "";
    search.oninput = renderAccounts;

    const checkAccounts = async (userId, refresh) => {
      status.textContent = refresh ? "正在刷新凭据，请稍候…" : "正在检查账号，请稍候…";
      const result = await invoke("check", { userId, refresh });
      await load();
      status.textContent = `处理完成，成功 ${result.success} 个，失败 ${result.failed} 个，跳过 ${result.skipped} 个。`;
    };
    toolbar.append(button("刷新列表", () => run(load)),
      button("检查全部", () => run(() => checkAccounts(undefined, false))),
      button("刷新全部凭据", () => run(() => checkAccounts(undefined, true))));

    const logs = createPage("records", "登录记录");
    const recordAccount = choice(logs, "筛选账号", [["", "全部账号"]]);
    const recordSource = choice(logs, "筛选来源", [["", "全部来源"], ["capture", "账号登录 / 同步"],
      ["quick", "快捷登录"], ["password", "密码账号"], ["check", "账号检查"], ["refresh", "手动刷新"],
      ["background", "后台刷新"], ["shutdown", "退出前刷新"]]);
    const onlyFailedLabel = element("label", "只看失败", "aura-history-checkbox");
    const onlyFailed = element("input");
    onlyFailed.type = "checkbox";
    onlyFailedLabel.appendChild(onlyFailed);
    const records = element("div", "", "aura-history-records");
    const renderRecords = () => {
      records.textContent = "";
      const sources = { capture: "账号登录 / 同步", quick: "快捷登录", password: "密码账号", check: "账号检查", refresh: "手动刷新", background: "后台刷新", shutdown: "退出前刷新" };
      const filtered = (data.records || []).filter((record) => (!onlyFailed.checked || !record.success) &&
        (!recordAccount.value || record.userId === recordAccount.value) && (!recordSource.value || record.source === recordSource.value));
      if (!filtered.length) records.appendChild(element("p", "暂无记录"));
      filtered.slice(0, 50).forEach((record) => {
        records.appendChild(element("p", `${time(record.at)} · ${record.name}\n${sources[record.source] || "账号操作"} · ${record.detail}`));
      });
    };
    onlyFailed.onchange = renderRecords;
    recordAccount.onchange = recordSource.onchange = renderRecords;
    logs.append(onlyFailedLabel, records, button("清空记录", () => run(async () => {
      await invoke("clearRecords");
      await load();
    })));

    const settings = createPage("refresh", "刷新与分组");
    const autoLabel = element("label", "后台自动刷新凭据", "aura-history-checkbox");
    const autoRefresh = element("input");
    autoRefresh.type = "checkbox";
    autoLabel.appendChild(autoRefresh);
    settings.append(autoLabel, element("p", "令牌账号每 15 分钟、保存密码的账号每 6 小时尝试续期。启动后进行首检，正常退出前限时刷新。失效账号降频重试。"));
    autoRefresh.onchange = () => run(async () => {
      const value = autoRefresh.checked;
      const pin = await askPin();
      try { if (pin !== null) await invoke("settings", { pin, autoRefresh: value }); }
      finally { await load(); }
    });
    const rotationLabel = element("label", "账号分组轮换", "aura-history-checkbox");
    const rotation = element("input"); rotation.type = "checkbox"; rotationLabel.appendChild(rotation);
    settings.append(rotationLabel, element("p", "开启后，再次进入历史账号页会轮到下一组，也可手动切换。每次快捷登录均由你选择账号。"));
    const groupSize = choice(settings, "每组账号数", [["6", "6 个"], ["4", "4 个"]]);
    const saveGroupSettings = () => run(async () => {
      const value = rotation.checked, size = Number(groupSize.value);
      const pin = await askPin();
      try { if (pin !== null) await invoke("settings", { pin, rotationEnabled: value, groupSize: size }); }
      finally { await load(); }
    });
    rotation.onchange = groupSize.onchange = saveGroupSettings;
    const groupStatus = element("p");
    const nextGroup = button("切换下一组", () => run(async () => { await invoke("nextGroup"); await load(); }));
    toolbar.append(groupStatus, nextGroup);
    const pinPage = createPage("pin", "切换口令");
    const currentPin = field(pinPage, "当前切换口令（首次设置可留空）", "password");
    const newPin = field(pinPage, "新切换口令（6 至 128 位）", "password");
    const confirmPin = field(pinPage, "再次输入新口令", "password");
    const pinStatus = element("p");
    pinPage.appendChild(pinStatus);
    const settingsActions = element("div", "", "aura-history-actions");
    settingsActions.append(button("保存切换口令", () => run(async () => {
      if (newPin.value.length < 6 || newPin.value !== confirmPin.value) throw new Error("新口令至少 6 位，且两次输入应一致");
      await invoke("settings", { pin: currentPin.value, newPin: newPin.value });
      currentPin.value = newPin.value = confirmPin.value = "";
      await load();
      status.textContent = "切换口令已保存";
    })), button("关闭切换口令", () => run(async () => {
      await invoke("settings", { pin: currentPin.value, newPin: "" });
      currentPin.value = newPin.value = confirmPin.value = "";
      await load();
    })));
    pinPage.appendChild(settingsActions);
    const transferPage = createPage("transfer", "导入与导出");
    const importChoices = element("div", "", "aura-history-actions");
    importChoices.append(button("CSV 批量导入", () => showPage("csv")),
      button("添加密码账号", () => showPage("password")));
    transferPage.appendChild(importChoices);
    const packagePassword = field(transferPage, "账号包口令（6 至 128 位）", "password");
    const packageConfirm = field(transferPage, "确认账号包口令（导出时填写）", "password");
    transferPage.appendChild(element("p", "账号包包含登录凭据。导入会保留本机已有账号，新增账号需要检查后使用。"));
    const transfers = element("div", "", "aura-history-actions");
    const transfer = async (method) => {
      if (packagePassword.value.length < 6) throw new Error("账号包口令至少 6 位");
      if (method === "export" && packagePassword.value !== packageConfirm.value) throw new Error("两次账号包口令不一致");
      const pin = await askPin();
      if (pin === null) return;
      try {
        const result = await invoke(method, { pin, password: packagePassword.value });
        await load();
        if (result.canceled) return;
        status.textContent = method === "export" ? "加密账号包已导出" : `已导入 ${result.added} 个账号，跳过 ${result.skipped} 个已有账号。`;
      } finally { packagePassword.value = packageConfirm.value = ""; }
    };
    transfers.append(button("导出加密账号包", () => run(() => transfer("export"))),
      button("导入账号包", () => run(() => transfer("import"))));
    const exportCookies = async (userId) => {
      const pin = await askPin(); if (pin === null) return;
      const result = await invoke("exportCookies", { pin, userId });
      if (!result.canceled) status.textContent = "账号 Cookie 已导出";
    };
    transfers.appendChild(button("导出全部账号 Cookie", () => run(() => exportCookies())));
    transferPage.appendChild(element("p", "Cookie 以明文 JSON 导出，包含账号登录凭据，请妥善保管。"));
    transfers.appendChild(button("导入参考项目账号包", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      try {
        const result = await invoke("importReference", { pin, password: packagePassword.value });
        await load();
        if (!result.canceled) status.textContent = `新增 ${result.added}，更新 ${result.updated}，跳过 ${result.skipped}，需重新登录 ${result.needsCredentials}。`;
      } finally { packagePassword.value = packageConfirm.value = ""; }
    })));
    transferPage.appendChild(element("p", "支持参考项目 .swalcfg、加密账号包及 config.json。加密包填写原口令，原配置会读取同目录 credential.key 和 Sessions，无法解密的账号需重新登录。"));
    transferPage.appendChild(transfers);

    const passwordSection = createPage("password", "添加或更新密码账号");
    let passwordTarget;
    const passwordName = field(passwordSection, "登录账号"); passwordName.maxLength = 256;
    const passwordValue = field(passwordSection, "账号密码", "password");
    const passwordRemark = field(passwordSection, "备注（可选）"); passwordRemark.maxLength = 80;
    passwordSection.appendChild(element("p", "保存时通过服务端验证，凭据使用本机 Windows 用户加密。需要验证码时请使用原登录页面。"));
    const passwordActions = element("div", "", "aura-history-actions");
    passwordActions.append(button("验证并保存密码账号", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      try {
        await invoke("savePassword", { pin, userId: passwordTarget, loginName: passwordName.value,
          password: passwordValue.value, remark: passwordRemark.value });
        passwordTarget = undefined; passwordName.value = passwordRemark.value = "";
        await load(); status.textContent = "密码账号已验证并加密保存";
      } finally { passwordValue.value = ""; }
    })), button("改为新增账号", () => {
      passwordTarget = undefined; passwordName.value = passwordValue.value = passwordRemark.value = "";
      passwordName.focus();
    }));
    passwordSection.appendChild(passwordActions);
    const csvPage = createPage("csv", "CSV 批量导入");
    const csvLabel = element("label", "批量账号，每行填写账号,密码,备注（备注可选）", "aura-history-field");
    const csv = element("textarea"); csv.rows = 4; csv.maxLength = 4 * 1024 * 1024;
    csv.autocomplete = "off"; csv.spellcheck = false;
    csvLabel.appendChild(csv); csvPage.appendChild(csvLabel);
    csvPage.appendChild(element("p", "批量导入后按需检查或快捷登录。相同登录账号会更新保存的密码和备注。"));
    const csvActions = element("div", "", "aura-history-actions");
    const csvImport = async (method) => {
      const pin = await askPin(); if (pin === null) return;
      try {
        const result = await invoke(method, { pin, content: csv.value });
        await load();
        if (!result.canceled) status.textContent = `新增 ${result.added}，更新 ${result.updated}，可在账号列表中检查。`;
      } finally { csv.value = ""; }
    };
    csvActions.append(button("导入填写内容", () => run(() => csvImport("pasteCsv"))),
      button("选择 CSV 文件导入", () => run(() => csvImport("importCsv"))));
    csvPage.appendChild(csvActions);

    const backups = createPage("backups", "历史账号备份与恢复");
    backups.appendChild(element("p", "自动备份保留最近 30 天内的 12 份。恢复会替换历史账号和记录，当前切换口令及刷新设置继续生效。"));
    const backupList = element("div");
    const refreshBackups = async (pin) => {
      const entries = await invoke("listBackups", { pin });
      backupList.textContent = "";
      if (!entries.length) backupList.appendChild(element("p", "暂无备份"));
      entries.forEach((entry) => {
        const row = element("div", "", "aura-history-backup");
        row.appendChild(element("p", `${time(entry.at)} · ${entry.reason === "manual" ? "手动备份" : entry.reason === "restore" ? "恢复前备份" : "自动备份"}`));
        row.appendChild(button("恢复这份备份", () => run(async () => {
          const value = await askPin(); if (value === null) return;
          const result = await invoke("restoreBackup", { pin: value, name: entry.name });
          await load(); status.textContent = `已恢复 ${result.restored} 个历史账号`;
        })));
        backupList.appendChild(row);
      });
    };
    const backupActions = element("div", "", "aura-history-actions");
    backupActions.append(button("查看备份", () => run(async () => {
      const pin = await askPin(); if (pin !== null) await refreshBackups(pin);
    })), button("立即备份", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      await invoke("createBackup", { pin }); await refreshBackups(pin); status.textContent = "已创建加密备份";
    })));
    backups.append(backupActions, backupList);

    const diagnostics = createPage("diagnostics", "快捷登录健康诊断");
    diagnostics.appendChild(element("p", "检查本机凭据加密、原程序账号模块、账号服务网络与已保存凭据。诊断导出仅含状态和计数。"));
    const diagnosticResult = element("div");
    const diagnosticActions = element("div", "", "aura-history-actions");
    diagnosticActions.append(button("运行健康诊断", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      status.textContent = "正在诊断，请稍候…";
      const report = await invoke("diagnose", { pin });
      diagnosticResult.textContent = "";
      report.items.forEach((entry) => diagnosticResult.appendChild(element("p", `${entry.ok ? "通过" : "待处理"} · ${entry.name}\n${entry.detail}`)));
      await load(); status.textContent = "快捷登录诊断已完成";
    })), button("导出脱敏诊断", () => run(async () => {
      const pin = await askPin(); if (pin === null) return;
      const result = await invoke("exportDiagnostics", { pin });
      if (!result.canceled) status.textContent = "脱敏诊断已导出";
    })));
    diagnostics.append(diagnosticActions, diagnosticResult);
    const menuLabels = { password: "密码账号", backups: "备份与恢复", diagnostics: "健康诊断" };
    ["password", "csv", "records", "refresh", "pin", "transfer", "backups", "diagnostics"].forEach((key) => {
      const entry = button(menuLabels[key] || pages.get(key).title, () => {
        if (key === "password") {
          passwordTarget = undefined;
          passwordName.value = passwordRemark.value = "";
        }
        showPage(key);
      }, "aura-history-feature");
      entry.dataset.pageKey = key;
      entry.title = pages.get(key).title;
      entry.dataset.navigation = "true";
      features.appendChild(entry);
    });
    const reauth = element("p", "", "aura-history-reauth");
    reauth.hidden = true;
    content.appendChild(reauth);
    const load = async () => {
      data = await invoke("list");
      data.settings = data.settings || {};
      status.textContent = data.warning || (data.sso?.ok === false ? data.sso.detail : "");
      status.classList.toggle("is-error", !!status.textContent);
      autoRefresh.checked = data.settings.autoRefresh === true;
      rotation.checked = data.settings.rotationEnabled === true;
      groupSize.value = String(data.settings.groupSize || 6);
      groupStatus.textContent = data.group ? `当前第 ${data.group.index + 1} / ${data.group.count} 组` : "";
      groupStatus.hidden = nextGroup.hidden = !data.settings.rotationEnabled;
      nextGroup.dataset.boundary = String(!data.settings.rotationEnabled || (data.group?.count || 1) <= 1);
      const selectedAccount = recordAccount.value;
      recordAccount.textContent = "";
      const recordNames = new Map(data.accounts.map((entry) => [entry.userId, entry.remark || entry.nickName || entry.userName || entry.userId]));
      (data.records || []).forEach((entry) => { if (entry.userId && !recordNames.has(entry.userId)) recordNames.set(entry.userId, entry.name); });
      [["", "全部账号"], ...recordNames].forEach(([value, text]) => {
        const option = element("option", text); option.value = value; recordAccount.appendChild(option);
      });
      recordAccount.value = recordNames.has(selectedAccount) ? selectedAccount : "";
      pinStatus.textContent = data.settings.pinEnabled ? "切换口令已启用" : "切换口令未启用";
      renderAccounts();
      renderRecords();
    };
    const openRequestedHistory = async () => {
      try {
        const result = await ipc.invoke("$aura.loginHistory.takeNavigation");
        if (result?.success && result.data === true) historyTab.click();
      } catch (error) {
        console.error("[HugoAura / Login] Failed to read account navigation", error);
      }
    };
    ipc.on("$aura.loginHistory.openPage", openRequestedHistory);
    window.addEventListener("unload", () => ipc.removeListener("$aura.loginHistory.openPage", openRequestedHistory), { once: true });
    openRequestedHistory();
    return true;
  };
  if (mount() !== false) return;
  const observer = new MutationObserver(() => {
    if (mount() !== false) observer.disconnect();
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();
