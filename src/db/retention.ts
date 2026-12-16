/**
 * Daily retention cleanup. Keeps D1 small (free tier: 500 MB per database)
 * and limits how long any personal data is kept.
 */
const DAY = 86_400_000;

export const RETENTION = {
  outboxDoneDays: 7,
  historyDays: 90,
  pollRunsDays: 14,
  gameActivityDays: 30,
  resolvedFriendRequestsDays: 30,
  unfriendedDays: 30,
} as const;

export async function purgeExpired(db: D1Database, now: number): Promise<number> {
  const results = await db.batch([
    db
      .prepare(
        "DELETE FROM notification_outbox WHERE status IN ('sent', 'dead') AND created_at < ?1",
      )
      .bind(now - RETENTION.outboxDoneDays * DAY),
    db
      .prepare("DELETE FROM notification_history WHERE sent_at < ?1")
      .bind(now - RETENTION.historyDays * DAY),
    db
      .prepare("DELETE FROM poll_runs WHERE started_at < ?1")
      .bind(now - RETENTION.pollRunsDays * DAY),
    db
      .prepare("DELETE FROM game_activity WHERE started_at < ?1")
      .bind(now - RETENTION.gameActivityDays * DAY),
    db
      .prepare("DELETE FROM friend_requests WHERE resolved_at IS NOT NULL AND resolved_at < ?1")
      .bind(now - RETENTION.resolvedFriendRequestsDays * DAY),
    db.prepare("DELETE FROM locks WHERE expires_at < ?1").bind(now),
    db
      .prepare("DELETE FROM friends WHERE is_active = 0 AND updated_at < ?1")
      .bind(now - RETENTION.unfriendedDays * DAY),
  ]);
  return results.reduce((n, r) => n + r.meta.changes, 0);
}
