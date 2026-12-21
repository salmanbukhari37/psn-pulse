/**
 * Fetches your wishlist and prints its current prices (read-only, no database).
 *   pnpm steam:test:wishlist [--all]
 */
import { fetchFxRate } from "../../src/integrations/fx/rates";
import { formatMoney, approxHome } from "../../src/steam/pricing";
import { defaultHttpDeps } from "../../src/utils/http";
import { fail, hasFlag, heading, info, warn } from "../lib/local-env";
import { loadSteamLocal, localClient } from "./lib";

const cfg = loadSteamLocal();
if (!cfg.steamId) fail("Set STEAM_ID64 in .env first (docs/STEAM_SETUP.md).");
const client = localClient(cfg);

heading(`Wishlist for ${cfg.steamId} — ${cfg.region} / ${cfg.currency}`);
const wl = await client.getWishlist(cfg.steamId);
if (wl.empty) {
  warn("Steam returned an empty wishlist. It is empty OR private: set Game details to Public.");
  process.exit(0);
}
info(`${String(wl.items.length)} items`);
const ids = wl.items.map((i) => i.appid).slice(0, 100);
const meta = await client.getItems(ids);
const snaps = [];
for (let i = 0; i < ids.length; i += 50)
  snaps.push(...(await client.getPrices(ids.slice(i, i + 50))));
const fx =
  cfg.localCurrency && cfg.localCurrency !== cfg.currency
    ? await fetchFxRate(cfg.currency, cfg.localCurrency, defaultHttpDeps()).catch(() => null)
    : null;

const rows = snaps
  .filter((s) => hasFlag("all") || s.discountPct > 0)
  .sort((a, b) => b.discountPct - a.discountPct);
for (const s of rows) {
  const name = meta.get(s.appid)?.name ?? `App ${String(s.appid)}`;
  const now = s.discountPct === 100 ? "FREE" : formatMoney(s.finalMinor, s.currency, cfg.region);
  console.log(
    `  -${String(s.discountPct).padStart(3)}%  ${name.slice(0, 44).padEnd(44)} ${formatMoney(s.initialMinor, s.currency, cfg.region).padStart(10)} → ${now.padStart(10)}  ${approxHome(s.finalMinor, fx) ?? ""}`,
  );
}
info(
  `${String(rows.length)} shown of ${String(snaps.length)} priced (first ${String(ids.length)} wishlist items; use --all for undiscounted too)`,
);
