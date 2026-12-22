/**
 * Price → state → notification pipeline shared by every Steam job.
 *
 * applyPrices() takes validated price snapshots and, per app and in ONE atomic
 * D1 batch (transactional outbox pattern): updates the current price, appends
 * history when it changed, advances the sale episode, and enqueues the Slack
 * message. Delivery happens later, from the outbox.
 */
import { enqueueStatement } from "../db/outbox";
import { fetchFxRate, type FxQuote } from "../integrations/fx/rates";
import type { HttpDeps } from "../utils/http";
import type { Logger } from "../utils/logger";
import type { ItemMeta, SteamClient } from "./api";
import { featureOn, type SteamChannel, type SteamConfig, type SteamFeatureName } from "./config";
import { decide, saleEventKey, type Audience, type EventKind } from "./detect";
import { dealMessage, type DealView, type RenderContext } from "./format";
import type { ItadClient } from "./itad";
import { classifyOffer, type PriceSnapshot } from "./pricing";
import {
  fxFresh,
  fxUsable,
  loadApps,
  loadLatestEpisodes,
  loadPrices,
  readFx,
  setStateStatement,
  upsertAppStatement,
  upsertPriceStatements,
  type AppRow,
} from "./store";
import type { SteamRouter } from "./router";

export interface SteamCtx {
  db: D1Database;
  cfg: SteamConfig;
  client: SteamClient;
  itad: ItadClient | null;
  router: SteamRouter;
  http: HttpDeps;
  now: () => number;
  log: Logger;
  fxMemo: Map<string, Promise<FxQuote | null>>;
}

/** Chunk of statements per D1 batch; groups (one app's statements) are never split. */
const BATCH_STATEMENTS = 90;

export async function runBatches(db: D1Database, groups: D1PreparedStatement[][]): Promise<void> {
  let chunk: D1PreparedStatement[] = [];
  for (const g of groups) {
    if (chunk.length > 0 && chunk.length + g.length > BATCH_STATEMENTS) {
      await db.batch(chunk);
      chunk = [];
    }
    chunk.push(...g);
  }
  if (chunk.length > 0) await db.batch(chunk);
}

// ------------------------------------------------------------------------ fx
export function getFx(ctx: SteamCtx, base: string, quote: string): Promise<FxQuote | null> {
  const key = `${base}:${quote}`;
  let p = ctx.fxMemo.get(key);
  if (!p) {
    p = (async () => {
      const cached = await readFx(ctx.db, base, quote);
      if (cached && fxFresh(cached, ctx.now())) return cached.quote;
      try {
        const q = await fetchFxRate(base, quote, ctx.http);
        await setStateStatement(
          ctx.db,
          `fx:${base}:${quote}`,
          JSON.stringify({ quote: q, fetchedAt: ctx.now() }),
          ctx.now(),
        ).run();
        return q;
      } catch (err) {
        ctx.log.warn("steam.fx_unavailable", { base, quote, error: err });
        return cached && fxUsable(cached, ctx.now()) ? cached.quote : null;
      }
    })();
    ctx.fxMemo.set(key, p);
  }
  return p;
}

/** Store currency → home currency (PKR); null when disabled or identical. */
export async function homeFx(ctx: SteamCtx): Promise<FxQuote | null> {
  const home = ctx.cfg.localCurrency;
  if (!home || home === ctx.cfg.currency) return null;
  return getFx(ctx, ctx.cfg.currency, home);
}

export async function renderContext(ctx: SteamCtx): Promise<RenderContext> {
  return {
    region: ctx.cfg.region,
    currency: ctx.cfg.currency,
    fx: await homeFx(ctx),
    timeZone: ctx.cfg.timeZone,
  };
}

// --------------------------------------------------------------- ITAD lows
const ITAD_TTL_MS = 7 * 86_400_000;

export interface LowInfo {
  lowMinor: number;
  shop: string | null;
  at: string | null;
}

