# `/wishlist` Slack command

Add PSN games to the price watch by name, from Slack. The channel picks the account:
`#psn-us` uses the US store and `#psn-india` the India store (`SLACK_WISHLIST_CHANNELS`).

| Command                           | What it does                                       |
| --------------------------------- | -------------------------------------------------- |
| `/wishlist add <name or link>`    | Shows matching games with prices and an Add button |
| `/wishlist list`                  | Shows watched games with Remove buttons            |
| `/wishlist remove <part of name>` | The same list, filtered                            |

Replies are visible only to the person who typed the command. Alerts go to the account's channel.

## Setup

1. Deploy the Worker. The deploy output shows its URL: `https://psn-pulse.<subdomain>.workers.dev`.
2. At https://api.slack.com/apps open the app that owns the webhooks (or create one).
3. **Basic Information → App Credentials → Signing Secret:** copy it, run
   `pnpm exec wrangler secret put SLACK_SIGNING_SECRET` and paste it at the prompt. Never put it in chat or git.
4. **Slash Commands → Create New Command:** command `/wishlist`, request URL `<worker URL>/slack/commands`.
5. **Interactivity & Shortcuts:** on, request URL `<worker URL>/slack/interactions`.
6. **Install App → Reinstall to Workspace.**

Private channel: Slack hides its name, so the command replies with the channel id. Put that id in
`SLACK_WISHLIST_CHANNELS` in `wrangler.jsonc`, e.g. `us:C0123456789,in:psn-india`, and redeploy.

## Notes

- Until `SLACK_SIGNING_SECRET` is set, both routes answer 404. Unsigned or old requests get 401.
- Anyone in the Slack workspace who can use the command in those channels can change the list.
- Prices are live, with an approximate PKR amount. `list` prices the first 20 games and shows covers for the first 15 (free-plan request limit).
- Alerts follow the game's default edition, whose price is the one shown. Free and unpriced games cannot be added.
- Games are named after the edition whose price is watched, not the series ("Call of Duty®: Modern Warfare® 4").
- Links work from `store.playstation.com` (product or concept) and `www.playstation.com/<locale>/games/<name>`.
- Search, add and list replies show the cover, sale alerts a wide picture. If Slack cannot load it, the message is sent without it.
- The search is an unofficial Store query (EXPERIMENTAL). If Sony changes it, a Store link may still work.
