# Cost Estimation: $0/month target

**Budget rule:** Cloudflare **Workers Free plan only**. No paid plan or paid add-on
is enabled without explicit owner approval. On the Free plan, exceeding a daily
limit produces errors (e.g. Error 1027), not charges.

## Free plan limits (verified 2026-12-16)

Sources: developers.cloudflare.com `/workers/platform/limits/`, `/workers/platform/pricing/`,
`/d1/platform/limits/`, `/d1/platform/pricing/`, `/workers/configuration/cron-triggers/`.
**Re-verify immediately before deployment.**

| Resource                          | Free limit                                            |
| --------------------------------- | ----------------------------------------------------- |
| Worker requests                   | 100,000 / day (resets 00:00 UTC)                      |
| CPU time                          | **10 ms per invocation** (HTTP and Cron)              |
| Subrequests (fetch)               | **50 per invocation**                                 |
| Simultaneous outgoing connections | 6                                                     |
| Cron triggers                     | 5 per account; `*/3 * * * *` syntax supported         |
| Cron wall time                    | 15 min                                                |
| Memory                            | 128 MB                                                |
| D1 rows read                      | 5,000,000 / day                                       |
| D1 rows written                   | 100,000 / day                                         |
| D1 storage                        | 500 MB per DB, 5 GB per account                       |
| D1 queries per invocation         | **50** (a `db.batch()` counts as 1)                   |
| Queues                            | 10,000 ops/day. **Not used**; the outbox lives in D1. |

## Assumptions (both accounts combined)

- 2 accounts (US + IN). Today they have 1 and 2 friends; the estimates assume **50 friends per account**.
- 1 cron trigger every 3 min = **480 invocations/day** for all accounts together.
- Busy day: 200 Slack notifications in total.

## Worker invocations

| Item                                                      | Per day                    |
| --------------------------------------------------------- | -------------------------- |
| Cron invocations                                          | 480                        |
| `/health` checks (optional, external monitor every 5 min) | 288                        |
| **Total**                                                 | **~770 of 100,000 (0.8%)** |

## External requests (PSN), per account

| Job                         | Interval           | Req/run   | Req/day                   |
| --------------------------- | ------------------ | --------- | ------------------------- |
| Presence (batch ≤100)       | 3 min              | 1         | 480                       |
| Messages (groups list)      | 3 min              | 1 (+~0.1) | ~530                      |
| Friend requests             | 6 min              | 1         | 240                       |
| Trophies (titles + changed) | 15 min             | 1 (+~0.2) | ~115                      |
| Profiles (names, cached)    | daily / new friend | ≤50       | ≤50                       |
| Token refresh               | 60 min             | 1         | 24                        |
| NPSSO re-exchange           | ~every 8 days      | 2         | ~0.25                     |
| Wishlist (experimental)     | 60 min             | ≤3        | ≤72                       |
| **Total per account**       |                    |           | **~1,500/day ≈ 1.05/min** |

- **Both accounts:** ~3,000 PSN requests/day.
- **Rate check:** ~16 requests per 15 min per account, against the ~300 per 15 min that PSNAWP uses as its default client limit (≈5%).
- **Global (shared):** PS Plus feed 4/day, plus update feeds ~24/day per feed.

## Subrequests per invocation (limit 50)

| Worst-case tick (all jobs due, both accounts)                                                                              | Count                             |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| PSN, per account: refresh 1 + presence 1 + groups 1 + conversations ≤3 + requests 1 + trophies 1 + earned ≤2 + profiles ≤2 | ≤12 × 2 = **24**                  |
| Slack drain (capped)                                                                                                       | ≤10                               |
| PS Plus / feeds (scheduled into a separate tick)                                                                           | 0                                 |
| **Total**                                                                                                                  | **≤34 (budget enforced in code)** |

A typical tick is about 6 (3 per account).

## CPU time (limit 10 ms per invocation)

Network wait and D1 I/O do **not** count; only JavaScript execution does.

| Work                                                               | Estimate                 |
| ------------------------------------------------------------------ | ------------------------ |
| Config parse + AES-GCM decrypt of 2 token sets                     | <1 ms                    |
| JSON parse: presence (50 friends) + groups + trophies, per account | ~1–2 ms                  |
| Diffing and SQL statement building                                 | <1 ms                    |
| Block Kit formatting                                               | <0.5 ms                  |
| **Typical tick**                                                   | **~2–4 ms**              |
| PS Plus RSS (~330 KB) regex parse                                  | **~3–8 ms (unmeasured)** |

**Mitigations:**

- The RSS job runs alone in its tick.
- It uses `If-None-Match` / `If-Modified-Since`, so most fetches return a body-less 304.
- Parsing stops at the first 10 items.

