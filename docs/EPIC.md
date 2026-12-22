# Epic Pulse

Posts to `#epic-free-games` when a game becomes free on the Epic Games Store. A separate Worker (`epic-pulse`,
`wrangler.epic.jsonc`) with its own cron (every 15 minutes) and D1 database. No Epic account or key is used.

- **Source:** `store-site-backend-static.ak.epicgames.com/freeGamesPromotions`, the public but **undocumented** feed behind the store page. If Epic changes it, polls fail with `epic.poll_failed` in the logs.
- **Free means** an active promotion with `discountPercentage: 0` (the percentage still to pay) and a price of 0. Ordinary sales are ignored.
- **Once per promotion:** event key = offer id + start time. The first run announces what is free right now.
- **Mystery games** are held until Epic publishes the real title, for at most 2 hours, then announced as they are.
- **Price:** Epic's own normal price when the feed states one; otherwise (the feed says 0 for many giveaways) the public Steam store search, region `EPIC_REGION`, exact name match only. Shown with an approximate PKR amount and, for Steam, a link. Looked up once per new game; if nothing matches, the message has no price.
- **Images:** if Slack rejects a message, it is sent again without the cover.
- It notifies only; claiming stays manual.

## Commands

```bash
pnpm epic:poll:dry              # live feed, in-memory database, messages printed and not sent
pnpm epic:test:slack --confirm  # one test message
pnpm epic:build
```

## First deploy

1. `pnpm exec wrangler d1 create epic-pulse`, then paste the id into `wrangler.epic.jsonc`.
2. `pnpm epic:db:migrate:remote`
3. `pnpm epic:deploy`
4. `pnpm epic:secrets:push --confirm` (`EPIC_SLACK_FREE_GAMES_WEBHOOK_URL` from `.env`)

Afterwards a push to `master` deploys it (CI job `deploy-epic`). Set `EPIC_ENABLED` to `"false"` to switch it off.
