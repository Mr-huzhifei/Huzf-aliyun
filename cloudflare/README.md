# Cloudflare Workers monitor (separate from the server version)

This is an independent scheduled monitor. It does not replace or change the Python scripts in `src/` and does not deploy to the ECS host. Every five-minute monitor check sends an instance status report to the configured Telegram chat. Telegram uses a paginated inline instance menu, compact status cards with traffic meter, authorization-aware action buttons, and inline timer presets. The example configuration defaults to dry-run. The deployed account is configured for 180 GB CDT account-aggregate threshold stop and low-traffic auto-start on the configured Hong Kong ECS. This account has one discovered ECS, but CDT `TrafficDetails` may include EIP/CBWP usage and is not a per-ECS-only counter. Production action flags live only in Cloudflare Secrets, not in this repository.

## Important safety and API scope

- `ListCdtInternetTraffic` returns CDT usage for the supplied time range. This implementation currently sums the returned `TrafficDetails` and uses that value against each account entry's `trafficLimit`. Confirm the API's aggregation scope and units against the [official API reference](https://help.aliyun.com/zh/cdt/developer-reference/api-cdt-2021-08-13-listcdtinternettraffic) and a read-only test before enabling any ECS actions. The code intentionally requires both `enableActions: true` and `trafficScopeConfirmed: true` for an account, plus the global `ENABLE_ECS_ACTIONS=true` switch.
- Keep those action flags off until you verify which traffic dimension the API returns, set an account-appropriate threshold, grant narrowly scoped RAM permissions, and test on a non-production instance.
- The traffic query uses the current UTC calendar month bounds. CDT details are account-level and may include products such as EIP/CBWP; they are not proven to be per-ECS usage. The configured 180 GB value is compared to this AK-level aggregate.
- Each account entry includes AK/SK in the `ALIYUN_ACCOUNTS` secret. Use a dedicated RAM user and rotated credentials; never commit credentials or put them in this folder.
- Durable Object storage serializes monitor runs and stores cooldown/failure state. A state storage migration or deleting the Durable Object can reset cooldown history.
- Telegram webhook commands: admin-only `/list` and `/status <instance name or ID>` query live ECS status/spec/IP and CDT AK-level monthly traffic. `/start_instance`, `/stop`, `/reboot`, `/timers`, `/timer_start`, `/timer_stop`, and `/timer_delete` follow the root README. Instance actions require inline confirmation. Configure `TELEGRAM_ADMIN_IDS` for all admin commands. Manual controls/timers require account `enableControlActions: true` and global `ENABLE_ECS_ACTIONS=true`; start is restricted to Stopped instances. Automatic traffic-based stop/start uses separate `enableActions` and `enableStartActions` flags.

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
    "enableControlActions": false,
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

The Worker was initially bootstrapped using `wrangler.bootstrap.toml`. The active deployment uses `wrangler.toml`, runs a one-minute Cron (monitor every five minutes; daily timers every minute), and handles Telegram webhook commands. The configured production account is opted into a 180 GB AK-level CDT aggregate stop/start threshold and confirmed manual controls; CDT aggregate includes products such as EIP/CBWP and is not per-ECS-only. These flags are held in Cloudflare Secrets, not this repository. The example config below remains disabled by default.

After rotated RAM credentials are stored as secrets, deploy the scheduled monitor from this directory:

```sh
npx wrangler deploy
```

This uses one `* * * * *` Cron in UTC. Daily timers are checked every minute and interpreted in Beijing time; monitoring runs only when the UTC minute is divisible by five. The Durable Object serializes runs and persists monitor, timer and confirmation state.

After deployment, register the Telegram webhook. Keep the secret token in PowerShell memory; do not paste it into chat or command history. Use a random 32+ character `TELEGRAM_WEBHOOK_SECRET` as the `secret_token`:

```powershell
$token = Read-Host "Bot API token"
$secret = Read-Host "Webhook secret"
$body = @{ url = "https://huzf-aliyun-monitor.<account-subdomain>.workers.dev/telegram"; secret_token = $secret; allowed_updates = @("message", "callback_query") } | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/setWebhook" -ContentType "application/json" -Body $body
Remove-Variable token, secret, body
```

Use the exact `workers.dev` hostname shown by Wrangler after deployment. Verify with `getWebhookInfo`. `/start`, `/help`, and `/menu` show supported query/control/timer commands; `/list` and all ECS-control commands are restricted to user IDs listed in `TELEGRAM_ADMIN_IDS`.

## Enable ECS actions (opt-in, after validation only)

Manual controls and scheduled timers are separately gated by per-account `enableControlActions: true` plus the global `ENABLE_ECS_ACTIONS=true`. The RAM user must have ECS write permissions for the selected actions. `/start_instance`, `/stop` and `/reboot` require a Telegram confirmation button; each confirmation is user-bound and expires after five minutes. Daily timers are checked each minute in Beijing time, with one attempt per scheduled action per Beijing day; result notifications go to the chat that created the timer.

1. Keep all automatic threshold-action flags false until CDT scope/units and the target instance are verified.
2. For manual `/start_instance`, `/stop`, `/reboot`, or timers, set `enableControlActions: true` for the specific account.
3. Set Worker variable `ENABLE_ECS_ACTIONS=true` only when you intend to permit these confirmed manual operations; the RAM user also needs matching ECS write permissions.
4. Every manual action requires an inline confirmation bound to the admin user and expires after five minutes. Start/reboot/stop requests also validate the current ECS state.
5. Traffic-based automatic stop is separate: it additionally requires `enableActions: true` and `trafficScopeConfirmed: true`; only one such target per AccessKeyId is allowed because CDT traffic may be account-wide.
6. Traffic-based automatic start is separately gated by `enableStartActions: true`; leave it false unless explicitly desired.
7. Test on a low-risk instance before relying on automation for cost protection.
