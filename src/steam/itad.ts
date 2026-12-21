/**
 * IsThereAnyDeal client (OPTIONAL, needs STEAM_ITAD_API_KEY). Written against the
 * official OpenAPI document (docs.isthereanydeal.com/openapi.json, read
 * 2026-12-21). Without a key the API answers 403, so this could NOT be
 * live-tested: the "historical low" feature is disabled unless a key is set.
 *
 *   POST /lookup/id/shop/61/v1   ["app/<appid>", ...] → { "app/<appid>": uuid | null }   (shop 61 = Steam)
 *   POST /games/historylow/v1?country=XX   [uuid, ...] (≤ 200) → [{ id, low: { shop, price, cut, timestamp } }]
 * Auth: `ITAD-API-Key` header.
 */
import { fetchWithRetry, type HttpDeps } from "../utils/http";
import { registerSecret } from "../security/redact";
import { SteamParseError } from "./pricing";

const BASE = "https://api.isthereanydeal.com";
const STEAM_SHOP_ID = 61;
const POLICY = { maxAttempts: 2, timeoutMs: 15_000, maxRetryAfterMs: 10_000 };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export interface HistoricalLow {
  appid: number;
  currency: string;
  lowMinor: number;
  shop: string | null;
  at: string | null;
}

export class ItadClient {
  constructor(
    private readonly key: string,
    private readonly http: HttpDeps,
    private readonly country: string,
    private readonly currency: string,
  ) {
    registerSecret(key);
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const res = await fetchWithRetry(
      `${BASE}${path}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "ITAD-API-Key": this.key },
        body: JSON.stringify(body),
      },
      POLICY,
      this.http,
    );
    if (!res.ok) {
      await res.body?.cancel();
      const hint =
        res.status === 401 || res.status === 403
          ? " (API key rejected: check STEAM_ITAD_API_KEY)"
          : "";
      throw new SteamParseError(
        `ITAD ${path.split("?")[0] ?? path}: HTTP ${String(res.status)}${hint}`,
      );
    }
    return res.json();
  }

  /** appid → ITAD game id (null = not in ITAD). */
  async lookup(appids: readonly number[]): Promise<Map<number, string | null>> {
    const json = await this.post(
      `/lookup/id/shop/${String(STEAM_SHOP_ID)}/v1`,
      appids.map((a) => `app/${String(a)}`),
    );
    if (!isRecord(json)) throw new SteamParseError("ITAD lookup: unexpected response shape");
    const out = new Map<number, string | null>();
    for (const a of appids) {
      const v = json[`app/${String(a)}`];
      out.set(a, typeof v === "string" ? v : null);
    }
    return out;
  }

  /**
   * All-time low across ITAD's tracked stores, in the requested country's
   * currency. Entries in a different currency than configured are dropped.
   */
  async historyLows(byAppId: ReadonlyMap<number, string>): Promise<Map<number, HistoricalLow>> {
    const ids = [...byAppId.values()];
    const out = new Map<number, HistoricalLow>();
    if (ids.length === 0) return out;
    const json = await this.post(
      `/games/historylow/v1?country=${encodeURIComponent(this.country)}`,
      ids,
    );
    if (!Array.isArray(json))
      throw new SteamParseError("ITAD historylow: unexpected response shape");
    const appOf = new Map([...byAppId].map(([appid, id]) => [id, appid]));
    for (const row of json) {
      if (!isRecord(row) || typeof row.id !== "string" || !isRecord(row.low)) continue;
      const appid = appOf.get(row.id);
      const price = row.low.price;
      if (appid === undefined || !isRecord(price)) continue;
      if (typeof price.currency !== "string" || price.currency.toUpperCase() !== this.currency)
        continue;
      if (typeof price.amountInt !== "number" || !Number.isInteger(price.amountInt)) continue;
      const shop =
        isRecord(row.low.shop) && typeof row.low.shop.name === "string" ? row.low.shop.name : null;
      out.set(appid, {
        appid,
        currency: this.currency,
        lowMinor: price.amountInt, // ITAD amountInt = minor units (1/100)
        shop,
        at: typeof row.low.timestamp === "string" ? row.low.timestamp : null,
      });
    }
    return out;
  }
}
