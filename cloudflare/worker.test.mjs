import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, {
  MonitorCoordinator,
  canonicalQuery,
  parseAccounts,
  currentMonthRange,
  signedRpc,
  trafficBytesFromResponse,
  billingRows,
} from "./worker.mjs";

const account = {
  name: "test-instance",
  accessKeyId: "test-ak",
  accessKeySecret: "test-secret",
  region: "cn-hangzhou",
  instanceId: "i-test123",
  trafficLimit: 10,
};

function mockBssResponse(action) {
  if (action === "QueryBill") {
    return Response.json({
      Success: true,
      Code: "Success",
      Data: {
        TotalCount: 1,
        Items: { Item: [{ PretaxAmount: "1.23", PretaxGrossAmount: "2.50", DeductedByCoupons: "0.80", DeductedByCashCoupons: "0.10", DeductedByPrepaidCard: "0.37", Currency: "CNY" }] },
      },
    });
  }
  if (action === "QueryAccountBalance") {
    return Response.json({ Success: true, Code: "200", Message: "success", Data: { AvailableAmount: "12.34", Currency: "CNY" } });
  }
  return null;
}

function mockAlibabaFetch(actionLog = []) {
  return async (url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    actionLog.push(action);
    if (action === "ListCdtInternetTraffic") {
      return Response.json({ TrafficDetails: [{ Traffic: String(2.25 * 1024 ** 3) }] });
    }
    if (action === "DescribeInstances") {
      return Response.json({ Instances: { Instance: [{ Status: "Running", Cpu: 2, Memory: 4096, PublicIpAddress: { IpAddress: ["203.0.113.9"] } }] } });
    }
    const bss = mockBssResponse(action);
    if (bss) return bss;
    throw new Error(`Unexpected action ${action} at ${url}`);
  };
}

test("canonical query sorts keys and RFC3986-encodes values", () => {
  assert.equal(canonicalQuery({ z: "a b", a: "!*()'" }), "a=%21%2A%28%29%27&z=a%20b");
});

test("signed RPC sends a valid Alibaba HMAC-SHA1 signature", async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (_url, init) => {
    captured = init;
    return Response.json({ RequestId: "test" });
  };
  try {
    await signedRpc({
      accessKeyId: "test-ak",
      accessKeySecret: "test-secret",
      action: "DescribeInstances",
      version: "2014-05-26",
      endpoint: "https://ecs.cn-hangzhou.aliyuncs.com/",
      parameters: { RegionId: "cn-hangzhou" },
      now: new Date("2026-01-02T03:04:05.000Z"),
      nonce: "fixed-nonce",
    });
    const form = new URLSearchParams(captured.body);
    const values = Object.fromEntries(form.entries());
    const signature = values.Signature;
    delete values.Signature;
    const stringToSign = `POST&%2F&${encodeURIComponent(canonicalQuery(values))}`;
    const expected = createHmac("sha1", "test-secret&").update(stringToSign).digest("base64");
    assert.equal(signature, expected);
    assert.equal(values.Timestamp, "2026-01-02T03:04:05Z");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parses account configuration and rejects invalid configuration", () => {
  assert.equal(parseAccounts(JSON.stringify([account])).length, 1);
  assert.throws(() => parseAccounts("not-json"), /valid JSON/);
  assert.throws(() => parseAccounts("[]"), /non-empty/);
  assert.throws(() => parseAccounts(JSON.stringify([{ ...account, trafficLimit: 0 }])), /trafficLimit/);
});

test("builds a UTC current-month traffic window", () => {
  assert.deepEqual(currentMonthRange(new Date("2026-12-17T11:23:45.000Z")), {
    StartTime: "2026-12-01T00:00Z",
    EndTime: "2026-12-17T11:23Z",
  });
});

