/** PS Plus announcements (global record) and per-account game-update feeds. */
import type { PsPlusMonthlyAnnouncement } from "../integrations/news/psplus";

export function psPlusRecordStatement(
  db: D1Database,
  a: PsPlusMonthlyAnnouncement,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO psplus_announcements (announcement_id, month, games_json, url, published_at, first_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`,
    )
    .bind(a.id, a.month, JSON.stringify(a.games), a.url, a.publishedAt, now);
}

export interface UpdateSource {
  sourceId: string;
  label: string;
  feedUrl: string;
  addedAt: number;
}

export async function loadUpdateSources(
  db: D1Database,
  accountKey: string,
): Promise<UpdateSource[]> {
  const { results } = await db
    .prepare(
      `SELECT source_id, label, feed_url, added_at FROM game_update_sources
       WHERE account_key = ?1 AND enabled = 1 ORDER BY source_id`,
    )
    .bind(accountKey)
    .all<{ source_id: string; label: string; feed_url: string; added_at: number }>();
  return results.map((r) => ({
    sourceId: r.source_id,
    label: r.label,
    feedUrl: r.feed_url,
    addedAt: r.added_at,
  }));
}

export function gameUpdateRecordStatement(
  db: D1Database,
  sourceId: string,
  item: { id: string; title: string; url: string; publishedAt: string | null },
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO game_updates (source_id, item_id, title, url, published_at, first_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING`,
    )
    .bind(sourceId, item.id, item.title, item.url, item.publishedAt, now);
}