/** Verified historical lows (cached 7 days). Empty without an ITAD key. */
export async function historicalLows(
  ctx: SteamCtx,
  appids: readonly number[],
): Promise<Map<number, LowInfo>> {
  const out = new Map<number, LowInfo>();
  if (!ctx.itad || !featureOn(ctx.cfg, "historical_low") || appids.length === 0) return out;
  const now = ctx.now();
  const list = JSON.stringify(appids);
  const region = ctx.cfg.region;
  const [games, lows] = await Promise.all([
    ctx.db
      .prepare(
        "SELECT appid, itad_id, checked_at FROM itad_games WHERE appid IN (SELECT value FROM json_each(?1))",
      )
      .bind(list)
      .all<{ appid: number; itad_id: string | null; checked_at: number }>(),
    ctx.db
      .prepare(
        `SELECT appid, currency, low_minor, shop, low_at, checked_at FROM historical_lows
         WHERE region = ?1 AND appid IN (SELECT value FROM json_each(?2))`,
      )
      .bind(region, list)
      .all<{
        appid: number;
        currency: string;
        low_minor: number;
        shop: string | null;
        low_at: string | null;
        checked_at: number;
      }>(),
  ]);
  const gameById = new Map(games.results.map((g) => [g.appid, g]));
  const lowById = new Map(lows.results.map((l) => [l.appid, l]));
  const writes: D1PreparedStatement[] = [];

  const needLookup = appids.filter((a) => {
    const g = gameById.get(a);
    return !g || now - g.checked_at > 30 * 86_400_000;
  });
  if (needLookup.length > 0) {
    const found = await ctx.itad.lookup(needLookup);
    for (const [appid, id] of found) {
      gameById.set(appid, { appid, itad_id: id, checked_at: now });
      writes.push(
        ctx.db
          .prepare(
            `INSERT INTO itad_games (appid, itad_id, checked_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (appid) DO UPDATE SET itad_id = excluded.itad_id, checked_at = excluded.checked_at`,
          )
          .bind(appid, id, now),
      );
    }
  }

  const needLow = new Map<number, string>();
  for (const a of appids) {
    const id = gameById.get(a)?.itad_id;
    const l = lowById.get(a);
    if (id && (!l || now - l.checked_at > ITAD_TTL_MS)) needLow.set(a, id);
  }
  if (needLow.size > 0) {
    const fetched = await ctx.itad.historyLows(needLow);
    for (const [appid, low] of fetched) {
      lowById.set(appid, {
        appid,
        currency: low.currency,
        low_minor: low.lowMinor,
        shop: low.shop,
        low_at: low.at,
        checked_at: now,
      });
      writes.push(
        ctx.db
          .prepare(
            `INSERT INTO historical_lows (appid, region, currency, low_minor, shop, low_at, checked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (appid, region) DO UPDATE SET currency = excluded.currency,
               low_minor = excluded.low_minor, shop = excluded.shop, low_at = excluded.low_at,
               checked_at = excluded.checked_at`,
          )
          .bind(appid, region, low.currency, low.lowMinor, low.shop, low.at, now),
      );
    }
  }
  if (writes.length > 0) await ctx.db.batch(writes);

  for (const a of appids) {
    const l = lowById.get(a);
    // Only a low recorded in the configured currency is comparable.
    if (l && l.currency === ctx.cfg.currency) {
      out.set(a, { lowMinor: l.low_minor, shop: l.shop, at: l.low_at });
    }
  }
  return out;
}

// ------------------------------------------------------------- applyPrices
export interface ApplyOptions {
  audience: Audience;
  /** Initial synchronisation: record state, send nothing. */
  silent: boolean;
  minDiscount: number;
  /** Top-seller rank per AppID (badge + ordering). */
  ranks?: ReadonlyMap<number, number>;
  /** Metadata already fetched by the caller (saves a request). */
  preMeta?: ReadonlyMap<number, ItemMeta>;
  maxEvents: number;
  /** Only free-to-keep events may be produced (free-game job). */
  onlyFreeToKeep?: boolean;
}

export interface ApplyResult {
  events: number;
  changed: number;
}

const FEATURE_BY_AUDIENCE: Record<Audience, SteamFeatureName> = {
  wishlist: "wishlist_discount",
  deals: "top_deals",
};

const FEATURE_LABEL = {
  sale_start: "steam_sale",
  price_drop: "steam_price_drop",
  free_to_keep: "steam_free_to_keep",
} as const satisfies Record<EventKind, `steam_${string}`>;

