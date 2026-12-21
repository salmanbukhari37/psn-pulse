/**
 * Slack routing smoke test. Sends ONE harmless test message to each selected Steam
 * channel, only with --confirm.
 *   pnpm steam:test:slack                              dry run, nothing is sent
 *   pnpm steam:test:slack --channel deals --confirm    one channel
 *   pnpm steam:test:slack --channel all --confirm      all three
 */
import { testMessage } from "../../src/steam/format";
import { SteamRouter } from "../../src/steam/router";
import { STEAM_CHANNELS, type SteamChannel } from "../../src/steam/config";
import { argValue, bad, fail, hasFlag, info, ok } from "../lib/local-env";
import { loadSteamLocal, PROFILE } from "./lib";

const cfg = loadSteamLocal();
const want = (argValue("channel") ?? "all").toLowerCase();
const channels = (want === "all" ? [...STEAM_CHANNELS] : want.split(",")) as SteamChannel[];
for (const c of channels) {
  if (!STEAM_CHANNELS.includes(c))
    fail(`Unknown channel "${c}". Use: ${STEAM_CHANNELS.join(", ")}, all`);
}
const router = new SteamRouter(cfg.webhooks);
const p = PROFILE ? `#steam-${PROFILE}-` : "#steam-";
const names: Record<SteamChannel, string> = {
  wishlist: `${p}wishlist`,
  deals: `${p}deals`,
  free: `${p}free-games`,
};
for (const c of channels) {
  if (!router.hasRoute(c)) fail(`The ${c} webhook (STEAM_SLACK_*_WEBHOOK_URL) is empty in .env.`);
}
if (!hasFlag("confirm")) {
  info(
    `Dry run: nothing sent. Re-run with --confirm to post one test message to: ${channels.map((c) => names[c]).join(", ")}.`,
  );
  process.exit(0);
}
let failed = false;
for (const c of channels) {
  const r = await router.deliver({
    accountKey: c,
    eventKey: `test|${String(Date.now())}`,
    message: testMessage(names[c], { region: cfg.region, currency: cfg.currency, fx: null }),
  });
  if (r.ok) ok(`${names[c]}: accepted — check that it arrived in that channel only`);
  else {
    failed = true;
    bad(`${names[c]}: rejected (${r.reason})`);
  }
}
if (failed) process.exit(1);
