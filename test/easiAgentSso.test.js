const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { EasiAgentSso, appIdFor, requestAgent } = require("../src/aura/mainProcess/easiAgentSso");

const account = (index) => ({ userId: `user${index}`, token: `token-${index}`, nickName: `账号${index}`,
  userName: `teacher${index}`, photoUrl: `https://example.invalid/${index}.png`, health: "ok" });

function nativeProtocol() {
  const entries = new Map();
  const calls = [];
  const request = async (port, method, route, data) => {
    calls.push({ port, method, route, data });
    if (port !== 24302) throw new Error("not listening");
    if (route === "/saveData") { entries.set(data.pt_appid, { ...data }); return; }
    if (route === "/deleteData") { entries.delete(data.pt_appid); return; }
    if (route === "/getData/SSOLOGIN") {
      return [...entries.values()].map(({ pt_token, ...entry }) => entry);
    }
    return { pt_token: entries.get(route.split("/").pop())?.pt_token || "" };
  };
  return { entries, calls, request, client: new EasiAgentSso({ request }) };
}

test("原生SSO端口发现、六账号独立Cookie回读、头像与重复同步", async () => {
  const { client, entries, calls } = nativeProtocol();
  const selected = Array.from({ length: 6 }, (_, index) => account(index));
  const result = await client.sync(selected, async () => true);
  assert.equal(result.published, 6);
  assert.equal(result.port, 24302);
  assert.equal(entries.size, 6);
  assert.equal(entries.get(appIdFor("user1")).pt_photourl, selected[1].photoUrl);
  const writes = calls.filter((call) => call.method === "POST").length;
  await client.sync(selected.slice().reverse(), async () => true);
  assert.equal(calls.filter((call) => call.method === "POST").length, writes);
  assert.deepEqual(calls.slice(0, 3).map((call) => call.port), [24300, 24301, 24302]);
  selected[1].token = "renewed-token";
  await client.sync(selected, async () => true);
  assert.equal(entries.get(appIdFor("user1")).pt_token, "renewed-token");
  assert.equal(entries.size, 6);
});

test("分组变化只删除本功能发布的条目，保留其他应用SSO", async () => {
  const { client, entries } = nativeProtocol();
  entries.set("SeewoService", { pt_type: "SSOLOGIN", pt_appid: "SeewoService", pt_userid: "other", pt_token: "native-token" });
  await client.sync([account(1), account(2)], async () => true);
  await client.sync([account(2)], async () => true);
  assert.deepEqual([...entries.keys()], ["SeewoService", appIdFor("user2")]);
  await client.sync([], async () => true);
  assert.deepEqual([...entries.keys()], ["SeewoService"]);
});

test("复用原生应用已有的同身份凭据，清理重复的自有条目", async () => {
  const { client, entries, calls } = nativeProtocol();
  const selected = account(1);
  await client.sync([selected], async () => true);
  entries.set("SeewoService", { pt_type: "SSOLOGIN", pt_appid: "SeewoService",
    pt_userid: selected.userId, pt_token: selected.token });
  const start = calls.length;
  assert.equal((await client.sync([selected], async () => true)).published, 1);
  assert.deepEqual([...entries.keys()], ["SeewoService"]);
  assert.equal(calls.slice(start).filter((call) => call.method === "POST").length, 0);
});

test("原生身份旧凭据不会被另发一条同账号记录，对齐最新凭据后复用", async () => {
  const { client, entries } = nativeProtocol();
  const selected = account(1);
  entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: selected.userId, pt_token: "old-token" });
  await assert.rejects(client.sync([selected], async () => true), /凭据尚未更新/);
  assert.equal(entries.has(appIdFor(selected.userId)), false);
  await client.ensureNativePrimary(selected, async (value) => {
    entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: value.userId, pt_token: value.token });
  }, async () => true);
  await client.sync([selected], async () => true);
  assert.equal(entries.size, 1);
  assert.equal(entries.get("SeewoService").pt_token, selected.token);
});

test("空分组退出原生身份时使用当前凭据且保留其他应用，快照过期则取消", async () => {
  const { client, entries } = nativeProtocol();
  entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: "user1", pt_token: "new-token" });
  entries.set("OtherApp", { pt_appid: "OtherApp", pt_userid: "other", pt_token: "other-token" });
  const logout = async (value) => {
    assert.equal(value.userId, "user1");
    assert.equal(value.token, "new-token");
    entries.delete("SeewoService");
  };
  assert.equal((await client.clearNative(logout, async () => false)).cancelled, true);
  assert.equal(entries.has("SeewoService"), true);
  await client.clearNative(logout, async () => true);
  assert.deepEqual([...entries.keys()], ["OtherApp"]);
});

test("多账号禁用原生登录身份后对齐主账号并清除被禁用账号", async () => {
  const { client, entries } = nativeProtocol();
  const primary = account(1), secondary = account(2);
  entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: secondary.userId, pt_token: secondary.token });
  entries.set("OtherApp", { pt_appid: "OtherApp", pt_userid: primary.userId, pt_token: primary.token });
  await client.sync([primary, secondary], async () => true);
  await client.ensureNativePrimary(primary, async (entry) => {
    entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: entry.userId, pt_token: entry.token });
  }, async () => true);
  await client.sync([primary], async () => true);
  assert.ok(![...entries.values()].some((entry) => entry.pt_userid === secondary.userId));
  assert.equal(entries.get("OtherApp").pt_token, primary.token);
  assert.equal(entries.get("SeewoService").pt_userid, primary.userId);
});

