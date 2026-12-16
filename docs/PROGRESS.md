# Progress

## 2026-12-16: Phases 3–5 built: messages, friend requests, trophies, PS Plus, watched-game prices, game updates (not yet deployed)

- `inbox` job (every tick, per account): one `groups` request (newest message of every conversation) and one `receivedRequests` request.
  - Messages: one notification per conversation per tick, from its newest message. The owner's own messages are ignored (own account id read once from `devices/accounts/me` and stored in `accounts.psn_account_id`). Photos, videos, voice notes and stickers are labelled; unknown message types show "(new message)" and their type number is logged (this is how an invite type could be found later). Bodies are never stored; the cursor is just the message id and time. A per-account `showPreview: false` option hides the text.
  - Friend requests: new requesters are announced with their online id (at most 5 lookups per tick); vanished requests are marked resolved.
- `trophies` job (every 15 min): 1 request for recently updated titles; only a title whose earned count went up costs 2 more (earned list, names). Trophies earned before the baseline are never announced; after that, anything not yet recorded is (this catches trophies that sync late). At most 10 trophy messages per run.
- `psplus` job (every 6 h, public feed): posts published in the last 7 days, once per account.
- `wishlist` job (every 6 h, public Store query `metGetPricingDataByConceptId`, verified live for US/USD and IN/INR): checks watched games added with `pnpm watch add-game`; a new or deeper sale is posted with the store's own currency and ≈ PKR.
- `game_updates` job (every 6 h): RSS feeds added with `pnpm watch add-feed`; only posts newer than when the feed was added. Links are rendered only if they are plain https.
- First run of every detector is a silent baseline (no flood of old items).
- Free-tier guard: the scheduler counts D1 queries and outbound requests per invocation and defers low-priority jobs to the next tick before the 50/50 limits; Slack sends are capped by what is left. Token reads are cached per run (one D1 read per account instead of one per PSN request). Job bookkeeping is written in one batch per account.
- Migration `0003` adds `game_update_sources.added_at` and `wishlist_items.checked_at`.
- Tests: 121 unit + 34 integration, all mocked. First tick after a deploy: 35 D1 queries / 16 requests; idle tick: ≤ 20 D1 queries / ≤ 4 requests.
- **Not yet verified live:** a real new message, friend request or trophy reaching Slack.

## 2026-12-16: Phase 2 built and deployed: friend online / offline / started playing

- `friends` job (every 6 h):
  - syncs the friends list per account and deactivates unfriended accounts
  - fetches display names, at most 10 per run; only `onlineId` is stored, never real names
- `presence` job (every tick): one batched presence request per 50 friends, then `detectPresence`, a pure function:
  - The first sighting is a silent baseline.
  - offline → online fires at once. A friend who is already in a game gets one "started playing" message (or "online" if that toggle is off).
  - Offline is debounced: it needs a second offline reading at least 2.5 min later. A single flaky reading sends nothing.
  - Changed rows and their notifications are written in **one atomic D1 batch** (idempotent, crash-safe).
  - Game sessions are recorded in `game_activity` (30-day retention).
- Toggles per account: `friend_online` (on), `friend_playing` (on), `friend_offline` (off by default).
- Safety: PSN jobs are skipped while an account has no session, so a rejected NPSSO is retried only by the hourly auth job, never every 3 minutes.
- Migration `0002` adds `presence_state.offline_candidate_at`. It is applied locally; remote is pending the deploy.
- Tests: 108 unit + 28 integration. All are mocked; the end-to-end cases cover shared-friend routing, per-account toggles, debounce and flapping.
- **Not yet verified live:** an online/in-game presence from Sony has not been observed (only offline was seen in Phase 0).

## 2026-12-16: Phase 1 core built (not deployed)

### Done

- **D1 layer** (`src/db/`):
  - leases (`run:scheduler`, `auth:<account>`)
  - account mirroring (write-on-change)
  - `D1TokenStore` with sealed tokens and the auth lease
  - job state with backoff and a circuit breaker
  - transactional outbox with per-account dedupe and history
  - preferences, retention, poll-run telemetry
- **Scheduler** (`src/services/scheduler.ts`): one cron every 3 min, with per-account failure isolation; drains at most 8 sends per tick.
- **Jobs:**
  - `auth` (hourly): bootstrap, proactive NPSSO renewal, one sign-in alert per rejected NPSSO.
  - `deals` (daily at `DEALS_DIGEST_HOUR`): Store deals digest with ≈PKR prices and a currency guard.
  - `retention` (daily).
- **Store resilience:**
  - two known query ids, tried in order
  - `STORE_QUERY_HASH` override, no code change needed
  - one "Store Deals Paused" alert when all ids are rejected
