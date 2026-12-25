/**
 * Watched games (the owner's manual wishlist, per account and regional store):
 * a price drop is announced in that account's channel with its own currency
 * and an approximate LOCAL_CURRENCY amount.
 *
 * Sony's real PSN wishlist has no known read API, so games are added with
 * `pnpm watch add-game`. Prices come from the public Store query (no PSN
 * session). Status: EXPERIMENTAL.
 */
import { enqueue, enqueueStatement } from "../../db/outbox";
import {
  loadLastPrices,
  loadWatchItems,
  priceObservationStatement,
  watchCheckedStatement,
} from "../../db/store-watch";
import { fetchFxRate, formatApprox, type FxQuote } from "../../integrations/fx/rates";
import { fetchConceptPrice, CONCEPT_PRICE_HASH } from "../../integrations/store/concept-price";
import { priceMatchesCurrency, StoreQueryRotatedError } from "../../integrations/store/deals";
import { fetchProductConcept } from "../../integrations/store/search";
import { displayToMinor, storeConceptUrl } from "../../integrations/store/pricing";
import { discountKey } from "../../notifications/event-key";
import { formatters } from "../../notifications/format";
import type { JobDefinition, JobOutcome } from "./context";

const WISHLIST_INTERVAL_SEC = 6 * 3600;
/** Store requests per run; a longer list continues 10 minutes later. */
export const WATCH_ITEMS_PER_RUN = 8;
/**
 * Alerts per run; each costs one more request for its picture and current name.
 * Games after that stay unchecked and are read 10 minutes later, so every alert
 * gets a picture without passing the free-tier request limit.
 */
const MAX_DROPS_PER_RUN = 3;

interface Drop {
  name: string;
  conceptId: string;
  productId: string;
  /** The product whose price was read. */
  pricedProductId: string;
  imageUrl: string | null;
  baseMinor: number;
  saleMinor: number;
  endsAt: number | null;
}

export const wishlistJob: JobDefinition = {
  name: "wishlist",
  intervalSec: WISHLIST_INTERVAL_SEC,
  async run(ctx): Promise<JobOutcome> {
    const { db, account, cfg } = ctx;
    let nextRunAt = ctx.now() + WISHLIST_INTERVAL_SEC * 1000;
    if (!(await ctx.prefs()).isEnabled("wishlist_discount")) {
      return { nextRunAt, events: 0, requests: 0, idle: true };
    }
    const now = ctx.now();
    const { items, due } = await loadWatchItems(
      db,
      account.key,
      WATCH_ITEMS_PER_RUN,
      now - WISHLIST_INTERVAL_SEC * 1000 + 60_000,
    );
    if (items.length === 0) return { nextRunAt, events: 0, requests: 0, idle: true };
    const last = await loadLastPrices(
      db,
      account.key,
      items.map((i) => i.productId),
    );

    const fc = { account, timeZone: cfg.TIMEZONE };
    const statements: D1PreparedStatement[] = [];
    const drops: Drop[] = [];
    let requests = 0;
    let deferred = due > items.length;
    for (const item of items) {
      if (drops.length >= MAX_DROPS_PER_RUN) {
        deferred = true;
        break;
      }
      let price;
      try {
        price = await fetchConceptPrice(item.conceptId, account.locale, ctx.http);
        requests++;
      } catch (err) {
        if (err instanceof StoreQueryRotatedError) {
          await enqueue(db, {
            accountKey: account.key,
            eventKey: `wishlist_source_rotated|${CONCEPT_PRICE_HASH.slice(0, 12)}`,
            feature: "system",
            message: formatters.storeSourceBroken(fc, {
              what: "Wishlist Price Alerts",
              reason: err.message,
            }),
            now,
          });
          throw err;
        }
        ctx.log.warn("wishlist.price_failed", { concept: item.conceptId, error: err });
        continue;
      }
      statements.push(watchCheckedStatement(db, account.key, item.productId, now));
      if (!price) continue;
      if (
        !priceMatchesCurrency(price.basePrice, account.currency) ||
        !priceMatchesCurrency(price.salePrice, account.currency)
      ) {
        ctx.log.warn("wishlist.currency_mismatch", { concept: item.conceptId });
        continue;
      }
      const baseMinor = displayToMinor(price.basePrice, account.currency);
      const saleMinor = displayToMinor(price.salePrice, account.currency);
      if (baseMinor === null || saleMinor === null) continue;
      const prev = last.get(item.productId);
      if (prev?.baseMinor === baseMinor && prev.saleMinor === saleMinor) continue;
      statements.push(
        priceObservationStatement(
          db,
          account.key,
          item.productId,
          account.currency,
          baseMinor,
          saleMinor,
          price.endsAt,
          now,
        ),
      );
      // New sale, or a deeper one. A sale that only gets shallower is not announced.
      const wasOnSale = prev ? prev.saleMinor < prev.baseMinor : false;
      if (
        price.onSale &&
        saleMinor < baseMinor &&
        (!wasOnSale || saleMinor < (prev?.saleMinor ?? 0))
      ) {
        drops.push({
          name: item.name ?? "A watched game",
          conceptId: item.conceptId,
          productId: item.productId,
          pricedProductId: price.productId,
          imageUrl: null,
          baseMinor,
          saleMinor,
          endsAt: price.endsAt,
        });
      }
    }

    // Nice to have: without it the alert uses the stored name and no picture.
    for (const d of drops) {
      try {
        requests++;
        const p = await fetchProductConcept(d.pricedProductId, account.locale, ctx.http);
        d.name = p?.productName ?? d.name;
        d.imageUrl = p?.bannerUrl ?? null;
      } catch (err) {
        ctx.log.warn("wishlist.details_failed", { concept: d.conceptId, error: err });
      }
    }

    let fx: FxQuote | undefined;
    if (
      drops.length > 0 &&
      cfg.LOCAL_CURRENCY !== "NONE" &&
      cfg.LOCAL_CURRENCY !== account.currency
    ) {
      try {
        fx = await fetchFxRate(account.currency, cfg.LOCAL_CURRENCY, ctx.http);
        requests++;
      } catch (err) {
        ctx.log.warn("wishlist.fx_unavailable", { error: err });
      }
    }
    for (const d of drops) {
      statements.push(
        enqueueStatement(db, {
          accountKey: account.key,
          eventKey: discountKey(d.productId, d.saleMinor, account.currency),
          feature: "wishlist_discount",
          message: formatters.wishlistDiscount(fc, {
            game: d.name,
            imageUrl: d.imageUrl,
            original: { amountMinor: d.baseMinor, currency: account.currency },
            current: { amountMinor: d.saleMinor, currency: account.currency },
            url: storeConceptUrl(account, d.conceptId),
            endsAt: d.endsAt ? new Date(d.endsAt) : undefined,
            localApprox: fx ? `≈ ${formatApprox((d.saleMinor / 100) * fx.rate, fx.quote)}` : null,
          }),
          now,
        }),
      );
    }
    if (deferred) nextRunAt = now + 10 * 60_000;
    if (statements.length > 0) await db.batch(statements);
    return { nextRunAt, events: drops.length, requests };
  },
};
