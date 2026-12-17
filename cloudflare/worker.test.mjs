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
} from "./worker.mjs";

const account = {
  name: "test-instance",
  accessKeyId: "test-ak",
  accessKeySecret: "test-secret",
  region: "cn-hangzhou",
  instanceId: "i-test123",
  trafficLimit: 10,
};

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

test("Coordinator defaults to dry-run and never calls Start/Stop APIs", async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (url, init) => {
    const form = new URLSearchParams(init.body);
    const action = form.get("Action");
    actions.push(action);
    if (action === "ListCdtInternetTraffic") {
      return Response.json({ TrafficDetails: [{ Traffic: String(11 * 1024 ** 3) }] });
    }
    if (action === "DescribeInstances") {
      return Response.json({ Instances: { Instance: [{ Status: "Running" }] } });
    }
    throw new Error(`Unexpected action ${action} at ${url}`);
  };

  const data = new Map();
  const ctx = { storage: { get: async (key) => data.get(key), put: async (key, value) => data.set(key, structuredClone(value)) } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([account]) };
  try {
    const coordinator = new MonitorCoordinator(ctx, env);
    const response = await coordinator.fetch(new Request("https://monitor.internal/run", { method: "POST" }));
    const result = await response.json();
    assert.equal(result.results[0].action, "dry-run-stop");
    assert.deepEqual(actions.sort(), ["DescribeInstances", "DescribeInstances", "ListCdtInternetTraffic"]);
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
    throw new Error(`Unexpected action ${action}`);
  };
  const ctx = { storage: { get: async () => undefined, put: async () => undefined } };
  const env = { ALIYUN_ACCOUNTS: JSON.stringify([{ ...account, enableActions: true, trafficScopeConfirmed: true }]), ENABLE_ECS_ACTIONS: "true" };
  try {
    const response = await new MonitorCoordinator(ctx, env).fetch(new Request("https://monitor.internal/run", { method: "POST" }));
    const result = await response.json();
    assert.equal(result.results[0].action, "stop-requested");
    assert.deepEqual(actions, ["ListCdtInternetTraffic", "DescribeInstances", "StopInstance"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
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
    assert.match(sent[0].body.text, /ECS 开关机操作当前关闭/);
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
    assert.match(sent[1].text, /test-instance/);
    assert.match(sent[1].text, /Running/);
    assert.match(sent[1].text, /2\.25 GB/);
    assert.match(sent[1].text, /10\.00 GB/);

    assert.equal((await worker.fetch(createRequest(1001, "/status i-test123"), env)).status, 200);
    assert.match(sent[2].text, /公网 IP: 203\.0\.113\.9/);
    assert.match(sent[2].text, /2C4G/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled handler delegates work to the Durable Object", async () => {
  let called = false;
  const env = { MONITOR_COORDINATOR: { idFromName: (name) => name, get: () => ({ fetch: async () => { called = true; return new Response("ok"); } }) } };
  const promises = [];
  await worker.scheduled({}, env, { waitUntil: (promise) => promises.push(promise) });
  await Promise.all(promises);
  assert.equal(called, true);
});