**To verify in Phase 6:** real CPU times from Workers observability.

## D1 operations (per day, both accounts, 50 friends each)

Writes are **only on change**. No presence snapshot is written when nothing changed.

| Operation                                       | Rows read                                           | Rows written                             |
| ----------------------------------------------- | --------------------------------------------------- | ---------------------------------------- |
| Scheduler lease + job_state (≈10 rows) per tick | 480 × ~12 = 5.8k                                    | 480 × ~3 = 1.4k                          |
| Presence state (50 rows/account/run)            | 480 × 2 × 50 = 48k                                  | ~200 changes × ~3 (incl. indexes) = 0.6k |
| Message thread cursors                          | 480 × 2 × ~10 = 9.6k                                | ~100                                     |
| Trophy titles / earned                          | 96 × 2 × ~20 = 3.8k                                 | ~50                                      |
| Outbox + history (200 notifications)            | ~1k                                                 | 200 × ~5 = 1k                            |
| poll_runs (1 summary row per tick)              | —                                                   | 480 × 2 = 1k                             |
| Auth state                                      | 480 × 2 = 1k                                        | ~50                                      |
| Daily cleanup                                   | ~5k                                                 | ~2k deletes                              |
| **Total**                                       | **~75k of 5M (1.5%)**                               | **~6.5k of 100k (6.5%)**                 |
| D1 queries per tick                             | ~8–15 of 50 (state reads + 1–2 batches per account) |                                          |

## Storage

Rough row sizes after retention: friends (100 × 200 B), presence (100 × 200 B), outbox and history (90 days × 200 × 300 B ≈ 5.4 MB), poll_runs (14 d × 480 × 200 B ≈ 1.3 MB), trophies (~5k × 100 B). **Total: under 10 MB of 500 MB.**

## Slack

Incoming webhooks are free and need no Slack paid plan. Volume is about 200 messages/day at most, against a limit of ~1 message per second per webhook. The drain sends at most 10 per tick and spaces deliveries.

## Phase 1 measured shape (mocked integration tests)

- **Idle tick:** at most 10 D1 queries (asserted in a test) and 2 row writes, for the scheduler lease. That is about 960 writes/day, 1% of the free 100,000.
- **Auth job:** hourly per account. 0 outbound requests unless renewing, plus about 2 D1 writes. That is about 96 writes/day for both accounts.
- **Deals job:** once a day per account. 1 Store request, 1 FX request and 1 Slack post, so 6 subrequests/day in total. Outside the digest hour the job only reschedules itself.
- **Worker bundle:** 112 KiB gzip after minification; the free limit is 3 MB.
- CPU time per tick still needs measuring with `wrangler tail` after deployment. Each tick parses at most 24 Store products and 2 small JSON responses.

## Phase 2 additions (presence)

- **PSN:** 1 batched presence request per account per tick, or 480/day per account. That is 0.33 requests/min, well under the 1 request / 3 s pacing that PSNAWP uses. Friends list: 4/day per account. Profiles: only new or week-old names.
- **D1 writes:** the presence job's state row costs 1 write per tick per account (~960/day for both). Presence rows are written only on change. Total including the lease is about 3,000 writes/day, 3% of the free limit.
- **D1 queries per tick:** about 11–13, against a limit of 50 per invocation.

## Phases 3–5 additions

- **PSN per account:** inbox 2 requests per tick (960/day), trophies 1 per 15 min (96/day) plus 2 per title with new trophies. Combined with presence: 3 requests per 3 minutes, about 1 per minute per account, still well under PSNAWP's 1 request / 3 s pacing.
- **Public sources:** PS Plus feed 4/day per account; watched games 1 request per game per 6 h; game-update feeds 1 per feed per 6 h; FX only when a price drop is sent.
- **D1 writes:** job bookkeeping is one batched write per account per tick (~960/day each); state rows only on change. Roughly 5,000 writes/day in total, 5% of the free limit.
- **Per invocation:** measured in tests: idle tick ≤ 20 D1 queries and ≤ 4 requests; the heavy first tick after a deploy 35 / 16. The scheduler defers low-priority jobs past 30 D1 queries / 26 requests (36 / 32 for presence, inbox and auth) and caps Slack sends by what is left, so an invocation stays under 50 of each.

## Monthly summary