export async function applyPrices(
  ctx: SteamCtx,
  snaps: PriceSnapshot[],
  opts: ApplyOptions,
): Promise<ApplyResult> {
  if (snaps.length === 0) return { events: 0, changed: 0 };
  const { db, cfg } = ctx;
  const region = cfg.region;
  const t = ctx.now();
  const appids = snaps.map((s) => s.appid);

  const [prices, episodes, apps] = await Promise.all([
    loadPrices(db, region, appids),
    loadLatestEpisodes(db, region, appids),
    loadApps(db, appids),
  ]);

  const fresh = new Map<number, ItemMeta>(opts.preMeta ?? []);
  const factsOf = (id: number) => {
    const m = fresh.get(id);
    if (m) return { isFree: m.isFree, appType: m.appType };
    const a = apps.get(id);
    return a ? { isFree: a.is_free === 1, appType: a.app_type } : null;
  };

  // Metadata for discounted apps we know nothing about (type decides free-to-keep).
  const unknown = snaps
    .filter((s) => s.discountPct > 0 && !factsOf(s.appid))
    .map((s) => s.appid)
    .slice(0, 100);
  if (unknown.length > 0) {
    for (const [id, m] of await ctx.client.getItems(unknown)) fresh.set(id, m);
  }

  interface Work {
    snap: PriceSnapshot;
    decision: ReturnType<typeof decide>;
    channel: SteamChannel | null;
  }
  const work: Work[] = [];
  for (const snap of snaps) {
    const ep = episodes.get(snap.appid);
    const prev = prices.get(snap.appid);
    snap.endsTs =
      snap.discountPct > 0
        ? (fresh.get(snap.appid)?.endsTs ??
          snap.endsTs ??
          (prev?.discount_pct === snap.discountPct ? prev.discount_ends_ts : null))
        : null;
    const offer = classifyOffer(snap, factsOf(snap.appid));
    let decision = decide({
      now: t,
      audience: opts.audience,
      price: snap,
      offer,
      episode: ep?.open ?? null,
      maxSeq: ep?.maxSeq ?? 0,
      minDiscount: opts.minDiscount,
      thresholds: cfg.thresholds,
      silent: opts.silent,
    });
    let channel: SteamChannel | null = null;
    if (decision.event) {
      const free = decision.event === "free_to_keep";
      channel = free ? "free" : opts.audience;
      const feature: SteamFeatureName = free ? "free_to_keep" : FEATURE_BY_AUDIENCE[opts.audience];
      if (opts.onlyFreeToKeep && !free) decision = { ...decision, event: null };
      else if (!featureOn(cfg, feature)) {
        decision = { ...decision, event: null, markNotifiedSilently: true };
      } else if (!ctx.router.hasRoute(channel)) {
        ctx.log.warn("steam.channel_not_configured", { channel });
        decision = { ...decision, event: null };
      }
    }
    work.push({ snap, decision, channel });
  }

  // Flood control: deepest discounts first; the rest wait for the next poll.
  const eventful = work
    .filter((w) => w.decision.event)
    .sort(
      (a, b) =>
        b.snap.discountPct - a.snap.discountPct ||
        (opts.ranks?.get(a.snap.appid) ?? 999) - (opts.ranks?.get(b.snap.appid) ?? 999),
    );
  for (const w of eventful.slice(opts.maxEvents)) w.decision = { ...w.decision, event: null };
  const sending = eventful.slice(0, opts.maxEvents);

  // Expiry, cover and name for what will actually be sent.
  const needMeta = sending.map((w) => w.snap.appid).filter((id) => !fresh.has(id));
  if (needMeta.length > 0) {
    for (const [id, m] of await ctx.client.getItems(needMeta)) fresh.set(id, m);
    for (const w of sending) {
      const m = fresh.get(w.snap.appid);
      if (m?.endsTs) w.snap.endsTs = m.endsTs;
    }
  }
  const lows = await historicalLows(
    ctx,
    sending.map((w) => w.snap.appid),
  ).catch((err: unknown) => {
    ctx.log.warn("steam.itad_failed", { error: err });
    return new Map<number, LowInfo>();
  });
  const render = await renderContext(ctx);
  const aaaMinor = await aaaThresholdMinor(ctx);

  const groups: D1PreparedStatement[][] = [];
  let changed = 0;
  let enqueued = 0;

  // Newly seen metadata, written once.
  const metaWrites: D1PreparedStatement[] = [];
  for (const m of fresh.values())
    if (!apps.has(m.appid)) metaWrites.push(upsertAppStatement(db, m, t));
  if (metaWrites.length > 0) groups.push(metaWrites);

  for (const { snap, decision, channel } of work) {
    const stmts: D1PreparedStatement[] = [];
    const prev = prices.get(snap.appid);
    const ep = episodes.get(snap.appid)?.open ?? null;
    if (
      !prev ||
      prev.final_minor !== snap.finalMinor ||
      prev.initial_minor !== snap.initialMinor ||
      prev.discount_pct !== snap.discountPct ||
      prev.discount_ends_ts !== snap.endsTs
    ) {
      stmts.push(...upsertPriceStatements(db, region, snap, t));
      changed++;
    }

    const notify = decision.event !== null || decision.markNotifiedSilently;
    const nFinal = notify ? snap.finalMinor : null;
    const nPct = notify ? snap.discountPct : null;
    const closeOpen = db
      .prepare(
        "UPDATE active_discounts SET ended_at = ?3 WHERE appid = ?1 AND region = ?2 AND ended_at IS NULL",
      )
      .bind(snap.appid, region, t);
    const openNew = db
      .prepare(
        `INSERT INTO active_discounts (appid, region, seq, started_at, ends_ts, ended_at, start_final_minor,
           lowest_final_minor, notified_final_minor, notified_pct, notified_at)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?6, ?7, ?8, ?9)`,
      )
      .bind(
        snap.appid,
        region,
        decision.seq,
        t,
        snap.endsTs,
        snap.finalMinor,
        nFinal,
        nPct,
        notify ? t : null,
      );
    switch (decision.episode) {
      case "open":
        stmts.push(openNew);
        break;
      case "rollover":
        stmts.push(closeOpen, openNew);
        break;
      case "close":
        stmts.push(closeOpen);
        break;
      case "continue":
        if (
          notify ||
          (ep && snap.finalMinor < ep.lowestFinalMinor) ||
          (ep && !ep.endsTs && snap.endsTs)
        ) {
          stmts.push(
            db
              .prepare(
                `UPDATE active_discounts SET
                   lowest_final_minor = MIN(lowest_final_minor, ?4),
                   ends_ts = COALESCE(?5, ends_ts),
                   notified_final_minor = COALESCE(?6, notified_final_minor),
                   notified_pct = COALESCE(?7, notified_pct),
                   notified_at = COALESCE(?8, notified_at)
                 WHERE appid = ?1 AND region = ?2 AND seq = ?3`,
              )
              .bind(
                snap.appid,
                region,
                decision.seq,
                snap.finalMinor,
                snap.endsTs,
                nFinal,
                nPct,
                notify ? t : null,
              ),
          );
        }
        break;
      case "none":
        break;
    }

    if (decision.event && channel) {
      const meta = fresh.get(snap.appid);
      const app: AppRow | undefined = apps.get(snap.appid);
      const low = lows.get(snap.appid);
      const rank = opts.ranks?.get(snap.appid);
      const badges: string[] = [];
      if (rank) badges.push(`Top seller #${String(rank)}`);
      if (rank && aaaMinor !== null && snap.initialMinor >= aaaMinor) badges.push("AAA");
      const view: DealView = {
        appid: snap.appid,
        name: meta?.name ?? app?.name ?? `App ${String(snap.appid)}`,
        imageUrl: meta?.imageUrl ?? app?.image_url ?? null,
        price: snap,
        previousFinalMinor: ep?.notifiedFinalMinor ?? null,
        historicalLow: low ? { ...low, atLow: snap.finalMinor <= low.lowMinor } : null,
        badges,
      };
      stmts.push(
        enqueueStatement(db, {
          accountKey: channel,
          eventKey: saleEventKey(decision.event, snap.appid, region, decision.seq, snap.finalMinor),
          feature: FEATURE_LABEL[decision.event],
          message: dealMessage(decision.event, view, render),
          now: t,
        }),
      );
      enqueued++;
    }
    if (stmts.length > 0) groups.push(stmts);
  }

  await runBatches(db, groups);
  return { events: enqueued, changed };
}

/** Original price (minor units of the store currency) from which a top seller is labelled AAA. */
async function aaaThresholdMinor(ctx: SteamCtx): Promise<number | null> {
  const usd = ctx.cfg.aaaMinUsd;
  if (usd <= 0) return null;
  if (ctx.cfg.currency === "USD") return Math.round(usd * 100);
  const fx = await getFx(ctx, "USD", ctx.cfg.currency);
  return fx ? Math.round(usd * fx.rate * 100) : null;
}
