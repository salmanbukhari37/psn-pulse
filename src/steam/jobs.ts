/**
 * Steam jobs. Each job is idempotent, failure-isolated by the scheduler, and
 * bounded in outbound requests (Workers Free: 50 subrequests per invocation):
 *   wishlist   ≤ 1 wishlist + 2 metadata + 6 price + 1 event-metadata + 2 ITAD
 *   topsellers ≤ 1 top sellers + 2 price + 1 event-metadata + 2 ITAD
 *   free       ≤ 1 search + 1 price + 1 event-metadata
 */
import { enqueueStatement } from "../db/outbox";
import { localParts } from "../utils/time";
import { APPDETAILS_BATCH, ITEMS_BATCH, type ItemMeta } from "./api";
import { featureOn } from "./config";
import { applyPrices, renderContext, runBatches, type SteamCtx } from "./pipeline";
import {
  baselineMessage,
  digestMessage,
  releaseMessage,
  noticeMessage,
  upcomingSaleMessage,
  type DigestRow,
} from "./format";
import { SteamParseError, type PriceSnapshot } from "./pricing";
import { loadApps, purgeSteam, setStateStatement, upsertAppStatement } from "./store";

export interface JobOutcome {
  events: number;
  /** Nothing happened worth a poll_runs row. */
  idle?: boolean;
  /** Run again sooner than the normal interval (continuation). */
  nextRunAt?: number;
}

export interface SteamJob {
  name: string;
  /**
   * Parses a large payload (top sellers ~250 KB). At most one heavy job runs per
   * invocation so the 10 ms Workers Free CPU limit is never stacked; the other
   * stays due and runs on the next tick.
   */
  heavy?: boolean;
  intervalSec: (ctx: SteamCtx) => number;
  run(ctx: SteamCtx, opts: { firstRun: boolean }): Promise<JobOutcome>;
}

export const MAX_APPS_PER_RUN = 300;
const MAX_EVENTS_PER_RUN = 8;
const UNRELEASED_REFRESH_MS = 6 * 3_600_000;
const DAY = 86_400_000;

