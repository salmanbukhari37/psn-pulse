# API Feasibility

Last updated: **2026-12-16** (Phase 0, live read-only tests on both accounts)

PlayStation Network has **no public, documented API**. Everything below uses the
private endpoints of the PlayStation mobile app as documented by community
libraries, or public web feeds. Endpoints can change or disappear without notice.

## Status legend

There are two separate columns, so a working endpoint is never confused with a working notification.

**Data source status**

| Status           | Meaning                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------- |
| **VERIFIED**     | Endpoint called live with real credentials for **both** accounts (US + IN) and returned the expected data.  |
| **DOCUMENTED**   | Endpoint/field is documented by a maintained library, but the relevant data has not been observed live yet. |
| **EXPERIMENTAL** | A possible source exists but is unstable, undocumented, or needs further investigation.                     |
| **UNSUPPORTED**  | No known data source exists.                                                                                |
| **BLOCKED**      | A source exists but cannot be used (technical, legal or risk reasons).                                      |

**Notification status**: `NOT IMPLEMENTED` → `IMPLEMENTED (mock-tested)` → `OPERATIONAL (live-tested)`.
**No notification is operational yet.**

## Feature matrix

| #   | Feature                    | Data source                                                            | Data source status                                                                       | Notification status                                                                                                            |
| --- | -------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Friend comes online        | `userProfile/v2/internal/users/basicPresences` (batch)                 | **VERIFIED** (offline states observed; online not yet observed)                          | IMPLEMENTED (Phase 2, mocked tests); not yet seen live                                                                         |
| 2   | Friend goes offline        | same                                                                   | **VERIFIED**                                                                             | IMPLEMENTED (Phase 2, mocked tests); not yet seen live                                                                         |
| 3   | Friend starts playing      | `gameTitleInfoList` in presence                                        | **DOCUMENTED** (no friend was playing during tests)                                      | IMPLEMENTED (Phase 2, mocked tests); not yet seen live                                                                         |
| 4   | New PSN message            | `gamingLoungeGroups/v1/members/me/groups` → `mainThread.latestMessage` | **VERIFIED**                                                                             | IMPLEMENTED (Phase 3, mocked tests); not yet seen live                                                                         |
| 5   | Game invitation            | none known                                                             | **UNSUPPORTED**                                                                          | NOT IMPLEMENTED (unknown message types are logged for a later test)                                                            |
| 6   | Party invitation           | none known                                                             | **UNSUPPORTED**                                                                          | NOT IMPLEMENTED                                                                                                                |
| 7   | Friend request             | `userProfile/v1/internal/users/me/friends/receivedRequests`            | **VERIFIED** (endpoint; both lists empty, item shape not yet observed)                   | IMPLEMENTED (Phase 3, mocked tests); not yet seen live                                                                         |
| 8   | Game download completed    | none (console-local state)                                             | **UNSUPPORTED**                                                                          | NOT IMPLEMENTED (no source)                                                                                                    |
| 9   | Wishlist discount          | Store `metGetPricingDataByConceptId` (per watched game)                | **EXPERIMENTAL** (price query verified live US+IN; PSN wishlist itself has no known API) | IMPLEMENTED as a manual watch list (`pnpm watch`), mocked tests                                                                |
| 10  | PS Plus monthly games      | PlayStation.Blog PS Plus RSS feed                                      | **VERIFIED** (public, parsed live)                                                       | IMPLEMENTED (Phase 5, mocked tests); next post expected ~end of month                                                          |
| 11  | Trophy unlocked            | `trophy/v1` titles + earned trophies + definitions                     | **VERIFIED**                                                                             | IMPLEMENTED (Phase 4, mocked tests); not yet seen live                                                                         |
| 12  | Game updates / patch notes | Official blog + user-configured publisher RSS feeds                    | **EXPERIMENTAL**                                                                         | IMPLEMENTED: PlayStation.Blog posts about games the account plays (automatic, matched live 2026-12-23) + owner-added RSS feeds |
| 13  | Store deals digest (added) | Store `categoryGridRetrieve` (All Deals)                               | **VERIFIED** (unofficial endpoint, see §9a)                                              | **LIVE** (sent with approval; daily job deployed)                                                                              |

