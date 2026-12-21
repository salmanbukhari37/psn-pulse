# Steam API Feasibility

Last updated: **2026-12-21**. Every endpoint below was called **live, read-only** on that date from a developer machine
(`pnpm steam:test:api`). Steam's Store endpoints are partly undocumented and can change without notice: each response is
validated structurally, and an unexpected shape makes the job fail closed (no notification, retry with backoff).

## Status legend

**VERIFIED** = called live and returned the data described. **DOCUMENTED** = taken from the vendor's official spec, not callable
without a credential we do not have. **UNSUPPORTED** = no reliable source, feature disabled.

## Data sources

| Source                                                                | Official?                                  | Auth                                       | Status                                     | What we use it for                                                                      |
| --------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `api.steampowered.com/IWishlistService/GetWishlist/v1`                | Yes (Steamworks Web API)                   | None for a public profile (`key` optional) | **VERIFIED**                               | Wishlist AppIDs (`appid`, `priority`, `date_added`)                                     |
| `store.steampowered.com/api/appdetails?filters=price_overview`        | Community-documented (unofficial)          | None                                       | **VERIFIED** (INR, USD; batched 60 AppIDs) | **Regional price + ISO currency**, `initial`/`final` in minor units, `discount_percent` |
| `api.steampowered.com/IStoreBrowseService/GetItems/v1`                | Used by the Store front end (unofficial)   | None                                       | **VERIFIED**                               | Name, type, `is_free`, release date, cover art, **sale end time**                       |
| `api.steampowered.com/IStoreTopSellersService/GetWeeklyTopSellers/v1` | Used by the Store front end (unofficial)   | None                                       | **VERIFIED** (98–100 ranks, one call)      | Top sellers per region ("Steam Charts" best sellers)                                    |
| `store.steampowered.com/search/results/?maxprice=free&specials=1`     | Unofficial HTML                            | None                                       | **VERIFIED** (4 candidates)                | _Discovery only_ of free promotions; every candidate is re-validated via `appdetails`   |
| `api.steampowered.com/ISteamChartsService/GetMostPlayedGames/v1`      | Used by steamcharts.com-style pages        | None                                       | VERIFIED but **not used**                  | Most _played_ is not best-selling; top sellers is the source for deals                  |
| IsThereAnyDeal `lookup/id/shop/61/v1`, `games/historylow/v1`          | **Yes** (docs.isthereanydeal.com, OpenAPI) | API key (`ITAD-API-Key` header)            | **DOCUMENTED** — _not live-tested_         | Verified all-time low, only when `STEAM_ITAD_API_KEY` is set                            |
| `IStoreQueryService/Query/v1` (`min_discount_percent`)                | Store front end                            | None                                       | Called; **filter ignored** (337k matches)  | Not used                                                                                |

## Findings that shaped the design

1. **Wishlist privacy.** `GetWishlist` answers `{"response":{}}` for a _private_ profile **and** for an empty wishlist, so the two cannot be
   told apart. The wishlist must be public (`Game details: Public`). The service never deactivates items on an empty answer and posts a single
   "wishlist not visible" notice per week instead.
2. **Silent currency fallback.** `appdetails?cc=ZZ` returns **USD** prices with HTTP 200. Every price is therefore checked against
   `STEAM_CURRENCY`; a mismatch throws `CurrencyMismatchError` and the whole batch is discarded. US prices are never shown as Indian prices.
3. **100%-off quirk.** For a free promotion `appdetails` reports `discount_percent: 100`, `final_formatted: "Free"` but `final` equal to the
   _original_ price. The parser forces `final = 0` when the discount is 100%.
4. **No currency code in `GetItems`/top sellers** (only formatted strings), which is why prices come from `appdetails` and the Browse/TopSellers
   responses are used for metadata only.
5. **Free-to-play ≠ free-to-keep.** Permanently free games have `is_free: true` and no `price_overview`; a free-to-keep promotion is a 100%
   discount on a paid _game_ (store type 0). DLC and packs at 100% are not announced.
6. **Sale end time** exists only in `GetItems.best_purchase_option.active_discounts[].discount_end_date`. It is fetched for items about to be
   announced and is used to detect a _new_ sale at an unchanged price once the old one has expired.

## Limits (documented where possible)

| Item               | Limit                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Steam Web API      | 100,000 calls/day per key (official). The wishlist call needs no key in practice.                                                          |
| `appdetails`       | ~200 requests / 5 min per IP (community-reported, unofficial). Our worst case is ~7 requests per 15 minutes.                               |
| Store services     | Not published. Worst case ~4 requests per hour.                                                                                            |
| Rate-limit replies | HTTP 429/503 are retried with exponential backoff + jitter; `Retry-After` up to 20 s is honoured, longer ones fail the job (it backs off). |
| ITAD               | Key required (403 without one). Quotas are not published in the OpenAPI document.                                                          |

## Notification feature matrix

| #   | Feature                           | Source                                                            | Source status                            | Notification status                                                                    |
| --- | --------------------------------- | ----------------------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | Automatic wishlist sync           | `GetWishlist`                                                     | VERIFIED                                 | IMPLEMENTED (mock + live read-only dry run)                                            |
| 2   | Wishlist discounts                | `appdetails`                                                      | VERIFIED                                 | IMPLEMENTED                                                                            |
| 3   | Further price decreases           | same                                                              | VERIFIED                                 | IMPLEMENTED                                                                            |
| 4   | Top-100 best-seller discounts     | `GetWeeklyTopSellers` + `appdetails`                              | VERIFIED                                 | IMPLEMENTED                                                                            |
| 5   | Popular **AAA** on sale           | top sellers + original price ≥ `STEAM_AAA_MIN_USD` (FX-converted) | VERIFIED data, **heuristic**             | IMPLEMENTED as a label; Steam has no "AAA" flag                                        |
| 6   | 50 / 75 / 90 % thresholds         | `STEAM_DISCOUNT_THRESHOLDS`                                       | n/a                                      | IMPLEMENTED                                                                            |
| 7   | Free-to-keep games                | search discovery + `appdetails` validation                        | VERIFIED (unofficial HTML for discovery) | IMPLEMENTED                                                                            |
| 8   | Free weekends / temporary trials  | none found                                                        | **UNSUPPORTED**                          | NOT IMPLEMENTED (no verifiable endpoint; disabled)                                     |
| 9   | Historical-lowest price           | ITAD `games/historylow/v1`                                        | **DOCUMENTED**, not live-tested          | IMPLEMENTED, off until a valid key is set; currency-checked                            |
| 10  | Daily best-deals digest           | local D1 data                                                     | n/a                                      | IMPLEMENTED                                                                            |
| 11  | Wishlist release notifications    | `GetItems` `release.steam_release_date`                           | VERIFIED                                 | IMPLEMENTED                                                                            |
| 12  | Manual tracking by AppID          | `STEAM_WATCH_APPIDS`                                              | n/a                                      | IMPLEMENTED                                                                            |
| 13  | Upcoming Steam sale announcements | **no API exists**                                                 | **UNSUPPORTED** as a data source         | IMPLEMENTED only from dates _you_ enter in `STEAM_UPCOMING_SALES` (nothing hard-coded) |

## Privacy and terms

- Only the owner's _own_ SteamID64 is read. Nothing about other users is stored.
- A Steam Web API key is **not required** and is not requested by default.
- The Store endpoints are unofficial front-end endpoints. Volume is a few requests per hour, with a descriptive `User-Agent`, but Valve could
  change or block them. Steam features are isolated in a separate Worker, so that can never affect PlayStation notifications.
