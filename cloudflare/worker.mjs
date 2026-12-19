const CDT_ENDPOINT = "https://cdt.aliyuncs.com/";
const CDT_REGION = "cn-hangzhou";
const ECS_VERSION = "2014-05-26";
const BSS_VERSION = "2017-12-14";
const BSS_ENDPOINT = "https://business.aliyuncs.com/";
const MAX_BILL_PAGES = 20;
const DEFAULT_ALERT_COOLDOWN_SECONDS = 3600;
const OVERLIMIT_ALERT_COOLDOWN_SECONDS = 86400;
const STOP_REQUEST_COOLDOWN_SECONDS = 900;
const START_REQUEST_COOLDOWN_SECONDS = 1800;
const CONFIRMATION_TTL_SECONDS = 300;
const BEIJING_OFFSET_HOURS = 8;
const REQUEST_TIMEOUT_MS = 12000;
const SCHEDULE_EVERY_MINUTE = "* * * * *";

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
  const isSuccessCode = (value) => ["success", "200"].includes(String(value || "").toLowerCase());
  const responseCode = body?.Code || body?.code || body?.Data?.Code || body?.data?.Code;
  const responseSuccess = body?.Success ?? body?.success ?? body?.Data?.Success ?? body?.data?.Success;
  if (!response.ok || !body || responseSuccess === false || (responseCode && !isSuccessCode(responseCode))) {
    const code = responseCode || `HTTP_${response.status}`;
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
    if (account.enableControlActions !== undefined && typeof account.enableControlActions !== "boolean") {
      throw new Error(`Account ${index + 1} enableControlActions must be a boolean`);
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

function numberField(value) {
  const amount = typeof value === "number"
    ? value
    : Number(String(value ?? "0").replace(/,/g, ""));
  return Number.isFinite(amount) ? amount : 0;
}

export function billingRows(data) {
  const raw = data?.Data?.Items;
  const rows = Array.isArray(raw) ? raw : raw?.Item;
  if (!Array.isArray(rows)) throw new Error("BSS billing response has no Items array");
  let total = 0;
  let gross = 0;
  let coupons = 0;
  let cashCoupons = 0;
  let prepaid = 0;
  let currency = "";
  for (const row of rows) {
    const amount = numberField(row?.PretaxAmount);
    total += amount;
    gross += numberField(row?.PretaxGrossAmount);
    coupons += numberField(row?.DeductedByCoupons);
    cashCoupons += numberField(row?.DeductedByCashCoupons);
    prepaid += numberField(row?.DeductedByPrepaidCard);
    if (!currency && row?.Currency) currency = String(row.Currency);
  }
  return {
    total,
    gross,
    coupons,
    cashCoupons,
    prepaid,
    couponTotal: coupons + cashCoupons + prepaid,
    currency,
    count: rows.length,
  };
}

async function queryBillRows(account, billingCycle, extraParameters) {
  let total = 0;
  let gross = 0;
  let coupons = 0;
  let cashCoupons = 0;
  let prepaid = 0;
  let currency = "";
  let fetched = 0;
  let totalCount = 0;
  for (let page = 1; page <= MAX_BILL_PAGES; page += 1) {
    const data = await signedRpc({
      accessKeyId: account.accessKeyId,
      accessKeySecret: account.accessKeySecret,
      action: "QueryBill",
      version: BSS_VERSION,
      endpoint: BSS_ENDPOINT,
      parameters: {
        BillingCycle: billingCycle,
        ...extraParameters,
        PageNum: page,
        PageSize: 50,
      },
    });
    const parsed = billingRows(data);
    total += parsed.total;
    gross += parsed.gross;
    coupons += parsed.coupons;
    cashCoupons += parsed.cashCoupons;
    prepaid += parsed.prepaid;
    currency ||= parsed.currency;
    fetched += parsed.count;
    totalCount = Number(data?.Data?.TotalCount ?? fetched);
    if (parsed.count < 50 || fetched >= totalCount) break;
    if (page === MAX_BILL_PAGES) throw new Error("BSS bill rows exceed page limit");
  }
  return { total, gross, coupons, cashCoupons, prepaid, couponTotal: coupons + cashCoupons + prepaid, currency };
}

async function queryAccountBills(account, now = new Date()) {
  const bucket = new Date(now.getTime() + BEIJING_OFFSET_HOURS * 60 * 60 * 1000);
  const billingCycle = bucket.toISOString().slice(0, 7);
  const billingDate = bucket.toISOString().slice(0, 10);
  const [monthlyResult, dailyResult, balanceResult] = await Promise.allSettled([
    queryBillRows(account, billingCycle, { Granularity: "MONTHLY" }),
    queryBillRows(account, billingCycle, { Granularity: "DAILY", BillingDate: billingDate }),
    signedRpc({
      accessKeyId: account.accessKeyId,
      accessKeySecret: account.accessKeySecret,
      action: "QueryAccountBalance",
      version: BSS_VERSION,
      endpoint: BSS_ENDPOINT,
    }),
  ]);
  const monthly = monthlyResult.status === "fulfilled" ? monthlyResult.value : undefined;
  const daily = dailyResult.status === "fulfilled" ? dailyResult.value : undefined;
  let balance;
  if (balanceResult.status === "fulfilled") {
    const info = balanceResult.value?.Data || {};
    const rawBalance = info.AvailableAmount;
    const amount = rawBalance === undefined || rawBalance === null ? null : Number(String(rawBalance).replace(/,/g, ""));
    if (Number.isFinite(amount)) balance = { amount, currency: info.Currency || monthly?.currency || daily?.currency || "CNY" };
  }
  if (!monthly && !daily && !balance) throw new Error("All billing queries failed");
  return { cycle: billingCycle, date: billingDate, monthly, daily, balance };
}

async function sendTelegramToChat(env, chatId, text, replyMarkup = undefined, parseMode = undefined) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return false;
  const body = { chat_id: chatId, text };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (parseMode) body.parse_mode = parseMode;
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram send failed (HTTP ${response.status})`);
  return true;
}

async function sendTelegram(env, text) {
  return sendTelegramToChat(env, env.TELEGRAM_CHAT_ID, text);
}

async function editTelegramMessage(env, chatId, messageId, text, replyMarkup = undefined, parseMode = undefined) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId || !messageId) return false;
  const body = { chat_id: chatId, message_id: messageId, text };
  if (replyMarkup) body.reply_markup = replyMarkup;
  if (parseMode) body.parse_mode = parseMode;
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) throw new Error(`Telegram edit failed (HTTP ${response.status})`);
  return true;
}

async function replyToCallbackMessage(env, callback, text, replyMarkup = undefined, parseMode = undefined) {
  const chatId = String(callback?.message?.chat?.id || "");
  const messageId = callback?.message?.message_id;
  if (chatId && messageId) return editTelegramMessage(env, chatId, messageId, text, replyMarkup, parseMode);
  return sendTelegramToChat(env, chatId, text, replyMarkup, parseMode);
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

function escapeTelegramHtml(value) {
  return String(value).replace(/[&<>]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[character]);
}

function currencySign(code) {
  return ({ CNY: "¥", USD: "$" })[code] || code || "¥";
}

function moneyText(value, fallbackCurrency = "CNY") {
  if (!value) return "查询失败";
  const amount = value.total ?? value.amount ?? 0;
  return `${currencySign(value.currency || fallbackCurrency)}${Number(amount).toFixed(2)}`;
}

function statusBadge(status) {
  return ({ Running: "🟢", Stopped: "⚫", Starting: "🟡", Stopping: "🟠" })[status] || "⚪";
}

function statusLabel(status) {
  return ({ Running: "运行中", Stopped: "已停止", Starting: "启动中", Stopping: "停止中" })[status] || status;
}

function trafficMeter(trafficGb, limitGb, segments = 8) {
  const ratio = limitGb > 0 ? Math.min(Math.max(trafficGb / limitGb, 0), 1) : 0;
  const filled = Math.round(ratio * segments);
  const color = ratio >= 1 ? "🟥" : ratio >= 0.8 ? "🟨" : "🟩";
  return color.repeat(filled) + "⬜".repeat(segments - filled);
}

export function formatInstanceStatus(account, instanceInfo, trafficGb, env, bills = undefined) {
  const escapeHtml = escapeTelegramHtml;
  const name = escapeHtml(account.name || account.instanceId);
  const limit = Number(account.trafficLimit);
  const percent = limit > 0 ? (trafficGb / limit) * 100 : 0;
  const manualControls = account.enableControlActions === true && env.ENABLE_ECS_ACTIONS === "true";
  const autoStop = account.enableActions === true && account.trafficScopeConfirmed === true && env.ENABLE_ECS_ACTIONS === "true";
  const autoStart = autoStop && account.enableStartActions === true;
  const paused = account.paused || account.disabled;
  const statusName = statusLabel(instanceInfo.status) || escapeHtml(instanceInfo.status);
  const bar = trafficMeter(trafficGb, limit);
  const policy = [
    `${autoStop ? "🟢 自动关机" : "⚪ 自动关机"}`,
    `${autoStart ? "🟢 自动开机" : "⚪ 自动开机"}`,
    `${manualControls ? "🟢 手动控制" : "⚪ 手动控制"}`,
  ].join("   ");
  const daily = bills?.daily;
  const monthly = bills?.monthly;
  const billingLines = bills
    ? [
        `├──────────────────`,
        `│ 💰 <b>今日实付</b>  <b>${escapeHtml(moneyText(daily))}</b>`,
        `│ 🎟️ 今日原始金额  ${escapeHtml(daily ? moneyText({ ...daily, total: daily.gross }) : "查询失败")}`,
        `│ 🎟️ 今日代金券抵扣  <b>${escapeHtml(daily ? moneyText({ ...daily, total: daily.couponTotal }) : "查询失败")}</b>`,
        `│ 📆 <b>本月累计实付</b>  <b>${escapeHtml(moneyText(monthly))}</b>`,
        `│ 🎟️ 本月代金券抵扣  <b>${escapeHtml(monthly ? moneyText({ ...monthly, total: monthly.couponTotal }) : "查询失败")}</b>`,
        `│ 💳 可用余额  <b>${escapeHtml(moneyText(bills.balance))}</b>`,
      ]
    : [];
  return [
    `╭ <b>🖥 ${name}</b>`,
    `│ ${statusBadge(instanceInfo.status)} <b>${statusName}</b>${paused ? " · ⏸ 已暂停" : ""}`,
    `│ 🧩 ${escapeHtml(instanceInfo.spec)}     🌐 <code>${escapeHtml(instanceInfo.publicIp)}</code>`,
    `├──────────────────`,
    `│ 📊 <b>CDT 本月用量</b>（AccessKey 汇总）`,
    `│ <code>${bar}</code>  <b>${trafficGb.toFixed(2)} / ${limit.toFixed(2)} GB</b>`,
    `│ ${percent.toFixed(1)}% 已用`,
    ...billingLines,
    `├──────────────────`,
    `│ ${policy}`,
    `╰ 🆔 <code>${escapeHtml(account.instanceId)}</code>`,
  ].join("\n");
}

async function getAccountStatusText(selectedAccounts, env) {
  const trafficByKey = new Map();
  const billsByKey = new Map();
  for (const account of selectedAccounts) {
    if (!trafficByKey.has(account.accessKeyId)) trafficByKey.set(account.accessKeyId, queryTraffic(account));
    if (!billsByKey.has(account.accessKeyId)) billsByKey.set(account.accessKeyId, queryAccountBills(account));
  }
  const rows = await Promise.all(selectedAccounts.map(async (account) => {
    const [instanceInfo, trafficGb, bills] = await Promise.all([
      queryInstanceInfo(account),
      trafficByKey.get(account.accessKeyId),
      billsByKey.get(account.accessKeyId).catch(() => undefined),
    ]);
    if (!instanceInfo) throw new Error(`Instance not found: ${account.instanceId}`);
    return formatInstanceStatus(account, instanceInfo, trafficGb, env, bills);
  }));
  return rows.join("\n\n");
}

async function answerTelegramCallback(env, callbackQueryId, text, showAlert = false) {
  if (!env.TELEGRAM_BOT_TOKEN || !callbackQueryId) return;
  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text, show_alert: showAlert }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    console.error("Telegram callback acknowledgement failed:", error instanceof Error ? error.message : "unknown error");
  }
}

function actionConfirmationKeyboard(token) {
  return {
    inline_keyboard: [[
      { text: "✅ 确认", callback_data: `confirm:${token}` },
      { text: "✖ 取消", callback_data: `cancel:${token}` },
    ]],
  };
}

const MENU_PAGE_SIZE = 8;

function mainMenuKeyboard(accounts, page = 0) {
  const pageCount = Math.max(1, Math.ceil(accounts.length / MENU_PAGE_SIZE));
  const safePage = Math.min(Math.max(page, 0), pageCount - 1);
  const visible = accounts.slice(safePage * MENU_PAGE_SIZE, (safePage + 1) * MENU_PAGE_SIZE);
  const rows = visible.map((account) => [{
    text: `📊 ${String(account.name || account.instanceId).slice(0, 40)}`,
    callback_data: `info:${account.instanceId}`,
  }]);
  if (!accounts.length) rows.push([{ text: "暂无监控实例", callback_data: "command:help" }]);
  const navigation = [];
  if (safePage > 0) navigation.push({ text: "⬅ 上一页", callback_data: `page:${safePage - 1}` });
  navigation.push({ text: `${safePage + 1}/${pageCount}`, callback_data: "menu" });
  if (safePage + 1 < pageCount) navigation.push({ text: "下一页 ➡", callback_data: `page:${safePage + 1}` });
  if (accounts.length) rows.push(navigation);
  rows.push([
    { text: "📋 全部状态", callback_data: "pickpage:list:0" },
    { text: "🔎 查询状态", callback_data: "pickpage:status:0" },
  ]);
  rows.push([{ text: "🎛️ 操作/定时", callback_data: "pickpage:actions:0" }]);
  rows.push([{ text: "❔ 使用帮助", callback_data: "command:help" }]);
  return { inline_keyboard: rows };
}

function instancePickerKeyboard(accounts, action, page = 0) {
  const pageCount = Math.max(1, Math.ceil(accounts.length / MENU_PAGE_SIZE));
  const safePage = Math.min(Math.max(page, 0), pageCount - 1);
  const visible = accounts.slice(safePage * MENU_PAGE_SIZE, (safePage + 1) * MENU_PAGE_SIZE);
  const rows = visible.map((account) => [{
    text: `🖥 ${String(account.name || account.instanceId).slice(0, 40)} · ${account.region}`,
    callback_data: `select:${action}:${account.instanceId}`,
  }]);
  const navigation = [];
  if (safePage > 0) navigation.push({ text: "⬅ 上一页", callback_data: `pickpage:${action}:${safePage - 1}` });
  navigation.push({ text: `${safePage + 1}/${pageCount}`, callback_data: `pickpage:${action}:${safePage}` });
  if (safePage + 1 < pageCount) navigation.push({ text: "下一页 ➡", callback_data: `pickpage:${action}:${safePage + 1}` });
  if (accounts.length) rows.push(navigation);
  rows.push([{ text: "⬅ 返回主菜单", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

function timerActionKeyboard(instanceId, existingTimers = []) {
  const rows = [];
  for (const time of ["08:00", "09:00", "18:00", "23:00"]) {
    rows.push([
      { text: `🌅 开机 ${time}`, callback_data: `timer:start:${instanceId}:${time}` },
      { text: `🌙 关机 ${time}`, callback_data: `timer:stop:${instanceId}:${time}` },
    ]);
  }
  if (existingTimers.length) {
    rows.push(...existingTimers.slice(0, 10).map((timer) => [{
      text: `🗑 删除 ${timer.action === "StartInstance" ? "开机" : "关机"} · ${timer.time}`,
      callback_data: `delete:${timer.id}`,
    }]));
  }
  rows.push([{ text: "⬅ 返回实例", callback_data: `info:${instanceId}` }]);
  return { inline_keyboard: rows };
}

function timerListKeyboard(timers, instanceId) {
  const rows = timers.slice(0, 20).map((timer) => [{
    text: `🗑 ${timer.action === "StartInstance" ? "开机" : "关机"} · ${timer.time}`,
    callback_data: `delete:${timer.id}`,
  }]);
  if (!rows.length) rows.push([{ text: "暂无定时任务", callback_data: "menu" }]);
  rows.push([{ text: "⬅ 返回主菜单", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

function instanceActionKeyboard(account, env) {
  const canControl = account.enableControlActions === true && env.ENABLE_ECS_ACTIONS === "true";
  const rows = [[{ text: "🔄 刷新状态", callback_data: `info:${account.instanceId}` }]];
  if (canControl) {
    rows.push([
      { text: "▶ 开机", callback_data: `op:start:${account.instanceId}` },
      { text: "⏹ 关机", callback_data: `op:stop:${account.instanceId}` },
      { text: "🔁 重启", callback_data: `op:reboot:${account.instanceId}` },
    ]);
  }
  rows.push([{ text: "⏰ 定时任务", callback_data: `timer-menu:${account.instanceId}` }]);
  rows.push([
    { text: "📋 全部实例", callback_data: "pickpage:list:0" },
    { text: "🔎 选择查询", callback_data: "pickpage:status:0" },
  ]);
  rows.push([{ text: "🏠 主菜单", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

async function workerInternalCall(env, path, payload) {
  const id = env.MONITOR_COORDINATOR.idFromName("huzf-aliyun-monitor");
  const coordinator = env.MONITOR_COORDINATOR.get(id);
  return coordinator.fetch(`https://monitor.internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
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
  const callback = update?.callback_query;
  const message = callback?.message || update?.message;
  const actorId = String(callback?.from?.id || message?.from?.id || "");
  const chatId = message?.chat?.id ? String(message.chat.id) : "";
  const admins = telegramAdmins(env);

  if (callback?.id) {
    const data = String(callback.data || "");
    const parts = data.split(":");
    const [verb, token, ...subjectParts] = parts;
    const subject = subjectParts.join(":");
    if (!admins.has(actorId)) {
      await answerTelegramCallback(env, callback.id, "无权限", true);
      return new Response("ok");
    }
    if (verb === "pickpage") {
      try {
        const [action, pageText] = [token, subjectParts.join(":")];
        const page = Number(pageText);
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        if (!Number.isInteger(page) || page < 0) {
          await answerTelegramCallback(env, callback.id, "页码无效", true);
          return new Response("ok");
        }
        await answerTelegramCallback(env, callback.id, "实例列表");
        await replyToCallbackMessage(env, callback, `选择要${action === "status" ? "查询" : action === "start" ? "开机" : action === "stop" ? "关机" : action === "reboot" ? "重启" : action === "timer_start" ? "设置定时开机" : "设置定时关机"}的实例：`, instancePickerKeyboard(accounts, action, page));
      } catch {
        await answerTelegramCallback(env, callback.id, "无法读取实例列表", true);
      }
      return new Response("ok");
    }
    if (verb === "select") {
      const action = token;
      const instanceId = subjectParts.join(":");
      const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
      const selected = accounts.find((account) => account.instanceId === instanceId);
      if (!selected) {
        await answerTelegramCallback(env, callback.id, "未找到实例", true);
        return new Response("ok");
      }
      if (action === "status") {
        try {
          const statusText = await getAccountStatusText([selected], env);
          await answerTelegramCallback(env, callback.id, "状态已查询");
          await replyToCallbackMessage(env, callback, statusText, instanceActionKeyboard(selected, env), "HTML");
        } catch {
          await answerTelegramCallback(env, callback.id, "查询失败，请检查 RAM 读取权限", true);
        }
        return new Response("ok");
      }
      if (action === "list") {
        try {
          const statusText = await getAccountStatusText([selected], env);
          await answerTelegramCallback(env, callback.id, "实例信息");
          await replyToCallbackMessage(env, callback, statusText, instanceActionKeyboard(selected, env), "HTML");
        } catch {
          await answerTelegramCallback(env, callback.id, "查询失败，请检查 RAM 权限", true);
        }
        return new Response("ok");
      }
      if (action === "actions") {
        await answerTelegramCallback(env, callback.id, "选择实例");
        await replyToCallbackMessage(env, callback, "选择要操作或设置定时的实例：", instancePickerKeyboard(accounts, "list"));
        return new Response("ok");
      }
      if (action === "timers") {
        const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command: "/timers", args: [] });
        const result = await response.json().catch(() => ({}));
        await answerTelegramCallback(env, callback.id, "定时任务");
        const timers = (result.timers || []).filter((timer) => timer.instanceId === selected.instanceId);
        await replyToCallbackMessage(env, callback, `${timers.length ? "⏰ 每日定时任务" : "还没有每日定时任务"}\n选择常用时间添加；已有任务可直接点删除。`, timerActionKeyboard(selected.instanceId, timers));
        return new Response("ok");
      }
      if (action === "timer_delete") {
        const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command: "/timers", args: [] });
        const result = await response.json().catch(() => ({}));
        const timers = (result.timers || []).filter((timer) => timer.instanceId === selected.instanceId);
        await answerTelegramCallback(env, callback.id, "删除定时任务");
        await replyToCallbackMessage(env, callback, "选择要删除的定时任务：", timerListKeyboard(timers, selected.instanceId));
        return new Response("ok");
      }
      const command = {
        start: "/start_instance",
        stop: "/stop",
        reboot: "/reboot",
        timer_start: "/timer_start",
        timer_stop: "/timer_stop",
      }[action];
      if (!command) {
        await answerTelegramCallback(env, callback.id, "无效操作", true);
        return new Response("ok");
      }
      if (action === "timer_start" || action === "timer_stop") {
        await answerTelegramCallback(env, callback.id, "请选择每日执行时间");
        await replyToCallbackMessage(env, callback, `⏰ ${selected.name || selected.instanceId} · 选择北京时间`, timerActionKeyboard(selected.instanceId));
        return new Response("ok");
      }
      const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command, args: [instanceId] });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "待确认" : "未获授权", !response.ok);
      if (result.message) {
        const replyMarkup = result.confirmationToken
          ? actionConfirmationKeyboard(result.confirmationToken)
          : instanceActionKeyboard(selected, env);
        await replyToCallbackMessage(env, callback, result.message, replyMarkup);
      }
      return new Response("ok");
    }
    if (verb === "menu" || verb === "page") {
      try {
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        const page = verb === "page" && /^\d+$/.test(token) ? Number(token) : 0;
        await answerTelegramCallback(env, callback.id, "实例菜单");
        await replyToCallbackMessage(env, callback, "🏠 阿里云 ECS 管理菜单\n选择实例查看实时状态，或打开定时任务。", mainMenuKeyboard(accounts, page));
      } catch {
        await answerTelegramCallback(env, callback.id, "监控配置尚未就绪", true);
      }
      return new Response("ok");
    }
    if (verb === "timers-delete-menu") {
      const instanceId = token;
      const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command: "/timers", args: [] });
      const result = await response.json().catch(() => ({}));
      const timers = (result.timers || []).filter((timer) => timer.instanceId === instanceId);
      await answerTelegramCallback(env, callback.id, "选择要删除的定时任务");
      await replyToCallbackMessage(env, callback, "🗑 选择要删除的每日定时任务：", timerListKeyboard(timers, instanceId));
      return new Response("ok");
    }
    if (verb === "delete") {
      const timerId = token;
      const coordinatorId = env.MONITOR_COORDINATOR.idFromName("huzf-aliyun-monitor");
      const coordinator = env.MONITOR_COORDINATOR.get(coordinatorId);
      const response = await coordinator.fetch("https://monitor.internal/delete-timer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: actorId, timerId }),
      });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "定时任务已删除" : "删除失败", !response.ok);
      await replyToCallbackMessage(env, callback, result.message || "删除结果未知。");
      return new Response("ok");
    }
    if (verb === "timer-menu") {
      const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
      const account = accounts.find((entry) => entry.instanceId === token);
      if (!account) {
        await answerTelegramCallback(env, callback.id, "未找到该实例", true);
        return new Response("ok");
      }
      await answerTelegramCallback(env, callback.id, "每日定时任务 · 北京时间");
      await replyToCallbackMessage(env, callback, `⏰ ${account.name || account.instanceId} · 每日定时\n选择常用时间，或使用命令输入其他时间。`, timerActionKeyboard(account.instanceId));
      return new Response("ok");
    }
    if (verb === "timer") {
      const action = token === "start" ? "/timer_start" : token === "stop" ? "/timer_stop" : null;
      const instanceId = subjectParts[0];
      const time = subjectParts.slice(1).join(":");
      if (!action || !instanceId || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
        await answerTelegramCallback(env, callback.id, "无效定时设置", true);
        return new Response("ok");
      }
      const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command: action, args: [instanceId, time] });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "需要确认" : "无法添加", !response.ok);
      if (chatId && result.message) await sendTelegramToChat(env, chatId, result.message, result.confirmationToken ? actionConfirmationKeyboard(result.confirmationToken) : undefined);
      return new Response("ok");
    }
    if (verb === "command") {
      if (token === "help") {
        await answerTelegramCallback(env, callback.id, "帮助");
        await sendTelegramToChat(env, chatId, "命令：/list、/status [实例名或ID]、/start_instance <实例>、/stop <实例>、/reboot <实例>、/timers、/timer_start <实例> <HH:MM>、/timer_stop <实例> <HH:MM>、/timer_delete <实例> <start|stop> <HH:MM>。所有操作需确认；时间为北京时间。\nECS 控制还需要管理员身份、账号授权及 ECS 写权限。");
        return new Response("ok");
      }
      if (token === "timers") {
        const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command: "/timers", args: [] });
        const result = await response.json().catch(() => ({}));
        await answerTelegramCallback(env, callback.id, "定时任务");
        await replyToCallbackMessage(env, callback, result.message || "查询定时任务失败。", timerListKeyboard(result.timers || [], ""));
        return new Response("ok");
      }
      await answerTelegramCallback(env, callback.id, "无效按钮", true);
      return new Response("ok");
    }
    if (verb === "info") {
      try {
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        const selected = accounts.find((account) => account.instanceId === token);
        if (!selected) {
          await answerTelegramCallback(env, callback.id, "未找到该实例", true);
          return new Response("ok");
        }
        const status = await getAccountStatusText([selected], env);
        await answerTelegramCallback(env, callback.id, "状态已刷新");
        await replyToCallbackMessage(env, callback, status, instanceActionKeyboard(selected, env), "HTML");
      } catch (error) {
        console.error("Telegram menu status failed:", error instanceof Error ? error.message : "unknown error");
        await answerTelegramCallback(env, callback.id, "查询失败，请检查 RAM 读取权限", true);
      }
      return new Response("ok");
    }
    if (verb === "op") {
      const command = token === "start" ? "/start_instance" : token === "stop" ? "/stop" : token === "reboot" ? "/reboot" : null;
      if (!command || !subject) {
        await answerTelegramCallback(env, callback.id, "无效操作", true);
        return new Response("ok");
      }
      const response = await workerInternalCall(env, "/telegram-command", { userId: actorId, chatId, command, args: [subject] });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "需要确认" : "未获授权", !response.ok);
      if (chatId && result.message) {
        await sendTelegramToChat(env, chatId, result.message, result.confirmationToken ? actionConfirmationKeyboard(result.confirmationToken) : undefined);
      }
      return new Response("ok");
    }
    if (verb === "cancel") {
      const response = await workerInternalCall(env, "/cancel-action", { token, userId: actorId });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "已取消" : "操作已过期或无权取消", !response.ok);
      if (chatId) await sendTelegramToChat(env, chatId, result.message || (response.ok ? "操作已取消。" : "操作已过期或无权取消。"));
      return new Response("ok");
    }
    if (verb === "confirm") {
      const response = await workerInternalCall(env, "/confirm-action", { token, userId: actorId });
      const result = await response.json().catch(() => ({}));
      await answerTelegramCallback(env, callback.id, response.ok ? "已处理" : "无法执行", !response.ok);
      if (chatId) await sendTelegramToChat(env, chatId, result.message || (response.ok ? "操作已处理。" : "确认已失效或操作未获授权。"));
      return new Response("ok");
    }
    await answerTelegramCallback(env, callback.id, "无效按钮", true);
    return new Response("ok");
  }

  if (!message?.chat?.id || typeof message.text !== "string") return new Response("ok");
  const userId = String(message.from?.id || "");
  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@", 1)[0].toLowerCase();
  let reply;
  let replyMarkup;
  let replyParseMode;

  if (command === "/start" || command === "/help" || command === "/menu") {
    reply = "🖥 阿里云 ECS 控制台\n选择下方实例按钮即可查看状态、流量、规格和可用操作。\n也可直接发送 /status 查看实例选择器。危险操作会要求二次确认。";
    try {
      replyMarkup = mainMenuKeyboard(parseAccounts(env.ALIYUN_ACCOUNTS));
    } catch {
      replyMarkup = { inline_keyboard: [[{ text: "功能帮助", callback_data: "command:help" }]] };
    }
  } else if (command === "/list" || command === "/status") {
    if (!admins.has(userId)) {
      reply = "无权限：此命令仅限配置的管理员使用。";
    } else {
      try {
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        const requested = parts.slice(1).join(" ").trim();
        const selected = command === "/status" && requested
          ? accounts.filter((account) => account.instanceId === requested || account.name === requested)
          : accounts;
        if (command === "/list" || (command === "/status" && !requested)) {
          reply = command === "/list" ? "📋 监控实例 · 选择查看详情：" : "📋 选择要查询的 ECS 实例：";
          replyMarkup = instancePickerKeyboard(accounts, "status");
        } else if (command === "/status" && !selected.length) {
          reply = "未找到实例。发 /status 查看全部实例，或使用 /status <实例名或ID> 查询单台。";
        } else {
          reply = await getAccountStatusText(selected, env);
          replyParseMode = "HTML";
          replyMarkup = selected.length === 1
            ? instanceActionKeyboard(selected[0], env)
            : { inline_keyboard: [[{ text: "🏠 打开实例菜单", callback_data: "menu" }]] };
        }
      } catch (error) {
        console.error("Telegram status query failed:", error instanceof Error ? error.message : "unknown error");
        reply = "查询失败，请检查 RAM 的 ECS/CDT 读取权限，稍后重试。";
      }
    }
  } else if (["/start_instance", "/stop", "/reboot", "/timer_start", "/timer_stop", "/timer_delete", "/timers"].includes(command)) {
    if (!admins.has(userId)) {
      reply = "无权限：此命令仅限配置的管理员使用。";
    } else if (command === "/timers") {
      const response = await workerInternalCall(env, "/telegram-command", { userId, chatId, command, args: [] });
      const result = await response.json().catch(() => ({}));
      const timers = result.timers || [];
      reply = timers.length ? result.message : "目前没有每日定时任务。\n先选实例，再点「⏰ 定时任务」添加。";
      replyMarkup = timerListKeyboard(timers);
    } else {
      const args = parts.slice(1);
      if (args.length === 0 && ["/start_instance", "/stop", "/reboot", "/timer_start", "/timer_stop", "/timer_delete"].includes(command)) {
        const accounts = parseAccounts(env.ALIYUN_ACCOUNTS);
        const action = command === "/start_instance" ? "start"
          : command === "/stop" ? "stop"
          : command === "/reboot" ? "reboot"
          : command === "/timer_start" ? "timer_start"
          : command === "/timer_stop" ? "timer_stop"
          : "timer_delete";
        reply = "选择要操作的 ECS 实例：";
        replyMarkup = instancePickerKeyboard(accounts, action);
      } else {
        const response = await workerInternalCall(env, "/telegram-command", { userId, chatId, command, args });
        const result = await response.json().catch(() => ({}));
        reply = result.message || "命令处理失败，请稍后重试。";
        replyMarkup = result.confirmationToken ? actionConfirmationKeyboard(result.confirmationToken) : undefined;
      }
    }
  } else {
    return new Response("ok");
  }

  try {
    await sendTelegramToChat(env, chatId, reply, replyMarkup, replyParseMode);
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
  const [trafficGb, instanceInfo] = await Promise.all([trafficPromise, queryInstanceInfo(account)]);
  if (!instanceInfo) throw new Error(`ECS instance not found: ${instanceId}`);
  const status = instanceInfo.status;

  record.checkFailures = 0;
  const limit = Number(account.trafficLimit);
  const overLimit = trafficGb >= limit;
  const actionsEnabled = account.enableActions === true && account.trafficScopeConfirmed === true && env.ENABLE_ECS_ACTIONS === "true";
  let result;
  let thresholdNotice;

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
      result = { instanceId, status, trafficGb, action: "dry-run-stop" };
      thresholdNotice = "超限；仅监控，未关机";
    } else if (nowSeconds - Number(record.lastStopAction || 0) < STOP_REQUEST_COOLDOWN_SECONDS) {
      result = { instanceId, status, trafficGb, action: "stop-cooldown" };
      thresholdNotice = "超限；关机请求冷却中";
    } else {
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
      result = { instanceId, status, trafficGb, action: "stop-requested" };
      thresholdNotice = "超限；已提交关机请求";
    }
  } else if (overLimit && status !== "Stopped") {
    const sent = await notifyWithCooldown(
      env,
      record,
      "lastPendingAlert",
      DEFAULT_ALERT_COOLDOWN_SECONDS,
      `流量已超限但尚未确认关机\n实例: ${name}\n状态: ${status}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB`,
      nowSeconds,
    );
    result = { instanceId, status, trafficGb, action: "stop-unconfirmed", notified: sent };
    thresholdNotice = `超限；状态 ${status}，未确认关机`;
  } else if (!overLimit && status === "Stopped") {
    const startActionsEnabled = actionsEnabled && account.enableStartActions === true;
    if (!startActionsEnabled) {
      console.log(JSON.stringify({ event: "dry_run_start", instanceId, trafficGb, limit }));
      result = { instanceId, status, trafficGb, action: "dry-run-start" };
    } else if (nowSeconds - Number(record.lastStartAction || 0) < START_REQUEST_COOLDOWN_SECONDS) {
      result = { instanceId, status, trafficGb, action: "start-cooldown" };
    } else {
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
      result = { instanceId, status, trafficGb, action: "start-requested" };
      thresholdNotice = "低于阈值；已提交开机请求";
    }
  } else {
    result = { instanceId, status, trafficGb, action: "none" };
    if (overLimit && status === "Stopped") {
      thresholdNotice = "超限；实例已停止";
      await notifyWithCooldown(
        env,
        record,
        "lastOverLimitAlert",
        OVERLIMIT_ALERT_COOLDOWN_SECONDS,
        `流量超限，实例已停止\n实例: ${name}\n流量: ${trafficGb.toFixed(2)} GB / ${limit} GB`,
        nowSeconds,
      );
    }
  }

  const usagePercent = limit > 0 ? (trafficGb / limit) * 100 : 0;
  const actionMode = actionsEnabled ? "🟢 自动动作已启用" : "⚪ 自动动作关闭";
  if (!env.TELEGRAM_CHAT_ID) return result;
  const bills = await queryAccountBills(account).catch((error) => {
    console.error("Scheduled billing query failed:", error instanceof Error ? error.message : "unknown error");
    return undefined;
  });
  const daily = bills?.daily;
  const monthly = bills?.monthly;
  const report = [
    "📊 <b>ECS 每 5 分钟运行报告</b>",
    "━━━━━━━━━━━━━━",
    `🖥 <b>${escapeTelegramHtml(name)}</b> · ${escapeTelegramHtml(account.region)}`,
    `${statusBadge(status)} <b>${escapeTelegramHtml(statusLabel(status))}</b>  ·  🧩 ${escapeTelegramHtml(instanceInfo.spec)}`,
    `🌐 <code>${escapeTelegramHtml(instanceInfo.publicIp)}</code>`,
    "━━━━━━━━━━━━━━",
    `📈 CDT 本月流量（该 AK 汇总）`,
    `<code>${trafficMeter(trafficGb, limit)}</code> <b>${trafficGb.toFixed(2)} / ${limit.toFixed(2)} GB</b> · ${usagePercent.toFixed(1)}%`,
    "━━━━━━━━━━━━━━",
    `💰 今日实付  <b>${escapeTelegramHtml(moneyText(daily))}</b>`,
    `🎟️ 今日原始金额  ${escapeTelegramHtml(daily ? moneyText({ ...daily, total: daily.gross }) : "查询失败")}`,
    `🎟️ 今日代金券抵扣  <b>${escapeTelegramHtml(daily ? moneyText({ ...daily, total: daily.couponTotal }) : "查询失败")}</b>`,
    `📆 本月累计实付  <b>${escapeTelegramHtml(moneyText(monthly))}</b>`,
    `🎟️ 本月代金券抵扣  <b>${escapeTelegramHtml(monthly ? moneyText({ ...monthly, total: monthly.couponTotal }) : "查询失败")}</b>`,
    `💳 账户余额  <b>${escapeTelegramHtml(moneyText(bills?.balance))}</b>`,
    "━━━━━━━━━━━━━━",
    `✅ 本轮结果: <b>${escapeTelegramHtml(thresholdNotice || "正常")}</b>`,
    `策略: ${actionMode}`,
  ].join("\n");
  await sendTelegramToChat(env, env.TELEGRAM_CHAT_ID, report, undefined, "HTML").catch((error) => {
    console.error("Scheduled status report failed:", error instanceof Error ? error.message : "unknown error");
  });
  return result;
}

