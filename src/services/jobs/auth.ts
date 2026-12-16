/**
 * Hourly auth maintenance per account:
 *  - bootstrap tokens from the NPSSO when none are stored (first deploy);
 *  - re-exchange the NPSSO ~48 h before the ~10-day refresh token expires;
 *  - when Sony rejects the NPSSO, enqueue ONE "sign-in needed" alert per NPSSO
 *    value (keyed by a non-reversible fingerprint) to that account's channel.
 */
import { ReauthRequiredError } from "../../auth/types";
import { enqueue } from "../../db/outbox";
import { fingerprint } from "../../security/crypto";
import { formatters } from "../../notifications/format";
import type { JobContext, JobDefinition, JobOutcome } from "./context";

const HOUR = 3_600_000;

async function alert(ctx: JobContext, reason: string, refreshExpiresAt?: number): Promise<number> {
  const fp = await fingerprint(ctx.account.npsso ?? "missing");
  const added = await enqueue(ctx.db, {
    accountKey: ctx.account.key,
    eventKey: `reauth|${fp}`,
    feature: "system",
    message: formatters.reauthRequired(
      { account: ctx.account, timeZone: ctx.cfg.TIMEZONE },
      {
        reason,
        ...(refreshExpiresAt !== undefined ? { refreshExpiresAt: new Date(refreshExpiresAt) } : {}),
      },
    ),
    now: ctx.now(),
  });
  if (added) ctx.log.warn("auth.reauth_alert_enqueued", { account: ctx.account.key });
  return added ? 1 : 0;
}

export const authJob: JobDefinition = {
  name: "auth",
  intervalSec: 3600,
  async run(ctx): Promise<JobOutcome> {
    const manager = ctx.tokens();
    const nextRunAt = ctx.now() + HOUR;
    try {
      const status = await manager.status();
      if (status.state === "missing" || status.state === "refresh_expired") {
        await manager.getAccessToken();
        ctx.log.info("auth.bootstrapped", { account: ctx.account.key });
        return { nextRunAt, events: 0, requests: 2 };
      }
      const result = await manager.maintain();
      if (result.action === "npsso_rejected") {
        const expires =
          result.status.refreshExpiresInSec !== undefined
            ? ctx.now() + result.status.refreshExpiresInSec * 1000
            : undefined;
        const events = await alert(
          ctx,
          "Sony rejected this account's NPSSO; the service keeps working until the current session expires",
          expires,
        );
        return { nextRunAt, events, requests: 1 };
      }
      return {
        nextRunAt,
        events: 0,
        requests: result.action === "renewed" ? 2 : 0,
        idle: result.action === "none",
      };
    } catch (err) {
      if (err instanceof ReauthRequiredError) {
        const events = await alert(ctx, err.reason);
        return { nextRunAt, events, requests: 1 };
      }
      throw err;
    }
  },
};
