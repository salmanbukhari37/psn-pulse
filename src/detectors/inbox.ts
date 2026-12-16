/**
 * Pure change detection for messages and friend requests. No I/O: the job
 * loads state, calls these, then writes the results in one D1 batch.
 */
import type { LatestMessage } from "../integrations/psn/messages";

export interface ThreadCursor {
  lastUid: string | null;
  lastCreatedAt: number | null;
}

/** A conversation we have never seen is announced only if its message is this recent. */
export const NEW_THREAD_WINDOW_MS = 60 * 60_000;

export interface MessageDiff {
  /** Conversations whose cursor moves (always written). */
  cursors: LatestMessage[];
  /** Messages to announce (never the owner's own, never on the baseline run). */
  notify: LatestMessage[];
}

export function detectMessages(
  previous: ReadonlyMap<string, ThreadCursor>,
  latest: readonly LatestMessage[],
  ownAccountId: string,
  opts: { baseline: boolean; now: number },
): MessageDiff {
  const cursors: LatestMessage[] = [];
  const notify: LatestMessage[] = [];
  for (const m of latest) {
    const cur = previous.get(m.groupId);
    if (cur && cur.lastUid === m.uid) continue;
    cursors.push(m);
    if (opts.baseline || m.senderId === ownAccountId) continue;
    const isNew = cur
      ? m.createdAt > (cur.lastCreatedAt ?? 0)
      : m.createdAt >= opts.now - NEW_THREAD_WINDOW_MS;
    if (isNew) notify.push(m);
  }
  return { cursors, notify };
}

export interface FriendRequestDiff {
  /** Requesters to record as pending (new, or pending again after being resolved). */
  opened: string[];
  /** Pending requests that disappeared (accepted, declined or withdrawn). */
  resolved: string[];
  /** Requesters to announce. */
  notify: string[];
}

export function detectFriendRequests(
  pending: ReadonlySet<string>,
  resolvedBefore: ReadonlySet<string>,
  current: readonly string[],
  baseline: boolean,
): FriendRequestDiff {
  const now = new Set(current);
  const opened = current.filter((id) => !pending.has(id));
  const resolved = [...pending].filter((id) => !now.has(id));
  const notify = baseline ? [] : opened.filter((id) => !resolvedBefore.has(id));
  return { opened, resolved, notify };
}
