# PSN Pulse

PlayStation Network notifications delivered to Slack (and so to your iPhone), for
**multiple PSN accounts** (US and India), running serverless on the **Cloudflare
Workers Free plan** ($0/month). Your PC and PS5 don't need to stay on.

> **Status: Phase 0 complete. No notification is operational yet.**
> See [docs/PROGRESS.md](docs/PROGRESS.md) and the feature matrix in
> [docs/API_FEASIBILITY.md](docs/API_FEASIBILITY.md).

| Account | Region | Store      | Slack channel |
| ------- | ------ | ---------- | ------------- |
| US      | US     | en-US, USD | `#psn-us`     |
| India   | IN     | en-IN, INR | `#psn-india`  |

## Quick start (local)

```bash
pnpm install
pnpm env:init          # creates or upgrades .env and generates TOKEN_ENCRYPTION_KEY; prints key names only
# Fill PSN_US_NPSSO, SLACK_US_WEBHOOK_URL, PSN_IN_NPSSO, SLACK_IN_WEBHOOK_URL in .env yourself.
pnpm check             # typecheck, lint, format check, unit tests
pnpm test:psn          # live auth for every account (read-only)
pnpm test:probe        # live read-only endpoint probe (prints structure only)
```

### Getting an NPSSO

1. Open a **private** browser window per account and sign in at https://www.playstation.com.
2. In the same window, open https://ca.account.sony.com/api/v1/ssocookie.
3. Copy the `npsso` value (or the whole JSON, which is accepted too) into that account's `PSN_<ID>_NPSSO` in `.env`.
4. Never paste it into chats, issues or commits.

## Commands

| Command                                                  | What it does                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------- |
| `pnpm dev`                                               | Syncs `.dev.vars` from `.env`, then `wrangler dev --test-scheduled` |
| `pnpm build`                                             | Bundles the Worker (`wrangler deploy --dry-run`)                    |
| `pnpm typecheck` / `pnpm lint` / `pnpm format`           | Static checks                                                       |
| `pnpm test`                                              | Unit tests (mocked; **not** live verification)                      |
| `pnpm test:integration`                                  | Schema tests on in-memory SQLite                                    |
| `pnpm test:psn [--account us\|in] [--fresh] [--refresh]` | Live auth smoke test, read-only                                     |
| `pnpm test:probe [--account us\|in] [filter]`            | Live read-only endpoint probe                                       |
| `pnpm test:news`                                         | Live PS Plus feed check (public)                                    |
| `pnpm test:slack --account us\|in [--confirm]`           | Sends **one** test message per account, only with `--confirm`       |
| `pnpm env:init` / `pnpm env:sync`                        | Create or upgrade `.env` / write `.dev.vars`                        |

Commands from the original plan that are not listed yet (`test:presence`, `test:messages`,
`poll:once`, `deploy`, …) arrive with the features they test.

## Documentation

- [Architecture](docs/ARCHITECTURE.md): pipeline, multi-account isolation, polling
- [API feasibility](docs/API_FEASIBILITY.md): what PSN allows, live test results, risks
- [Cost estimation](docs/COST_ESTIMATION.md): Free-plan budget for both accounts
- [Security](docs/SECURITY.md) · [Deployment](docs/DEPLOYMENT.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Development plan](docs/DEVELOPMENT_PLAN.md) · [Progress](docs/PROGRESS.md)

## Disclaimer

This project uses unofficial PlayStation Network endpoints (the same ones community
libraries use). It isn't affiliated with or endorsed by Sony. Using it carries some
account risk; see API_FEASIBILITY.md → Terms of service and account risk.
