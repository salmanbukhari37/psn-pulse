# Steam Pulse Architecture

Steam Pulse extends this repository into the first step of **Gaming Pulse** (PlayStation, Steam, later Epic Games, Xbox, GOG).
It is a **separate Cloudflare Worker with its own D1 database and cron**; the PSN Worker, its D1 database, secrets and 3-minute cron are untouched.

```text
 Steam Web API / Store          IsThereAnyDeal (optional)        ExchangeRate-API (FX)
        │                                │                              │
        ▼                                ▼                              ▼
 ┌─────────────────────── Worker "steam-pulse" (wrangler.steam.jsonc) ────────────────────┐
 │ cron */15 → runSteamScheduled                                                           │
 │   disabled? → return (0 D1, 0 requests)                                                 │
 │   lease run:steam (no overlap) → jobs (isolated, budget-aware, ≤1 heavy job per tick):  │
 │     wishlist   sync list → metadata → prices → decide() → [state + outbox] one batch    │
 │     topsellers weekly top 100 → prices → decide() (deals audience)                      │
 │     free       discover → validate 100 %-off → free-to-keep                             │
 │     digest     daily at STEAM_DEALS_DIGEST_HOUR + upcoming-sale reminders               │
 │     maintenance retention                                                               │
 │   drain outbox → SteamRouter → one webhook per channel                                  │
 └──────────────┬──────────────────────────────────────────────────────────────────────────┘
                ▼                                                      ▼
   D1 "steam-pulse" (migrations-steam/)                 #steam-wishlist  #steam-deals  #steam-free-games
```

## What is shared with PSN Pulse (reused, not copied)

