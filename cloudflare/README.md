# Cloudflare Workers monitor (separate from the server version)

This is an independent scheduled monitor. It does not replace or change the Python scripts in `src/` and does not deploy to the ECS host. The default configuration is **dry-run**: it queries traffic and ECS status, emits a log and (if configured) a Telegram alert, but does not start or stop ECS instances.

## Important safety and API scope

- `ListCdtInternetTraffic` returns CDT usage for the supplied time range. This implementation currently sums the returned `TrafficDetails` and uses that value against each account entry's `trafficLimit`. Confirm the API's aggregation scope and units against the [official API reference](https://help.aliyun.com/zh/cdt/developer-reference/api-cdt-2021-08-13-listcdtinternettraffic) and a read-only test before enabling any ECS actions. The code intentionally requires both `enableActions: true` and `trafficScopeConfirmed: true` for an account, plus the global `ENABLE_ECS_ACTIONS=true` switch.
- Keep those action flags off until you verify which traffic dimension the API returns, set an account-appropriate threshold, grant narrowly scoped RAM permissions, and test on a non-production instance.
- The traffic query uses current UTC month bounds. Confirm the API accepts this range and whether its reporting window/units match the old monitor's threshold semantics.
- Each account entry includes AK/SK in the `ALIYUN_ACCOUNTS` secret. Use a dedicated RAM user and rotated credentials; never commit credentials or put them in this folder.
- Durable Object storage serializes monitor runs and stores cooldown/failure state. A state storage migration or deleting the Durable Object can reset cooldown history.
- Telegram inbound commands use a webhook at `/telegram`. `/start`, `/help`, and `/menu` provide help; admin-only `/list` and `/status <instance name or ID>` query live ECS status, spec, public IP, and CDT current-month traffic. Traffic is labeled as AccessKey-level aggregate. This worker does not implement ECS control commands. Register the Telegram webhook with a secret token and configure `TELEGRAM_ADMIN_IDS` for info commands.

## Install and test locally

Requires Node.js 22.19+ (current Wrangler 4 requirement).

```sh
cd cloudflare
npm install
npm test
npx wrangler login
```

## Configure secrets

Create a JSON array with one object per monitored ECS target. Supply the JSON directly to the interactive Wrangler prompt; do not save real keys in a file or commit a real config. Example shape (placeholders only):

```json
[
  {
    "name": "my-ecs",
    "accessKeyId": "ROTATED_RAM_ACCESS_KEY_ID",
    "accessKeySecret": "ROTATED_RAM_ACCESS_KEY_SECRET",
    "region": "cn-hangzhou",
    "instanceId": "i-example",
    "resourceGroupId": "optional-resource-group-id",
    "trafficLimit": 180,
    "paused": false,
    "enableActions": false,
    "enableStartActions": false,
    "trafficScopeConfirmed": false
  }
]
```

In `cloudflare/`, set secrets interactively so values are not saved in shell history:

```sh
npx wrangler secret put ALIYUN_ACCOUNTS
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_ADMIN_IDS
```

Wrangler prompts for each value. Telegram secrets are optional; without alert token/chat ID, alerts are skipped. For inbound Bot replies, also set `TELEGRAM_WEBHOOK_SECRET` to a random 32+ character value and `TELEGRAM_ADMIN_IDS` to a JSON array of Telegram numeric user IDs, for example `[8671181467]`.

## Deploy

The Worker name was initially bootstrapped using `wrangler.bootstrap.toml`. The active deployment uses `wrangler.toml`, runs the monitor Cron every five minutes, and handles Telegram webhook commands. ECS actions remain disabled by the account configuration.

After rotated RAM credentials are stored as secrets, deploy the scheduled monitor from this directory:

```sh
npx wrangler deploy
```

This uses `wrangler.toml`; its Cron Trigger `*/5 * * * *` runs in UTC. The Durable Object is configured to serialize runs and persist state. Do not deploy the scheduled configuration until `ALIYUN_ACCOUNTS` is configured.

After deployment, register the Telegram webhook. Keep the secret token in PowerShell memory; do not paste it into chat or command history. Use a random 32+ character `TELEGRAM_WEBHOOK_SECRET` as the `secret_token`:

```powershell
$token = Read-Host "Bot API token"
$secret = Read-Host "Webhook secret"
$body = @{ url = "https://huzf-aliyun-monitor.<account-subdomain>.workers.dev/telegram"; secret_token = $secret; allowed_updates = @("message") } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/setWebhook" -ContentType "application/json" -Body $body
Remove-Variable token, secret, body
```

Use the exact `workers.dev` hostname shown by Wrangler after deployment. Verify with `getWebhookInfo`. `/start`, `/help`, `/menu` reply that the bot is in read-only mode; `/list` replies only to user IDs listed in `TELEGRAM_ADMIN_IDS`.

## Enable ECS actions (opt-in, after validation only)

1. Verify the CDT API response, time window, units, and whether traffic is account-wide or dimension-filtered.
2. Set `trafficScopeConfirmed` to `true` only for entries where the threshold is correct for the returned measurement.
3. Set `enableActions` to `true` only for the specific target that may be automatically stopped. At most one target per AccessKeyId is allowed because traffic may be account-wide.
4. Leave `enableStartActions` false unless you separately want automatic boot after traffic falls below the threshold.
5. Set the global Worker variable `ENABLE_ECS_ACTIONS` to the literal string `true` in Cloudflare Workers settings. Leave it unset/false for dry-run.
6. Re-run local tests and verify with a low-risk instance before relying on it for cost protection.

With `enableActions`, `trafficScopeConfirmed`, and the global switch enabled, a running instance over the threshold may be stopped. Automatic start is a separate opt-in and also requires `enableStartActions: true`; leave it false to avoid automatic boot.
