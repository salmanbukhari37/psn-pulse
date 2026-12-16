# Troubleshooting

## Authentication

| Symptom                                                        | Cause                                                  | Fix                                                                                                                                                               |
| -------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NPSSO was rejected (error_code 4165)` / `ReauthRequiredError` | The NPSSO expired or you signed out everywhere         | Get a new NPSSO for **that** account, update `.env` (local) or `wrangler secret put PSN_<ID>_NPSSO` (production), then run `pnpm test:psn --account <id> --fresh` |
| `Token legal_country XX ≠ configured region YY`                | An NPSSO was pasted into the wrong account's slot      | Swap the values in `.env`                                                                                                                                         |
| `[blocked, HTTP 403]`                                          | Sony's edge refused the request (bot protection or IP) | Wait and retry later; if it happens only on Cloudflare, see API_FEASIBILITY.md → Cloudflare egress                                                                |
| "🔐 PSN Sign-in Needed" in Slack                               | Refresh token close to expiry and NPSSO rejected       | Same as the first row. The alert shows when service stops                                                                                                         |
| Refresh token "expires in 10 days"                             | Expected (Sony's current lifetime)                     | Nothing. Renewal from the NPSSO is automatic                                                                                                                      |

## Messages API returns HTTP 406 (code 2285702)

The API rejects some `Accept-Language` values (for example `en-IN`). The client always sends `en-US` (`PSN_API_LANGUAGE`); don't pass the store locale to `PsnClient`.

## Configuration errors

`pnpm env:init` shows which keys are set or empty, without values. Errors name the variable, never its value. Common cases:

- `SLACK_IN_WEBHOOK_URL: must differ from SLACK_US_WEBHOOK_URL`: each account needs its own webhook or channel.
- `PSN_IN_CURRENCY: is required`: every account needs region, locale and currency.

## Slack

| Reason                                     | Meaning                                                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `no_service`, `invalid_token`              | Webhook revoked; create a new one                                                              |
| `channel_not_found`, `channel_is_archived` | The channel behind the webhook is gone                                                         |
| `invalid_payload`                          | Bug in the message builder; please report                                                      |
| `no_webhook_for_account`                   | `SLACK_<ID>_WEBHOOK_URL` is not set. Messages are never re-routed to another account's channel |

## Local token cache

`.local/psn-tokens.<account>.enc` is encrypted with `TOKEN_ENCRYPTION_KEY`. If the key changes, the cache can't be read and is recreated automatically (one NPSSO exchange). To reset: `pnpm test:psn --fresh`.

## Probe shows an unknown `messageType`

Types other than 1, 3, 210, 1011 and 1013 are logged and ignored. `2006` (alternative `2001`) has been observed once per conversation and looks like a system message.

## Store deals stopped ("Store Deals Paused" in Slack)

Sony rejected every known Store query id (`StoreQueryRotatedError`). PSN notifications are not affected.

1. Open https://store.playstation.com/en-us/pages/deals in a desktop browser, open DevTools → Network, and filter for `op?operationName=categoryGridRetrieve`.
2. In that request's `extensions` parameter, copy the 64-character `sha256Hash`.
3. Set it without a code change: add `STORE_QUERY_HASH` to `wrangler.jsonc` vars and deploy (it is not a secret), or locally put it in `.env` and check with `pnpm deals`.

The alert is sent once per set of rejected ids, so a new id that later breaks alerts again.

## "Wishlist Price Alerts Paused" in Slack

Sony rotated the Store price query id (`CONCEPT_PRICE_HASH` in `src/integrations/store/concept-price.ts`). Find the current `metGetPricingDataByConceptId` hash in the browser DevTools Network tab on any store.playstation.com game page, update the constant, and push. Other notifications keep working.

## A message, trophy or request did not arrive

- The first run of each detector after a deploy is a silent baseline: only things that happen after it are posted.
- Messages: one notification per conversation per 3 minutes (its newest message); your own messages are skipped.
- Trophies are checked every 15 minutes and appear on PSN only after the console syncs.
- `job_state` and `poll_runs` in D1 show each job's last success and errors (`wrangler d1 execute psn-pulse --remote --command "SELECT * FROM job_state"`).

## A job keeps failing

`job_state.last_error` holds the redacted reason. Failed jobs back off exponentially (capped at 6 h); after 5 consecutive failures the circuit opens until the next scheduled retry. One account's failures never block the other account.

## Cloudflare limits

- Error 1027: daily Worker request limit reached (resets 00:00 UTC). It shouldn't happen at ~800 requests/day; look for a runaway HTTP caller of `/health`.
- Error 1102 or "exceeded CPU": check which job ran in that tick (`poll_runs`). The RSS jobs are scheduled to run alone.
