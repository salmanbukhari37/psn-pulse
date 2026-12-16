/**
 * Daily PlayStation Store deals digest per account, sent once per local day
 * at DEALS_DIGEST_HOUR (TIMEZONE), with approximate LOCAL_CURRENCY prices.
 * Prices come from the account's own regional store and are checked against
 * the account's currency before anything is enqueued.
 */
import { enqueue } from "../../db/outbox";
import { fetchFxRate, type FxQuote } from "../../integrations/fx/rates";
import {
  CATEGORY_GRID_HASHES,
  dealsMatchCurrency,
  fetchDeals,
  StoreQueryRotatedError,
} from "../../integrations/store/deals";
import { formatters, MAX_DIGEST_DEALS } from "../../notifications/format";
import { fingerprint } from "../../security/crypto";
import { SafeError } from "../../security/redact";
import { hoursSinceLocalHour, localDate, msUntilLocalHour } from "../../utils/time";
import type { JobDefinition, JobOutcome } from "./context";

/** A late or retried run still sends within this many hours after the digest hour. */
export const DEALS_SEND_WINDOW_HOURS = 4;
export const DEALS_PER_DIGEST = 8;

export class DealsCurrencyMismatchError extends SafeError {}

export const dealsJob: JobDefinition = {
  name: "deals",
  intervalSec: 86_400,
  async run(ctx): Promise<JobOutcome> {
    const { account, cfg } = ctx;
    const nowDate = new Date(ctx.now());
    const nextRunAt = ctx.now() + msUntilLocalHour(nowDate, cfg.TIMEZONE, cfg.DEALS_DIGEST_HOUR);
    const inWindow =
      hoursSinceLocalHour(nowDate, cfg.TIMEZONE, cfg.DEALS_DIGEST_HOUR) < DEALS_SEND_WINDOW_HOURS;
    if (!inWindow || !(await ctx.prefs()).isEnabled("store_deals")) {
      return { nextRunAt, events: 0, requests: 0, idle: true };
    }

    const hashes = [
      ...new Set([
        ...(cfg.STORE_QUERY_HASH ? [cfg.STORE_QUERY_HASH] : []),
        ...CATEGORY_GRID_HASHES,
      ]),
    ];
    let page;
    try {
      page = await fetchDeals({ locale: account.locale, size: 24, hashes }, ctx.http);
    } catch (err) {
      if (err instanceof StoreQueryRotatedError) {
        await enqueue(ctx.db, {
          accountKey: account.key,
          eventKey: `deals_source_rotated|${await fingerprint(hashes.join(","))}`,
          feature: "system",
          message: formatters.dealsSourceBroken(
            { account, timeZone: cfg.TIMEZONE },
            { reason: "The PlayStation Store rejected every known query id" },
          ),
          now: ctx.now(),
        });
      }
      throw err;
    }
    const deals = page.deals.slice(0, Math.min(DEALS_PER_DIGEST, MAX_DIGEST_DEALS));
    if (deals.length === 0) return { nextRunAt, events: 0, requests: 1 };
    if (!dealsMatchCurrency(deals, account.currency)) {
      throw new DealsCurrencyMismatchError(
        `Store prices for "${account.key}" are not in ${account.currency}; digest not sent`,
      );
    }

    let fx: FxQuote | undefined;
    let requests = 1;
    if (cfg.LOCAL_CURRENCY !== "NONE" && cfg.LOCAL_CURRENCY !== account.currency) {
      requests++;
      try {
        fx = await fetchFxRate(account.currency, cfg.LOCAL_CURRENCY, ctx.http);
      } catch (err) {
        ctx.log.warn("deals.fx_unavailable", { account: account.key, error: err });
      }
    }

    const added = await enqueue(ctx.db, {
      accountKey: account.key,
      eventKey: `deals_digest|${localDate(nowDate, cfg.TIMEZONE)}`,
      feature: "store_deals",
      message: formatters.dealsDigest(
        { account, timeZone: cfg.TIMEZONE },
        { deals, totalCount: page.totalCount, at: nowDate, fx },
      ),
      now: ctx.now(),
    });
    return { nextRunAt, events: added ? 1 : 0, requests };
  },
};