test("requires traffic-scope confirmation and rejects multiple action targets per AK", () => {
  const repeated = [{ ...account, enableActions: true }, { ...account, instanceId: "i-test456", enableActions: true }];
  assert.throws(() => parseAccounts(JSON.stringify(repeated)), /Only one enableActions=true target/);
  assert.equal(parseAccounts(JSON.stringify([{ ...account, enableActions: true, trafficScopeConfirmed: false }])).length, 1);
});

test("rejects invalid control action flag types", () => {
  assert.throws(() => parseAccounts(JSON.stringify([{ ...account, enableControlActions: "true" }])), /enableControlActions/);
});

test("normalizes traffic detail response shapes and rejects missing totals", () => {
  assert.equal(trafficBytesFromResponse({ TrafficDetails: [{ Traffic: "1024" }, { Traffic: 2048 }] }), 3072);
  assert.equal(trafficBytesFromResponse({ TrafficDetails: { TrafficDetail: [{ Traffic: 7 }] } }), 7);
  assert.throws(() => trafficBytesFromResponse({}), /TrafficDetails/);
});

test("Coordinator records state and reports failure when an account API fails", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ Code: "Forbidden.RAM", Message: "not authorized" }, { status: 403 });
  const data = new Map();
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([account]) };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const response = await coordinator.fetch(new Request("https://monitor.internal/run", { method: "POST" }));
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.results[0].action, "check-failed");
    assert.equal(data.get("monitorState").instances[account.instanceId].checkFailures, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Coordinator sends a five-minute information report while keeping actions in dry-run", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  const telegramMessages = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.telegram.org")) {
      telegramMessages.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    const form = new URLSearchParams(init.body);
    const action = form.get("Action");
    actions.push(action);
    if (action === "ListCdtInternetTraffic") {
      return Response.json({ TrafficDetails: [{ Traffic: String(11 * 1024 ** 3) }] });
    }
    if (action === "DescribeInstances") {
      return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    }
    const bss = mockBssResponse(action);
    if (bss) return bss;
    throw new Error(`Unexpected action ${action} at ${url}`);
  };

  const data = new Map();
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([account]), TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "1001" };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const response = await coordinator.fetch(new Request("https://monitor.internal/run", { method: "POST" }));
    const result = await response.json();
    assert.equal(result.results[0].action, "dry-run-stop");
    const statusReport = telegramMessages.find((entry) => entry.text.includes("ECS 每 5 分钟运行报告"));
    assert.ok(statusReport);
    assert.match(statusReport.text, /运行中/);
    assert.match(statusReport.text, /11\.00 \/ 10\.00 GB/);
    assert.match(statusReport.text, /自动动作关闭/);
    assert.match(statusReport.text, /今日实付.*¥1\.23/);
    assert.match(statusReport.text, /本月累计实付.*¥1\.23/);
    assert.match(statusReport.text, /今日原始金额.*¥2\.50/);
    assert.match(statusReport.text, /代金券抵扣.*¥1\.27/);
    assert.match(statusReport.text, /账户余额.*¥12\.34/);
    assert.deepEqual(actions.sort(), ["DescribeInstances", "DescribeInstances", "ListCdtInternetTraffic", "QueryAccountBalance", "QueryBill", "QueryBill"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("explicitly confirmed action flags call StopInstance only after threshold is exceeded", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    actions.push(action);
    if (action === "ListCdtInternetTraffic") return Response.json({ TrafficDetails: [{ Traffic: String(11 * 1024 ** 3) }] });
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    if (action === "StopInstance") return Response.json({ RequestId: "stop-request" });
    const bss = mockBssResponse(action);
    if (bss) return bss;
    throw new Error(`Unexpected action ${action}`);
  };
  const ctx = { storage: { get: async () => undefined, put: async () => undefined } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableActions: true, trafficScopeConfirmed: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const response = await new MonitorCoordinator(ctx, env).fetch(new Request("https://monitor.internal/run", { method: "POST" }));
    const result = await response.json();
    assert.equal(result.results[0].action, "stop-requested");
    assert.ok(actions.includes("StopInstance"));
    assert.equal(actions.filter((action) => action === "StopInstance").length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("authorized low-traffic policy starts a stopped instance only with both action flags", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    actions.push(action);
    if (action === "ListCdtInternetTraffic") return Response.json({ TrafficDetails: [{ Traffic: String(2 * 1024 ** 3) }] });
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Stopped" }] } });
    if (action === "StartInstance") return Response.json({ RequestId: "start-request" });
    const bss = mockBssResponse(action);
    if (bss) return bss;
    throw new Error(`Unexpected action ${action}`);
  };
  const accountWithActions = { ...account, enableActions: true, trafficScopeConfirmed: true, enableStartActions: true };
  const ctx = { storage: { get: async () => undefined, put: async () => undefined } };
  try {
    const result = await new MonitorCoordinator(ctx, { ALIYUN_ACCOUNTS: JSON.stringify([accountWithActions]), ENABLE_ECS_ACTIONS: "true" })
      .run();
    assert.equal(result.results[0].action, "start-requested");
    assert.ok(actions.includes("StartInstance"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("billingRows accepts nested Items.Item and sums daily/monthly amounts", () => {
  const parsed = billingRows({ Data: { Items: { Item: [{ PretaxAmount: "0.10", Currency: "CNY" }, { PretaxAmount: "0.20", Currency: "CNY" }] } } });
  assert.ok(Math.abs(parsed.total - 0.3) < 1e-9);
  assert.equal(parsed.currency, "CNY");
  assert.equal(parsed.count, 2);
});

test("Telegram webhook validates its secret and replies to start commands", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  const env = { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test-hook-secret", TELEGRAM_ADMIN_IDS: "[]" };
  const update = { update_id: 1, message: { chat: { id: 555 }, from: { id: 555 }, text: "/start" } };
  try {
    const forbidden = await worker.fetch(new Request("https://worker.test/telegram", { method: "POST", body: JSON.stringify(update) }), env);
    assert.equal(forbidden.status, 403);
    assert.equal(sent.length, 0);

    const response = await worker.fetch(new Request("https://worker.test/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
      body: JSON.stringify(update),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.chat_id, "555");
    assert.match(sent[0].body.text, /危险操作会要求二次确认/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("inline timer delete button removes only the requesting admin's task", async () => {
  const originalFetch = globalThis.fetch;
  const telegramMessages = [];
  const data = new Map([["dailyTimers", [
    { id: "timer-admin-1", key: "one", userId: "1001", instanceId: account.instanceId, action: "StopInstance", time: "23:00" },
    { id: "timer-admin-2", key: "two", userId: "2002", instanceId: account.instanceId, action: "StopInstance", time: "23:00" },
  ]]]);
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-hook-secret",
    TELEGRAM_ADMIN_IDS: "[\"1001\"]",
    MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: (url, init) => new MonitorCoordinator(ctx, {}).fetch(new Request(url, init)) }) },
  };
  globalThis.fetch = async (url, init) => {
    telegramMessages.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
      body: JSON.stringify({ callback_query: { id: "delete-click", from: { id: 1001 }, data: "delete:timer-admin-1", message: { chat: { id: 1001, type: "private" }, message_id: 99 } } }),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(data.get("dailyTimers").length, 1);
    assert.equal(data.get("dailyTimers")[0].userId, "2002");
    assert.ok(telegramMessages.some((entry) => /已删除/.test(entry.body.text)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("/start sends instance buttons and menu callback returns main menu", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  const callbackAnswers = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const body = JSON.parse(init.body);
    if (target.includes("answerCallbackQuery")) callbackAnswers.push(body);
    else sent.push(body);
    return Response.json({ ok: true });
  };
  const env = { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test-hook-secret", TELEGRAM_ADMIN_IDS: "[\"1001\"]", ALIYUN_ACCOUNTS: JSON.stringify([account]) };
  const request = (update) => new Request("https://worker.test/telegram", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" }, body: JSON.stringify(update),
  });
  try {
    await worker.fetch(request({ message: { chat: { id: 1001 }, from: { id: 1001 }, text: "/start" } }), env);
    assert.match(sent[0].text, /阿里云 ECS 控制台/);
    assert.equal(sent[0].reply_markup.inline_keyboard[0][0].callback_data, `info:${account.instanceId}`);
    await worker.fetch(request({ callback_query: { id: "menu-callback", from: { id: 1001 }, data: "menu", message: { chat: { id: 1001 } } } }), env);
    assert.equal(callbackAnswers.length, 1);
    assert.match(sent[1].text, /管理菜单/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Telegram list command is restricted to admins and returns live instance information", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.telegram.org")) {
      sent.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return mockAlibabaFetch()(url, init);
  };
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-hook-secret",
    TELEGRAM_ADMIN_IDS: "[\"1001\"]",
    ALIYUN_ACCOUNTS: JSON.stringify([account]),
  };
  const createRequest = (userId, text = "/list") => new Request("https://worker.test/telegram", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
    body: JSON.stringify({ update_id: userId, message: { chat: { id: userId }, from: { id: userId }, text } }),
  });
  try {
    assert.equal((await worker.fetch(createRequest(2002), env)).status, 200);
    assert.match(sent[0].text, /无权限/);
    assert.equal((await worker.fetch(createRequest(1001), env)).status, 200);
    assert.match(sent[1].text, /监控实例.*选择查看详情/);
    assert.equal(sent[1].reply_markup.inline_keyboard[0][0].callback_data, "select:status:i-test123");

    assert.equal((await worker.fetch(createRequest(1001), env)).status, 200);
    assert.match(sent[2].text, /监控实例.*选择查看详情/);
    assert.equal(sent[2].reply_markup.inline_keyboard[0][0].callback_data, "select:status:i-test123");

    assert.equal((await worker.fetch(createRequest(1001, "/status"), env)).status, 200);
    assert.match(sent[3].text, /选择要查询/);
    assert.equal(sent[3].reply_markup.inline_keyboard[0][0].callback_data, "select:status:i-test123");

    assert.equal((await worker.fetch(createRequest(1001, "/status i-test123"), env)).status, 200);
    assert.match(sent[4].text, /203\.0\.113\.9/);
    assert.match(sent[4].text, /2C4G/);
    assert.match(sent[4].text, /🟩🟩/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("status instance-picker button returns live information and instance actions", async () => {
  const originalFetch = globalThis.fetch;
  const messages = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("api.telegram.org")) {
      messages.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return mockAlibabaFetch()(url, init);
  };
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-hook-secret",
    TELEGRAM_ADMIN_IDS: "[\"1001\"]",
    ALIYUN_ACCOUNTS: JSON.stringify([account]),
    MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: (url, init) => globalThis.fetch(url, init) }) },
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
      body: JSON.stringify({ callback_query: { id: "select-status", from: { id: 1001 }, data: "select:status:i-test123", message: { chat: { id: 1001 }, message_id: 7 } } }),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].callback_query_id, "select-status");
    assert.match(messages[1].text, /test-instance/);
    assert.ok(messages[1].reply_markup.inline_keyboard.some((row) => row.some((button) => button.text.includes("刷新状态"))));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("daily timer addition requires opt-in and explicit confirmation", async () => {
  const denied = new Map();
  const deniedCoordinator = new MonitorCoordinator({ storage: { get: async (key) => denied.get(key), put: async (key, value) => denied.set(key, structuredClone(value)) } }, {
    ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: false }]),
    ENABLE_ECS_ACTIONS: "true",
  });
  const blocked = await deniedCoordinator.fetch(new Request("https://monitor.internal/telegram-command", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "1001", command: "/timer_start", args: [account.instanceId, "08:30"] }),
  }));
  assert.equal(blocked.status, 403);

  const data = new Map();
  const coordinator = new MonitorCoordinator({ storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } }, {
    ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: true }]),
    ENABLE_ECS_ACTIONS: "true",
  });
  const requested = await coordinator.fetch(new Request("https://monitor.internal/telegram-command", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "1001", command: "/timer_start", args: [account.instanceId, "08:30"], chatId: "1001" }),
  }));
  const pending = await requested.json();
  assert.ok(pending.confirmationToken);
  assert.deepEqual(data.get("dailyTimers") || [], []);
  const confirmed = await coordinator.fetch(new Request("https://monitor.internal/confirm-action", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: pending.confirmationToken, userId: "1001" }),
  }));
  assert.equal((await confirmed.json()).ok, true);
  assert.equal(data.get("dailyTimers")[0].time, "08:30");
  assert.equal("accessKeySecret" in data.get("dailyTimers")[0], false);
});

