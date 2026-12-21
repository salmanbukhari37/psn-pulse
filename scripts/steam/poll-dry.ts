/**
 * Polling dry run: executes the REAL scheduler against REAL read-only Steam
 * requests, but on a throw-away in-memory SQLite database, and prints each Slack
 * message instead of sending it. Nothing is written to Cloudflare or Slack.
 *   pnpm steam:poll:dry [--runs 2]
 * Run 1 is the silent baseline; sales that appear between runs would notify.
 */
import { resolve } from "node:path";
import { runSteamScheduled } from "../../src/steam/scheduler";
import { createLogger } from "../../src/utils/logger";
import { bodyText, defaultHttpDeps, requestUrl, type HttpDeps } from "../../src/utils/http";
import { createTestD1 } from "../../tests/helpers/d1-shim";
import { argValue, heading, info, ok, ROOT } from "../lib/local-env";
import { loadSteamLocal } from "./lib";

const cfg = loadSteamLocal();
const runs = Number(argValue("runs") ?? "1");
const db = createTestD1(resolve(ROOT, "migrations-steam"));
const live = defaultHttpDeps();
const printed: string[] = [];
const http: HttpDeps = {
  ...live,
  fetch: (input, init) => {
    if (requestUrl(input).startsWith("https://hooks.slack.com/")) {
      const body = JSON.parse(bodyText(init)) as { text: string };
      printed.push(`[would send] ${body.text}`);
      return Promise.resolve(new Response("ok"));
    }
    return live.fetch(input, init);
  },
};
// Dry run: force-enable, and use placeholder webhooks so every channel has a route.
const hook = (n: string) => `https://hooks.slack.com/services/DRY/RUN/${n}`;
const env = {
  ...process.env,
  STEAM_ENABLED: "true",
  STEAM_SLACK_WISHLIST_WEBHOOK_URL: hook("wishlist"),
  STEAM_SLACK_DEALS_WEBHOOK_URL: hook("deals"),
  STEAM_SLACK_FREE_GAMES_WEBHOOK_URL: hook("free"),
  ...(cfg.steamId || cfg.watchAppIds.length ? {} : { STEAM_WATCH_APPIDS: "1245620" }),
};
let clock = Date.now();
for (let i = 1; i <= runs; i++) {
  heading(
    `Dry run ${String(i)}/${String(runs)} (${cfg.region}/${cfg.currency}, in-memory database)`,
  );
  const s = await runSteamScheduled({
    db: db.d1,
    env,
    http,
    now: () => clock,
    log: createLogger(cfg.logLevel),
  });
  for (const j of s.jobs)
    info(`${j.job}: ${j.status}${j.events ? ` (${String(j.events)} events)` : ""}`);
  info(`usage: ${JSON.stringify(s.usage)} (Workers Free limit: 50 subrequests, 50 D1 queries)`);
  clock += 16 * 60_000;
}
for (const line of printed) console.log(`  ${line}`);
ok(`Done. ${String(printed.length)} message(s) would have been sent; none were.`);
