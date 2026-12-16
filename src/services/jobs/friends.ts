/**
 * Friends list sync per account (every 6 h): new friends are added (their
 * first presence reading becomes a silent baseline), unfriended ones are
 * deactivated. Display names (onlineId) are fetched for friends without one
 * and refreshed weekly, at most PROFILE_BUDGET per run.
 */
import { friendsSyncStatements, loadFriends, saveOnlineId } from "../../db/presence";
import { fetchFriendIds, fetchOnlineId } from "../../integrations/psn/presence";
import type { JobDefinition, JobOutcome } from "./context";

export const FRIENDS_INTERVAL_MS = 6 * 3_600_000;
export const PROFILE_REFRESH_MS = 7 * 86_400_000;
export const PROFILE_BUDGET = 10;

export const friendsJob: JobDefinition = {
  name: "friends",
  needsPsnSession: true,
  intervalSec: FRIENDS_INTERVAL_MS / 1000,
  async run(ctx): Promise<JobOutcome> {
    const { db, account } = ctx;
    const client = ctx.psn();
    const ids = await fetchFriendIds(client);
    let requests = 1;
    const existing = await loadFriends(db, account.key);
    const stmts = friendsSyncStatements(db, account.key, existing, ids, ctx.now());
    if (stmts.length > 0) await db.batch(stmts);

    const known = new Map(existing.map((f) => [f.friendId, f]));
    const stale = ids.filter((id) => {
      const f = known.get(id);
      return (
        !f?.onlineId ||
        f.profileSyncedAt === null ||
        ctx.now() - f.profileSyncedAt > PROFILE_REFRESH_MS
      );
    });
    for (const id of stale.slice(0, PROFILE_BUDGET)) {
      try {
        await saveOnlineId(db, account.key, id, await fetchOnlineId(client, id), ctx.now());
      } catch (err) {
        ctx.log.warn("friends.profile_failed", { error: err });
      }
      requests++;
    }
    const more = stale.length > PROFILE_BUDGET;
    return {
      nextRunAt: ctx.now() + (more ? 3 * 60_000 : FRIENDS_INTERVAL_MS),
      events: 0,
      requests,
    };
  },
};
