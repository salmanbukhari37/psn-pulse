# Development Plan

Multi-account (US + IN) is a **core requirement from the first release** (requirement update, 2026-12-16).
Budget: **$0 / Cloudflare Free plan only**.

## Phase 0: Research and API validation ✅

- Inspect the environment, initialise the project and tooling.
- Research psn-api, PSNAWP, PsnLib, Store and blog sources; verify Cloudflare Free limits.
- Secure auth module, NPSSO and refresh smoke tests, read-only endpoint probe.
- Multi-account config, migration of the existing `.env`, per-account tests.
- Feasibility matrix (docs/API_FEASIBILITY.md).

## Phase 1: Core infrastructure ✅

- D1 repositories over `migrations/0001_initial.sql`: accounts sync from config, `D1TokenStore` with an `auth:<account>` lease (`withLock`), job_state, outbox, history, poll_runs, integration_health.
- Scheduler: `run:scheduler` lease, due-job selection per account, budgets (≤12 PSN requests per account per tick, ≤10 Slack per tick, ≤50 subrequests and ≤50 D1 queries per invocation), backoff and circuit breaker.
- Outbox drain through `SlackRouter`; permanent vs retryable Slack errors.
- Auth maintenance job (`TokenManager.maintain()`), with a deduplicated per-account re-auth Slack alert.
- JWT `legal_country` check on every NPSSO bootstrap.
- Daily retention cleanup.
- Tests: Workers-runtime integration tests with `@cloudflare/vitest-pool-workers` (local D1); `pnpm poll:once` against local D1.

## Phase 2: Friends and presence (US + IN) ✅

- Friends sync plus cached profiles (`onlineId`).
- Presence detector: online, offline, playing (baseline first; no false offline).
- Friend request detector.
- Live verification: observe a real online transition and a game session on each account, then move features 1–3 and 7 to OPERATIONAL.

## Phase 3: Communication ✅ (built)

- Message detector via `groups` latestMessage (per-thread cursors, own messages ignored, preview toggle).
- Invitations: stays UNSUPPORTED unless the owner-assisted experiment (a friend sends an invite, we probe message types) reveals a reliable signal.

## Phase 4: Trophies and downloads ✅ (trophies built; downloads unsupported)

- Trophy detector (titles diff → earned diff → cached definitions).
- Download completion: UNSUPPORTED; documentation only.

## Phase 5: Store and news ✅ (built; wishlist is a manual watch list)

- PS Plus monthly (global fetch, per-account fan-out, conditional GET).
- Wishlist and price tracking per regional store: investigate persisted queries; fallback to a manual watch list; currency validated per account.
- Game updates: configurable official feeds per account.

## Phase 6: Production deployment (requires owner approval) ✅

- Re-verify Free-plan limits. `wrangler d1 create`, migrations `--remote`, secrets per account, deploy.
- **Verify Sony auth from Cloudflare egress** (first real risk point).
- Measure CPU per tick; confirm the budget in COST_ESTIMATION.md.
- One approved Slack test per channel (`pnpm test:slack --account us|in --confirm`).
- CI/CD: GitHub Actions checks on every push. Deploy stays a manual, approved step.

## Phase 7: Future

- Web dashboard for preferences, Discord and Telegram channels, more regions. The multi-account and multi-channel model is already in place.

## Changes made for the multi-account update

| Area       | Change                                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Config     | Single-account keys → `PSN_<ID>_*` / `SLACK_<ID>_WEBHOOK_URL`, discovered by prefix; `PSN_<ID>_ENABLED`; shared webhooks rejected |
| `.env`     | `pnpm env:init` migrates legacy keys to the US account (values preserved, backup made)                                            |
| Auth       | `TokenManager` per account; AAD per account; JWT region check; `maintain()` for the 10-day refresh tokens                         |
| PSN client | `Accept-Language` fixed to `en-US` (en-IN → HTTP 406), `Country` per account                                                      |
| Routing    | `SlackRouter`, strict per account; region identifier in every header                                                              |
| Store      | Per-account currency validation, regional store URLs                                                                              |
| Database   | Every account table keyed by `account_key`; per-account dedupe constraint                                                         |
| Tests      | Config, routing, isolation, maintain, pricing, schema                                                                             |
| Scripts    | `--account` option (`us`, `in`, `all`) on `test:psn`, `test:probe`, `test:slack`                                                  |
