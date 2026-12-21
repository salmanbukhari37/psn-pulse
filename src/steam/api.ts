/**
 * Steam Store / Web API client. Every endpoint below was smoke-tested read-only
 * on 2026-12-21 (see docs/STEAM_API_FEASIBILITY.md). Documented vs unofficial:
 *
 *   IWishlistService/GetWishlist/v1      documented, no key, public profiles only
 *   IStoreBrowseService/GetItems/v1      used by the Store front end, no key (unofficial)
 *   IStoreTopSellersService/GetWeeklyTopSellers/v1  Store front end, no key (unofficial)
 *   store.steampowered.com/api/appdetails  community-documented, ~200 req / 5 min (unofficial)
 *   store.steampowered.com/search/results  HTML discovery of free promos (unofficial)
 *
 * All responses are validated structurally before use; unexpected shapes throw
 * SteamParseError and the job fails closed (no notifications, retry with backoff).
 */
import { fetchWithRetry, HttpError, type HttpDeps } from "../utils/http";
import { coverUrl, parsePriceOverviews, SteamParseError, type PriceSnapshot } from "./pricing";

const API = "https://api.steampowered.com";
const STORE = "https://store.steampowered.com";
const HEADERS = { Accept: "application/json", "User-Agent": "steam-pulse/1.0" };
const POLICY = { maxAttempts: 3, timeoutMs: 15_000, maxRetryAfterMs: 20_000 };

export const APPDETAILS_BATCH = 50;
export const ITEMS_BATCH = 100;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface WishlistEntry {
  appid: number;
  priority: number;
  addedTs: number;
}
export interface WishlistResult {
  items: WishlistEntry[];
  /** `{response:{}}` is returned for BOTH an empty and a private wishlist. */
  empty: boolean;
}

export interface ItemMeta {
  appid: number;
  name: string;
  appType: number | null;
  isFree: boolean;
  releaseTs: number | null;
  imageUrl: string | null;
  /** Sale end (epoch seconds) of the best purchase option, when discounted. */
  endsTs: number | null;
  visible: boolean;
}

export interface TopSeller extends ItemMeta {
  rank: number;
}

export class SteamClient {
  constructor(
    private readonly http: HttpDeps,
    readonly region: string,
    readonly currency: string,
    private readonly webApiKey?: string,
  ) {}

  private async getJson(url: string): Promise<unknown> {
    const res = await fetchWithRetry(url, { headers: HEADERS }, POLICY, this.http);
    if (!res.ok) {
      await res.body?.cancel();
      throw new HttpError(res.status, new URL(url).host + new URL(url).pathname);
    }
    try {
      return await res.json();
    } catch {
      throw new SteamParseError(`Non-JSON response from ${new URL(url).pathname}`);
    }
  }

  private serviceUrl(path: string, input: unknown, extra: Record<string, string> = {}): string {
    const q = new URLSearchParams({ input_json: JSON.stringify(input), ...extra });
    return `${API}/${path}?${q.toString()}`;
  }

  private context() {
    return { language: "english", country_code: this.region };
  }

  async getWishlist(steamId: string): Promise<WishlistResult> {
    const q = new URLSearchParams({ steamid: steamId });
    if (this.webApiKey) q.set("key", this.webApiKey);
    const json = await this.getJson(`${API}/IWishlistService/GetWishlist/v1/?${q.toString()}`);
    const response = isRecord(json) ? json.response : undefined;
    if (!isRecord(response)) throw new SteamParseError("GetWishlist: unexpected response shape");
    if (!Array.isArray(response.items)) return { items: [], empty: true };
    const items: WishlistEntry[] = [];
    for (const it of response.items) {
      if (!isRecord(it) || typeof it.appid !== "number" || !Number.isInteger(it.appid)) continue;
      items.push({
        appid: it.appid,
        priority: typeof it.priority === "number" ? it.priority : 0,
        addedTs: typeof it.date_added === "number" ? it.date_added : 0,
      });
    }
    return { items, empty: items.length === 0 };
  }

