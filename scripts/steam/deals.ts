/**
 * Previews today's top-seller deals, tiers and AAA labels (read-only, no database).
 *   pnpm steam:test:deals
 */
import { fetchFxRate } from "../../src/integrations/fx/rates";
import { approxHome, formatMoney, tierOf } from "../../src/steam/pricing";
import { defaultHttpDeps } from "../../src/utils/http";
import { heading, info } from "../lib/local-env";
import { loadSteamLocal, localClient } from "./lib";

const cfg = loadSteamLocal();
const client = localClient(cfg);
heading(
  `Top-100 sellers on sale (≥ ${String(cfg.topDealsMinDiscount)}%) — ${cfg.region} / ${cfg.currency}`,
);
const tops = await client.getTopSellers();
const paid = tops.filter((t) => !t.isFree);
const snaps = [];
for (let i = 0; i < paid.length; i += 50) {
  snaps.push(...(await client.getPrices(paid.slice(i, i + 50).map((t) => t.appid))));
}
const http = defaultHttpDeps();
const fx =
  cfg.localCurrency && cfg.localCurrency !== cfg.currency
    ? await fetchFxRate(cfg.currency, cfg.localCurrency, http).catch(() => null)
    : null;
const usd =
  cfg.currency === "USD" || cfg.aaaMinUsd <= 0
    ? null
    : await fetchFxRate("USD", cfg.currency, http).catch(() => null);
const aaaMinor = cfg.aaaMinUsd > 0 ? Math.round(cfg.aaaMinUsd * (usd?.rate ?? 1) * 100) : null;

const byId = new Map(tops.map((t) => [t.appid, t]));
const rows = snaps
  .filter((s) => s.discountPct >= cfg.topDealsMinDiscount)
  .sort((a, b) => b.discountPct - a.discountPct);
for (const s of rows) {
  const t = byId.get(s.appid);
  const tag = [
    `tier ${String(tierOf(s.discountPct, cfg.thresholds))}`,
    aaaMinor !== null && (usd || cfg.currency === "USD") && s.initialMinor >= aaaMinor ? "AAA" : "",
  ]
    .filter(Boolean)
    .join(" ");
  console.log(
    `  #${String(t?.rank ?? "?").padStart(3)} -${String(s.discountPct).padStart(3)}%  ${(t?.name ?? "?").slice(0, 40).padEnd(40)} ${formatMoney(s.finalMinor, s.currency, cfg.region).padStart(10)} ${approxHome(s.finalMinor, fx) ?? ""} [${tag}]`,
  );
}
info(`${String(rows.length)} deals among ${String(paid.length)} paid top sellers`);