| Reused module                       | How                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/utils/http.ts`                 | `fetchWithRetry` (timeouts, exponential backoff + jitter, `Retry-After`); two tiny helpers added                                                                                                 |
| `src/utils/logger.ts`, `budget.ts`  | Redacting JSON logger; D1/fetch per-invocation counters (Workers Free 50/50)                                                                                                                     |
| `src/security/redact.ts`            | Secret scrubbing; one pattern added for `?key=` API keys                                                                                                                                         |
| `src/integrations/fx/rates.ts`      | `fetchFxRate` for ≈ PKR amounts (cached 12 h in D1, stale up to 7 d)                                                                                                                             |
| `src/integrations/slack/webhook.ts` | `SlackWebhook` delivery                                                                                                                                                                          |
| `src/db/outbox.ts`                  | Transactional outbox (`enqueueStatement`, `drainOutbox`, retries with exponential backoff, dead-lettering). `drainOutbox` now accepts any `{deliver()}` router; `feature` also accepts `steam_*` |
| `src/db/lease.ts`, `src/db/jobs.ts` | Overlap lease, job scheduling, failure backoff and circuit breaking                                                                                                                              |
| `src/notifications/format.ts`       | `esc`, `safeLinkUrl`, `regionFlag`                                                                                                                                                               |

PSN-specific code (auth, tokens, detectors, PSN client) is **not** imported by the Steam Worker (asserted by a test).

## Separate D1 database: decision

**Yes, a dedicated `steam-pulse` database.** Reasons: (1) fault and migration isolation: a bad Steam migration cannot touch PSN data;
(2) PSN migrations stay untouched, as required; (3) independent retention and storage; (4) Free plan allows 10 databases per account.
**Caveat:** D1's row-read/row-write quotas (5 M / 100 k per day) are per _account_, so PSN and Steam still share them (see COST_ESTIMATION.md).

## Data model (`migrations-steam/0001_steam_initial.sql`)

| Table                                            | Purpose                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `wishlist_items`, `watched_games`                | Wishlist (by SteamID64) and manually tracked AppIDs                                                    |
| `apps`                                           | Cached metadata (name, type, cover, release date, `seen_unreleased`)                                   |
| `prices`, `price_history`                        | Current validated price per (app, region); history appended only on change (180 d)                     |
| `active_discounts`                               | **Sale episodes** (see below): `seq`, `ends_ts`, `notified_final_minor`, `notified_pct`                |
| `top_sellers`                                    | Latest top-seller snapshot (rewritten only when the ranking changes)                                   |
| `itad_games`, `historical_lows`                  | Verified all-time lows (cache, 7 d)                                                                    |
| `notification_outbox`, `notification_history`    | Outbox (channel in `account_key`, CHECK-constrained to `wishlist/deals/free`) and 90-day dedupe ledger |
| `job_state`, `poll_runs`, `locks`, `steam_state` | Scheduling, run log (14 d), overlap lease, key/value (cursor, baseline, FX cache, digest marker)       |

Indexes cover the outbox drain, history purge, wishlist/active lookups and top-seller joins. Retention runs daily (`purgeSteam`).

## Notification logic (`src/steam/detect.ts`, pure and unit-tested)

A **sale episode** is one continuous discount. It ends when a poll sees no discount, or when its announced end time (+30 min) has passed.

| Situation                                                | Result                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| No open episode, discount ≥ audience minimum             | New episode (`seq`+1), **sale_start**, key `sale\|app\|region\|seq` |
| Same episode, price unchanged                            | Nothing (duplicate prevention)                                      |
| Same episode, final price below what Slack last heard    | **price_drop**, key `drop\|app\|region\|seq\|final`                 |
| Deals audience (top sellers)                             | price_drop only on crossing a higher 50/75/90 tier                  |
| Discount gone, later a sale at the **same price**        | New `seq` → notifies again (recurring sale)                         |
| Old sale expired and an identical one replaced it unseen | `rollover` (end time passed) → notifies again                       |
| 100 % off a paid game (store type 0)                     | **free_to_keep**, own channel, once per promotion                   |
| Permanently free-to-play / DLC at 100 %                  | Never announced                                                     |

Idempotency is layered: deterministic event keys, `UNIQUE(account_key,event_key)` in the outbox, `notification_history`, and state + enqueue in **one `db.batch`** (atomic).

**No flooding:** the first wishlist pass is silent and posts _one_ summary (current sales listed once). The first top-sellers/digest pass is silent.
After that, at most 8 notifications per job run (deepest discounts first); the rest wait for the next poll with their state untouched, so none is lost.

## Reliability and Cloudflare budget

- **Overlap:** D1 lease `run:steam` (4 min TTL); a second invocation exits immediately.
- **Failure isolation:** each job is isolated; failures back off exponentially with jitter and open a circuit after 5 (reused `job_state`). A Steam crash is logged only by the Steam Worker.
- **Continuation:** the wishlist job processes ≤300 apps per run with a cursor in `steam_state`; large wishlists finish across invocations; the baseline completes when a full pass completes.
- **Per-invocation budget:** jobs are deferred above 30 D1 queries / 26 requests; Slack sends are capped by what is left; at most **one heavy job** (≈250 KB top-sellers parse) per tick for the 10 ms CPU limit.
- **Slack:** 429/5xx are retried with backoff (30 s → 1 h, max 6 attempts, then `dead`). A channel without a webhook never receives a fallback; the sale stays pending until it is configured.

## Channel isolation

`SteamRouter` maps `wishlist | deals | free` to three webhooks. There is no default webhook. Config refuses two Steam channels sharing a URL **and** any Steam
URL that equals a `SLACK_<ID>_WEBHOOK_URL`. All Steam variables start with `STEAM_`, which the PSN account discovery regex (`^(?:PSN|SLACK)_…`) cannot match.

## Extending to Epic Games / Xbox / GOG

The reusable seams are already generic: the HTTP/retry layer, outbox, lease, job scheduler, FX and Slack webhook. A new store needs (1) a client returning
validated `{appid, currency, initial, final, discount, ends}` snapshots, (2) its own migration/Worker or a `store` column, (3) a `format.ts` mapping.
`decide()` and the episode model are store-agnostic. Deliberately **not** abstracted yet (one store = no abstraction to validate it against).
