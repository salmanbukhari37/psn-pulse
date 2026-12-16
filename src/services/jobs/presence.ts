/**
 * Presence polling per account (every POLL_INTERVAL_MINUTES): one batched
 * presence request per 50 friends, change detection, then ONE atomic D1 batch
 * with the changed rows and the notifications they produce.
 *
 * A friend who comes online already in a game produces one message: "started
 * playing" when that feature is on, otherwise "online".
 */
import { detectPresence, type PresenceEvent, type PresenceRow } from "../../detectors/presence";
import { loadActiveFriendsWithPresence, presenceStatements } from "../../db/presence";
import { enqueueStatement } from "../../db/outbox";
import { fetchPresences } from "../../integrations/psn/presence";
import type { SlackMessage } from "../../integrations/slack/webhook";
import { formatters } from "../../notifications/format";
import type { Feature } from "../../types/features";
import type { JobDefinition, JobOutcome } from "./context";

/** Run every tick: the cron fires every 3 min; the slack absorbs trigger jitter. */
const TICK_SLACK_MS = 30_000;

interface Outgoing {
  key: string;
  feature: Feature;
  message: SlackMessage;
}

export const presenceJob: JobDefinition = {
  name: "presence",
  needsPsnSession: true,
  intervalSec: 180,
  async run(ctx): Promise<JobOutcome> {
    const { db, account, cfg } = ctx;
    const nextRunAt = ctx.now() + cfg.POLL_INTERVAL_MINUTES * 60_000 - TICK_SLACK_MS;
    const friends = await loadActiveFriendsWithPresence(db, account.key);
    if (friends.length === 0) return { nextRunAt, events: 0, requests: 0, idle: true };

    const { presences, requests } = await fetchPresences(
      ctx.psn(),
      friends.map((f) => f.friendId),
    );
    const previous = new Map<string, PresenceRow>();
    for (const f of friends) if (f.presence) previous.set(f.friendId, f.presence);
    const now = ctx.now();
    const diff = detectPresence(
      previous,
      presences,
      friends.map((f) => f.friendId),
      now,
    );
    if (diff.rows.length === 0 && diff.activity.length === 0) {
      return { nextRunAt, events: 0, requests, idle: true };
    }

    const prefs = await ctx.prefs();
    const names = new Map(friends.map((f) => [f.friendId, f.onlineId]));
    const fc = { account, timeZone: cfg.TIMEZONE };
    const player = (id: string) => names.get(id) ?? "A friend";
    const out: Outgoing[] = [];
    const byFriend = new Map<string, PresenceEvent[]>();
    for (const e of diff.events) byFriend.set(e.friendId, [...(byFriend.get(e.friendId) ?? []), e]);

    for (const [id, events] of byFriend) {
      const online = events.find((e) => e.type === "online");
      const playing = events.find((e) => e.type === "playing");
      const offline = events.find((e) => e.type === "offline");
      if (playing && prefs.isEnabled("friend_playing")) {
        out.push({
          key: playing.key,
          feature: "friend_playing",
          message: formatters.friendPlaying(fc, {
            player: player(id),
            game: playing.titleName ?? playing.titleId,
            ...(playing.platform ? { platform: playing.platform } : {}),
          }),
        });
      } else if (online && prefs.isEnabled("friend_online")) {
        out.push({
          key: online.key,
          feature: "friend_online",
          message: formatters.friendOnline(fc, {
            player: player(id),
            ...(online.platform ? { platform: online.platform } : {}),
            at: new Date(online.at),
          }),
        });
      }
      if (offline && prefs.isEnabled("friend_offline")) {
        out.push({
          key: offline.key,
          feature: "friend_offline",
          message: formatters.friendOffline(fc, { player: player(id), at: new Date(offline.at) }),
        });
      }
    }

    await db.batch([
      ...presenceStatements(db, account.key, diff.rows, diff.activity, now),
      ...out.map((o) =>
        enqueueStatement(db, {
          accountKey: account.key,
          eventKey: o.key,
          feature: o.feature,
          message: o.message,
          now,
        }),
      ),
    ]);
    return { nextRunAt, events: out.length, requests };
  },
};
