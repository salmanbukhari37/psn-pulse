/** Trophy titles (change detection) and earned trophies (dedupe). */
import type { TitleState } from "../detectors/trophies";
import type { TrophyTitle } from "../integrations/psn/trophies";

export async function loadTrophyTitles(
  db: D1Database,
  accountKey: string,
): Promise<Map<string, TitleState>> {
  const { results } = await db
    .prepare(
      "SELECT np_communication_id, last_updated_at, earned_total FROM trophy_titles WHERE account_key = ?1",
    )
    .bind(accountKey)
    .all<{ np_communication_id: string; last_updated_at: string; earned_total: number }>();
  return new Map(
    results.map((r) => [
      r.np_communication_id,
      { lastUpdatedAt: r.last_updated_at, earnedTotal: r.earned_total },
    ]),
  );
}

export function trophyTitleStatement(
  db: D1Database,
  accountKey: string,
  t: TrophyTitle,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO trophy_titles (account_key, np_communication_id, np_service_name, title_name,
                                  last_updated_at, earned_total, synced_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
       ON CONFLICT (account_key, np_communication_id) DO UPDATE SET
         np_service_name = excluded.np_service_name, title_name = excluded.title_name,
         last_updated_at = excluded.last_updated_at, earned_total = excluded.earned_total,
         synced_at = excluded.synced_at`,
    )
    .bind(
      accountKey,
      t.npCommunicationId,
      t.npServiceName,
      t.name,
      t.lastUpdatedAt,
      t.earnedTotal,
      now,
    );
}

export async function loadRecordedTrophies(
  db: D1Database,
  accountKey: string,
  npCommunicationId: string,
): Promise<Set<number>> {
  const { results } = await db
    .prepare(
      "SELECT trophy_id FROM trophies_earned WHERE account_key = ?1 AND np_communication_id = ?2",
    )
    .bind(accountKey, npCommunicationId)
    .all<{ trophy_id: number }>();
  return new Set(results.map((r) => r.trophy_id));
}

export function earnedTrophyStatement(
  db: D1Database,
  accountKey: string,
  npCommunicationId: string,
  groupId: string,
  trophyId: number,
  earnedAt: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO trophies_earned (account_key, np_communication_id, trophy_group_id, trophy_id, earned_at, recorded_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT DO NOTHING`,
    )
    .bind(accountKey, npCommunicationId, groupId, trophyId, earnedAt, now);
}
