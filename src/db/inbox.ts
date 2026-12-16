/** Message cursors and friend-request state. Message bodies are never stored. */
import type { LatestMessage } from "../integrations/psn/messages";
import type { ThreadCursor } from "../detectors/inbox";

export function saveOwnAccountIdStatement(
  db: D1Database,
  accountKey: string,
  accountId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare("UPDATE accounts SET psn_account_id = ?2, updated_at = ?3 WHERE account_key = ?1")
    .bind(accountKey, accountId, now);
}

export function threadCursorStatement(
  db: D1Database,
  accountKey: string,
  m: LatestMessage,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO message_threads (account_key, group_id, last_message_uid, last_message_created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (account_key, group_id) DO UPDATE SET
         last_message_uid = excluded.last_message_uid,
         last_message_created_at = excluded.last_message_created_at,
         updated_at = excluded.updated_at`,
    )
    .bind(accountKey, m.groupId, m.uid, m.createdAt, now);
}

export function friendRequestStatements(
  db: D1Database,
  accountKey: string,
  opened: readonly string[],
  resolved: readonly string[],
  now: number,
): D1PreparedStatement[] {
  const open = db.prepare(
    `INSERT INTO friend_requests (account_key, requester_account_id, first_seen_at, resolved_at)
     VALUES (?1, ?2, ?3, NULL)
     ON CONFLICT (account_key, requester_account_id) DO UPDATE SET resolved_at = NULL`,
  );
  const close = db.prepare(
    "UPDATE friend_requests SET resolved_at = ?3 WHERE account_key = ?1 AND requester_account_id = ?2",
  );
  return [
    ...opened.map((id) => open.bind(accountKey, id, now)),
    ...resolved.map((id) => close.bind(accountKey, id, now)),
  ];
}

export interface InboxState {
  ownAccountId: string | null;
  cursors: Map<string, ThreadCursor>;
  pending: Set<string>;
  resolved: Set<string>;
}

/** Everything the inbox job reads, in one D1 round trip. */
export async function loadInboxState(db: D1Database, accountKey: string): Promise<InboxState> {
  const [acct, threads, requests] = await db.batch([
    db.prepare("SELECT psn_account_id FROM accounts WHERE account_key = ?1").bind(accountKey),
    db
      .prepare(
        "SELECT group_id, last_message_uid, last_message_created_at FROM message_threads WHERE account_key = ?1",
      )
      .bind(accountKey),
    db
      .prepare(
        "SELECT requester_account_id, resolved_at FROM friend_requests WHERE account_key = ?1",
      )
      .bind(accountKey),
  ]);
  const own = ((acct?.results ?? []) as { psn_account_id: string | null }[])[0]?.psn_account_id;
  const cursors = new Map<string, ThreadCursor>();
  for (const r of (threads?.results ?? []) as {
    group_id: string;
    last_message_uid: string | null;
    last_message_created_at: number | null;
  }[]) {
    cursors.set(r.group_id, {
      lastUid: r.last_message_uid,
      lastCreatedAt: r.last_message_created_at,
    });
  }
  const pending = new Set<string>();
  const resolved = new Set<string>();
  for (const r of (requests?.results ?? []) as {
    requester_account_id: string;
    resolved_at: number | null;
  }[]) {
    (r.resolved_at === null ? pending : resolved).add(r.requester_account_id);
  }
  return { ownAccountId: own ?? null, cursors, pending, resolved };
}