## Research sources

| Source                                                                                                                                                            | Version / date checked            | Notes                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [achievements-app/psn-api](https://github.com/achievements-app/psn-api) ([docs](https://psn-api.achievements.app/), [npm](https://www.npmjs.com/package/psn-api)) | v2.18.1 (npm modified 2026-08-15) | TypeScript, native `fetch`. Auth, presence, friends, friend requests, trophies, played games. No messaging, invitations, store or wishlist.                                                                                       |
| [PSNAWP](https://psnawp.readthedocs.io/en/stable/) (PyPI `psnawp`)                                                                                                | 3.1.0                             | Python. Adds batch presence (v2), groups/messages, "available to play" subscriptions. Default client rate limit: **1 request / 3 s (300 / 15 min)**. Warns that excessive use can get accounts temporarily or permanently banned. |
| [PsnLib (.NET)](https://github.com/drasticactions/PsnLib)                                                                                                         | last commit 2016                  | Uses the retired `auth.api.sonyentertainmentnetwork.com/2.0` host and PS4-era endpoints. Not used.                                                                                                                                |
| PS Store web (store.playstation.com)                                                                                                                              | checked 2026-12-16                | Search, deals and category pages render prices client-side; server HTML contains no product or price data.                                                                                                                        |
| PlayStation.Blog feeds                                                                                                                                            | checked 2026-12-16                | `https://blog.playstation.com/category/ps-plus/feed/` → HTTP 200 `application/rss+xml`. `feeds.feedburner.com/psblog` no longer resolves.                                                                                         |

The decision was to write our own thin client instead of depending on `psn-api`. We need Zod validation,
timeouts, retries, secret redaction and endpoints psn-api does not have (batch presence,
groups). Endpoint URLs come from the libraries above, and each is cited in
`src/integrations/psn/endpoints.ts`.

## Authentication

| Item                 | Finding                                                                                                                                                                                                                                | Evidence                             |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Flow                 | NPSSO cookie → `GET ca.account.sony.com/api/authz/v3/oauth/authorize` (redirect carries `?code=v3.…`) → `POST …/oauth/token` (authorization_code) → access + refresh token                                                             | Live: both accounts OK               |
| Client               | PlayStation App (Android) public client id `09515159-…`, scope `psn:mobile.v2.core psn:clientapp`                                                                                                                                      | psn-api, PSNAWP                      |
| Access token         | JWT, **3600 s** lifetime. Claims include `legal_country` (`US` / `IN`), `locale`, `account_id`, `user_device_ip`                                                                                                                       | Live, both accounts                  |
| Refresh token        | **≈10 days** (community docs say ~2 months, which no longer holds)                                                                                                                                                                     | Live, both accounts                  |
| Refresh grant        | Works. The refresh token is **not rotated** and its expiry is **not extended**                                                                                                                                                         | Live (US, 2026-12-16)                |
| NPSSO lifetime       | Unknown (community: ~2 months). Re-exchanging it gives a new 10-day refresh token                                                                                                                                                      | To be monitored                      |
| Invalid NPSSO        | Redirect with `error=login_required&error_code=4165`                                                                                                                                                                                   | psn-api / PSNAWP source; mock-tested |
| Consequence          | The Worker must keep the NPSSO as a secret and re-exchange it before day 10 (`TokenManager.maintain()`, 48 h window). When the NPSSO itself expires, a deduplicated Slack alert asks for a new one, several days before service stops. |                                      |
| Account sanity check | The token's `legal_country` is compared with `PSN_<ID>_REGION`. A mismatch (NPSSO pasted into the wrong account) fails the account.                                                                                                    | Live: US=US, IN=IN                   |
| Cloudflare egress    | **Not yet tested.** Sony could refuse auth requests from Cloudflare IPs. Must be verified at first deployment (Phase 6); a 403 surfaces as `PsnAuthError(kind="blocked")`.                                                             | Pending                              |

## Endpoint test results (2026-12-16, read-only GET)

| Endpoint                                                               | US  | IN   | Notes                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | --- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dms…/v1/devices/accounts/me`                                          | 200 | 200  | `accountId` present. The two accounts resolve to different PSN accounts.                                                                                                                                                                                                                                                  |
| `userProfile/v1/…/me/friends?limit=1000`                               | 200 | 200  | Array of accountIds plus `totalItemCount`.                                                                                                                                                                                                                                                                                |
| `userProfile/v2/…/basicPresences?accountIds=…` (batch)                 | 200 | 200  | `accountId`, `availability`, `primaryPlatformInfo.{onlineStatus,platform,lastOnlineDate}`, `lastAvailableDate`. **No display name**.                                                                                                                                                                                      |
| `userProfile/v1/…/{id}/basicPresences` (single)                        | 200 | —    | Same fields. Not needed (batch covers it).                                                                                                                                                                                                                                                                                |
| `userProfile/v1/…/{id}/profiles`                                       | 200 | 200  | `onlineId` (display name); also real-name fields, which we **do not store**.                                                                                                                                                                                                                                              |
| `…/me/friends/receivedRequests`                                        | 200 | 200  | `receivedRequests: []`, `totalItemCount: 0` on both.                                                                                                                                                                                                                                                                      |
| `…/me/friends/subscribing/availableToPlay`                             | 200 | —    | "Notify when available" list. Not used yet.                                                                                                                                                                                                                                                                               |
| `gamingLoungeGroups/v1/members/me/groups`                              | 200 | 200* | `mainThread.latestMessage.{messageUid,messageType,body,createdTimestamp,sender.onlineId}`, `existsUnreadMessage`. *IN first returned **HTTP 406 (code 2285702)**; the cause was `Accept-Language: en-IN`, which the messaging API rejects for any account. All PSN API calls now send `en-US`; `Country: IN` is accepted. |
| `…/groups/{id}/threads/{id}/messages`                                  | —   | 200  | Message types seen: `1` (text), `1011` (audio, PSNAWP enum), and **`2006` / alt `2001`** (undocumented, one per conversation, plain text. Probably a system message such as group creation; content intentionally not inspected).                                                                                         |
| `trophy/v1/users/me/trophySummary`                                     | 200 | 200  |                                                                                                                                                                                                                                                                                                                           |
| `trophy/v1/users/me/trophyTitles`                                      | 200 | 200  | `npCommunicationId`, `npServiceName` (`trophy2` for PS5), `earnedTrophies`, `lastUpdatedDateTime`.                                                                                                                                                                                                                        |
| `trophy/v1/users/me/npCommunicationIds/{id}/trophyGroups/all/trophies` | 200 | 200  | `earned`, `earnedDateTime`, `trophyType`, `trophyEarnedRate`.                                                                                                                                                                                                                                                             |
| `trophy/v1/npCommunicationIds/{id}/trophyGroups/all/trophies`          | 200 | 200  | `trophyName`, `trophyDetail`, `trophyType`, `trophyGroupId`.                                                                                                                                                                                                                                                              |
| `gamelist/v2/users/me/titles`                                          | 200 | 200  | Played games (fallback signal for activity).                                                                                                                                                                                                                                                                              |

Raw results contain personal data and are not stored. Response **structures only** are
saved locally in `.local/probe/<account>/` (gitignored) by `pnpm test:probe`.

## Feature details

### 1–2. Friend online / offline

- **Source:** batch presence, up to 100 accountIds per request (PSNAWP). One request per account per poll covers all friends.
- **Auth:** account access token. **Permissions:** friend's privacy settings must allow presence. A hidden friend may always appear offline.
- **Polling:** every 3 min. Detection: `offline → online` / `online → offline` on `primaryPlatformInfo.onlineStatus`. Event key uses PSN's `lastOnlineDate`, so it stays stable across retries.
- **Limitations:** polling only, so status changes shorter than one interval can be missed. A failed request **never** counts as offline: state is only updated from a successful response, and a friend missing from a successful response is treated as `unknown`, not offline.
- **Runtime:** plain `fetch` and JSON, compatible with Workers.
- **Risk:** low (read-only, 1 request per 3 min per account).

### 3. Friend starts playing

- **Source:** `gameTitleInfoList[]` (`npTitleId`, `titleName`, `format`, `launchPlatform`) in presence. psn-api documents it; we have not observed it live, because no friend was playing.
- **Next step:** observe it live while a friend plays, then mark VERIFIED.

### 4. New PSN message

- **Source:** the groups list includes each thread's latest message, so **one request** detects new messages in all threads. Fetching a conversation is only needed when several messages arrive between polls.
- **Privacy:** message previews can be disabled per account (`notification_preferences.options_json`). Message bodies are never stored in D1.
- **Detection:** per-thread cursor (`last_message_uid`); messages sent by the account owner are ignored; only known user message types (1 text, 3 image, 210 video, 1011 audio, 1013 sticker) notify. Unknown types are logged, not notified.

### 5–6. Game and party invitations: UNSUPPORTED

- Neither maintained library has an invitation endpoint. On PS5, invitations are delivered through Sony's push channel, not a REST resource we can read. PsnLib's 2016 session-invitation API belongs to the retired PS4-era auth stack.
- No invitation-type message was observed in the groups API.
- **Possible experiment (needs your help, no write operation from us):** have a friend send a game or party invite to one account, then run `pnpm test:probe --account <x> group` and check for a new message type. If one appears reliably, the feature can move to EXPERIMENTAL.

### 7. Friend request

- **Source:** `receivedRequests`. Verified empty on both accounts. psn-api documents the item shape (`accountId`, …); it has not been observed live.
- **Polling:** 5 min. Names come from `/profiles` (cached).

### 8. Game download completed: UNSUPPORTED

- Download state lives on the console. No cloud or mobile API exposes download completion, so this can't work without the PS5 being reachable, which the project explicitly excludes. It will not be implemented.

### 9a. Store deals digest: data source VERIFIED (unofficial endpoint)

- Source: `GET web.np.playstation.com/api/graphql/v1/op?operationName=categoryGridRetrieve` with the persisted-query hash `4ce7d410…0481d35` (community-documented by mrt1m/playstation-store-api) and the Store "All Deals" dynamic category `3f772501-f6f8-49b7-abac-874a88ca4897` (`GMA_ALL_DEALS_(DYNAMIC)_2025`).
- Public, no PSN credentials sent. Region is chosen with `x-psn-store-locale-override` (the account's locale).
- Verified live 2026-12-16: US store 4,505 discounted items in USD, IN store 4,275 in INR, sortable by `sales30`. One digest per account was posted to Slack with owner approval.
- Prices are the Store's own display strings ("$49.99", "Rs 4,499"), shown verbatim. `dealsMatchCurrency` refuses to send a digest whose prices do not match the account's currency.
- Risk: the hash is Sony-controlled and can rotate; this surfaces as `StoreQueryRotatedError`, never as a guess. Status stays EXPERIMENTAL for automation.
- Implementation: `src/integrations/store/deals.ts`, `formatters.dealsDigest`, `pnpm deals` (preview; `--send --confirm` posts).
- The same endpoint family is the most promising route for wishlist discounts (§9).
- **Home-currency prices:** each deal also shows an approximate amount in `LOCAL_CURRENCY` (default `PKR`; `NONE` disables), with the rate line, e.g. "1 USD = 276.84 PKR" or "1 INR = 3.009 PKR". Rates come from ExchangeRate-API open access (`open.er-api.com`, free, no key, daily; attribution shown in the message), with a fallback to fawazahmed0 currency-api on jsDelivr. Both were verified live on 2026-12-16. Frankfurter (ECB) was rejected because it has no PKR. Converted amounts use the ISO code ("PKR 13,839"), never "Rs", which is ambiguous with INR. They are labelled approximate because card and bank rates and fees differ. Implementation: `src/integrations/fx/rates.ts`.

### 9. Wishlist discount: EXPERIMENTAL

- No maintained library implements the wishlist. Community projects reference persisted GraphQL operations (`storeRetrieveWishlist`, `metGetStoreWishlist`) on `web.np.playstation.com/api/graphql/v1/op`. Persisted-query hashes rotate with store builds and are not documented.
- Unauthenticated store HTML has no price data (verified 2026-12-16).
- **Plan (Phase 5):** (a) try the wishlist persisted query with the mobile token; (b) fallback: a manually configured watch list per account, priced through a product persisted query. Prices are stored per account with their currency and validated: US must be USD and IN must be INR, and anything else is rejected (`CurrencyMismatchError`). Store links use the account's own storefront (`/en-us/`, `/en-in/`).
- **Risk:** persisted-query hashes change; the feature must degrade gracefully (circuit breaker, no alerts storm).

### 10. PS Plus monthly games: VERIFIED source

- **Source:** `https://blog.playstation.com/category/ps-plus/feed/`. No auth. Titles follow the pattern "PlayStation Plus Monthly Games for {Month}: A, B, C", and "Game Catalog" posts are excluded. Live parse on 2026-12-16 returned December, November and October with the correct game lists and links.
- **Polling:** every 6 h, fetched **once** and fanned out to both accounts (deduplicated per account).
- **Limitation:** this is the global (US-English) blog. Regional line-ups and availability dates are in the linked post; we do not invent dates.

### 11. Trophy unlocked: VERIFIED source

- **Detection:** poll `trophyTitles` every 15 min (1 request). For titles whose `lastUpdatedDateTime` changed, fetch earned trophies (1 request per title) and, for names, the title's trophy definitions (cached). The first sync stores a baseline without notifying.

### 12. Game updates: EXPERIMENTAL

- Sony offers no API for PS5 patch versions. Console update manifests (`*.dl.playstation.net`) need reverse-engineered HMAC keys and are **excluded** for ToS/risk reasons.
- **Plan:** per account, user-configured official RSS/Atom feeds (publisher news, PlayStation.Blog). We notify with the headline and link, and include a version only if the source states it.

## Rate limits and request budget

- Sony publishes no limits. PSNAWP's default limiter is 300 requests per 15 minutes per client, and our target stays far below that.
- Planned load: **~1 request/min per account** (see `docs/COST_ESTIMATION.md`).
- HTTP 429: we honour `Retry-After` (up to 30 s), back off exponentially with jitter, and open a per-account, per-job circuit after repeated failures.

## Cloudflare Workers compatibility

| Concern                                                              | Status                                                                                                                                             |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fetch` with `redirect: "manual"` to read the auth `Location` header | Supported by Workers and Node. The flow works in Node; Workers egress is untested                                                                  |
| Web Crypto AES-GCM for token sealing                                 | Supported (no Node APIs used)                                                                                                                      |
| RSS parsing without DOMParser                                        | Own regex parser; ~330 KB feed. **CPU cost to be measured** against the 10 ms Free-plan limit (mitigation: conditional GET, run alone in its tick) |
| Requests from Cloudflare IPs to `ca.account.sony.com`                | **Unverified**, Phase 6                                                                                                                            |

## Terms of service and account risk

- Sony's PSN Terms of Service do not permit unofficial clients. Using the PlayStation App's client id and an NPSSO from a browser session is the same technique every community library uses, but it is **not sanctioned by Sony**.
- **Possible consequences:** the NPSSO or session gets revoked (most likely), and in the worst case temporary or permanent suspension (PSNAWP explicitly warns about excessive use).
- **Mitigations in PSN Pulse:**
  - read-only GET requests only (the client has no write method)
  - about 1 request/min per account
  - no NPSSO exchange per poll
  - backoff and circuit breakers
  - no write operations, messages or invites ever sent
  - no undocumented, high-risk endpoints (update manifests)
- You accept this residual risk by running the service.
