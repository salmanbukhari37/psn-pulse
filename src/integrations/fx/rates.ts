/**
 * Approximate exchange rates for showing store prices in the owner's home
 * currency (e.g. USD → PKR, INR → PKR). Free, key-less sources, both verified
 * live on 2026-12-16:
 *   1. ExchangeRate-API open access (open.er-api.com) — updates daily;
 *      their terms require attribution, which the Slack message carries.
 *   2. fawazahmed0/currency-api via jsDelivr — fallback, updates daily.
 * The ECB-based Frankfurter API was rejected: it has no PKR.
 *
 * Rates are mid-market reference rates, not card/bank rates. Every message
 * that shows a converted amount labels it approximate and names the source.
 */
import { z } from "zod";
import { SafeError } from "../../security/redact";
import { defaultHttpDeps, fetchWithRetry, type HttpDeps } from "../../utils/http";

export interface FxQuote {
  base: string;
  quote: string;
  /** 1 base = rate quote. */
  rate: number;
  /** ISO timestamp / date of the source's last update, if given. */
  updatedAt: string | null;
  source: string;
  sourceUrl: string;
}

export class FxUnavailableError extends SafeError {}

const ISO = /^[A-Z]{3}$/;
const positive = z.number().positive();

const ErApiSchema = z
  .object({
    result: z.literal("success"),
    base_code: z.string(),
    time_last_update_utc: z.string().nullish(),
    rates: z.record(z.string(), positive),
  })
  .loose();

const FawazSchema = z.object({ date: z.string().nullish() }).catchall(z.unknown());

interface Source {
  name: string;
  infoUrl: string;
  url: (base: string) => string;
  extract: (
    json: unknown,
    base: string,
    quote: string,
  ) => { rate: number; updatedAt: string | null };
}

export const FX_SOURCES: readonly Source[] = [
  {
    name: "ExchangeRate-API",
    infoUrl: "https://www.exchangerate-api.com",
    url: (base) => `https://open.er-api.com/v6/latest/${base}`,
    extract: (json, base, quote) => {
      const j = ErApiSchema.parse(json);
      if (j.base_code.toUpperCase() !== base) throw new FxUnavailableError("FX base mismatch");
      const rate = j.rates[quote];
      if (rate === undefined) throw new FxUnavailableError(`No ${quote} rate`);
      const t = j.time_last_update_utc ? new Date(j.time_last_update_utc) : null;
      return { rate, updatedAt: t && !Number.isNaN(t.getTime()) ? t.toISOString() : null };
    },
  },
  {
    name: "fawazahmed0 currency-api",
    infoUrl: "https://github.com/fawazahmed0/exchange-api",
    url: (base) =>
      `https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/${base.toLowerCase()}.json`,
    extract: (json, base, quote) => {
      const j = FawazSchema.parse(json);
      const table = z.record(z.string(), z.unknown()).parse(j[base.toLowerCase()]);
      const rate = positive.parse(table[quote.toLowerCase()]);
      return { rate, updatedAt: j.date ?? null };
    },
  },
];

/** Fetch 1 `base` in `quote`, trying each free source in order. */
export async function fetchFxRate(
  base: string,
  quote: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<FxQuote> {
  const b = base.toUpperCase();
  const q = quote.toUpperCase();
  if (!ISO.test(b) || !ISO.test(q)) throw new FxUnavailableError("Invalid currency code");
  if (b === q) {
    return { base: b, quote: q, rate: 1, updatedAt: null, source: "identity", sourceUrl: "" };
  }
  const failures: string[] = [];
  for (const s of FX_SOURCES) {
    try {
      const res = await fetchWithRetry(
        s.url(b),
        { headers: { Accept: "application/json" } },
        { maxAttempts: 2, timeoutMs: 10_000 },
        deps,
      );
      if (!res.ok) {
        await res.body?.cancel();
        failures.push(`${s.name}: HTTP ${String(res.status)}`);
        continue;
      }
      const { rate, updatedAt } = s.extract(await res.json(), b, q);
      return { base: b, quote: q, rate, updatedAt, source: s.name, sourceUrl: s.infoUrl };
    } catch (err) {
      failures.push(`${s.name}: ${err instanceof Error ? err.name : "error"}`);
    }
  }
  throw new FxUnavailableError(`No exchange rate for ${b}→${q} (${failures.join("; ")})`);
}

/**
 * Parse a Store display price ("$49.99", "Rs 4,499", "₹1,04,999", "US$ 9.99")
 * into a number. Assumes "." decimals and "," grouping, which is what the
 * en-US and en-IN storefronts use. Returns null for anything else (e.g. "Free").
 */
export function parseDisplayAmount(text: string): number | null {
  const m = /(\d[\d,]*(?:\.\d+)?)/.exec(text);
  if (!m?.[1]) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Format an approximate converted amount with the ISO code, never a symbol:
 * PKR and INR both use "Rs", so "PKR 13,840" avoids any confusion.
 */
export function formatApprox(amount: number, currency: string): string {
  const n = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(amount));
  return `${currency} ${n}`;
}

/** Human rate text, e.g. "1 USD = 276.84 PKR", "1 INR = 3.01 PKR". */
export function formatRate(q: FxQuote): string {
  const digits = q.rate >= 10 ? 2 : q.rate >= 1 ? 3 : 4;
  return `1 ${q.base} = ${q.rate.toFixed(digits)} ${q.quote}`;
}
