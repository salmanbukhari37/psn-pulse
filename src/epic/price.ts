/**
 * What an Epic free game normally costs, with an approximate PKR amount.
 * Epic's feed states 0 for many giveaways (holiday mystery games), so when it
 * gives no price the game is looked up on the public Steam store search, no key:
 *   GET store.steampowered.com/api/storesearch/?term=<title>&l=english&cc=<region>
 *   → { items: [{ id, name, price?: { currency, initial, final } }] }   (checked live 2026-12-23)
 * Only an exact name match counts. Best effort: any failure means no price,
 * never a failed poll.
 */
import { z } from "zod";
import { normalizeGameName } from "../detectors/game-news";
import { fetchFxRate, parseDisplayAmount, type FxQuote } from "../integrations/fx/rates";
import { approxHome, formatMoney, steamStoreUrl } from "../steam/pricing";
import { fetchWithRetry, type HttpDeps } from "../utils/http";
import type { Logger } from "../utils/logger";
import type { FreeGame } from "./api";

/** The owner is in Pakistan. */
export const HOME_CURRENCY = "PKR";
const POLICY = { maxAttempts: 2, timeoutMs: 10_000, maxRetryAfterMs: 5_000 };

export interface GamePrice {
  /** Normal price as the store shows it, e.g. "$6.99". */
  normal: string;
  /** "≈ PKR 1,950", or null without an exchange rate. */
  approxLocal: string | null;
  /** Set when the price comes from Steam rather than Epic. */
  steamUrl: string | null;
}

const Search = z.object({
  items: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      price: z.object({ currency: z.string(), initial: z.number(), final: z.number() }).nullish(),
    }),
  ),
});

interface Found {
  minor: number;
  currency: string;
  steamAppid: number | null;
}

async function steamPrice(title: string, region: string, http: HttpDeps): Promise<Found | null> {
  const url =
    "https://store.steampowered.com/api/storesearch/?l=english" +
    `&cc=${encodeURIComponent(region)}&term=${encodeURIComponent(title)}`;
  const res = await fetchWithRetry(url, { headers: { Accept: "application/json" } }, POLICY, http);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const parsed = Search.safeParse(await res.json());
  if (!parsed.success) return null;
  const want = normalizeGameName(title);
  const hit = parsed.data.items.find((i) => normalizeGameName(i.name) === want);
  if (!hit?.price || hit.price.initial <= 0) return null;
  return { minor: hit.price.initial, currency: hit.price.currency, steamAppid: hit.id };
}

/** Epic's own price when it states one ("$19.99"), else Steam's. */
async function findPrice(g: FreeGame, region: string, http: HttpDeps): Promise<Found | null> {
  if (g.originalPrice && g.currency) {
    const amount = parseDisplayAmount(g.originalPrice);
    if (amount !== null && amount > 0) {
      return { minor: Math.round(amount * 100), currency: g.currency, steamAppid: null };
    }
  }
  return steamPrice(g.title, region, http);
}

/** Prices for the given games, by game id. Games without a price are left out. */
export async function lookupPrices(
  games: FreeGame[],
  region: string,
  http: HttpDeps,
  log: Logger,
): Promise<Map<string, GamePrice>> {
  const found = new Map<string, Found>();
  for (const g of games) {
    try {
      const f = await findPrice(g, region, http);
      if (f) found.set(g.id, f);
    } catch (err) {
      log.warn("epic.price_lookup_failed", { error: err });
    }
  }
  const fx = new Map<string, FxQuote | null>();
  for (const { currency } of found.values()) {
    if (fx.has(currency)) continue;
    fx.set(currency, await fetchFxRate(currency, HOME_CURRENCY, http).catch(() => null));
  }
  const out = new Map<string, GamePrice>();
  for (const [id, f] of found) {
    const rate = fx.get(f.currency) ?? null;
    out.set(id, {
      normal: formatMoney(f.minor, f.currency, "US"),
      approxLocal: f.currency === HOME_CURRENCY ? null : approxHome(f.minor, rate),
      steamUrl: f.steamAppid === null ? null : steamStoreUrl(f.steamAppid),
    });
  }
  return out;
}
