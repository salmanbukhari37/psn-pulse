/**
 * Live PlayStation Store deals for each account's own regional store.
 * Public, read-only Store call; no PSN credentials are used.
 *   pnpm deals                              preview in the terminal (default)
 *   pnpm deals --account in --limit 5       one account, fewer deals
 *   pnpm deals --send --confirm             post one digest to each account's channel
 * Prices also show an approximate amount in LOCAL_CURRENCY (default PKR).
 */
import { fetchDeals, dealsMatchCurrency } from "../../src/integrations/store/deals";
import {
  fetchFxRate,
  formatApprox,
  formatRate,
  parseDisplayAmount,
  type FxQuote,
} from "../../src/integrations/fx/rates";
import { formatters, MAX_DIGEST_DEALS } from "../../src/notifications/format";
import { SlackRouter } from "../../src/notifications/router";
import {
  argValue,
  bad,
  fail,
  hasFlag,
  heading,
  info,
  loadLocalConfig,
  ok,
  selectAccounts,
  warn,
} from "../lib/local-env";

const cfg = loadLocalConfig();
const accounts = selectAccounts(cfg);
const limit = Math.min(Math.max(Number(argValue("limit") ?? 8) || 8, 1), MAX_DIGEST_DEALS);
const send = hasFlag("send");
const router = new SlackRouter(cfg.accounts);

if (send && !hasFlag("confirm")) {
  fail("--send posts to Slack. Add --confirm to actually send.");
}

let failed = false;
for (const [i, a] of accounts.entries()) {
  if (i > 0) await new Promise((r) => setTimeout(r, 1500));
  heading(`${a.key.toUpperCase()} — ${a.region} store (${a.locale}, ${a.currency})`);
  try {
    const page = await fetchDeals({ locale: a.locale, size: Math.max(limit * 2, 12) });
    const deals = page.deals.slice(0, limit);
    let fx: FxQuote | undefined;
    if (cfg.LOCAL_CURRENCY !== "NONE" && cfg.LOCAL_CURRENCY !== a.currency) {
      try {
        fx = await fetchFxRate(a.currency, cfg.LOCAL_CURRENCY);
        ok(`${formatRate(fx)} (${fx.source}, updated ${fx.updatedAt?.slice(0, 10) ?? "n/a"})`);
      } catch (err) {
        warn(
          `No ${cfg.LOCAL_CURRENCY} rate, sending without conversion: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const local = (price: string) => {
      const n = fx ? parseDisplayAmount(price) : null;
      return fx && n !== null ? `  ≈ ${formatApprox(n * fx.rate, fx.quote)}` : "";
    };
    ok(
      `${page.totalCount.toLocaleString("en-US")} discounted items in the store; top ${deals.length} by sales:`,
    );
    for (const d of deals) {
      info(
        `${d.discountText.padStart(5)}  ${d.salePrice.padStart(9)}${local(d.salePrice)} (was ${d.originalPrice})  ${d.name}` +
          `${d.plusOnly ? "  [PS Plus]" : ""}  ${d.platforms.join("/")}`,
      );
    }
    if (deals.length === 0) {
      warn("No discounted items returned; nothing to send.");
      continue;
    }
    if (!dealsMatchCurrency(deals, a.currency)) {
      failed = true;
      bad(`Prices do not look like ${a.currency}; refusing to send to this account's channel.`);
      continue;
    }
    if (!send) continue;
    if (!router.hasRoute(a.key)) {
      failed = true;
      bad(`SLACK_${a.key.toUpperCase()}_WEBHOOK_URL is empty in .env.`);
      continue;
    }
    const message = formatters.dealsDigest(
      { account: a, timeZone: cfg.TIMEZONE },
      { deals, totalCount: page.totalCount, at: new Date(), fx },
    );
    const result = await router.deliver({
      accountKey: a.key,
      eventKey: `deals_digest|${new Date().toISOString().slice(0, 10)}`,
      message,
    });
    if (result.ok) ok(`Digest accepted by Slack for the ${a.key.toUpperCase()} channel.`);
    else {
      failed = true;
      bad(`Slack rejected the digest: ${result.reason}`);
    }
  } catch (err) {
    failed = true;
    bad(err instanceof Error ? err.message : String(err));
  }
}
if (!send) info("\nPreview only. Add --send --confirm to post these digests to Slack.");
if (failed) process.exit(1);