| Resource         | Usage                 | Free limit   | Headroom          |
| ---------------- | --------------------- | ------------ | ----------------- |
| Worker requests  | ~23k/month (770/day)  | 100k/**day** | >99%              |
| D1 reads         | ~75k/day              | 5M/day       | 98%               |
| D1 writes        | ~6.5k/day             | 100k/day     | 93%               |
| D1 storage       | <10 MB                | 500 MB       | 98%               |
| Subrequests/tick | ≤34                   | 50           | 32%               |
| CPU/tick         | ~2–4 ms (RSS: verify) | 10 ms        | verify in Phase 6 |
| **Cost**         | **$0**                |              |                   |

## Scaling notes

- **More friends:** presence batches cost one extra request per 100 friends per account.
- **More accounts:** each adds ~6 subrequests to a worst-case tick. Beyond ~4 accounts, the scheduler spreads accounts across alternating ticks instead of increasing the cron rate. Adding cron triggers is also free, with up to 5 per Cloudflare account.

---

# Steam Pulse (second Worker): added 2026-12-21

**Target: $0/month, Workers Free plan only, no paid add-on.** Limits re-verified on 2026-12-21 against developers.cloudflare.com
(`/workers/platform/limits/`, `/workers/platform/pricing/`, `/d1/platform/limits/`, `/d1/platform/pricing/`): unchanged from the table above
(10 ms CPU per cron invocation, 50 subrequests, 50 D1 queries, 100 bound parameters per D1 query, 5 cron triggers, 100,000 requests/day,
D1 5 M rows read and 100 k rows written per day, 500 MB per database, 10 databases per account).
**D1 row quotas are per account, so PSN and Steam are summed below.**

## Steam usage (wishlist of 300 games, 50 notifications/day)

| Item                                                                                  | Per day                                      |
| ------------------------------------------------------------------------------------- | -------------------------------------------- |
| Steam cron invocations (`*/15`)                                                       | 96                                           |
| Combined Worker requests (PSN 480 + Steam 96 + health)                                | ~900 of 100,000                              |
| Steam subrequests: wishlist 1 + 6 price calls, ×96                                    | ~670                                         |
| top sellers (1 + 2) ×24, free (1 + 1) ×48, FX 2, ITAD ≤2/event                        | ~270                                         |
| Slack webhooks                                                                        | ≤ 50                                         |
| D1 rows written (leases, job_state, poll_runs, cursor, price changes, outbox/history) | ~1,800–2,500                                 |
| D1 rows read                                                                          | ~40k                                         |
| Storage                                                                               | < 5 MB (price history only on change, 180 d) |

## Combined PSN + Steam

| Resource              | PSN (above) | Steam  | Total  | Free limit | Used |
| --------------------- | ----------- | ------ | ------ | ---------- | ---- |
| Worker requests / day | ~770        | ~100   | ~870   | 100,000    | <1 % |
| D1 rows written / day | ~6.5 k      | ~2.5 k | ~9 k   | 100,000    | ~9 % |
| D1 rows read / day    | ~75 k       | ~40 k  | ~115 k | 5,000,000  | ~2 % |
| Storage               | <10 MB      | <5 MB  | <15 MB | 500 MB × 2 | <3 % |
| Cron triggers         | 1           | 1      | 2      | 5          |      |

## Per-invocation limits (asserted in `tests/integration/steam-pipeline.test.ts`)

| Scenario                                      | D1 queries | Subrequests | Limit |
| --------------------------------------------- | ---------- | ----------- | ----- |
| Idle tick (nothing due)                       | ≤ 6        | 0           | 50    |
| Baseline tick, 300-game wishlist + top 100    | ≤ 50       | ≤ 50        | 50    |
| Busy tick, 300 sales starting at once         | ≤ 50       | ≤ 50        | 50    |
| Real dry run, 1 tracked game + top 100 + free | 35         | 11          | 50    |

Jobs are deferred above 30 D1 queries / 26 requests and Slack sends are capped by the remainder.

## CPU (10 ms limit): measured in Node, **verify in production**

JSON parse + mapping of the 248 KB top-sellers response ≈ **2 ms**; a 60-app `appdetails` response ≈ 0.1 ms. These are warm-Node figures, not workerd.
Mitigation: at most one heavy job per tick (top sellers and free discovery never share an invocation). Watch CPU in the dashboard after the first deploy.

## Steam failure cost isolation

Separate Worker, separate D1, separate cron: Steam errors, retries and rate limits cannot consume PSN's subrequest/query budget or delay its 3-minute cron.
The only shared resource is the account-level daily D1 quota (≈9 % used in total), so even a Steam retry storm (bounded by job backoff, a circuit breaker after 5
failures and `MAX_ATTEMPTS = 6` per Slack message) cannot realistically reach the limit.

## Monthly cost

**$0.** Cloudflare Workers Free + D1 Free + free webhooks + free FX/Steam/ITAD (ITAD key is free). No paid service is enabled anywhere.
