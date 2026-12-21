/**
 * D1 access for Steam Pulse. Reads use json_each(?) so a list of AppIDs is ONE
 * bound parameter (D1 allows 100 bound parameters per query).
 */
import type { FxQuote } from "../integrations/fx/rates";
import type { EpisodeState } from "./detect";
import type { ItemMeta } from "./api";
import type { PriceSnapshot } from "./pricing";

export interface AppRow {
  appid: number;
  name: string | null;
  app_type: number | null;
  is_free: number;
  image_url: string | null;
  release_ts: number | null;
  seen_unreleased: number;
  release_notified_at: number | null;
  meta_synced_at: number;
}

const ids = (appids: readonly number[]) => JSON.stringify(appids);

export async function loadApps(
  db: D1Database,
  appids: readonly number[],
): Promise<Map<number, AppRow>> {
  if (appids.length === 0) return new Map();
  const { results } = await db
    .prepare("SELECT * FROM apps WHERE appid IN (SELECT value FROM json_each(?1))")
    .bind(ids(appids))
    .all<AppRow>();
  return new Map(results.map((r) => [r.appid, r]));
}

export function upsertAppStatement(db: D1Database, m: ItemMeta, now: number): D1PreparedStatement {
  const unreleased = m.releaseTs !== null && m.releaseTs * 1000 > now ? 1 : 0;
  return db
    .prepare(
      `INSERT INTO apps (appid, name, app_type, is_free, image_url, release_ts, seen_unreleased, meta_synced_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
       ON CONFLICT (appid) DO UPDATE SET name = excluded.name, app_type = excluded.app_type,
         is_free = excluded.is_free, image_url = COALESCE(excluded.image_url, apps.image_url),
         release_ts = excluded.release_ts,
         seen_unreleased = MAX(apps.seen_unreleased, excluded.seen_unreleased),
         meta_synced_at = excluded.meta_synced_at`,
    )
    .bind(m.appid, m.name, m.appType, m.isFree ? 1 : 0, m.imageUrl, m.releaseTs, unreleased, now);
}

export interface PriceRow {
  appid: number;
  currency: string;
  initial_minor: number;
  final_minor: number;
  discount_pct: number;
  discount_ends_ts: number | null;
}

export async function loadPrices(
  db: D1Database,
  region: string,
  appids: readonly number[],
): Promise<Map<number, PriceRow>> {
  if (appids.length === 0) return new Map();
  const { results } = await db
    .prepare(
      `SELECT appid, currency, initial_minor, final_minor, discount_pct, discount_ends_ts
       FROM prices WHERE region = ?1 AND appid IN (SELECT value FROM json_each(?2))`,
    )
    .bind(region, ids(appids))
    .all<PriceRow>();
  return new Map(results.map((r) => [r.appid, r]));
}

interface EpisodeRow {
  appid: number;
  seq: number;
  started_at: number;
  ends_ts: number | null;
  ended_at: number | null;
  lowest_final_minor: number;
  notified_final_minor: number | null;
  notified_pct: number | null;
}

export interface EpisodeInfo {
  /** The open (not ended) episode, if any. */
  open: EpisodeState | null;
  /** Highest sequence number used for this app/region. */
  maxSeq: number;
}

/** Latest episode per app: the open one (ended_at NULL) or the last closed one (seq source). */
export async function loadLatestEpisodes(
  db: D1Database,
  region: string,
  appids: readonly number[],
): Promise<Map<number, EpisodeInfo>> {
  const out = new Map<number, EpisodeInfo>();
  if (appids.length === 0) return out;
  const { results } = await db
    .prepare(
      `SELECT a.appid, a.seq, a.started_at, a.ends_ts, a.ended_at, a.lowest_final_minor,
              a.notified_final_minor, a.notified_pct
       FROM active_discounts a
       WHERE a.region = ?1 AND a.appid IN (SELECT value FROM json_each(?2))
         AND a.seq = (SELECT MAX(b.seq) FROM active_discounts b WHERE b.appid = a.appid AND b.region = a.region)`,
    )
    .bind(region, ids(appids))
    .all<EpisodeRow>();
  for (const r of results) {
    out.set(r.appid, {
      maxSeq: r.seq,
      open:
        r.ended_at === null
          ? {
              seq: r.seq,
              startedAt: r.started_at,
              endsTs: r.ends_ts,
              lowestFinalMinor: r.lowest_final_minor,
              notifiedFinalMinor: r.notified_final_minor,
              notifiedPct: r.notified_pct,
            }
          : null,
    });
  }
  return out;
}

