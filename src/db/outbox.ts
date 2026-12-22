/**
 * Transactional outbox (table `notification_outbox`). Detectors enqueue a
 * rendered Slack message under a deterministic per-account event key; the
 * drain step delivers it through the account's own webhook only.
 *  - Dedupe: UNIQUE(account_key, event_key) + a check against
 *    notification_history, so an event is delivered at most once per account
 *    even after its outbox row has been purged.
 *  - Claiming sets status 'sending' with a lease; a crashed send is retried
 *    once the lease runs out.
 */
import type { SlackDeliveryResult, SlackMessage } from "../integrations/slack/webhook";
import type { AccountNotification } from "../notifications/router";
import { redact } from "../security/redact";
import type { Feature } from "../types/features";

export const MAX_ATTEMPTS = 6;
const SEND_LEASE_MS = 10 * 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;

export interface OutboxRow {
  id: number;
  account_key: string;
  event_key: string;
  feature: string;
  payload_json: string;
  attempts: number;
}

export interface NewNotification {
  accountKey: string;
  eventKey: string;
  /** A notification feature, "system" for service alerts, or a `steam_*` / `epic_*` feature. */
  feature: Feature | "system" | `steam_${string}` | `epic_${string}`;
  message: SlackMessage;
  now: number;
}

export async function enqueue(db: D1Database, n: NewNotification): Promise<boolean> {
  const res = await enqueueStatement(db, n).run();
  return res.meta.changes > 0;
}

/** The enqueue as a statement, so it can share an atomic batch with state updates. */
export function enqueueStatement(db: D1Database, n: NewNotification): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO notification_outbox (account_key, event_key, feature, payload_json, status, next_attempt_at, created_at)
       SELECT ?1, ?2, ?3, ?4, 'pending', ?5, ?5
       WHERE NOT EXISTS (SELECT 1 FROM notification_history WHERE account_key = ?1 AND event_key = ?2)
       ON CONFLICT (account_key, event_key) DO NOTHING`,
    )
    .bind(n.accountKey, n.eventKey, n.feature, JSON.stringify(n.message), n.now);
}

/** Atomically claim up to `limit` due rows (oldest first). */
export async function claimDue(db: D1Database, now: number, limit: number): Promise<OutboxRow[]> {
  const { results } = await db
    .prepare(
      `UPDATE notification_outbox SET status = 'sending', next_attempt_at = ?2
       WHERE id IN (
         SELECT id FROM notification_outbox
         WHERE status IN ('pending', 'sending') AND next_attempt_at <= ?1
         ORDER BY id LIMIT ?3)
       RETURNING id, account_key, event_key, feature, payload_json, attempts`,
    )
    .bind(now, now + SEND_LEASE_MS, limit)
    .all<OutboxRow>();
  return results.sort((a, b) => a.id - b.id);
}

export async function markSent(db: D1Database, row: OutboxRow, now: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE notification_outbox SET status = 'sent', sent_at = ?2, attempts = attempts + 1,
           payload_json = '{}', last_error = NULL WHERE id = ?1`,
      )
      .bind(row.id, now),
    db
      .prepare(
        `INSERT INTO notification_history (account_key, event_key, feature, sent_at)
         VALUES (?1, ?2, ?3, ?4) ON CONFLICT DO NOTHING`,
      )
      .bind(row.account_key, row.event_key, row.feature, now),
  ]);
}

export function retryDelayMs(attempts: number, retryAfterMs?: number): number {
  const backoff = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
  return Math.max(backoff, retryAfterMs ?? 0);
}

export async function markFailed(
  db: D1Database,
  row: OutboxRow,
  failure: { retryable: boolean; reason: string; retryAfterMs?: number | undefined },
  now: number,
): Promise<"retry" | "dead"> {
  const attempts = row.attempts + 1;
  const dead = !failure.retryable || attempts >= MAX_ATTEMPTS;
  await db
    .prepare(
      `UPDATE notification_outbox SET status = ?2, attempts = ?3, next_attempt_at = ?4, last_error = ?5
       WHERE id = ?1`,
    )
    .bind(
      row.id,
      dead ? "dead" : "pending",
      attempts,
      dead ? now : now + retryDelayMs(attempts, failure.retryAfterMs),
      redact(failure.reason).slice(0, 300),
    )
    .run();
  return dead ? "dead" : "retry";
}

export interface DrainResult {
  sent: number;
  retried: number;
  dead: number;
}

/** Deliver due notifications, each strictly to its own account's webhook. */
export async function drainOutbox(
  db: D1Database,
  router: { deliver(n: AccountNotification): Promise<SlackDeliveryResult> },
  now: () => number,
  maxSends: number,
): Promise<DrainResult> {
  const out: DrainResult = { sent: 0, retried: 0, dead: 0 };
  const rows = await claimDue(db, now(), maxSends);
  for (const row of rows) {
    let message: SlackMessage;
    try {
      message = JSON.parse(row.payload_json) as SlackMessage;
    } catch {
      await markFailed(db, row, { retryable: false, reason: "corrupt payload" }, now());
      out.dead++;
      continue;
    }
    const result = await router.deliver({
      accountKey: row.account_key,
      eventKey: row.event_key,
      message,
    });
    if (result.ok) {
      await markSent(db, row, now());
      out.sent++;
    } else if ((await markFailed(db, row, result, now())) === "dead") out.dead++;
    else out.retried++;
  }
  return out;
}
