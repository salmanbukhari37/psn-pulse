/**
 * One Epic cron invocation: lease → read the feed → enqueue games that became
 * free → deliver. The event key is the offer plus its start time, so a promotion
 * is announced once and the same game notifies again if it is free another time.
 */
import { isDue, jobFailureStatement, jobId, jobSuccessStatement, loadJobs } from "../db/jobs";
import { acquireLease, releaseLease } from "../db/lease";
import { drainOutbox, enqueueStatement, type DrainResult } from "../db/outbox";
import {
  SlackWebhook,
  type SlackDeliveryResult,
  type SlackMessage,
} from "../integrations/slack/webhook";
import { defaultHttpDeps, type HttpDeps } from "../utils/http";
import { silentLogger, type Logger } from "../utils/logger";
import { fetchFreeGames, isMystery, type FreeGame } from "./api";
import { loadEpicConfig } from "./config";
import { freeGameMessage } from "./format";
import { lookupPrices } from "./price";

const ACCOUNT = "epic";
const JOB = "free";
const CHANNEL = "free";
const LEASE = "run:epic";
const INTERVAL_SEC = 15 * 60;
const MAX_SENDS_PER_RUN = 8;
const DAY = 86_400_000;
/** How long to wait for Epic to replace a "Mystery Game" title before announcing it as is. */
export const REVEAL_GRACE_MS = 2 * 3_600_000;

export interface EpicSchedulerDeps {
  db: D1Database;
  env: Record<string, unknown>;
  http?: HttpDeps;
  now?: () => number;
  log?: Logger;
}

export interface EpicSummary {
  ran: boolean;
  reason?: "disabled" | "overlap";
  poll?: "ok" | "failed" | "backoff";
  /** Games newly queued in this run. */
  queued: number;
  drained?: DrainResult;
}

/**
 * Slack rejects a whole message when it cannot load the image. Losing the cover is
 * better than losing the notification, so retry once without it.
 */
export async function deliverWithImageFallback(
  hook: SlackWebhook,
  message: SlackMessage,
): Promise<SlackDeliveryResult> {
  const result = await hook.send(message);
  if (result.ok || result.retryable || !message.blocks?.some((b) => b.type === "image")) {
    return result;
  }
  return hook.send({ ...message, blocks: message.blocks.filter((b) => b.type !== "image") });
}

/** Steam and FX requests stay well under the 50 subrequests of a Free invocation. */
const MAX_PRICE_LOOKUPS = 6;

async function knownKeys(db: D1Database, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const { results } = await db
    .prepare(
      `SELECT event_key FROM notification_outbox
         WHERE account_key = ?1 AND event_key IN (SELECT value FROM json_each(?2))
       UNION
       SELECT event_key FROM notification_history
         WHERE account_key = ?1 AND event_key IN (SELECT value FROM json_each(?2))`,
    )
    .bind(CHANNEL, JSON.stringify(keys))
    .all<{ event_key: string }>();
  return new Set(results.map((r) => r.event_key));
}

async function poll(
  db: D1Database,
  region: string,
  http: HttpDeps,
  now: number,
  log: Logger,
): Promise<number> {
  const { current, upcoming, skipped } = await fetchFreeGames(region, now, http);
  if (skipped > 0) log.warn("epic.elements_skipped", { skipped });
  const ready = current.filter((g) => !isMystery(g) || now - g.startsAt >= REVEAL_GRACE_MS);
  const keyOf = (g: FreeGame) => `free|${g.id}|${String(g.startsAt)}`;
  // Prices are looked up only for games not announced yet, not on every poll.
  const known = await knownKeys(db, ready.map(keyOf));
  const fresh = ready.filter((g) => !known.has(keyOf(g))).slice(0, MAX_PRICE_LOOKUPS);
  const prices = await lookupPrices(fresh, region, http, log);
  const results = await db.batch([
    ...ready.map((g) =>
      enqueueStatement(db, {
        accountKey: CHANNEL,
        eventKey: keyOf(g),
        feature: "epic_free_game",
        message: freeGameMessage(g, upcoming[0], prices.get(g.id)),
        now,
      }),
    ),
    jobSuccessStatement(db, ACCOUNT, JOB, INTERVAL_SEC, now, now), // due again on the next cron tick
  ]);
  return results.slice(0, ready.length).reduce((n, r) => n + r.meta.changes, 0);
}

export async function runEpicScheduled(deps: EpicSchedulerDeps): Promise<EpicSummary> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? silentLogger;
  const http = deps.http ?? defaultHttpDeps();
  const cfg = loadEpicConfig(deps.env);
  if (!cfg.enabled) return { ran: false, reason: "disabled", queued: 0 };
  const hook = new SlackWebhook(cfg.webhookUrl, http); // also registers the URL for redaction

  const holder = crypto.randomUUID();
  if (!(await acquireLease(db, LEASE, holder, 4 * 60_000, now()))) {
    return { ran: false, reason: "overlap", queued: 0 };
  }
  try {
    const summary: EpicSummary = { ran: true, queued: 0 };
    const prev = (await loadJobs(db)).get(jobId(ACCOUNT, JOB));
    if (!isDue(prev, now())) {
      summary.poll = "backoff";
    } else {
      try {
        summary.queued = await poll(db, cfg.region, http, now(), log);
        summary.poll = "ok";
      } catch (err) {
        const f = jobFailureStatement(
          db,
          prev,
          ACCOUNT,
          JOB,
          INTERVAL_SEC,
          err,
          now(),
          http.random,
        );
        await f.statement.run();
        log.warn("epic.poll_failed", { failures: f.failures, error: err });
        summary.poll = "failed";
      }
    }
    // Runs even when the poll failed, so queued retries still go out.
    const router = {
      deliver: (n: { message: SlackMessage }) => deliverWithImageFallback(hook, n.message),
    };
    summary.drained = await drainOutbox(db, router, now, MAX_SENDS_PER_RUN);
    await db.batch([
      db
        .prepare(
          "DELETE FROM notification_outbox WHERE status IN ('sent','dead') AND created_at < ?1",
        )
        .bind(now() - 30 * DAY),
      db.prepare("DELETE FROM notification_history WHERE sent_at < ?1").bind(now() - 400 * DAY),
    ]);
    return summary;
  } finally {
    await releaseLease(db, LEASE, holder);
  }
}
