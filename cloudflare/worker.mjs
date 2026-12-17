const CDT_ENDPOINT = "https://cdt.aliyuncs.com/";
const CDT_REGION = "cn-hangzhou";
const ECS_VERSION = "2014-05-26";
const DEFAULT_ALERT_COOLDOWN_SECONDS = 3600;
const OVERLIMIT_ALERT_COOLDOWN_SECONDS = 86400;
const STOP_REQUEST_COOLDOWN_SECONDS = 900;
const START_REQUEST_COOLDOWN_SECONDS = 1800;
const REQUEST_TIMEOUT_MS = 12000;

export function encodeRFC3986(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function canonicalQuery(parameters) {
  return Object.keys(parameters)
    .filter((key) => key !== "Signature")
    .sort()
    .map((key) => `${encodeRFC3986(key)}=${encodeRFC3986(parameters[key])}`)
    .join("&");
}

async function hmacSha1Base64(secret, message) {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`${secret}&`),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
}

export async function signedRpc({ accessKeyId, accessKeySecret, action, version, endpoint, parameters = {}, now = new Date(), nonce = crypto.randomUUID() }) {
  const values = {
    AccessKeyId: accessKeyId,
    Action: action,
    Format: "JSON",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: nonce,
    SignatureVersion: "1.0",
    Timestamp: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    Version: version,
    ...parameters,
  };
  const stringToSign = `POST&${encodeRFC3986("/")}&${encodeRFC3986(canonicalQuery(values))}`;
  values.Signature = await hmacSha1Base64(accessKeySecret, stringToSign);

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=utf-8", accept: "application/json" },
    body: new URLSearchParams(values),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.Code || body.code) {
    const code = body?.Code || body?.code || `HTTP_${response.status}`;
    const message = body?.Message || body?.message || "Aliyun API request failed";
    throw new Error(`${action} failed (${code}): ${message}`);
  }
  return body;
}

export function parseAccounts(raw) {
  if (!raw) throw new Error("ALIYUN_ACCOUNTS secret is required");
  let accounts;
  try {
    accounts = JSON.parse(raw);
  } catch {
    throw new Error("ALIYUN_ACCOUNTS must be valid JSON");
  }
  if (!Array.isArray(accounts) || accounts.length === 0) {
    throw new Error("ALIYUN_ACCOUNTS must be a non-empty JSON array");
  }
  for (const [index, account] of accounts.entries()) {
    if (!account || typeof account !== "object") throw new Error(`Account ${index + 1} must be an object`);
    for (const field of ["accessKeyId", "accessKeySecret", "region", "instanceId"]) {
      if (typeof account[field] !== "string" || !account[field].trim()) {
        throw new Error(`Account ${index + 1} is missing ${field}`);
      }
    }
    if (!Number.isFinite(Number(account.trafficLimit)) || Number(account.trafficLimit) <= 0) {
      throw new Error(`Account ${index + 1} has an invalid trafficLimit`);
    }
    if (account.enableActions !== undefined && typeof account.enableActions !== "boolean") {
      throw new Error(`Account ${index + 1} enableActions must be a boolean`);
    }
    if (account.trafficScopeConfirmed !== undefined && typeof account.trafficScopeConfirmed !== "boolean") {
      throw new Error(`Account ${index + 1} trafficScopeConfirmed must be a boolean`);
    }
    if (account.enableStartActions !== undefined && typeof account.enableStartActions !== "boolean") {
      throw new Error(`Account ${index + 1} enableStartActions must be a boolean`);
    }
  }
  const instanceIds = accounts.map((account) => account.instanceId);
  if (new Set(instanceIds).size !== instanceIds.length) {
    throw new Error("instanceId values must be unique in ALIYUN_ACCOUNTS");
  }
  const actionableKeys = accounts
    .filter((account) => account.enableActions === true)
    .map((account) => account.accessKeyId);
  if (new Set(actionableKeys).size !== actionableKeys.length) {
    throw new Error("Only one enableActions=true target per AccessKeyId is allowed; CDT traffic scope may be account-wide");
  }
  return accounts;
}

export function currentMonthRange(now = new Date()) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes()));
  const format = (date) => date.toISOString().slice(0, 16) + "Z";
  return { StartTime: format(start), EndTime: format(end) };
}

export function trafficBytesFromResponse(data) {
  let details = data?.TrafficDetails;
  if (details && !Array.isArray(details)) {
    details = details.TrafficDetail ?? details.Item ?? details.items;
  }
  if (!Array.isArray(details)) throw new Error("CDT response has no recognizable TrafficDetails array");
  let total = 0;
  for (const row of details) {
    const value = Number(row?.Traffic);
    if (!Number.isFinite(value) || value < 0) throw new Error("CDT response contains an invalid Traffic value");
    total += value;
  }
  return total;
}