test("Telegram inline confirmation is forwarded to the Durable Object", async () => {
  const originalFetch = globalThis.fetch;
  const telegramCalls = [];
  const doCalls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const body = JSON.parse(init.body);
    if (target.includes("api.telegram.org")) {
      telegramCalls.push({ target, body });
      return Response.json({ ok: true });
    }
    doCalls.push({ target, body });
    return Response.json({ ok: true, message: "已提交关机请求。" });
  };
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-hook-secret",
    TELEGRAM_ADMIN_IDS: "[\"1001\"]",
    MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: (url, init) => globalThis.fetch(url, init) }) },
  };
  const update = {
    callback_query: {
      id: "callback-1",
      from: { id: 1001 },
      data: "confirm:opaque-token",
      message: { chat: { id: 1001 } },
    },
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
      body: JSON.stringify(update),
    }), env);
    assert.equal(response.status, 200);
    assert.equal(doCalls[0].target, "https://monitor.internal/confirm-action");
    assert.equal(doCalls[0].body.token, "opaque-token");
    assert.equal(telegramCalls.length, 2);
    assert.equal(telegramCalls[0].body.callback_query_id, "callback-1");
    assert.match(telegramCalls[1].body.text, /已提交关机请求/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual operations remain blocked unless explicitly authorized", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); };
  const env = {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_WEBHOOK_SECRET: "test-hook-secret",
    TELEGRAM_ADMIN_IDS: "[\"1001\"]",
    ALIYUN_ACCOUNTS: JSON.stringify([account]),
    MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: async () => Response.json({ ok: false, message: "该实例的手动控制功能未启用；需要单独启用账号 enableControlActions 和全局 ENABLE_ECS_ACTIONS。" }, { status: 403 }) }) },
  };
  const request = new Request("https://worker.test/telegram", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "test-hook-secret" },
    body: JSON.stringify({ message: { chat: { id: 1001 }, from: { id: 1001 }, text: "/stop i-test123" } }),
  });
  try {
    assert.equal((await worker.fetch(request, env)).status, 200);
    assert.match(sent[0].text, /手动控制功能未启用/);
    assert.equal(sent[0].reply_markup, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual stop requires an inline confirmation and rechecks ECS state", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    actions.push(action);
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    if (action === "StopInstance") return Response.json({ RequestId: "manual-stop" });
    throw new Error(`Unexpected action ${action}`);
  };
  const data = new Map();
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const requested = await coordinator.fetch(new Request("https://monitor.internal/telegram-command", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "1001", command: "/stop", args: [account.instanceId] }),
    }));
    const confirmation = await requested.json();
    assert.ok(confirmation.confirmationToken);
    assert.deepEqual(actions, []);
    const pending = data.get("pendingActions")[confirmation.confirmationToken];
    assert.equal("accessKeySecret" in pending, false);

    const resultResponse = await coordinator.fetch(new Request("https://monitor.internal/confirm-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: confirmation.confirmationToken, userId: "1001" }),
    }));
    const result = await resultResponse.json();
    assert.equal(result.ok, true);
    assert.deepEqual(actions, ["DescribeInstances", "StopInstance"]);
    assert.deepEqual(data.get("pendingActions"), {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("daily timer checks Beijing time, queries state, and suppresses duplicate actions", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    actions.push(action);
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    if (action === "StopInstance") return Response.json({ RequestId: "timer-stop" });
    throw new Error(`Unexpected action ${action}`);
  };
  const timer = { key: "timer-1", userId: "1001", chatId: "1001", instanceId: account.instanceId, action: "StopInstance", time: "12:34", lastRunDate: null };
  const data = new Map([["dailyTimers", [timer]]]);
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const now = new Date("2026-12-17T04:34:00.000Z"); // 12:34 Beijing
    const first = await coordinator.runDueTimers(now);
    assert.equal(first.executed, 1);
    assert.equal(data.get("dailyTimers")[0].lastRunDate, "2026-12-17");
    const second = await coordinator.runDueTimers(now);
    assert.equal(second.executed, 0);
    assert.deepEqual(actions, ["DescribeInstances", "StopInstance"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manual StopInstance is not called before confirmation and only once after confirmation", async () => {
  const originalFetch = globalThis.fetch;
  const apiActions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    apiActions.push(action);
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    if (action === "StopInstance") return Response.json({ RequestId: "confirmed-stop" });
    throw new Error(`Unexpected action ${action}`);
  };
  const data = new Map();
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const commandResponse = await coordinator.fetch(new Request("https://monitor.internal/telegram-command", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "1001", command: "/stop", args: [account.instanceId] }),
    }));
    const command = await commandResponse.json();
    assert.ok(command.confirmationToken);
    assert.deepEqual(apiActions, []);

    const confirmationResponse = await coordinator.fetch(new Request("https://monitor.internal/confirm-action", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: command.confirmationToken, userId: "1001" }),
    }));
    const confirmation = await confirmationResponse.json();
    assert.equal(confirmation.ok, true);
    assert.deepEqual(apiActions, ["DescribeInstances", "StopInstance"]);
    assert.equal(Object.values(data.get("pendingActions")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("daily timer uses Beijing time and executes at most once per day", async () => {
  const originalFetch = globalThis.fetch;
  const apiActions = [];
  globalThis.fetch = async (_url, init) => {
    const action = new URLSearchParams(init.body).get("Action");
    apiActions.push(action);
    if (action === "DescribeInstances") return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    if (action === "StopInstance") return Response.json({ RequestId: "timer-stop" });
    throw new Error(`Unexpected action ${action}`);
  };
  const timer = { key: "timer-1", userId: "1001", chatId: "1001", instanceId: account.instanceId, action: "StopInstance", time: "12:34", lastRunDate: null };
  const data = new Map([["dailyTimers", [timer]]]);
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableControlActions: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const now = new Date("2026-12-17T04:34:00.000Z");
    const first = await coordinator.runDueTimers(now);
    assert.equal(first.executed, 1);
    assert.equal(data.get("dailyTimers")[0].lastRunDate, "2026-12-17");
    const second = await coordinator.runDueTimers(now);
    assert.equal(second.executed, 0);
    assert.deepEqual(apiActions, ["DescribeInstances", "StopInstance"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled handler routes every-minute ticks to timers and five-minute ticks to monitor", async () => {
  const paths = [];
  const env = { MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: async (url) => { paths.push(new URL(url).pathname); return new Response("ok"); } }) } };
  for (const scheduledTime of [new Date("2026-12-17T04:34:00.000Z"), new Date("2026-12-17T04:35:00.000Z")]) {
    const promises = [];
    await worker.scheduled({ cron: "* * * * *", scheduledTime: scheduledTime.getTime() }, env, { waitUntil: (promise) => promises.push(promise) });
    await Promise.all(promises);
  }
  assert.deepEqual(paths, ["/timers", "/run"]);
});
