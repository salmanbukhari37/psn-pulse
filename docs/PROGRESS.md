# Progress

## 2026-12-23: Automatic game news from PlayStation.Blog

- New `game_news` job (every 3 h per account, 1 public request): reads the official PlayStation.Blog feed and posts "📰 News About Your Game" for posts about games that account has trophies in (its `trophy_titles`). Nothing to configure.
- Matching: a post tag equal to the game name, or the full name (7+ characters) inside the post title; names are normalized (case, ™/®, "(PS5)", "PS4 & PS5", punctuation).
- Posts from the last 2 days, at most 3 per run, each once per account (toggle: `game_update`).
- Checked against the live feed and the accounts' real game lists (read-only): one account matched 1 post, the other 0 in that window.
- Limit: small patches (v1.02 etc.) are not on the Blog; only bigger updates, DLC, events and announcements.

## Live status (2026-12-22, from production D1)

- Sent so far: friend online (7 IN / 7 US), started playing (11 / 9), trophies (4 / 1), daily deals (7 / 7); 53 sent, 0 failed, no failing jobs. Online, playing and trophy notifications are now verified live.
- Not yet seen live: a new PSN message or friend request.

## 2026-12-21: Steam Pulse built (branch `feature/steam-pulse`, nothing deployed, nothing pushed)

A second, fully independent Worker. The PSN Worker, D1 database, secrets, 3-minute cron and PSN migrations are unchanged.

- **Architecture:** `wrangler.steam.jsonc` (Worker `steam-pulse`, cron `*/15`, own D1 `steam-pulse`, migrations in `migrations-steam/`), code in `src/steam/`. Ships `STEAM_ENABLED=false` with a placeholder D1 id; the D1 database has **not** been created. See [STEAM_ARCHITECTURE.md](STEAM_ARCHITECTURE.md).
- **Verified live (read-only, 2026-12-21):** wishlist, `appdetails` prices (INR/USD), Browse items, weekly top sellers (98 ranks), free-promo discovery. **Documented only:** IsThereAnyDeal (needs a key; the key found in `.env` is rejected by ITAD with 403 "Invalid or expired api key", so badges stay off). **Unsupported:** free weekends/trials. See [STEAM_API_FEASIBILITY.md](STEAM_API_FEASIBILITY.md).
- **Features:** wishlist sync, wishlist discounts, further price drops, top-100 deals with 50/75/90 tiers, AAA label, free-to-keep (vs free-to-play), release notices, manual AppID tracking, daily digest, configured upcoming-sale reminders, verified historical-low badge (ITAD, optional).
- **Region:** IN/INR default; the provider's currency is validated every time (Steam silently returns USD for an unsupported `cc`). PKR ≈ via the existing FX integration.
- **Slack:** three channels via `SteamRouter`; no fallback webhook; config rejects shared webhooks and any reuse of a PSN webhook. Block Kit: title, cover, original/discounted price, %, savings, ≈ PKR, expiry, historical low, Steam link, region.
- **Reliability:** reused outbox/lease/jobs; sale-episode model (recurring sales re-notify, same price does not); silent baseline + single summary; ≤8 notifications per run; cursor continuation; one heavy job per tick; budget guard.
- **Reused PSN modules, minimally touched:** `outbox.ts` (router interface, `steam_*` feature type), `http.ts` (`requestUrl`, `bodyText`), `redact.ts` (`?key=` pattern), `d1-shim.ts` (migrations dir argument), `sync-dev-vars.ts`, CI (`pnpm steam:build`).
- **Tests:** 199 unit + 77 integration (all mocked HTTP; Steam endpoints separately smoke-tested read-only). `pnpm check`, `pnpm test:integration`, `pnpm build`, `pnpm steam:build` all pass.
- **Not done / needs the owner:** create the Steam D1 database, upload secrets, enable and deploy; live Slack test (`pnpm steam:test:slack --confirm`); replace the ITAD key; measure real CPU time after deploy.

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
