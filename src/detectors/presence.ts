/**
 * Presence change detection (pure; no I/O). Rules:
 *  - A friend seen for the first time is a baseline: stored, never notified.
 *  - offline → online: "online" event at once; if already in a game, also a
 *    "playing" event (the job decides which one to send).
 *  - online → offline is debounced: the first offline reading only marks a
 *    candidate; the "offline" event fires when a later poll, at least
 *    `offlineDebounceMs` after it, still says offline. Coming back online in
 *    between cancels it silently (no false offline, no duplicate online).
 *  - A friend missing from a presence answer is left untouched.
 *  - Only rows that actually change are returned (write-on-change).
 */
import type { Presence } from "../integrations/psn/presence";
import { playingKey, presenceOfflineKey, presenceOnlineKey } from "../notifications/event-key";

export interface PresenceRow {
  friendId: string;
  status: "online" | "offline" | "unknown";
  platform: string | null;
  titleId: string | null;
  titleName: string | null;
  lastOnlineAt: string | null;
  statusChangedAt: number;
  offlineCandidateAt: number | null;
}

export type PresenceEvent =
  | { type: "online"; friendId: string; key: string; at: number; platform: string | null }
  | { type: "offline"; friendId: string; key: string; at: number }
  | {
      type: "playing";
      friendId: string;
      key: string;
      at: number;
      titleId: string;
      titleName: string | null;
      platform: string | null;
    };

export type ActivityOp =
  | {
      op: "start";
      friendId: string;
      titleId: string;
      titleName: string | null;
      platform: string | null;
      at: number;
    }
  | { op: "end"; friendId: string; at: number };

export interface PresenceDiff {
  rows: PresenceRow[];
  events: PresenceEvent[];
  activity: ActivityOp[];
}

export const OFFLINE_DEBOUNCE_MS = 150_000;

export function detectPresence(
  previous: ReadonlyMap<string, PresenceRow>,
  current: ReadonlyMap<string, Presence>,
  friendIds: Iterable<string>,
  now: number,
  offlineDebounceMs = OFFLINE_DEBOUNCE_MS,
): PresenceDiff {
  const out: PresenceDiff = { rows: [], events: [], activity: [] };
  const at = String(now);

  for (const id of friendIds) {
    const cur = current.get(id);
    if (!cur) continue;
    const prev = previous.get(id);
    const online = cur.status === "online";

    const fresh = (over: Partial<PresenceRow> = {}): PresenceRow => ({
      friendId: id,
      status: cur.status,
      platform: cur.platform,
      titleId: online ? cur.titleId : null,
      titleName: online ? cur.titleName : null,
      lastOnlineAt: cur.lastOnlineAt,
      statusChangedAt: now,
      offlineCandidateAt: null,
      ...over,
    });
    const startGame = () => {
      if (online && cur.titleId) {
        out.activity.push({
          op: "start",
          friendId: id,
          titleId: cur.titleId,
          titleName: cur.titleName,
          platform: cur.platform,
          at: now,
        });
      }
    };

    // Baseline: first sighting, or recovering from an unknown state.
    if (!prev || prev.status === "unknown") {
      out.rows.push(fresh());
      startGame();
      continue;
    }

    if (online) {
      if (prev.status === "offline") {
        out.rows.push(fresh());
        out.events.push({
          type: "online",
          friendId: id,
          key: presenceOnlineKey(id, at),
          at: now,
          platform: cur.platform,
        });
        if (cur.titleId) {
          out.events.push({
            type: "playing",
            friendId: id,
            key: playingKey(id, cur.titleId, at),
            at: now,
            titleId: cur.titleId,
            titleName: cur.titleName,
            platform: cur.platform,
          });
        }
        startGame();
        continue;
      }
      // Still online.
      const titleChanged = (cur.titleId ?? null) !== (prev.titleId ?? null);
      const changed =
        titleChanged ||
        prev.offlineCandidateAt !== null ||
        (cur.platform ?? null) !== (prev.platform ?? null);
      if (!changed) continue;
      out.rows.push(
        fresh({
          statusChangedAt: prev.statusChangedAt,
          lastOnlineAt: cur.lastOnlineAt ?? prev.lastOnlineAt,
        }),
      );
      if (titleChanged) {
        if (prev.titleId) out.activity.push({ op: "end", friendId: id, at: now });
        if (cur.titleId) {
          out.events.push({
            type: "playing",
            friendId: id,
            key: playingKey(id, cur.titleId, at),
            at: now,
            titleId: cur.titleId,
            titleName: cur.titleName,
            platform: cur.platform,
          });
          startGame();
        }
      }
      continue;
    }

    // Now offline.
    if (prev.status === "online") {
      if (prev.offlineCandidateAt === null) {
        out.rows.push({ ...prev, offlineCandidateAt: now });
        continue;
      }
      if (now - prev.offlineCandidateAt < offlineDebounceMs) continue;
      const since = prev.offlineCandidateAt;
      out.rows.push(fresh({ statusChangedAt: since, platform: prev.platform }));
      out.events.push({
        type: "offline",
        friendId: id,
        key: presenceOfflineKey(id, cur.lastOnlineAt ?? String(since)),
        at: since,
      });
      if (prev.titleId) out.activity.push({ op: "end", friendId: id, at: since });
      continue;
    }
    // Offline → offline: record only a new lastOnlineAt (a short session between polls).
    if ((cur.lastOnlineAt ?? null) !== (prev.lastOnlineAt ?? null)) {
      out.rows.push({ ...prev, lastOnlineAt: cur.lastOnlineAt });
    }
  }
  return out;
}
