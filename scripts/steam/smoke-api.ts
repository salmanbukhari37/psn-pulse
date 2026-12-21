/**
 * Read-only Steam API smoke test. Makes a handful of GET requests (no Slack, no
 * database, nothing written) and reports what each source returned.
 *   pnpm steam:test:api
 */
import { ItadClient } from "../../src/steam/itad";
import { defaultHttpDeps } from "../../src/utils/http";
import { bad, heading, info, ok, warn } from "../lib/local-env";
import { loadSteamLocal, localClient } from "./lib";

const cfg = loadSteamLocal();
const client = localClient(cfg);
let failed = false as boolean;
const check = async (name: string, fn: () => Promise<string>) => {
  try {
    ok(`${name}: ${await fn()}`);
  } catch (err) {
    failed = true;
    bad(`${name}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  }
};

heading(`Steam API smoke test — ${cfg.region} / ${cfg.currency} (read-only)`);

if (cfg.steamId) {
  await check("IWishlistService/GetWishlist/v1", async () => {
    const w = await client.getWishlist(cfg.steamId ?? "");
    return w.empty
      ? "EMPTY response — the wishlist is empty or your profile's game details are private (indistinguishable)"
      : `${String(w.items.length)} wishlist items`;
  });
} else warn("STEAM_ID64 not set: wishlist check skipped");

await check("appdetails price_overview (ELDEN RING 1245620)", async () => {
  const p = await client.getPrices([1245620]);
  const e = p[0];
  if (!e) return "no price returned (app may be unavailable in this region)";
  return `${e.currency} initial=${String(e.initialMinor)} final=${String(e.finalMinor)} -${String(e.discountPct)}% (currency validated against ${cfg.currency})`;
});
await check("IStoreBrowseService/GetItems/v1", async () => {
  const m = [...(await client.getItems([1245620])).values()][0];
  return m ? `${m.name} · cover ${m.imageUrl ? "ok" : "missing"}` : "no item";
});
await check("IStoreTopSellersService/GetWeeklyTopSellers/v1", async () => {
  const t = await client.getTopSellers();
  return `${String(t.length)} ranks; #1 = ${t[0]?.name ?? "?"}`;
});
await check("store search (free promotions, unofficial)", async () => {
  const ids = await client.discoverFreePromoAppIds();
  return `${String(ids.length)} candidate AppIDs (re-validated through appdetails before use)`;
});
if (cfg.itadApiKey) {
  const itad = new ItadClient(cfg.itadApiKey, defaultHttpDeps(), cfg.region, cfg.currency);
  await check("IsThereAnyDeal lookup + historylow", async () => {
    const ids = await itad.lookup([1245620]);
    const id = ids.get(1245620);
    if (!id) return "app not found in ITAD";
    const lows = await itad.historyLows(new Map([[1245620, id]]));
    const l = lows.get(1245620);
    return l
      ? `historical low ${String(l.lowMinor)} ${l.currency} (${l.shop ?? "?"})`
      : `no low in ${cfg.currency}`;
  });
} else info("STEAM_ITAD_API_KEY not set: historical-low badges stay disabled");

info(
  "Free weekends / trials: no verifiable endpoint → unsupported (docs/STEAM_API_FEASIBILITY.md)",
);
if (failed) process.exit(1);
