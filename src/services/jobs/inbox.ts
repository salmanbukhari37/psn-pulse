/**
 * New PSN messages and friend requests (every POLL_INTERVAL_MINUTES).
 * Two read-only PSN requests per run (plus one, once, for the owner's own
 * account id). State changes and notifications are written in one D1 batch.
 *
 * - Messages: one notification per conversation per run (its newest message);
 *   the owner's own messages are ignored; bodies are never stored.
 * - The first successful run is a silent baseline.
 */
import {
  detectFriendRequests,
  detectMessages,
  type FriendRequestDiff,
  type MessageDiff,
} from "../../detectors/inbox";
import {
  friendRequestStatements,
  loadInboxState,
  saveOwnAccountIdStatement,
  threadCursorStatement,
} from "../../db/inbox";
import { enqueueStatement } from "../../db/outbox";
import {
  fetchLatestMessages,
  fetchMyAccountId,
  fetchReceivedFriendRequests,
  type LatestMessage,
} from "../../integrations/psn/messages";
import { fetchOnlineId } from "../../integrations/psn/presence";
import { friendRequestKey, messageKey } from "../../notifications/event-key";
import { formatters } from "../../notifications/format";
import type { JobDefinition, JobOutcome } from "./context";

const TICK_SLACK_MS = 30_000;
/** Profile lookups for new requesters per run (the rest are named "A player"). */
const REQUESTER_LOOKUPS = 5;

const KIND_LABEL: Record<string, string> = {
  image: "📷 Photo",
  video: "🎬 Video",
  voice: "🎤 Voice message",
  sticker: "Sticker",
};

export function messagePreview(m: LatestMessage): string | null {
  if (m.kind === "text") return m.body?.trim() || null;
  if (m.kind) return KIND_LABEL[m.kind] ?? null;
  return null;
}

export const inboxJob: JobDefinition = {
  name: "inbox",
  needsPsnSession: true,
  intervalSec: 180,
  async run(ctx, meta): Promise<JobOutcome> {
    const { db, account, cfg } = ctx;
    const nextRunAt = ctx.now() + cfg.POLL_INTERVAL_MINUTES * 60_000 - TICK_SLACK_MS;
    const prefs = await ctx.prefs();
    const wantMessages = prefs.isEnabled("message");
    const wantRequests = prefs.isEnabled("friend_request");
    if (!wantMessages && !wantRequests) return { nextRunAt, events: 0, requests: 0, idle: true };

    const client = ctx.psn();
    const now = ctx.now();
    const statements: D1PreparedStatement[] = [];
    const fc = { account, timeZone: cfg.TIMEZONE };
    let requests = 0;
    let events = 0;
    const state = await loadInboxState(db, account.key);

    if (wantMessages) {
      let ownId = state.ownAccountId;
      if (!ownId) {
        ownId = await fetchMyAccountId(client);
        requests++;
        statements.push(saveOwnAccountIdStatement(db, account.key, ownId, now));
      }
      const latest = await fetchLatestMessages(client);
      requests++;
      const msgDiff: MessageDiff = detectMessages(state.cursors, latest, ownId, {
        baseline: meta.firstRun,
        now,
      });
      const showPreview = prefs.options("message").showPreview !== false;
      for (const m of msgDiff.cursors)
        statements.push(threadCursorStatement(db, account.key, m, now));
      for (const m of msgDiff.notify) {
        if (m.kind === null) ctx.log.info("inbox.unknown_message_type", { type: m.type });
        statements.push(
          enqueueStatement(db, {
            accountKey: account.key,
            eventKey: messageKey(m.groupId, m.uid),
            feature: "message",
            message: formatters.message(fc, {
              from: m.senderName ?? "A player",
              group: m.memberCount > 2 ? (m.groupName ?? "Group chat") : null,
              body: messagePreview(m),
              showPreview,
            }),
            now,
          }),
        );
        events++;
      }
    }

    if (wantRequests) {
      const current = await fetchReceivedFriendRequests(client);
      requests++;
      const reqDiff: FriendRequestDiff = detectFriendRequests(
        state.pending,
        state.resolved,
        current,
        meta.firstRun,
      );
      statements.push(
        ...friendRequestStatements(db, account.key, reqDiff.opened, reqDiff.resolved, now),
      );
      for (const [i, id] of reqDiff.notify.entries()) {
        let from = "A player";
        if (i < REQUESTER_LOOKUPS) {
          try {
            from = await fetchOnlineId(client, id);
            requests++;
          } catch (err) {
            ctx.log.warn("inbox.requester_lookup_failed", { error: err });
          }
        }
        statements.push(
          enqueueStatement(db, {
            accountKey: account.key,
            eventKey: friendRequestKey(id),
            feature: "friend_request",
            message: formatters.friendRequest(fc, { from }),
            now,
          }),
        );
        events++;
      }
    }

    if (statements.length === 0) return { nextRunAt, events: 0, requests, idle: true };
    await db.batch(statements);
    return { nextRunAt, events, requests };
  },
};
