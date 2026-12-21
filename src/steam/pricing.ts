/**
 * Steam price parsing, validation and classification. Pure functions.
 *
 * Verified live 2026-12-21 against store.steampowered.com/api/appdetails:
 *  - `price_overview` carries `currency` (ISO), `initial`, `final` (minor units,
 *    1/100 of the currency unit) and `discount_percent`.
 *  - An unknown/unsupported `cc` silently returns USD, so the returned currency
 *    MUST be compared with the configured one (never substitute prices).
 *  - 100%-off items report `final_formatted: "Free"` but a non-zero `final`
 *    (== `initial`); the final price is forced to 0 here.
 *  - Free-to-play titles and unavailable apps have no `price_overview`.
 */
import { SafeError } from "../security/redact";
import { formatApprox, type FxQuote } from "../integrations/fx/rates";

export interface PriceSnapshot {
  appid: number;
  currency: string;
  initialMinor: number;
  finalMinor: number;
  discountPct: number;
  /** Epoch seconds when the sale ends, if the store reported it. */
  endsTs: number | null;
}

export class CurrencyMismatchError extends SafeError {}
export class SteamParseError extends SafeError {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Parse an `appdetails?filters=price_overview` response. Apps without a price
 * (free-to-play, unreleased, delisted, region-locked) are simply absent from the
 * result. Throws CurrencyMismatchError if ANY price is in another currency.
 */
export function parsePriceOverviews(json: unknown, expectedCurrency: string): PriceSnapshot[] {
  if (!isRecord(json)) throw new SteamParseError("appdetails: unexpected response shape");
  const out: PriceSnapshot[] = [];
  for (const [key, entry] of Object.entries(json)) {
    const appid = Number(key);
    if (!Number.isInteger(appid) || !isRecord(entry) || entry.success !== true) continue;
    const data = entry.data;
    if (!isRecord(data) || !isRecord(data.price_overview)) continue;
    const p = data.price_overview;
    const currency = typeof p.currency === "string" ? p.currency.toUpperCase() : "";
    if (currency !== expectedCurrency) {
      throw new CurrencyMismatchError(
        `appdetails returned ${currency || "no currency"} for app ${String(appid)}, expected ${expectedCurrency}; refusing to use these prices`,
      );
    }
    if (
      !isInt(p.initial) ||
      !isInt(p.final) ||
      !isInt(p.discount_percent) ||
      p.discount_percent > 100
    )
      continue;
    out.push(
      normalisePrice({
        appid,
        currency,
        initial: p.initial,
        final: p.final,
        pct: p.discount_percent,
      }),
    );
  }
  return out;
}

export function normalisePrice(i: {
  appid: number;
  currency: string;
  initial: number;
  final: number;
  pct: number;
  endsTs?: number | null;
}): PriceSnapshot {
  let { final, pct } = i;
  if (pct === 100)
    final = 0; // Steam reports the undiscounted price in `final` for free promos
  else if (pct > 0 && final >= i.initial)
    pct = 0; // a "discount" that saves nothing
  else if (pct === 0 && final < i.initial) pct = Math.round((1 - final / i.initial) * 100);
  return {
    appid: i.appid,
    currency: i.currency,
    initialMinor: i.initial,
    finalMinor: final,
    discountPct: pct,
    endsTs: pct > 0 ? (i.endsTs ?? null) : null,
  };
}

export type OfferKind = "none" | "discount" | "free_to_keep";

/** Steam store item types (IStoreBrowseService). Only full games/software qualify as free-to-keep. */
export const APP_TYPE_GAME = 0;
export const APP_TYPE_SOFTWARE = 6; // utilities
const FREE_TO_KEEP_TYPES = new Set([APP_TYPE_GAME]);

export interface AppFacts {
  isFree: boolean;
  appType: number | null;
}

/**
 * - free_to_play: `isFree` apps never have a price_overview → "none" (never a deal).
 * - free_to_keep: a 100% discount on something that normally costs money.
 * - discount: 1-99% off.
 */
export function classifyOffer(p: PriceSnapshot, app: AppFacts | null): OfferKind {
  if (app?.isFree) return "none";
  if (p.discountPct === 0) return "none";
  if (p.discountPct === 100 && p.initialMinor > 0) {
    // Unknown type → not classified yet (caller fetches metadata first).
    return app && app.appType !== null && FREE_TO_KEEP_TYPES.has(app.appType)
      ? "free_to_keep"
      : "none";
  }
  return "discount";
}

/** Highest configured threshold at or below `pct` (0 if none). Used for tiering 50/75/90. */
export function tierOf(pct: number, thresholds: readonly number[]): number {
  return thresholds.filter((t) => pct >= t).length;
}

export function formatMoney(minor: number, currency: string, region: string): string {
  const major = minor / 100;
  const whole = minor % 100 === 0;
  const opts: Intl.NumberFormatOptions = {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  };
  try {
    return new Intl.NumberFormat(`en-${region}`, opts).format(major);
  } catch {
    return new Intl.NumberFormat("en-US", opts).format(major);
  }
}

/** Approximate home-currency text, e.g. "≈ PKR 7,040". Null when no rate is available. */
export function approxHome(minor: number, fx: FxQuote | null): string | null {
  if (!fx) return null;
  return `≈ ${formatApprox((minor / 100) * fx.rate, fx.quote)}`;
}

export const steamStoreUrl = (appid: number) =>
  `https://store.steampowered.com/app/${String(appid)}/`;

/** Cover art URL from IStoreBrowseService assets (verified: asset_url_format + header filename). */
export function coverUrl(assets: unknown): string | null {
  if (!isRecord(assets)) return null;
  const fmt = assets.asset_url_format;
  const header = assets.header;
  if (typeof fmt !== "string" || typeof header !== "string") return null;
  const url = `https://shared.akamai.steamstatic.com/store_item_assets/${fmt.replace("${FILENAME}", header)}`;
  return /^https:\/\/shared\.akamai\.steamstatic\.com\/[^\s<>|"]+$/.test(url) ? url : null;
}