async function queryTraffic(account) {
  const data = await signedRpc({
    accessKeyId: account.accessKeyId,
    accessKeySecret: account.accessKeySecret,
    action: "ListCdtInternetTraffic",
    version: "2021-08-13",
    endpoint: CDT_ENDPOINT,
    parameters: currentMonthRange(),
  });
  return trafficBytesFromResponse(data) / (1024 ** 3);
}

async function queryInstanceInfo(account) {
  const endpoint = `https://ecs.${encodeURIComponent(account.region)}.aliyuncs.com/`;
  const parameters = {
    InstanceIds: JSON.stringify([account.instanceId]),
    RegionId: account.region,
  };
  if (account.resourceGroupId) parameters.ResourceGroupId = account.resourceGroupId;
  const data = await signedRpc({
    accessKeyId: account.accessKeyId,
    accessKeySecret: account.accessKeySecret,
    action: "DescribeInstances",
    version: ECS_VERSION,
    endpoint,
    parameters,
  });
  const instances = data?.Instances?.Instance;
  if (!Array.isArray(instances) || instances.length === 0) return null;
  const instance = instances[0];
  const publicIpList = instance?.PublicIpAddress?.IpAddress;
  const eip = instance?.EipAddress?.IpAddress;
  const publicIp = eip || (Array.isArray(publicIpList) ? publicIpList[0] : "") || "无公网 IP";
  const memoryMb = Number(instance?.Memory || 0);
  const memoryGb = memoryMb > 0 ? memoryMb / 1024 : 0;
  const memoryText = Number.isInteger(memoryGb) ? String(memoryGb) : memoryGb.toFixed(1);
  return {
    status: instance?.Status ?? "Unknown",
    publicIp,
    spec: `${Number(instance?.Cpu || 0)}C${memoryText}G`,
  };
}

async function queryInstanceStatus(account) {
  const info = await queryInstanceInfo(account);
  return info?.status ?? null;
}

async function changeInstanceState(account, action) {
  const endpoint = `https://ecs.${encodeURIComponent(account.region)}.aliyuncs.com/`;
  return signedRpc({
    accessKeyId: account.accessKeyId,
    accessKeySecret: account.accessKeySecret,
    action,
    version: ECS_VERSION,
    endpoint,
    parameters: { InstanceId: account.instanceId },
  });
}