test("历史账号退出同时清理原生与增强记录，保留其他应用", async () => {
  const { client, entries } = nativeProtocol();
  const selected = account(1);
  entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: selected.userId, pt_token: selected.token });
  entries.set("OtherApp", { pt_appid: "OtherApp", pt_userid: "unrelated", pt_token: "other-token" });
  entries.set(appIdFor(selected.userId), { pt_appid: appIdFor(selected.userId), pt_userid: selected.userId });
  let logouts = 0;
  await client.removeAccount(selected.userId, async () => { logouts++; entries.delete("SeewoService"); });
  assert.equal(logouts, 1);
  assert.deepEqual([...entries.keys()], ["OtherApp"]);
  await client.removeAccount(selected.userId, () => assert.fail("重复退出不发送原生退出"));
});

test("SSO 删除请求未生效时清理操作明确失败，允许重新尝试", async () => {
  const { entries, request } = nativeProtocol();
  const appId = appIdFor("user1");
  entries.set(appId, { pt_appid: appId, pt_userid: "user1" });
  const client = new EasiAgentSso({ request: (...args) => args[1] === "DELETE" ? undefined : request(...args) });
  await assert.rejects(client.sync([], async () => true), /清理完成/);
  await assert.rejects(client.removeAccount("user1"), /清理完成/);
  assert.ok(entries.has(appId));
});

test("关闭多账号时经原生链路恢复主账号，反复切换和重启均清理自有残留", async () => {
  const { client, entries, request } = nativeProtocol();
  const selected = [account(1), account(2)];
  entries.set("OtherApp", { pt_appid: "OtherApp", pt_userid: "unrelated", pt_token: "other-token" });
  let restores = 0;
  const restore = async (primary) => {
    restores++;
    entries.set("SeewoService", { pt_appid: "SeewoService", pt_userid: primary.userId, pt_token: primary.token });
  };
  for (const primary of selected) {
    await client.sync(selected, async () => true);
    const restarted = new EasiAgentSso({ request });
    await restarted.restoreSingle(primary, restore, async () => true);
    assert.deepEqual([...entries.keys()].sort(), ["OtherApp", "SeewoService"]);
    assert.equal(entries.get("SeewoService").pt_userid, primary.userId);
    assert.equal(entries.get("OtherApp").pt_token, "other-token");
  }
  assert.equal(restores, 2);
  await client.restoreSingle(selected[1], restore, async () => true);
  assert.equal(restores, 2);
});

test("主账号恢复失败或模式发生变化时保留待清理凭据，允许重试", async () => {
  const { client, entries } = nativeProtocol();
  const primary = account(1);
  await client.sync([primary, account(2)], async () => true);
  await assert.rejects(client.restoreSingle(primary, async () => { throw new Error("gateway unavailable"); },
    async () => true), /gateway unavailable/);
  assert.equal(entries.size, 2);
  let current = true;
  const result = await client.restoreSingle(primary, async () => { current = false; }, async () => current);
  assert.equal(result.cancelled, true);
  assert.equal(entries.size, 2);
});

test("未验证、待补凭据和失效账号不发布，已有条目保留到用户移出分组", async () => {
  const { client, entries } = nativeProtocol();
  await client.sync([account(1)], async () => true);
  const result = await client.sync([{ ...account(1), health: "expired" },
    { ...account(2), needsCredentials: true }, { ...account(3), health: "unknown" },
    { ...account(4), userId: "password:placeholder" }], async () => true);
  assert.equal(result.published, 0);
  assert.equal(entries.size, 1);
  await assert.rejects(client.sync(Array.from({ length: 7 }, (_, i) => account(i)), async () => true), /6/);
  await assert.rejects(client.sync([account(1), account(1)], async () => true), /独立账号/);
});

test("分组变更取消未完成写入，回读身份或Cookie不匹配时同步失败", async () => {
  const { client, entries, request } = nativeProtocol();
  const cancelled = await client.sync([account(1)], async () => false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(entries.size, 0);
  const mismatched = new EasiAgentSso({ request: async (...args) => {
    const result = await request(...args);
    return args[2].startsWith("/getData/SSOLOGIN/") ? { pt_token: "wrong-token" } : result;
  } });
  await assert.rejects(mismatched.sync([account(1)], async () => true), /凭据回读不匹配/);
  const wrongIdentity = new EasiAgentSso({ request: async (...args) => {
    const result = await request(...args);
    return args[2] === "/getData/SSOLOGIN" ? result.map((entry) => ({ ...entry, pt_userid: "wrong-user" })) : result;
  } });
  await assert.rejects(wrongIdentity.sync([account(1)], async () => true), /账号写入后回读不匹配/);
});

test("HTTP传输识别原生空列表与Cookie令牌，校验请求头及DELETE请求体", async (t) => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, headers: req.headers, body });
      if (req.url === "/getData/SSOLOGIN") res.end(JSON.stringify({ statusCode: "500", message: "no available data" }));
      else {
        res.setHeader("Set-Cookie", ["other=value", "pt_token=fixture-token;Domain=.seewo.com; Path=/; HttpOnly"]);
        res.end(JSON.stringify({ statusCode: "200", message: "success" }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  assert.deepEqual(await requestAgent(port, "GET", "/getData/SSOLOGIN"), []);
  assert.deepEqual(await requestAgent(port, "GET", "/getData/SSOLOGIN/HugoAura123"), { pt_token: "fixture-token" });
  const removal = { pt_type: "SSOLOGIN", pt_appid: "HugoAura123" };
  await requestAgent(port, "DELETE", "/deleteData", removal);
  assert.deepEqual(JSON.parse(requests[2].body), removal);
  assert.equal(requests[0].headers.host, `local.id.seewo.com:${port}`);
  assert.equal(requests[0].headers.referer, "https://campus.seewo.com");
});