export function upsertPriceStatements(
  db: D1Database,
  region: string,
  p: PriceSnapshot,
  now: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO prices (appid, region, currency, initial_minor, final_minor, discount_pct,
           discount_ends_ts, observed_at, changed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
         ON CONFLICT (appid, region) DO UPDATE SET currency = excluded.currency,
           initial_minor = excluded.initial_minor, final_minor = excluded.final_minor,
           discount_pct = excluded.discount_pct, discount_ends_ts = excluded.discount_ends_ts,
           observed_at = excluded.observed_at, changed_at = excluded.changed_at`,
      )
      .bind(
        p.appid,
        region,
        p.currency,
        p.initialMinor,
        p.finalMinor,
        p.discountPct,
        p.endsTs,
        now,
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO price_history (appid, region, observed_at, currency, initial_minor,
           final_minor, discount_pct, discount_ends_ts) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
      )
      .bind(
        p.appid,
        region,
        now,
        p.currency,
        p.initialMinor,
        p.finalMinor,
        p.discountPct,
        p.endsTs,
      ),
  ];
}

// ------------------------------------------------------------------ state kv
export async function getState(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM steam_state WHERE key = ?1")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export function setStateStatement(
  db: D1Database,
  key: string,
  value: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO steam_state (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(key, value, now);
}

// ------------------------------------------------------------------------ fx
const FX_TTL_MS = 12 * 3_600_000;
const FX_STALE_OK_MS = 7 * 86_400_000;

export interface CachedFx {
  quote: FxQuote;
  fetchedAt: number;
}

export async function readFx(
  db: D1Database,
  base: string,
  quote: string,
): Promise<CachedFx | null> {
  const raw = await getState(db, `fx:${base}:${quote}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CachedFx;
  } catch {
    return null;
  }
}

export const fxFresh = (c: CachedFx, now: number) => now - c.fetchedAt < FX_TTL_MS;
export const fxUsable = (c: CachedFx, now: number) => now - c.fetchedAt < FX_STALE_OK_MS;

// ----------------------------------------------------------------- retention
const DAY = 86_400_000;
export const STEAM_RETENTION = {
  outboxDoneDays: 7,
  historyDays: 90,
  pollRunsDays: 14,
  priceHistoryDays: 180,
  closedEpisodesDays: 180,
  inactiveWishlistDays: 30,
  itadCacheDays: 30,
} as const;

export async function purgeSteam(db: D1Database, now: number): Promise<number> {
  const R = STEAM_RETENTION;
  const results = await db.batch([
    db
      .prepare(
        "DELETE FROM notification_outbox WHERE status IN ('sent','dead') AND created_at < ?1",
      )
      .bind(now - R.outboxDoneDays * DAY),
    db
      .prepare("DELETE FROM notification_history WHERE sent_at < ?1")
      .bind(now - R.historyDays * DAY),
    db.prepare("DELETE FROM poll_runs WHERE started_at < ?1").bind(now - R.pollRunsDays * DAY),
    db.prepare("DELETE FROM locks WHERE expires_at < ?1").bind(now),
    // Keep the newest history row per app so the last known price always survives.
    db
      .prepare(
        `DELETE FROM price_history WHERE observed_at < ?1
           AND observed_at < (SELECT MAX(h.observed_at) FROM price_history h
                              WHERE h.appid = price_history.appid AND h.region = price_history.region)`,
      )
      .bind(now - R.priceHistoryDays * DAY),
    // Never the newest episode of an app (it carries the seq counter).
    db
      .prepare(
        `DELETE FROM active_discounts WHERE ended_at IS NOT NULL AND ended_at < ?1
           AND seq < (SELECT MAX(e.seq) FROM active_discounts e
                      WHERE e.appid = active_discounts.appid AND e.region = active_discounts.region)`,
      )
      .bind(now - R.closedEpisodesDays * DAY),
    db
      .prepare("DELETE FROM wishlist_items WHERE active = 0 AND last_seen_at < ?1")
      .bind(now - R.inactiveWishlistDays * DAY),
    db.prepare("DELETE FROM itad_games WHERE checked_at < ?1").bind(now - R.itadCacheDays * DAY),
    db
      .prepare("DELETE FROM historical_lows WHERE checked_at < ?1")
      .bind(now - R.itadCacheDays * DAY),
  ]);
  return results.reduce((n, r) => n + r.meta.changes, 0);
}
