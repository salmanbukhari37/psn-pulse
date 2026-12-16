# Architecture

## Overview

```text
PlayStation Network (per account)   PlayStation.Blog RSS / publisher feeds (global)
            │                                   │
            ▼                                   ▼
   Cloudflare Worker — one cron trigger (*/3 * * * *), one deployment
            │
            ├─ Scheduler: D1 lease (no overlapping runs), picks due jobs per account
            │
            ├─ For each enabled account, isolated (runForAccounts):
            │     TokenManager(account) → PsnClient(account) → Detectors
            │
            ├─ Global jobs (PS Plus feed, update feeds) fetched once, fanned out per account
            │
            ├─ Detectors compare with D1 state → events + state changes
            │     written together in one db.batch (state + outbox)
            │
            ├─ Outbox drain: pending rows → SlackRouter → that account's webhook only
            │
            ▼
   Slack: #psn-us ← SLACK_US_WEBHOOK_URL      #psn-india ← SLACK_IN_WEBHOOK_URL
            │
            ▼
   Slack iOS app → iPhone push notification
```

## Multi-account model

| Concern             | Design                                                                                                                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account definition  | Env key prefixes: `PSN_<ID>_{NPSSO,REGION,LOCALE,CURRENCY,ENABLED}` + `SLACK_<ID>_WEBHOOK_URL`. `loadConfig()` discovers accounts by prefix, so adding an account is configuration only.                   |
| Account key         | Lower-case prefix (`us`, `in`). Leading column of every account table's primary key, lock names (`auth:us`), log fields.                                                                                   |
| Authentication      | One `TokenManager` + token row per account. Tokens are sealed with AES-GCM whose **AAD includes the account key**, so a US ciphertext cannot be decrypted as IN.                                           |
| Region check        | The access token's `legal_country` claim must equal `PSN_<ID>_REGION`. A mismatch (swapped NPSSO) stops that account.                                                                                      |
| Failure isolation   | `runForAccounts()` catches per account. Auth failure, 429, outage or bug in one account never stops the other. Circuit breakers are per `(account, job)`.                                                  |
| Slack routing       | `SlackRouter` maps account → its own webhook. **No default or fallback webhook.** A missing webhook means "not delivered". Config refuses two accounts sharing a webhook.                                  |
| Deduplication       | `UNIQUE(account_key, event_key)` in `notification_outbox` and `notification_history`. The same real-world event (e.g. a PS Plus post) is delivered once **per account**.                                   |
| Preferences         | `notification_preferences(account_key, feature)`. Each of the 12 features can be toggled per account.                                                                                                      |
| Regional store      | Prices are stored per account with their ISO currency. `assertAccountCurrency()` rejects a price whose currency does not match the account. Links use the account's storefront locale (`en-us` / `en-in`). |
| Regional identifier | Every Slack header ends with `· 🇺🇸 US` / `· 🇮🇳 IN`; the push fallback text starts with `[US]` / `[IN]`.                                                                                                    |

## Locale handling

- **PSN API `Accept-Language`:** always `en-US`. The messaging API returns HTTP 406 for `en-IN` (verified).
- **PSN API `Country`:** account region.
- **Store and price formatting:** account locale (`en-US` → `$69.99`, `en-IN` → `₹3,499.00`).
- **Times:** shown in `TIMEZONE` (Asia/Karachi → "7:30 PM PKT").

## Source layout

```text
src/
  index.ts                     Worker entry (scheduled + /health)
  config/env.ts                Zod config, multi-account discovery, webhook uniqueness
  auth/                        NPSSO/code/refresh exchange, TokenManager, JWT region check, sealed tokens
  security/                    redaction, AES-GCM, fingerprints
  integrations/psn/            read-only PSN client + endpoint catalogue
  integrations/slack/          webhook client (permanent vs retryable errors)
  integrations/news/           RSS parser, PS Plus monthly extraction
  integrations/store/          regional price/currency helpers
  notifications/               Block Kit formatters, event keys, SlackRouter
  services/account-runner.ts   per-account isolation
  types/features.ts            the 12 features and default toggles
  utils/                       fetchWithRetry (timeouts, backoff, jitter, Retry-After), logger, time
migrations/0001_initial.sql    D1 schema
scripts/                       env init/sync, live smoke tests (opt-in, read-only)
tests/unit, tests/integration  Vitest (mocked HTTP; in-memory SQLite for schema)
```

## Polling strategy

All intervals are per account, enforced in code via `job_state.next_run_at`; the cron
tick is 3 minutes.

| Job                               | Interval              | PSN requests per run                          | Notes                                          |
| --------------------------------- | --------------------- | --------------------------------------------- | ---------------------------------------------- |
| presence (online/offline/playing) | 3 min                 | 1 (batch ≤100 friends)                        | write-on-change only                           |
| messages                          | 3 min                 | 1 (+1 per thread with >1 new message, capped) |                                                |
| friend_requests                   | 6 min                 | 1                                             | aligned to the tick                            |
| trophies                          | 15 min                | 1 (+1–2 per changed title)                    |                                                |
| profiles (names)                  | on new friend / daily | 1 per unknown friend, capped                  | cached in `friends.online_id`                  |
| auth maintenance                  | 60 min                | 0–2                                           | refresh token renewal from NPSSO in final 48 h |
| wishlist                          | 60 min                | TBD (Phase 5)                                 | experimental                                   |
| psplus (global)                   | 6 h                   | 1 RSS (conditional GET)                       | runs alone in its tick (CPU)                   |
| game_updates (global)             | 60 min                | 1 per feed                                    | experimental                                   |

Rules:

- **Baseline:** a job's first successful sync stores state and sets `baseline_done_at` without notifying. No historical flood.
- **No false offline:** state only changes from successful, schema-valid responses.
- **Backoff:** on failure, `next_run_at = now + min(interval × 2^failures, 1 h)` plus jitter. After 5 consecutive failures the circuit opens for 30 min. A 429 with `Retry-After` is honoured.
- **Overlap prevention:** a D1 lease `run:scheduler` (TTL 4 min). A tick that cannot acquire it exits immediately.
- **Budgets per invocation:** stays under 50 subrequests and 50 D1 queries (Free plan). Each account gets at most 12 PSN requests per tick, and the Slack drain sends at most 10 messages per tick.

## Notification pipeline

1. A detector produces `{accountKey, eventKey, feature, message}` for enabled features only.
2. In the same `db.batch`, the state update and `INSERT … ON CONFLICT(account_key, event_key) DO NOTHING` into the outbox are written. A crash can't lose or duplicate an event.
3. The drain selects due `pending` rows, marks them `sending`, and delivers via `SlackRouter`:
   - `ok` → `sent` plus a row in `notification_history`
   - retryable → back to `pending` with backoff
   - permanent (e.g. `no_service`) → `dead`, and the integration health becomes `down`
4. Re-auth alerts use event key `auth|reauth|<day>`, at most one per account per day.

## Retention (daily cleanup job)

| Table                           | Retention              |
| ------------------------------- | ---------------------- |
| notification_outbox (sent/dead) | 7 days                 |
| notification_history            | 90 days                |
| poll_runs                       | 14 days                |
| game_activity                   | 30 days                |
| price_history, game_updates     | 180 days               |
| friends (inactive)              | 30 days after unfriend |