async function sendTelegramToChat(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram send failed (HTTP ${response.status})`);
  return true;
}

async function sendTelegram(env, text) {
  return sendTelegramToChat(env, env.TELEGRAM_CHAT_ID, text);
}

function constantTimeEqual(left, right) {
  const encoder = new TextEncoder();
  const a = encoder.encode(String(left));
  const b = encoder.encode(String(right));
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index] ^ b[index];
  return difference === 0;
}

function telegramAdmins(env) {
  try {
    const admins = JSON.parse(env.TELEGRAM_ADMIN_IDS || "[]");
    return Array.isArray(admins) ? new Set(admins.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

function formatInstanceStatus(account, instanceInfo, trafficGb) {
  const name = account.name || account.instanceId;
  const paused = account.paused || account.disabled ? "\n监控: 已暂停" : "";
  return [
    `实例: ${name}`,
    `ID: ${account.instanceId}`,
    `区域: ${account.region}`,
    `状态: ${instanceInfo.status}`,
    `规格: ${instanceInfo.spec}`,
    `公网 IP: ${instanceInfo.publicIp}`,
    `CDT 本月流量（该 AK 汇总）: ${trafficGb.toFixed(2)} GB`,
    `配置阈值: ${Number(account.trafficLimit).toFixed(2)} GB`,
    `动作模式: ${account.enableActions === true && account.trafficScopeConfirmed === true && account.enableStartActions === true ? "已单独启用开关机" : "只监控，不开关机"}`,
  ].join("\n") + paused;
}

async function getAccountStatusText(selectedAccounts) {
  const trafficByKey = new Map();
  for (const account of selectedAccounts) {
    if (!trafficByKey.has(account.accessKeyId)) trafficByKey.set(account.accessKeyId, queryTraffic(account));
  }
  const rows = await Promise.all(selectedAccounts.map(async (account) => {
    const [instanceInfo, trafficGb] = await Promise.all([
      queryInstanceInfo(account),
      trafficByKey.get(account.accessKeyId),
    ]);
    if (!instanceInfo) throw new Error(`Instance not found: ${account.instanceId}`);
    return formatInstanceStatus(account, instanceInfo, trafficGb);
  }));
  return rows.join("\n\n");
}

async function handleTelegramWebhook(request, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response("Telegram webhook is not configured", { status: 503 });
  }
  const suppliedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!constantTimeEqual(suppliedSecret, env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response("Forbidden", { status: 403 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const message = update?.message;
  if (!message?.chat?.id || typeof message.text !== "string") return new Response("ok");

  const chatId = String(message.chat.id);
  const userId = String(message.from?.id || "");
  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@", 1)[0].toLowerCase();
  const admins = telegramAdmins(env);
  let reply;

  if (command === "/start" || command === "/help" || command === "/menu") {
    reply = "阿里云监控机器人已在线。支持查询：/list（全部实例）、/status <实例名或ID>。流量显示为该 AK 的 CDT 本月汇总。ECS 开关机操作当前关闭。";
  } else if (command === "/list" || command === "/status") {
    if (!admins.has(userId)) {
      reply = "无权限：此命令仅限配置的管理员使用。";
    } else {
      try {
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        const requested = parts.slice(1).join(" ").trim();
        const selected = command === "/status"
          ? accounts.filter((account) => account.instanceId === requested || account.name === requested)
          : accounts;
        if (command === "/status" && !selected.length) {
          reply = "未找到实例。用法：/status <实例名或ID>";
        } else {
          reply = await getAccountStatusText(selected);
        }
      } catch (error) {
        console.error("Telegram status query failed:", error instanceof Error ? error.message : "unknown error");
        reply = "查询失败，请检查 RAM 的 ECS/CDT 读取权限，稍后重试。";
      }
    }
  } else {
    return new Response("ok");
  }

  try {
    await sendTelegramToChat(env, chatId, reply);
    return new Response("ok");
  } catch (error) {
    console.error("Telegram webhook reply failed:", error instanceof Error ? error.message : "unknown error");
    return new Response("Telegram reply failed", { status: 500 });
  }
}

function instanceState(state, instanceId) {
  state.instances ??= {};
  state.instances[instanceId] ??= {};
  return state.instances[instanceId];
}

async function notifyWithCooldown(env, record, key, cooldownSeconds, text, nowSeconds) {
  const lastSent = Number(record[key] || 0);
  if (nowSeconds - lastSent < cooldownSeconds) return false;
  const sent = await sendTelegram(env, text);
  if (sent) record[key] = nowSeconds;
  return sent;
}

async function runAccount(account, env, state, nowSeconds, trafficPromise) {
  const instanceId = account.instanceId;
  const name = account.name || instanceId;
  const record = instanceState(state, instanceId);
  const [trafficGb, status] = await Promise.all([trafficPromise, queryInstanceStatus(account)]);
  if (!status) throw new Error(`ECS instance not found: ${instanceId}`);

  record.checkFailures = 0;
  const limit = Number(account.trafficLimit);
  const overLimit = trafficGb >= limit;
  const actionsEnabled = account.enableActions === true && account.trafficScopeConfirmed === true && env.ENABLE_ECS_ACTIONS === "true";

  if (overLimit && status === "Running") {
    if (!actionsEnabled) {
      console.log(JSON.stringify({ event: "dry_run_stop", instanceId, trafficGb, limit }));
      await notifyWithCooldown(
        env,
        record,
        "lastDryRunStopAlert",
        OVERLIMIT_ALERT_COOLDOWN_SECONDS,
        `流量已超限，但当前为仅监控模式，未关机\n实例: ${name}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB`,
        nowSeconds,
      );
      return { instanceId, status, trafficGb, action: "dry-run-stop" };
    }
    if (nowSeconds - Number(record.lastStopAction || 0) < STOP_REQUEST_COOLDOWN_SECONDS) {
      return { instanceId, status, trafficGb, action: "stop-cooldown" };
    }
    await changeInstanceState(account, "StopInstance");
    record.lastStopAction = nowSeconds;
    await notifyWithCooldown(
      env,
      record,
      "lastOverLimitAlert",
      OVERLIMIT_ALERT_COOLDOWN_SECONDS,
      `流量超限关机请求已提交\n实例: ${name}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB\n请确认 ECS 状态已停止。`,
      nowSeconds,
    );
    return { instanceId, status, trafficGb, action: "stop-requested" };
  }

  if (overLimit && status !== "Stopped") {
    const sent = await notifyWithCooldown(
      env,
      record,
      "lastPendingAlert",
      DEFAULT_ALERT_COOLDOWN_SECONDS,
      `流量已超限但尚未确认关机\n实例: ${name}\n状态: ${status}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB`,
      nowSeconds,
    );
    return { instanceId, status, trafficGb, action: "stop-unconfirmed", notified: sent };
  }

  if (!overLimit && status === "Stopped") {
    const startActionsEnabled = actionsEnabled && account.enableStartActions === true;
    if (!startActionsEnabled) {
      console.log(JSON.stringify({ event: "dry_run_start", instanceId, trafficGb, limit }));
      return { instanceId, status, trafficGb, action: "dry-run-start" };
    }
    if (nowSeconds - Number(record.lastStartAction || 0) < START_REQUEST_COOLDOWN_SECONDS) {
      return { instanceId, status, trafficGb, action: "start-cooldown" };
    }
    await changeInstanceState(account, "StartInstance");
    record.lastStartAction = nowSeconds;
    await notifyWithCooldown(
      env,
      record,
      "lastStartAlert",
      DEFAULT_ALERT_COOLDOWN_SECONDS,
      `ECS 开机请求已提交\n实例: ${name}\n当前流量: ${trafficGb.toFixed(2)} GB`,
      nowSeconds,
    );
    return { instanceId, status, trafficGb, action: "start-requested" };
  }

  if (overLimit && status === "Stopped") {
    await notifyWithCooldown(
      env,
      record,
      "lastOverLimitAlert",
      OVERLIMIT_ALERT_COOLDOWN_SECONDS,
      `流量超限，实例已停止\n实例: ${name}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB`,
      nowSeconds,
    );
  }
  return { instanceId, status, trafficGb, action: "none" };
}

export class MonitorCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/run") {
      return new Response("Not found", { status: 404 });
    }
    const execution = this.queue.then(() => this.run());
    this.queue = execution.catch(() => undefined);
    try {
      const result = await execution;
      return Response.json(result);
    } catch (error) {
      console.error("Monitor execution failed:", error instanceof Error ? error.message : "unknown error");
      return Response.json({ ok: false, error: error instanceof Error ? error.message : "unknown error" }, { status: 500 });
    }
  }

  async run() {
    const accounts = parseAccounts(this.env.ALIYUN_ACCOUNTS);
    const state = (await this.ctx.storage.get("monitorState")) || { instances: {} };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const results = [];
    const trafficByKey = new Map();

    for (const account of accounts) {
      if (account.paused || account.disabled) {
        results.push({ instanceId: account.instanceId, action: "paused" });
        continue;
      }
      const trafficKey = account.accessKeyId;
      if (!trafficByKey.has(trafficKey)) trafficByKey.set(trafficKey, queryTraffic(account));
      try {
        const result = await runAccount(account, this.env, state, nowSeconds, trafficByKey.get(trafficKey));
        results.push(result);
        console.log(JSON.stringify({
          event: "monitor_check",
          instanceId: account.instanceId,
          status: result.status,
          trafficGb: result.trafficGb,
          trafficLimitGb: account.trafficLimit,
          action: result.action,
        }));
      } catch (error) {
        const record = instanceState(state, account.instanceId);
        record.checkFailures = Number(record.checkFailures || 0) + 1;
        const message = error instanceof Error ? error.message : "unknown error";
        console.error(JSON.stringify({ event: "check_failed", instanceId: account.instanceId, count: record.checkFailures, error: message }));
        if (record.checkFailures >= 3) {
          await notifyWithCooldown(
            this.env,
            record,
            "lastCheckFailureAlert",
            DEFAULT_ALERT_COOLDOWN_SECONDS,
            `阿里云监控连续巡检失败 ${record.checkFailures} 次\n实例: ${account.name || account.instanceId}\n错误: ${message}\n请人工检查，自动止损可能不可用。`,
            nowSeconds,
          ).catch((notifyError) => console.error("Failure alert could not be sent:", notifyError instanceof Error ? notifyError.message : "unknown error"));
        }
        results.push({ instanceId: account.instanceId, action: "check-failed", error: message });
      }
      await this.ctx.storage.put("monitorState", state);
    }

    const ok = results.every((result) => result.action !== "check-failed");
    return { ok, checked: results.length, results };
  }
}

export default {
  async scheduled(_controller, env, executionContext) {
    const coordinatorId = env.MONITOR_COORDINATOR.idFromName("huzf-aliyun-monitor");
    const coordinator = env.MONITOR_COORDINATOR.get(coordinatorId);
    executionContext.waitUntil(
      coordinator.fetch("https://monitor.internal/run", { method: "POST" }).then(async (response) => {
        if (!response.ok) console.error("Scheduled monitor failed:", await response.text());
      }),
    );
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/telegram" && request.method === "POST") {
      return handleTelegramWebhook(request, env);
    }
    return new Response("Not found", { status: 404 });
  },
};
