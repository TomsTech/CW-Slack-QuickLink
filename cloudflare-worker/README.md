# CW-Slack-QuickLink — Cloudflare Worker

TypeScript edge deployment of the CW Slack slash command. Zero infrastructure, global latency, free tier.

## Features

- **Multi-ticket** — `/cw 123 456 789` returns all tickets in one rich message (up to 10)
- **Block Kit cards** — colour-coded status, company, priority, assignee
- **KV caching** — 5 minute edge cache for CW API responses
- **Deferred responses** — handles slow CW API lookups within Slack's 3s deadline via `ctx.waitUntil()`
- **Secret rotation** — accepts two signing secrets simultaneously for zero-downtime rotation
- **Workspace allowlist** — optional `ALLOWED_TEAM_IDS` restricts which Slack workspaces can use the command
- **Observability** — `/health`, `/version`, structured JSON logs per invocation

## Prerequisites

- Node.js 18+ and npm
- Cloudflare account with Workers enabled
- Slack app with slash command configured
- (Optional) ConnectWise Manage API credentials for ticket enrichment

## Quick start

```bash
cd cloudflare-worker
npm install
```

### 1. Set your CF account

Export these env vars (or use `wrangler login`):

```bash
export CLOUDFLARE_ACCOUNT_ID="your_account_id"
export CLOUDFLARE_API_TOKEN="your_api_token"
```

### 2. Create the KV namespace

```bash
npx wrangler kv namespace create CW_TICKET_CACHE
```

Copy the returned `id` into `wrangler.toml` (replace `__REPLACE_ME__`).

### 3. Set secrets

```bash
npx wrangler secret put SLACK_SIGNING_SECRET
# optional (for enrichment):
npx wrangler secret put CW_PUBLIC_KEY
npx wrangler secret put CW_PRIVATE_KEY
# optional (during signing secret rotation):
npx wrangler secret put SLACK_SIGNING_SECRET_OLD
```

### 4. Configure public vars

Edit `wrangler.toml` `[vars]`:

```toml
CW_BASE_URL = "https://na.myconnectwise.net/v4_6_release/connectwise.aspx?routeTo=ServiceFV&recid="
CW_API_URL = "https://na.myconnectwise.net/v4_6_release/apis/3.0"
CW_COMPANY_ID = "your_company_id"
ALLOWED_TEAM_IDS = "T01234567"  # optional, comma-separated
VERSION = "1.0.0"
```

### 5. Deploy

```bash
npx wrangler deploy
```

Your worker is now live at `https://cw-slack-quicklink.<your-subdomain>.workers.dev`.

### 6. Create the Slack app

The fastest way is to use the included manifest:

1. Go to https://api.slack.com/apps/new
2. Choose **"From an app manifest"**
3. Select your workspace
4. Paste the contents of [`slack-app-manifest.json`](slack-app-manifest.json)
5. **Edit the slash command URL** before submitting to match your deployed worker (default is `https://cw.netier.team/slack/cw`)
6. Click **Create**, then **Install to Workspace**
7. In **Basic Information**, copy the **Signing Secret**
8. Run `npx wrangler secret put SLACK_SIGNING_SECRET` and paste it

Alternatively, create the app manually and point the `/cw` slash command at:

```
https://<your-worker-domain>/slack/cw
```

## Local development

```bash
npx wrangler dev
```

Then send a test request (you'll need to compute a valid Slack signature against a local dev secret):

```bash
curl -X POST http://localhost:8787/slack/cw \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -H "X-Slack-Request-Timestamp: $(date +%s)" \
  -H "X-Slack-Signature: v0=..." \
  -d "team_id=T123&user_id=U456&text=1234567"
```

## Endpoints

| Path | Method | Description |
|---|---|---|
| `/slack/cw` | POST | Slash command handler (Slack only) |
| `/health` | GET | Returns JSON with subsystem status |
| `/version` | GET | Returns worker version info |

## Configuration reference

### Secrets (via `wrangler secret put`)

| Name | Required | Purpose |
|---|---|---|
| `SLACK_SIGNING_SECRET` | Yes | Slack signing secret for request verification |
| `SLACK_SIGNING_SECRET_OLD` | No | Previous signing secret — accepted during rotation |
| `CW_PUBLIC_KEY` | No | CW Manage API public key (enables enrichment) |
| `CW_PRIVATE_KEY` | No | CW Manage API private key (enables enrichment) |

### Vars (via `wrangler.toml` `[vars]`)

| Name | Required | Purpose |
|---|---|---|
| `CW_BASE_URL` | Yes | Ticket URL prefix (everything before the ticket number) |
| `CW_API_URL` | No | CW Manage REST API base URL (enables enrichment) |
| `CW_COMPANY_ID` | No | CW company identifier (enables enrichment) |
| `CW_CLIENT_ID` | No | CW integration client GUID — **required for Cloud/SaaS CW** (falls back to `CW_COMPANY_ID` for on-prem) |
| `ALLOWED_TEAM_IDS` | No | Comma-separated Slack team IDs — empty/unset allows all |
| `VERSION` | No | Shown on `/version` and `/health` endpoints |

### Bindings (via `wrangler.toml`)

| Binding | Type | Purpose |
|---|---|---|
| `CW_TICKET_CACHE` | KV namespace | Caches CW API responses for 5 minutes |

## Behaviour modes

### With CW API enrichment
Rich Block Kit cards with summary, status, company, priority, and assignee. Status emoji shown at a glance.

### Without CW API enrichment
Falls back to plain mrkdwn links — same behaviour as the original Flask version with no API creds.

## Observability

Each slash command invocation logs a structured JSON line:

```json
{
  "event": "slash_cw",
  "teamId": "T01234567",
  "userId": "U01234567",
  "tickets": 3,
  "cacheHits": 2,
  "cwApiMs": 187,
  "totalMs": 203,
  "deferred": false
}
```

Tail logs live: `npx wrangler tail`

## Security notes

- **Signature verification** uses Web Crypto HMAC-SHA256 with a manual constant-time comparison (Workers runtime lacks `crypto.timingSafeEqual`)
- **Replay protection** via 5-minute timestamp window
- **Content-Type enforcement** — requests without `application/x-www-form-urlencoded` are rejected
- **Workspace allowlist** — optional but recommended when deployed to a public endpoint

## Cost

Free tier covers 100,000 requests/day. A typical Slack workspace uses a few hundred `/cw` invocations per day, so operating cost is $0.