const chunks = <T>(list: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

async function pricesFor(ctx: SteamCtx, appids: readonly number[]): Promise<PriceSnapshot[]> {
  const out: PriceSnapshot[] = [];
  for (const part of chunks(appids, APPDETAILS_BATCH))
    out.push(...(await ctx.client.getPrices(part)));
  return out;
}

async function activeUniverse(ctx: SteamCtx): Promise<number[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT appid FROM wishlist_items WHERE active = 1
       UNION SELECT appid FROM watched_games WHERE active = 1 ORDER BY appid`,
    )
    .all<{ appid: number }>();
  return results.map((r) => r.appid);
}

// ===================================================================== wishlist
export const wishlistJob: SteamJob = {
  name: "wishlist",
  intervalSec: (ctx) => ctx.cfg.pollIntervalMinutes * 60,
  async run(ctx) {
    const { db, cfg, client } = ctx;
    const t = ctx.now();
    const groups: D1PreparedStatement[][] = [];
    let events = 0;

    // ---- 1. synchronise the wishlist and the manual watch list ----------------
    const universe = new Set<number>();
    const pre = await db
      .prepare(
        `SELECT 'w' AS src, appid, active FROM wishlist_items WHERE steam_id = ?1
         UNION ALL SELECT 'm', appid, active FROM watched_games`,
      )
      .bind(cfg.steamId ?? "")
      .all<{ src: "w" | "m"; appid: number; active: number }>();
    const knownW = new Map(
      pre.results.filter((r) => r.src === "w").map((r) => [r.appid, r.active]),
    );
    const knownM = new Map(
      pre.results.filter((r) => r.src === "m").map((r) => [r.appid, r.active]),
    );

    if (cfg.steamId) {
      const wl = await client.getWishlist(cfg.steamId);
      const activeBefore = [...knownW.values()].filter((a) => a === 1).length;
      if (wl.empty) {
        for (const [id, a] of knownW) if (a === 1) universe.add(id);
        if (activeBefore > 0 && ctx.router.hasRoute("wishlist")) {
          // An empty answer is ambiguous (empty OR private); never deactivate on it.
          const week = Math.floor(t / (7 * DAY));
          groups.push([
            enqueueStatement(db, {
              accountKey: "wishlist",
              eventKey: `wishlist-hidden|${cfg.steamId}|${String(week)}`,
              feature: "steam_notice",
              message: noticeMessage(
                "Steam wishlist not visible",
                "Steam returned an empty wishlist. If you did not clear it, set your Steam profile's Game details to Public (see docs/STEAM_SETUP.md). Tracking continues with the last known list.",
                await renderContext(ctx),
              ),
              now: t,
            }),
          ]);
          events++;
        }
      } else {
        const seen = new Set<number>();
        for (const it of wl.items) {
          seen.add(it.appid);
          universe.add(it.appid);
          const was = knownW.get(it.appid);
          if (was === undefined) {
            groups.push([
              db
                .prepare(
                  `INSERT INTO wishlist_items (steam_id, appid, priority, added_ts, active, first_seen_at, last_seen_at)
                   VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)`,
                )
                .bind(cfg.steamId, it.appid, it.priority, it.addedTs, t),
            ]);
          } else if (was === 0) {
            groups.push([
              db
                .prepare(
                  "UPDATE wishlist_items SET active = 1, last_seen_at = ?3 WHERE steam_id = ?1 AND appid = ?2",
                )
                .bind(cfg.steamId, it.appid, t),
            ]);
          }
        }
        for (const [id, a] of knownW) {
          if (a === 1 && !seen.has(id)) {
            groups.push([
              db
                .prepare(
                  "UPDATE wishlist_items SET active = 0, last_seen_at = ?3 WHERE steam_id = ?1 AND appid = ?2",
                )
                .bind(cfg.steamId, id, t),
            ]);
          }
        }
      }
    }

    const manual = featureOn(cfg, "manual_watch") ? cfg.watchAppIds : [];
    for (const id of manual) {
      universe.add(id);
      if (knownM.get(id) !== 1) {
        groups.push([
          db
            .prepare(
              `INSERT INTO watched_games (appid, active, added_at) VALUES (?1, 1, ?2)
               ON CONFLICT (appid) DO UPDATE SET active = 1`,
            )
            .bind(id, t),
        ]);
      }
    }
    for (const [id, a] of knownM) {
      if (a === 1 && !manual.includes(id)) {
        groups.push([db.prepare("UPDATE watched_games SET active = 0 WHERE appid = ?1").bind(id)]);
      }
    }

    const all = [...universe].sort((a, b) => a - b);
    if (all.length === 0) {
      await runBatches(db, groups);
      return { events, idle: events === 0 };
    }

    // ---- 2. continuation: a bounded slice of the list per invocation ----------
    const st = await db
      .prepare(
        "SELECT key, value FROM steam_state WHERE key IN ('wishlist:cursor','baseline:wishlist')",
      )
      .all<{ key: string; value: string }>();
    const stateOf = new Map(st.results.map((r) => [r.key, r.value]));
    const cursorRaw = Number(stateOf.get("wishlist:cursor") ?? "0");
    const cursor = Number.isInteger(cursorRaw) && cursorRaw < all.length ? cursorRaw : 0;
    const baselineDone = stateOf.has("baseline:wishlist");
    const slice = all.slice(cursor, cursor + MAX_APPS_PER_RUN);
    const nextCursor = cursor + MAX_APPS_PER_RUN >= all.length ? 0 : cursor + MAX_APPS_PER_RUN;

    // ---- 3. metadata (names, covers, release dates) ---------------------------
    const apps = await loadApps(db, slice);
    const stale = (id: number) => {
      const a = apps.get(id);
      return (
        !a ||
        (a.seen_unreleased === 1 &&
          a.release_notified_at === null &&
          t - a.meta_synced_at > UNRELEASED_REFRESH_MS)
      );
    };
    const needMeta = slice.filter(stale).slice(0, ITEMS_BATCH * 2);
    const preMeta = new Map<number, ItemMeta>();
    for (const part of chunks(needMeta, ITEMS_BATCH)) {
      for (const [id, m] of await client.getItems(part)) preMeta.set(id, m);
    }
    const releases: D1PreparedStatement[] = [];
    for (const [id, m] of preMeta) {
      groups.push([upsertAppStatement(db, m, t)]);
      const a = apps.get(id);
      const releasedNow = m.releaseTs !== null && m.releaseTs * 1000 <= t;
      if (a?.seen_unreleased === 1 && releasedNow && a.release_notified_at === null) {
        const canSend =
          baselineDone && featureOn(cfg, "wishlist_release") && ctx.router.hasRoute("wishlist");
        if (canSend && events < MAX_EVENTS_PER_RUN) {
          releases.push(
            enqueueStatement(db, {
              accountKey: "wishlist",
              eventKey: `release|${String(id)}`,
              feature: "steam_release",
              message: releaseMessage(
                { appid: id, name: m.name, imageUrl: m.imageUrl, releasedTs: m.releaseTs },
                await renderContext(ctx),
              ),
              now: t,
            }),
            db.prepare("UPDATE apps SET release_notified_at = ?2 WHERE appid = ?1").bind(id, t),
          );
          events++;
        }
      }
    }
    if (releases.length > 0) groups.push(releases);

    // ---- 4. prices → state → notifications -------------------------------------
    await runBatches(db, groups.splice(0));
    const snaps = await pricesFor(ctx, slice);
    const applied = await applyPrices(ctx, snaps, {
      audience: "wishlist",
      silent: !baselineDone,
      minDiscount: cfg.wishlistMinDiscount,
      preMeta,
      maxEvents: MAX_EVENTS_PER_RUN,
    });
    events += applied.events;

    // ---- 5. bookkeeping: cursor, and the one-off baseline summary -----------------
    const tail: D1PreparedStatement[] = [
      setStateStatement(db, "wishlist:cursor", String(nextCursor), t),
    ];
    if (!baselineDone && nextCursor === 0) {
      tail.push(setStateStatement(db, "baseline:wishlist", String(t), t));
      if (ctx.router.hasRoute("wishlist")) {
        const rows = await db
          .prepare(
            `SELECT p.appid, p.currency, p.initial_minor, p.final_minor, p.discount_pct, a.name
             FROM prices p LEFT JOIN apps a ON a.appid = p.appid
             WHERE p.region = ?1 AND p.discount_pct > 0
               AND p.appid IN (SELECT value FROM json_each(?2))
             ORDER BY p.discount_pct DESC`,
          )
          .bind(cfg.region, JSON.stringify(all))
          .all<{
            appid: number;
            currency: string;
            initial_minor: number;
            final_minor: number;
            discount_pct: number;
            name: string | null;
          }>();
        const best: DigestRow[] = rows.results.slice(0, 12).map((r) => ({
          appid: r.appid,
          name: r.name ?? `App ${String(r.appid)}`,
          price: {
            appid: r.appid,
            currency: r.currency,
            initialMinor: r.initial_minor,
            finalMinor: r.final_minor,
            discountPct: r.discount_pct,
            endsTs: null,
          },
          rank: null,
          onWishlist: true,
        }));
        tail.push(
          enqueueStatement(db, {
            accountKey: "wishlist",
            eventKey: `baseline|wishlist|${cfg.steamId ?? "manual"}`,
            feature: "steam_baseline",
            message: baselineMessage(
              { total: all.length, onSale: rows.results.length, best },
              await renderContext(ctx),
            ),
            now: t,
          }),
        );
        events++;
      }
    }
    await db.batch(tail);
    return { events, ...(nextCursor !== 0 ? { nextRunAt: t + 60_000 } : {}) };
  },
};

// ================================================================== top sellers
export const topSellersJob: SteamJob = {
  name: "topsellers",
  heavy: true,
  intervalSec: (ctx) => Math.max(3600, ctx.cfg.pollIntervalMinutes * 60),
  async run(ctx, { firstRun }) {
    const { db, cfg, client } = ctx;
    const t = ctx.now();
    if (!featureOn(cfg, "top_deals") && !featureOn(cfg, "digest")) return { events: 0, idle: true };
    const tops = await client.getTopSellers();
    if (tops.length === 0) throw new SteamParseError("top sellers: empty list");

    // Snapshot rows are rewritten only when the ranking actually changed.
    const current = await db
      .prepare("SELECT rank, appid FROM top_sellers ORDER BY rank")
      .all<{ rank: number; appid: number }>();
    const same =
      current.results.length === tops.length &&
      tops.every((r, i) => {
        const c = current.results[i];
        return c !== undefined && c.appid === r.appid && c.rank === r.rank;
      });
    if (!same) {
      await db.batch([
        db.prepare("DELETE FROM top_sellers"),
        ...tops.map((r) =>
          db
            .prepare("INSERT INTO top_sellers (rank, appid, observed_at) VALUES (?1, ?2, ?3)")
            .bind(r.rank, r.appid, t),
        ),
      ]);
    }

    // Wishlist/watched games are handled (and routed) by the wishlist job.
    const mine = new Set(await activeUniverse(ctx));
    const candidates = tops.filter((r) => !r.isFree && !mine.has(r.appid));
    const snaps = await pricesFor(
      ctx,
      candidates.map((r) => r.appid),
    );
    const applied = await applyPrices(ctx, snaps, {
      audience: "deals",
      silent: firstRun,
      minDiscount: cfg.topDealsMinDiscount,
      ranks: new Map(tops.map((r) => [r.appid, r.rank])),
      preMeta: new Map(tops.map((r) => [r.appid, r])),
      maxEvents: MAX_EVENTS_PER_RUN,
    });
    return { events: applied.events };
  },
};

// ============================================================ free-to-keep games
export const freeGamesJob: SteamJob = {
  name: "free",
  heavy: true,
  intervalSec: (ctx) => Math.max(1800, ctx.cfg.pollIntervalMinutes * 60),
  async run(ctx) {
    const { db, cfg, client } = ctx;
    if (!featureOn(cfg, "free_to_keep")) return { events: 0, idle: true };
    const candidates = await client.discoverFreePromoAppIds();
    // Promotions we announced that may have ended (so a later one notifies again).
    const open = await db
      .prepare(
        `SELECT appid FROM active_discounts
         WHERE region = ?1 AND ended_at IS NULL AND notified_pct = 100 LIMIT 20`,
      )
      .bind(cfg.region)
      .all<{ appid: number }>();
    const openIds = new Set(open.results.map((r) => r.appid));
    const ids = [...new Set([...candidates, ...openIds])].slice(0, APPDETAILS_BATCH);
    if (ids.length === 0) return { events: 0, idle: true };
    // Candidates are untrusted HTML hints: only validated 100%-off prices count.
    const snaps = (await pricesFor(ctx, ids)).filter(
      (s) => s.discountPct === 100 || openIds.has(s.appid),
    );
    const applied = await applyPrices(ctx, snaps, {
      audience: "deals",
      silent: false,
      minDiscount: 100,
      maxEvents: MAX_EVENTS_PER_RUN,
      onlyFreeToKeep: true,
    });
    return { events: applied.events };
  },
};

// ==================================================== daily digest + upcoming sales
export const digestJob: SteamJob = {
  name: "digest",
  intervalSec: () => 900,
  async run(ctx) {
    const { db, cfg } = ctx;
    const t = ctx.now();
    const local = localParts(new Date(t), cfg.timeZone);
    if (local.hour !== cfg.digestHour) return { events: 0, idle: true };
    const dateKey = `${String(local.year)}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`;
    const last = await db
      .prepare("SELECT value FROM steam_state WHERE key = 'digest:last'")
      .first<{ value: string }>();
    if (last?.value === dateKey) return { events: 0, idle: true };

    let events = 0;
    const stmts: D1PreparedStatement[] = [setStateStatement(db, "digest:last", dateKey, t)];
    const render = await renderContext(ctx);

    if (featureOn(cfg, "digest") && ctx.router.hasRoute("deals")) {
      const { results } = await db
        .prepare(
          `SELECT p.appid, p.currency, p.initial_minor, p.final_minor, p.discount_pct,
                  a.name, tp.rank, (w.appid IS NOT NULL) AS wl
           FROM prices p
           LEFT JOIN apps a ON a.appid = p.appid
           LEFT JOIN top_sellers tp ON tp.appid = p.appid
           LEFT JOIN (SELECT appid FROM wishlist_items WHERE active = 1
                      UNION SELECT appid FROM watched_games WHERE active = 1) w ON w.appid = p.appid
           WHERE p.region = ?1 AND p.discount_pct BETWEEN 1 AND 99
             AND (tp.rank IS NOT NULL OR w.appid IS NOT NULL)
             AND p.discount_pct >= CASE WHEN w.appid IS NOT NULL THEN ?2 ELSE ?3 END
             AND COALESCE(a.app_type, 0) = 0
           ORDER BY p.discount_pct DESC, COALESCE(tp.rank, 999) LIMIT 10`,
        )
        .bind(cfg.region, cfg.wishlistMinDiscount, cfg.topDealsMinDiscount)
        .all<{
          appid: number;
          currency: string;
          initial_minor: number;
          final_minor: number;
          discount_pct: number;
          name: string | null;
          rank: number | null;
          wl: number;
        }>();
      if (results.length > 0) {
        const rows: DigestRow[] = results.map((r) => ({
          appid: r.appid,
          name: r.name ?? `App ${String(r.appid)}`,
          price: {
            appid: r.appid,
            currency: r.currency,
            initialMinor: r.initial_minor,
            finalMinor: r.final_minor,
            discountPct: r.discount_pct,
            endsTs: null,
          },
          rank: r.rank,
          onWishlist: r.wl === 1,
        }));
        stmts.push(
          enqueueStatement(db, {
            accountKey: "deals",
            eventKey: `digest|${dateKey}`,
            feature: "steam_digest",
            message: digestMessage(rows, dateKey, render),
            now: t,
          }),
        );
        events++;
      }
    }

    // Upcoming sales are announced once, a week ahead (dates come from configuration).
    if (featureOn(cfg, "upcoming_sale") && ctx.router.hasRoute("deals")) {
      for (const s of cfg.upcomingSales) {
        if (s.startsAt > t && s.startsAt - t <= 7 * DAY) {
          stmts.push(
            enqueueStatement(db, {
              accountKey: "deals",
              eventKey: `upcoming|${s.name}|${String(s.startsAt)}`,
              feature: "steam_upcoming_sale",
              message: upcomingSaleMessage(s, render),
              now: t,
            }),
          );
          events++;
        }
      }
    }
    await db.batch(stmts);
    return { events };
  },
};

// ============================================================================ upkeep
export const maintenanceJob: SteamJob = {
  name: "maintenance",
  intervalSec: () => 86_400,
  async run(ctx) {
    const purged = await purgeSteam(ctx.db, ctx.now());
    ctx.log.info("steam.retention", { purged });
    return { events: 0, idle: true };
  },
};

export const STEAM_JOBS: readonly SteamJob[] = [
  wishlistJob,
  topSellersJob,
  freeGamesJob,
  digestJob,
  maintenanceJob,
];
