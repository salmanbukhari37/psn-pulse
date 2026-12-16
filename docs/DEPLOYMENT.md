# Deployment

> Status: **deployed** (2026-12-16). Since then, every push to `master` that passes CI
> deploys automatically via GitHub Actions; the owner chose "push = deploy".
> Everything stays on the Cloudflare **Free plan**. GitHub Actions is free for public repositories.

## Automatic deploys (GitHub Actions)

`.github/workflows/ci.yml` runs the checks on every push and pull request. For a push to `master` only, a `deploy` job then:

1. applies new D1 migrations: `wrangler d1 migrations apply psn-pulse --remote`
2. runs `wrangler deploy`

Pull requests never deploy. Pull requests from forks never see secrets.

**One-time setup.** GitHub needs exactly two secrets. The PSN and Slack credentials stay in Cloudflare only.

1. **Cloudflare API token:** Cloudflare dashboard → My Profile → API Tokens → Create Token → Create Custom Token.
   - Permissions: Account · **Workers Scripts** · Edit, and Account · **D1** · Edit.
   - Account Resources: Include → your account.
   - Zone resources are not needed (no routes; `workers_dev` is off).
   - Copy the token. It is shown once.
2. **Account ID:** Cloudflare dashboard → Workers & Pages → the right-hand panel shows "Account ID".
3. **GitHub:** repository → Settings → Secrets and variables → Actions → New repository secret. Add:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`

Never put these values in the code, in an issue, or in chat. To revoke access, delete the token in Cloudflare.

## Watched games and game-update feeds

Price-drop alerts and game-update posts only cover what you add. From your computer (uses your local wrangler login; nothing is sent to chat):

```sh
pnpm watch list
pnpm watch add-game --account us https://store.playstation.com/en-us/concept/10015533           # dry run: shows the game and price
pnpm watch add-game --account us https://store.playstation.com/en-us/concept/10015533 --confirm # writes to the production D1
pnpm watch add-feed --account in --label "Game name" https://example.com/patch-notes/feed/ --confirm
pnpm watch remove-game --account us 10015533 --confirm
```

Use a store link from that account's own region (`en-us` for US, `en-in` for India). Add `--local` to use the local development database.

The sections below describe the manual first-time setup, which has already been done.

## Prerequisites

- A Cloudflare account on the Workers **Free** plan, with no paid add-ons. On Free, overages produce errors, not bills.
- `pnpm install`, then `npx wrangler login` (interactive; run it yourself with `! npx wrangler login`).
- Two Slack incoming webhooks from **one Slack app**: one for `#psn-us`, one for `#psn-india`.
- An NPSSO per PSN account. Sign in to playstation.com with that account (use a separate private window per account), then open `https://ca.account.sony.com/api/v1/ssocookie`.

## 1. Re-verify Free-plan limits

Check that the numbers in `docs/COST_ESTIMATION.md` still match:

- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/d1/platform/limits/

## 2. Create the D1 database (free)

```bash
npx wrangler d1 create psn-pulse
```

Put the printed `database_id` into `wrangler.jsonc`, then:

```bash
npx wrangler d1 migrations apply psn-pulse --remote
```

## 3. Set secrets (never in wrangler.jsonc, never in chat)

Each command prompts for the value, which is not echoed or stored in shell history:

```bash
npx wrangler secret put PSN_US_NPSSO
npx wrangler secret put SLACK_US_WEBHOOK_URL
npx wrangler secret put PSN_IN_NPSSO
npx wrangler secret put SLACK_IN_WEBHOOK_URL
npx wrangler secret put TOKEN_ENCRYPTION_KEY   # use a NEW key, not the local one
```

Generate a production key locally without printing it to the terminal history:
`node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx wrangler secret put TOKEN_ENCRYPTION_KEY`

Non-secret settings (`PSN_<ID>_REGION/LOCALE/CURRENCY/ENABLED`, `TIMEZONE`, …) live in `wrangler.jsonc` `vars`.

## 4. Deploy

```bash
pnpm db:migrate:remote   # applies migrations/ to the remote D1 database
pnpm release             # check + integration tests, then `wrangler deploy`
```

(`pnpm deploy` is a built-in pnpm command, so the script is named `release`.)

## 5. Verify

What the first cron ticks do (Phase 1):

- **First tick (within 3 min):** each account exchanges its NPSSO for tokens, which are stored sealed in `auth_state`. This is the first PSN call from Cloudflare's network, so it is the main first-time risk. If Sony blocks it, the job records the failure and backs off; nothing is sent to Slack.
- **Every hour:** auth maintenance. The NPSSO is re-exchanged about 48 h before the ~10-day session ends. If Sony rejects it, one "PSN Sign-in Needed" message goes to that account's channel.
- **Daily at `DEALS_DIGEST_HOUR` (default 20:00 PKT):** one Store deals message per channel, with ≈PKR prices.
- **Daily:** retention cleanup.

Checks:

- `npx wrangler tail`: watch a tick (`scheduler.done` log) and look at CPU time.
- `npx wrangler d1 execute psn-pulse --remote --command "SELECT account_key, job, consecutive_failures, last_error, datetime(next_run_at/1000,'unixepoch') AS next FROM job_state"`
- `npx wrangler d1 execute psn-pulse --remote --command "SELECT account_key, access_expires_at, refresh_expires_at FROM auth_state"` (metadata only; tokens are sealed).
- Slack: one approved test per channel.
- D1: `npx wrangler d1 execute psn-pulse --remote --command "SELECT account_key, integration, status FROM integration_health"`.

## Adding an account later

1. Add `PSN_<ID>_REGION/LOCALE/CURRENCY/ENABLED` to `wrangler.jsonc` vars.
2. Run `wrangler secret put PSN_<ID>_NPSSO` and `SLACK_<ID>_WEBHOOK_URL`.
3. Deploy. The account row and preferences are created on the next tick.

## Disabling an account

Set `PSN_<ID>_ENABLED` to `"false"` in vars and deploy. Its data is kept; polling stops.

## Rotating an NPSSO (every time Sony expires it)

Run `npx wrangler secret put PSN_<ID>_NPSSO`. The next maintenance run re-exchanges it. No redeploy is needed; secrets apply to new invocations.