- New feature toggle `store_deals` (default on). New config: `LOCAL_CURRENCY`, `DEALS_DIGEST_HOUR`, `STORE_QUERY_HASH`.
- Worker bundle minified: 112 KiB gzip.
- Tests: 95 unit and 23 integration, all mocked. The integration suite runs the real migrations on node:sqlite through a D1 adapter. It covers:
  - routing, dedupe, retry and dead-letter behaviour
  - lease overlap, AAD isolation, failure isolation, the sign-in alert
  - query-id rotation, and the idle-tick D1 query budget

### Deployed (owner-approved) and verified live

- D1 `psn-pulse` created (APAC) and migration applied remotely; Worker deployed with cron `*/3 * * * *`; startup time 37 ms.
- Secrets uploaded by the owner with `pnpm secrets:push --confirm`. Production uses its own `TOKEN_ENCRYPTION_KEY`, which has never been displayed.
- **First live tick, 2026-12-16 10:36 UTC (15:36 PKT):**
  - The NPSSO → token exchange succeeded from Cloudflare's network for both US and IN (~1.5 s each). Sony did not block Cloudflare.
  - Sealed tokens are stored per account; the refresh token expires 2026-12-26.
  - No failures and no Slack messages, as expected.
  - The deals job is scheduled for 15:00 UTC (20:00 PKT).
- Still to measure: CPU time per tick (Cloudflare dashboard → Workers → psn-pulse → Metrics).

## 2026-12-16: Phase 0 complete (including the multi-account update)

### Done

- Project initialised: TypeScript (strict), pnpm, Wrangler 4.174, Vitest 4.1, ESLint (typescript-eslint strict), Prettier, Zod 4. TypeScript is pinned to 6.0.x because typescript-eslint does not support TS ≥ 6.1 yet.
- Cloudflare Free-plan limits verified from the official docs (COST_ESTIMATION.md).
- Researched psn-api 2.18.1, PSNAWP 3.1.0, PsnLib (obsolete), PS Store web and PlayStation.Blog feeds.
- Secure auth module: NPSSO → code → tokens, refresh grant, single-flight renewal, lock hook, NPSSO fallback, `ReauthRequiredError`, proactive `maintain()`, sealed per-account storage, redaction everywhere.
- Multi-account: config discovery, strict Slack routing, account runner isolation, per-account dedupe schema, JWT region check, regional pricing helpers.
- D1 schema `0001_initial.sql`, validated by applying it to a local D1 and by in-memory SQLite tests.
- 74 automated tests (68 unit + 6 schema integration) (mocked HTTP and in-memory SQLite), all passing.

### Live results (read-only, real credentials)

| Check                                  | US                                                                 | IN                                                                    |
| -------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| NPSSO → tokens                         | ✅                                                                 | ✅                                                                    |
| Refresh grant                          | ✅ (no rotation, no extension)                                     | not separately run                                                    |
| Token `legal_country` matches config   | ✅ US                                                              | ✅ IN                                                                 |
| Distinct PSN accounts                  | ✅                                                                 | ✅                                                                    |
| Friends / batch presence / profiles    | ✅                                                                 | ✅                                                                    |
| Friend requests                        | ✅ (empty)                                                         | ✅ (empty)                                                            |
| Message groups                         | ✅                                                                 | ✅ after `Accept-Language` fix                                        |
| Trophies (titles, earned, definitions) | ✅                                                                 | ✅                                                                    |
| PS Plus feed (public)                  | ✅                                                                 | ✅ (shared source)                                                    |
| Slack delivery (routing)               | ✅ arrived only in #psn-us, iPhone push received (owner-confirmed) | ✅ arrived only in #psn-india, iPhone push received (owner-confirmed) |
| Store deals (public GraphQL)           | ✅ 4,505 deals, USD; digest posted to #psn-us                      | ✅ 4,275 deals, INR; digest posted to #psn-india                      |

### Key findings

1. **Refresh tokens last ~10 days**, not ~2 months, and refreshing does not extend them. The NPSSO must be kept as a secret and re-exchanged before expiry.
2. **The messaging API rejects `Accept-Language: en-IN` (HTTP 406)**. PSN calls use `en-US`; the store keeps `en-IN`.
3. Batch presence has no display names, so names come from `/profiles` (cached).
4. Invitations and download completion have no data source (UNSUPPORTED). Wishlist and game updates are EXPERIMENTAL.

### Not yet done / blocked

- **No notification is operational.** Detectors, scheduler and outbox start in Phase 1–2.
- Sony auth from Cloudflare IPs: untested until deployment, which needs approval.

### Next

Phase 1: D1 repositories, D1 token store with lease, scheduler, outbox drain, auth maintenance and re-auth alerts.
