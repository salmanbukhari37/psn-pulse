/**
 * Friends and presence persistence, per account. Presence rows are written
 * only when they change, and always in the same atomic batch as the
 * notifications they produce, so a crash can neither lose nor repeat an event.
 */
import type { ActivityOp, PresenceRow } from "../detectors/presence";

export interface FriendRow {
  friendId: string;
  onlineId: string | null;
  profileSyncedAt: number | null;
  isActive: boolean;
}

export async function loadFriends(db: D1Database, accountKey: string): Promise<FriendRow[]> {
  const { results } = await db
    .prepare(
      `SELECT friend_account_id, online_id, profile_synced_at, is_active
       FROM friends WHERE account_key = ?1`,
    )
    .bind(accountKey)
    .all<{
      friend_account_id: string;
      online_id: string | null;
      profile_synced_at: number | null;
      is_active: number;
    }>();
  return results.map((r) => ({
    friendId: r.friend_account_id,
    onlineId: r.online_id,
    profileSyncedAt: r.profile_synced_at,
    isActive: r.is_active === 1,
  }));
}

export function friendsSyncStatements(
  db: D1Database,
  accountKey: string,
  existing: readonly FriendRow[],
  currentIds: readonly string[],
  now: number,
): D1PreparedStatement[] {
  const current = new Set(currentIds);
  const known = new Map(existing.map((f) => [f.friendId, f]));
  const stmts: D1PreparedStatement[] = [];
  for (const id of current) {
    const f = known.get(id);
    if (!f) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO friends (account_key, friend_account_id, is_active, first_seen_at, updated_at)
             VALUES (?1, ?2, 1, ?3, ?3) ON CONFLICT DO NOTHING`,
          )
          .bind(accountKey, id, now),
      );
    } else if (!f.isActive) {
      stmts.push(
        db
          .prepare(
            "UPDATE friends SET is_active = 1, updated_at = ?3 WHERE account_key = ?1 AND friend_account_id = ?2",
          )
          .bind(accountKey, id, now),
      );
    }
  }
  for (const f of existing) {
    if (f.isActive && !current.has(f.friendId)) {
      stmts.push(
        db
          .prepare(
            "UPDATE friends SET is_active = 0, updated_at = ?3 WHERE account_key = ?1 AND friend_account_id = ?2",
          )
          .bind(accountKey, f.friendId, now),
        // Forget presence so a re-added friend starts from a fresh baseline.
        db
          .prepare("DELETE FROM presence_state WHERE account_key = ?1 AND friend_account_id = ?2")
          .bind(accountKey, f.friendId),
      );
    }
  }
  return stmts;
}

export async function saveOnlineId(
  db: D1Database,
  accountKey: string,
  friendId: string,
  onlineId: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE friends SET online_id = ?3, profile_synced_at = ?4, updated_at = ?4
       WHERE account_key = ?1 AND friend_account_id = ?2`,
    )
    .bind(accountKey, friendId, onlineId, now)
    .run();
}

export interface ActiveFriend {
  friendId: string;
  onlineId: string | null;
  presence: PresenceRow | null;
}

export async function loadActiveFriendsWithPresence(
  db: D1Database,
  accountKey: string,
): Promise<ActiveFriend[]> {
  const { results } = await db
    .prepare(
      `SELECT f.friend_account_id AS id, f.online_id, p.online_status, p.platform, p.title_id,
              p.title_name, p.last_online_at, p.status_changed_at, p.offline_candidate_at
       FROM friends f
       LEFT JOIN presence_state p
         ON p.account_key = f.account_key AND p.friend_account_id = f.friend_account_id
       WHERE f.account_key = ?1 AND f.is_active = 1`,
    )
    .bind(accountKey)
    .all<{
      id: string;
      online_id: string | null;
      online_status: "online" | "offline" | "unknown" | null;
      platform: string | null;
      title_id: string | null;
      title_name: string | null;
      last_online_at: string | null;
      status_changed_at: number | null;
      offline_candidate_at: number | null;
    }>();
  return results.map((r) => ({
    friendId: r.id,
    onlineId: r.online_id,
    presence: r.online_status
      ? {
          friendId: r.id,
          status: r.online_status,
          platform: r.platform,
          titleId: r.title_id,
          titleName: r.title_name,
          lastOnlineAt: r.last_online_at,
          statusChangedAt: r.status_changed_at ?? 0,
          offlineCandidateAt: r.offline_candidate_at,
        }
      : null,
  }));
}

export function presenceStatements(
  db: D1Database,
  accountKey: string,
  rows: readonly PresenceRow[],
  activity: readonly ActivityOp[],
  now: number,
): D1PreparedStatement[] {
  const upsert = db.prepare(
    `INSERT INTO presence_state (account_key, friend_account_id, online_status, platform, title_id,
       title_name, last_online_at, status_changed_at, observed_at, offline_candidate_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
     ON CONFLICT (account_key, friend_account_id) DO UPDATE SET
       online_status = excluded.online_status, platform = excluded.platform,
       title_id = excluded.title_id, title_name = excluded.title_name,
       last_online_at = excluded.last_online_at, status_changed_at = excluded.status_changed_at,
       observed_at = excluded.observed_at, offline_candidate_at = excluded.offline_candidate_at`,
  );
  const stmts = rows.map((r) =>
    upsert.bind(
      accountKey,
      r.friendId,
      r.status,
      r.platform,
      r.titleId,
      r.titleName,
      r.lastOnlineAt,
      r.statusChangedAt,
      now,
      r.offlineCandidateAt,
    ),
  );
  for (const a of activity) {
    if (a.op === "end") {
      stmts.push(
        db
          .prepare(
            `UPDATE game_activity SET ended_at = ?3
             WHERE account_key = ?1 AND friend_account_id = ?2 AND ended_at IS NULL`,
          )
          .bind(accountKey, a.friendId, a.at),
      );
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO game_activity (account_key, friend_account_id, title_id, title_name, platform, started_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          )
          .bind(accountKey, a.friendId, a.titleId, a.titleName, a.platform, a.at),
      );
    }
  }
  return stmts;
}
