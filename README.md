# Global Entry Scanner

Cloudflare Worker that polls the CBP Trusted Traveler scheduler every minute and sends a Discord notification when an earlier Global Entry appointment opens up.

Checks **San Francisco** (loc 5446) and **San Jose** (loc 16655). Notifies whenever the earliest available date changes and is earlier than your current appointment date (set via config endpoint).

## How it works

- **Cron trigger** fires every minute
- Fetches `https://ttp.cbp.dhs.gov/schedulerapi/slot-availability?locationId=<id>` for each location
- Compares the earliest available date against your current appointment date (stored in KV, set via `/config`)
- Sends a Discord embed with a link to `ttp.cbp.dhs.gov` if an earlier slot is found
- Deduplicates via Workers KV (i.e., only notifies on a *change*, not every poll)
- Errors (non-200, network failures) notify once, then suppress for 30 minutes

## Setup

### 1. Prerequisites

```
npm install
npx wrangler login
```

### 2. Create KV namespace

```
npx wrangler kv namespace create SCANNER_STATE
```

Paste the returned `id` into `wrangler.jsonc`:

```jsonc
"kv_namespaces": [{ "binding": "SCANNER_STATE", "id": "<paste here>" }]
```

### 3. Set secrets

```
npx wrangler secret put DISCORD_WEBHOOK_URL
npx wrangler secret put CONTROL_TOKEN
```

- **`DISCORD_WEBHOOK_URL`**: create a webhook in any Discord server/channel under *Integrations → Webhooks*
- **`CONTROL_TOKEN`**: any random string; gates the `/sleep`, `/wake`, `/status`, and `/config` routes

### 4. Regenerate types

```
npx wrangler types
```

### 5. Deploy

```
npm run deploy
```

### 6. Set your appointment date

Visit `https://<worker>.workers.dev/config?token=<CONTROL_TOKEN>` and enter your current appointment date. The scanner skips polling until a date is saved.

## Configuration

Vars in `wrangler.jsonc` (redeploy to change):

| Variable | Default | Description |
|---|---|---|
| `ERROR_COOLDOWN_MINUTES` | `30` | Minutes between repeated error notifications |
| `SLEEP_HOURS` | `8` | Default hours sleep mode stays active |

## Endpoints

All routes require `?token=<CONTROL_TOKEN>`.

| Route | Description |
|---|---|
| `GET /config` | HTML form to view/update your appointment date |
| `GET /sleep[&hours=N]` | Pause scanning for N hours (default: `SLEEP_HOURS`). Auto-resumes. |
| `GET /wake` | Resume scanning immediately |
| `GET /status` | Show whether the scanner is active or paused |

Save `/sleep` and `/wake` as home screen shortcuts on your phone for one-tap control.

## Local development

Copy the example env file and fill in real values:

```
cp .dev.vars.example .dev.vars
```

Start the dev server:

```
npm run dev
```

Trigger a cron tick manually:

```
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=*+*+*+*+*"
```

Test sleep mode:

```
curl "http://localhost:8787/sleep?token=<CONTROL_TOKEN>&hours=1"
curl "http://localhost:8787/status?token=<CONTROL_TOKEN>"
curl "http://localhost:8787/wake?token=<CONTROL_TOKEN>"
```