  /** Validated prices for `appids` in this client's region/currency (≤ APPDETAILS_BATCH ids). */
  async getPrices(appids: readonly number[]): Promise<PriceSnapshot[]> {
    if (appids.length === 0) return [];
    if (appids.length > APPDETAILS_BATCH) throw new RangeError("too many appids for one request");
    const q = new URLSearchParams({
      appids: appids.join(","),
      cc: this.region,
      filters: "price_overview",
    });
    const json = await this.getJson(`${STORE}/api/appdetails?${q.toString()}`);
    return parsePriceOverviews(json, this.currency);
  }

  /** Store metadata for up to ITEMS_BATCH apps (names, cover, type, release, sale end). */
  async getItems(appids: readonly number[]): Promise<Map<number, ItemMeta>> {
    const out = new Map<number, ItemMeta>();
    if (appids.length === 0) return out;
    if (appids.length > ITEMS_BATCH) throw new RangeError("too many appids for one request");
    const json = await this.getJson(
      this.serviceUrl("IStoreBrowseService/GetItems/v1/", {
        ids: appids.map((appid) => ({ appid })),
        context: this.context(),
        data_request: { include_release: true, include_assets: true },
      }),
    );
    const items = isRecord(json) && isRecord(json.response) ? json.response.store_items : undefined;
    if (!Array.isArray(items)) throw new SteamParseError("GetItems: unexpected response shape");
    for (const raw of items) {
      const meta = parseItem(raw);
      if (meta) out.set(meta.appid, meta);
    }
    return out;
  }

  /** Weekly top-selling games for the region (Steam Charts "Top Sellers"), up to 100. */
  async getTopSellers(): Promise<TopSeller[]> {
    const json = await this.getJson(
      this.serviceUrl("IStoreTopSellersService/GetWeeklyTopSellers/v1/", {
        context: this.context(),
        page_count: 100,
        data_request: { include_assets: true },
      }),
    );
    const ranks = isRecord(json) && isRecord(json.response) ? json.response.ranks : undefined;
    if (!Array.isArray(ranks))
      throw new SteamParseError("GetWeeklyTopSellers: unexpected response shape");
    const out: TopSeller[] = [];
    for (const r of ranks) {
      if (!isRecord(r) || typeof r.rank !== "number") continue;
      const meta = parseItem(r.item);
      if (meta) out.push({ ...meta, rank: r.rank });
    }
    return out;
  }

  /**
   * UNOFFICIAL: candidate AppIDs the Store currently lists as free AND on special.
   * Candidates are never trusted: every one is re-checked with getPrices().
   */
  async discoverFreePromoAppIds(): Promise<number[]> {
    const q = new URLSearchParams({
      query: "",
      start: "0",
      count: "50",
      maxprice: "free",
      specials: "1",
      cc: this.region,
      infinite: "1",
    });
    const json = await this.getJson(`${STORE}/search/results/?${q.toString()}`);
    const html = isRecord(json) ? json.results_html : undefined;
    if (typeof html !== "string")
      throw new SteamParseError("store search: unexpected response shape");
    const ids = new Set<number>();
    for (const m of html.matchAll(/data-ds-appid="(\d+)"/g)) ids.add(Number(m[1]));
    return [...ids];
  }
}

function parseItem(raw: unknown): ItemMeta | null {
  if (!isRecord(raw) || raw.success !== 1 || typeof raw.appid !== "number") return null;
  const bpo = isRecord(raw.best_purchase_option) ? raw.best_purchase_option : null;
  const discounts = bpo && Array.isArray(bpo.active_discounts) ? bpo.active_discounts : [];
  const first: unknown = discounts[0];
  const end =
    isRecord(first) && typeof first.discount_end_date === "number" ? first.discount_end_date : null;
  const release = isRecord(raw.release) ? raw.release : null;
  return {
    appid: raw.appid,
    name: typeof raw.name === "string" && raw.name ? raw.name : `App ${String(raw.appid)}`,
    appType: typeof raw.type === "number" ? raw.type : null,
    isFree: raw.is_free === true,
    releaseTs:
      release && typeof release.steam_release_date === "number" ? release.steam_release_date : null,
    imageUrl: coverUrl(raw.assets),
    endsTs: end,
    visible: raw.visible !== false,
  };
}
