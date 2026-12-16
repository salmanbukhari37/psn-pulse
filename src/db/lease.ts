/**
 * Short-lived named leases in D1 (table `locks`) for cross-invocation mutual
 * exclusion: `run:scheduler` prevents overlapping cron runs, `auth:<account>`
 * serializes token renewal per account. A lease is taken atomically with one
 * upsert that only succeeds when the lock is free, expired or already ours.
 */
export async function acquireLease(
  db: D1Database,
  name: string,
  holder: string,
  ttlMs: number,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare(
      `INSERT INTO locks (name, holder, expires_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE locks.expires_at <= ?4 OR locks.holder = excluded.holder`,
    )
    .bind(name, holder, now + ttlMs, now)
    .run();
  return res.meta.changes > 0;
}

export async function releaseLease(db: D1Database, name: string, holder: string): Promise<void> {
  await db.prepare("DELETE FROM locks WHERE name = ?1 AND holder = ?2").bind(name, holder).run();
}