export class MonitorCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.queue = Promise.resolve();
  }

  async fetch(request) {
    if (request.method !== "POST") return new Response("Not found", { status: 404 });
    const path = new URL(request.url).pathname;
    const handler = path === "/telegram-command" ? () => this.handleTelegramCommand(request)
      : path === "/delete-timer" ? () => this.deleteTimer(request)
      : path === "/confirm-action" ? () => this.confirmAction(request)
      : path === "/cancel-action" ? () => this.cancelAction(request)
      : path === "/run" ? () => this.run()
      : path === "/timers" ? () => this.runDueTimers()
      : null;
    if (!handler) return new Response("Not found", { status: 404 });

    const execution = this.queue.then(handler);
    this.queue = execution.catch(() => undefined);
    try {
      const result = await execution;
      return result instanceof Response ? result : Response.json(result);
    } catch (error) {
      console.error("Monitor execution failed:", error instanceof Error ? error.message : "unknown error");
      return Response.json({ ok: false, error: error instanceof Error ? error.message : "unknown error" }, { status: 500 });
    }
  }

  async handleTelegramCommand(request) {
    try {
      const input = await request.json();
      const userId = String(input.userId || "");
      const chatId = String(input.chatId || "");
      const command = String(input.command || "");
      const args = Array.isArray(input.args) ? input.args.map(String) : [];
      const accounts = parseAccounts(this.env.ALIYUN_ACCOUNTS);

      if (command === "/timers") {
        const timers = (await this.ctx.storage.get("dailyTimers")) || [];
        const visible = timers.filter((timer) => timer.userId === userId);
        const text = visible.length
          ? `每日定时任务：\n${visible.map((timer) => `- ${timer.action === "StartInstance" ? "开机" : "关机"} ${timer.instanceId} @ ${timer.time} 北京时间`).join("\n")}`
          : "没有已配置的每日定时任务。";
        return Response.json({
          ok: true,
          message: text,
          timers: visible.map(({ id, instanceId, action, time }) => ({ id, instanceId, action, time })),
        });
      }

      const verb = command === "/start_instance" ? "StartInstance"
        : command === "/stop" ? "StopInstance"
        : command === "/reboot" ? "RebootInstance"
        : command === "/timer_start" ? "TimerStart"
        : command === "/timer_stop" ? "TimerStop"
        : command === "/timer_delete" ? "TimerDelete"
        : null;
      if (!verb || !args.length) {
        return Response.json({ ok: false, message: "用法不正确。使用 /help 查看命令格式。" }, { status: 400 });
      }

      const suffixCount = verb === "TimerDelete" ? 2 : (verb === "TimerStart" || verb === "TimerStop" ? 1 : 0);
      const selector = args.slice(0, Math.max(1, args.length - suffixCount)).join(" ").trim();
      const account = accounts.find((entry) => entry.instanceId === selector || entry.name === selector);
      if (!account) return Response.json({ ok: false, message: "未找到该实例。" }, { status: 404 });

      if (verb === "TimerDelete") {
        if (args.length < 3 || !["start", "stop"].includes(args.at(-2)) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(args.at(-1))) {
          return Response.json({ ok: false, message: "用法：/timer_delete <实例名或ID> <start|stop> <HH:MM> (北京时间)" }, { status: 400 });
        }
        const key = `${account.instanceId}:${args.at(-2) === "start" ? "StartInstance" : "StopInstance"}:${args.at(-1)}`;
        const timers = (await this.ctx.storage.get("dailyTimers")) || [];
        const remaining = timers.filter((timer) => timer.key !== key || timer.userId !== userId);
        await this.ctx.storage.put("dailyTimers", remaining);
        return Response.json({ ok: true, message: remaining.length === timers.length ? "没有找到对应定时任务。" : "定时任务已删除。" });
      }

      if (verb === "TimerStart" || verb === "TimerStop") {
        if (account.enableControlActions !== true || this.env.ENABLE_ECS_ACTIONS !== "true") {
          return Response.json({ ok: false, message: "该实例的定时控制未启用；需要账号 enableControlActions 和全局 ENABLE_ECS_ACTIONS。" }, { status: 403 });
        }
        const timeText = args.at(-1);
        if (!timeText || !/^([01]\d|2[0-3]):[0-5]\d$/.test(timeText)) {
          return Response.json({ ok: false, message: `用法：${command} <实例名或ID> <HH:MM> (北京时间)` }, { status: 400 });
        }
        const action = verb === "TimerStart" ? "StartInstance" : "StopInstance";
        const key = `${account.instanceId}:${action}:${timeText}`;
        const pending = await this.createPendingAction(userId, { type: "add_timer", instanceId: account.instanceId, action, timeText, key, chatId });
        return Response.json({ ok: true, message: `确认添加每日${action === "StartInstance" ? "开机" : "关机"}任务？\n实例：${account.name || account.instanceId}\n时间：${timeText} 北京时间`, confirmationToken: pending.token });
      }

      if (!["StartInstance", "StopInstance", "RebootInstance"].includes(verb)) {
        return Response.json({ ok: false, message: "不支持的命令。" }, { status: 400 });
      }
      if (account.enableControlActions !== true || this.env.ENABLE_ECS_ACTIONS !== "true") {
        return Response.json({ ok: false, message: "该实例的手动控制未启用；需要账号 enableControlActions 和全局 ENABLE_ECS_ACTIONS。" }, { status: 403 });
      }
      const pending = await this.createPendingAction(userId, { type: "ecs_action", instanceId: account.instanceId, action: verb, chatId });
      const labels = { StartInstance: "开机", StopInstance: "关机", RebootInstance: "重启" };
      return Response.json({ ok: true, message: `请确认对 ${account.name || account.instanceId} 执行${labels[verb]}。此确认仅 5 分钟有效。`, confirmationToken: pending.token });
    } catch (error) {
      console.error("Telegram control command failed:", error instanceof Error ? error.message : "unknown error");
      return Response.json({ ok: false, message: "命令处理失败，请检查配置后重试。" }, { status: 500 });
    }
  }

  async createPendingAction(userId, payload) {
    const token = crypto.randomUUID().replaceAll("-", "");
    const pending = (await this.ctx.storage.get("pendingActions")) || {};
    pending[token] = { ...payload, userId, expiresAt: Date.now() + CONFIRMATION_TTL_SECONDS * 1000 };
    await this.ctx.storage.put("pendingActions", pending);
    return { token };
  }

  async deleteTimer(request) {
    const { timerId, userId } = await request.json();
    const timers = (await this.ctx.storage.get("dailyTimers")) || [];
    const target = timers.find((timer) => timer.id === timerId && timer.userId === String(userId));
    if (!target) return Response.json({ ok: false, message: "未找到该定时任务或无权删除。" }, { status: 404 });
    await this.ctx.storage.put("dailyTimers", timers.filter((timer) => timer.id !== timerId));
    return Response.json({ ok: true, message: `${target.action === "StartInstance" ? "开机" : "关机"}定时任务 ${target.time} 已删除。` });
  }

  async cancelAction(request) {
    const { token, userId } = await request.json();
    const pending = (await this.ctx.storage.get("pendingActions")) || {};
    const entry = pending[token];
    if (!entry || entry.userId !== String(userId)) return Response.json({ ok: false, message: "操作已过期或无权限。" }, { status: 403 });
    delete pending[token];
    await this.ctx.storage.put("pendingActions", pending);
    return Response.json({ ok: true, message: "操作已取消。" });
  }

  async confirmAction(request) {
    const { token, userId } = await request.json();
    const pending = (await this.ctx.storage.get("pendingActions")) || {};
    const entry = pending[token];
    if (!entry || entry.userId !== String(userId) || entry.expiresAt < Date.now()) {
      delete pending[token];
      await this.ctx.storage.put("pendingActions", pending);
      return Response.json({ ok: false, message: "确认已过期或无权限，未执行任何操作。" }, { status: 403 });
    }
    delete pending[token];
    await this.ctx.storage.put("pendingActions", pending);

    try {
      const accounts = parseAccounts(this.env.ALIYUN_ACCOUNTS);
      const account = accounts.find((candidate) => candidate.instanceId === entry.instanceId);
      if (!account || account.enableControlActions !== true || this.env.ENABLE_ECS_ACTIONS !== "true") {
        return Response.json({ ok: false, message: "实例不存在或手动控制授权已关闭，未执行操作。" }, { status: 403 });
      }

      if (entry.type === "add_timer") {
        const timers = (await this.ctx.storage.get("dailyTimers")) || [];
        if (timers.some((timer) => timer.instanceId === entry.instanceId && timer.action === entry.action && timer.userId === entry.userId)) {
          return Response.json({ ok: false, message: "每台实例每种操作仅允许配置一个每日时间，请先删除旧任务。" }, { status: 409 });
        }
        timers.push({ id: crypto.randomUUID().replaceAll("-", ""), key: entry.key, userId: entry.userId, chatId: entry.chatId, instanceId: entry.instanceId, action: entry.action, time: entry.timeText, lastRunDate: null });
        await this.ctx.storage.put("dailyTimers", timers);
        return Response.json({ ok: true, message: `每日定时任务已添加：${entry.timeText} 北京时间。` });
      }

      const latestStatus = await queryInstanceStatus(account);
      if (!latestStatus) return Response.json({ ok: false, message: "实例不存在或无法读取，未执行操作。" }, { status: 404 });
      if (entry.action === "StartInstance" && latestStatus !== "Stopped") {
        return Response.json({ ok: false, message: `当前实例状态为 ${latestStatus}，仅 Stopped 状态允许开机。` }, { status: 409 });
      }
      if (entry.action === "StopInstance" && latestStatus !== "Running") {
        return Response.json({ ok: false, message: `当前实例状态为 ${latestStatus}，仅 Running 状态允许关机。` }, { status: 409 });
      }
      if (entry.action === "RebootInstance" && latestStatus !== "Running") {
        return Response.json({ ok: false, message: `当前实例状态为 ${latestStatus}，仅 Running 状态允许重启。` }, { status: 409 });
      }
      const cooldownKey = `manual:${entry.action}`;
      const actionState = instanceState((await this.ctx.storage.get("monitorState")) || { instances: {} }, account.instanceId);
      const lastAction = Number(actionState[cooldownKey] || 0);
      const cooldown = entry.action === "StopInstance" ? STOP_REQUEST_COOLDOWN_SECONDS : START_REQUEST_COOLDOWN_SECONDS;
      if (Date.now() / 1000 - lastAction < cooldown) return Response.json({ ok: false, message: "该实例操作冷却中，请稍后再试。" }, { status: 429 });

      await changeInstanceState(account, entry.action);
      actionState[cooldownKey] = Math.floor(Date.now() / 1000);
      const state = (await this.ctx.storage.get("monitorState")) || { instances: {} };
      instanceState(state, account.instanceId)[cooldownKey] = actionState[cooldownKey];
      await this.ctx.storage.put("monitorState", state);
      return Response.json({ ok: true, message: `${account.name || account.instanceId} 已提交${entry.action === "StartInstance" ? "开机" : entry.action === "StopInstance" ? "关机" : "重启"}请求。` });
    } catch (error) {
      console.error("Confirmed control action failed:", error instanceof Error ? error.message : "unknown error");
      return Response.json({ ok: false, message: "云 API 操作失败；请检查 RAM 权限和实例状态。" }, { status: 502 });
    }
  }

  async runDueTimers(now = new Date()) {
    const timers = (await this.ctx.storage.get("dailyTimers")) || [];
    if (!timers.length) return { ok: true, due: 0, executed: 0 };
    const beijingNow = new Date(now.getTime() + BEIJING_OFFSET_HOURS * 60 * 60 * 1000);
    const dateKey = beijingNow.toISOString().slice(0, 10);
    const currentMinutes = beijingNow.getUTCHours() * 60 + beijingNow.getUTCMinutes();
    let executed = 0;
    const accounts = parseAccounts(this.env.ALIYUN_ACCOUNTS);
    const byId = new Map(accounts.map((account) => [account.instanceId, account]));
    for (const timer of timers) {
      const [hour, minute] = timer.time.split(":").map(Number);
      const targetMinutes = hour * 60 + minute;
      const elapsedMinutes = currentMinutes - targetMinutes;
      if (elapsedMinutes < 0 || elapsedMinutes >= 5 || timer.lastRunDate === dateKey || timer.lastAttemptDate === dateKey) continue;
      const account = byId.get(timer.instanceId);
      if (!account || account.enableControlActions !== true || this.env.ENABLE_ECS_ACTIONS !== "true") continue;
      try {
        const latestStatus = await queryInstanceStatus(account);
        if (!latestStatus) continue;
        if (timer.action === "StartInstance" && latestStatus !== "Stopped") continue;
        if (timer.action === "StopInstance" && latestStatus !== "Running") continue;
        timer.lastAttemptDate = dateKey;
        await this.ctx.storage.put("dailyTimers", timers);
        await changeInstanceState(account, timer.action);
        timer.lastRunDate = dateKey;
        executed += 1;
        console.log(JSON.stringify({ event: "daily_timer_action", instanceId: timer.instanceId, action: timer.action, time: timer.time }));
        if (timer.chatId) {
          await sendTelegramToChat(this.env, timer.chatId, `定时${timer.action === "StartInstance" ? "开机" : "关机"}请求已提交\n实例：${account.name || account.instanceId}\n时间：${timer.time} 北京时间`).catch(() => undefined);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown error";
        console.error(JSON.stringify({ event: "daily_timer_failed", instanceId: timer.instanceId, action: timer.action, error: message }));
        if (timer.chatId) {
          await sendTelegramToChat(this.env, timer.chatId, `定时任务失败\n实例：${timer.instanceId}\n请检查 ECS 状态和 RAM 权限。`).catch(() => undefined);
        }
      }
    }
    await this.ctx.storage.put("dailyTimers", timers);
    return { ok: true, due: timers.filter((timer) => timer.lastRunDate === dateKey).length, executed };
  }

  async run() {
    await this.runDueTimers();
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
  async scheduled(controller, env, executionContext) {
    const coordinatorId = env.MONITOR_COORDINATOR.idFromName("huzf-aliyun-monitor");
    const coordinator = env.MONITOR_COORDINATOR.get(coordinatorId);
    const runMonitor = controller.cron === SCHEDULE_EVERY_MINUTE && Number(controller.scheduledTime ? new Date(controller.scheduledTime).getUTCMinutes() : new Date().getUTCMinutes()) % 5 === 0;
    const path = runMonitor ? "/run" : "/timers";
    executionContext.waitUntil(
      coordinator.fetch(`https://monitor.internal${path}`, { method: "POST" }).then(async (response) => {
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
