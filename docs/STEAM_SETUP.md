# Steam Pulse Setup

Nothing here is deployed automatically. The Steam Worker ships **disabled** (`STEAM_ENABLED=false`).

## 1. Find your SteamID64

1. Open Steam → your name → **View my profile**.
2. If the URL is `steamcommunity.com/profiles/7656119…` the 17-digit number is your SteamID64.
3. If it is `steamcommunity.com/id/yourname`, paste that URL into <https://steamid.io> and copy **steamID64**.

Put it in `.env` as `STEAM_ID64=7656119…` (it must start with `7656119` and have 17 digits).

## 2. Make the wishlist visible

Steam → profile → **Edit Profile → Privacy Settings** → **Game details: Public**. (Steam returns the same empty answer for a private
and an empty wishlist, so a private one cannot be detected; Steam Pulse posts a "wishlist not visible" notice and keeps its last list.)

## 3. Optional API keys (both can stay empty)

- **Steam Web API key** (`STEAM_WEB_API_KEY`): not needed. Only if you want one: <https://steamcommunity.com/dev/apikey>.
- **IsThereAnyDeal key** (`STEAM_ITAD_API_KEY`), enables verified "historical low" badges: register an app in your ITAD account (see <https://docs.isthereanydeal.com> → Getting started) and copy
  its API key. A rejected key does not stop notifications; the badge is just omitted (the smoke test reports `403 Invalid or expired api key`).

## 4. Create the three Slack webhooks

For each of `#steam-wishlist`, `#steam-deals`, `#steam-free-games`: Slack → **Apps → Incoming Webhooks** (or create a Slack app → Incoming Webhooks → Add New Webhook to Workspace) → choose the channel → copy the URL.
They must be **three different URLs** and **must not be your PSN webhooks** (config validation refuses both).

## 5. Configure `.env`

```bash
pnpm env:init            # adds any missing STEAM_* keys from .env.example
```

Fill in: `STEAM_ID64`, `STEAM_SLACK_WISHLIST_WEBHOOK_URL`, `STEAM_SLACK_DEALS_WEBHOOK_URL`, `STEAM_SLACK_FREE_GAMES_WEBHOOK_URL`
(and optionally the API keys). Defaults: region `IN`, currency `INR`, poll 15 min, wishlist minimum 1 %, top-deals minimum 50 %, digest 20:00 (`TIMEZONE`), PKR estimates via `LOCAL_CURRENCY`.
Advanced: `STEAM_DISCOUNT_THRESHOLDS`, `STEAM_AAA_MIN_USD`, `STEAM_WATCH_APPIDS` (track any AppID), `STEAM_UPCOMING_SALES`, `STEAM_DISABLED_FEATURES`.

To change region: set both together (e.g. `STEAM_REGION=US`, `STEAM_CURRENCY=USD`). The currency Steam returns is validated; a mismatch stops the poll instead of showing wrong prices.

## 6. Run the local tests (none of them posts to Slack unless told to)

```bash
pnpm check && pnpm test:integration && pnpm build && pnpm steam:build
pnpm steam:test:api         # read-only Steam/ITAD smoke test
pnpm steam:test:wishlist    # your wishlist with live prices (needs STEAM_ID64)
pnpm steam:test:deals       # today's top-seller deals, tiers, AAA, PKR
pnpm steam:poll:dry --runs 2   # the real scheduler on an in-memory DB; Slack messages are printed, never sent
pnpm steam:test:slack                         # dry run
pnpm steam:test:slack --channel all --confirm # ONE test message per channel (live)
pnpm steam:dev              # wrangler dev for the Steam Worker on :8788 (--test-scheduled)
pnpm steam:db:migrate:local # apply migrations-steam to the local D1
```

## 7. Deploy to Cloudflare (only when you decide to)

1. `pnpm exec wrangler d1 create steam-pulse` (creates remote infrastructure; Free plan, no charge). Paste the printed `database_id` into `wrangler.steam.jsonc`.
2. `pnpm steam:db:migrate:remote`
3. `pnpm steam:secrets:push` (dry run lists names) then `pnpm steam:secrets:push --confirm` (uploads only `STEAM_*` secrets to the **steam-pulse** Worker).
4. Set `"STEAM_ENABLED": "true"` in `wrangler.steam.jsonc` (or the dashboard).
5. `pnpm steam:deploy` (checks) then `pnpm steam:deploy --confirm`.

`pnpm steam:deploy` refuses to run while the placeholder database id is present. On a push to `master`, CI (job `deploy-steam`) applies the Steam migrations and deploys `steam-pulse` (and `steam-pulse-pk` once its database id is set), separately from the PSN deploy job, so one failing never blocks the other. Pushes to other branches only run checks. The first poll posts one "wishlist synced" summary per channel instead of flooding.

## 8. Monitor usage and cost

- Cloudflare dashboard → **Workers & Pages → steam-pulse → Metrics / Logs** (observability is on): look for `steam.scheduler.done` (`usage.d1`, `usage.fetch`), `steam.job_failed`, `steam.channel_not_configured`.
- **Workers & Pages → Plans / Usage** and **Storage & Databases → D1 → steam-pulse → Metrics** for daily rows read/written and storage.
- `npx wrangler tail steam-pulse --format pretty` while testing; check **CPU time** per invocation stays well under 10 ms.
- Free-plan overruns fail with errors, they do not bill. Do not add a paid plan.

## Troubleshooting

| Symptom                                       | Cause / fix                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `refusing to use these prices` / job failing  | Steam returned another currency (bad region). Fix `STEAM_REGION`/`STEAM_CURRENCY`. |
| "Steam wishlist not visible"                  | Profile Game details are private, or the wishlist is empty.                        |
| Nothing arrives, log `channel_not_configured` | That channel's webhook is not set; the sale stays pending and is sent once it is.  |
| No historical-low badge                       | No/invalid ITAD key, or ITAD has no INR price for the game.                        |
| `Invalid Steam configuration`                 | Names the bad variable; values are never printed.                                  |
