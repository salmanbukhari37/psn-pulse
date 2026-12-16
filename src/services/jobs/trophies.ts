/**
 * The owner's own new trophies (every 15 minutes). One request lists the most
 * recently updated titles; only a title whose earned count went up costs two
 * more (its earned list, then names). The first run is a silent baseline.
 */
import { detectTrophyTitles, newTrophies } from "../../detectors/trophies";
import { enqueueStatement } from "../../db/outbox";
import {
  earnedTrophyStatement,
  loadRecordedTrophies,
  loadTrophyTitles,
  trophyTitleStatement,
} from "../../db/trophies";
import {
  fetchEarnedTrophies,
  fetchTrophyDefinitions,
  fetchTrophyTitles,
  type TrophyDefinition,
} from "../../integrations/psn/trophies";
import { trophyKey } from "../../notifications/event-key";
import { formatters } from "../../notifications/format";
import type { JobDefinition, JobOutcome } from "./context";

export const TROPHY_INTERVAL_SEC = 900;
/** Titles processed per run (2 requests each); more wait for a quick follow-up run. */
const TITLES_PER_RUN = 3;
/** Notifications per run; the rest are recorded silently (a burst after a long offline session). */
const MAX_TROPHY_MESSAGES = 10;
const RECORDED_GROUP = "all";

export function rarityText(rate: string | null): string | undefined {
  if (!rate) return undefined;
  const n = Number(rate);
  return Number.isFinite(n) ? `${n}% of players` : undefined;
}

export const trophiesJob: JobDefinition = {
  name: "trophies",
  needsPsnSession: true,
  intervalSec: TROPHY_INTERVAL_SEC,
  async run(ctx, meta): Promise<JobOutcome> {
    const { db, account, cfg } = ctx;
    let nextRunAt = ctx.now() + TROPHY_INTERVAL_SEC * 1000 - 30_000;
    const prefs = await ctx.prefs();
    if (!prefs.isEnabled("trophy")) return { nextRunAt, events: 0, requests: 0, idle: true };

    const client = ctx.psn();
    const [previous, titles] = await Promise.all([
      loadTrophyTitles(db, account.key),
      fetchTrophyTitles(client),
    ]);
    let requests = 1;
    const now = ctx.now();
    const diff = detectTrophyTitles(previous, titles, meta.firstRun);
    if (diff.quiet.length === 0 && diff.changed.length === 0) {
      return { nextRunAt, events: 0, requests, idle: true };
    }

    const statements: D1PreparedStatement[] = diff.quiet.map((t) =>
      trophyTitleStatement(db, account.key, t, now),
    );
    const fc = { account, timeZone: cfg.TIMEZONE };
    let events = 0;
    for (const { title, since } of diff.changed.slice(0, TITLES_PER_RUN)) {
      const [recorded, earned] = await Promise.all([
        loadRecordedTrophies(db, account.key, title.npCommunicationId),
        fetchEarnedTrophies(client, title.npCommunicationId, title.npServiceName),
      ]);
      requests++;
      const fresh = newTrophies(earned, recorded, since, now);
      let defs = new Map<number, TrophyDefinition>();
      if (fresh.length > 0 && events < MAX_TROPHY_MESSAGES) {
        defs = await fetchTrophyDefinitions(client, title.npCommunicationId, title.npServiceName);
        requests++;
      }
      // Title row first: trophies_earned references it.
      statements.push(trophyTitleStatement(db, account.key, title, now));
      for (const t of earned) {
        if (recorded.has(t.trophyId)) continue;
        statements.push(
          earnedTrophyStatement(
            db,
            account.key,
            title.npCommunicationId,
            RECORDED_GROUP,
            t.trophyId,
            t.earnedAt,
            now,
          ),
        );
      }
      for (const t of fresh) {
        if (events >= MAX_TROPHY_MESSAGES) break;
        const def = defs.get(t.trophyId);
        statements.push(
          enqueueStatement(db, {
            accountKey: account.key,
            eventKey: trophyKey(title.npCommunicationId, def?.groupId ?? "default", t.trophyId),
            feature: "trophy",
            message: formatters.trophy(fc, {
              game: title.name ?? "A game",
              trophy: def?.name ?? `Trophy #${t.trophyId}`,
              type: def?.type ?? t.type ?? "trophy",
              detail: def?.detail ?? null,
              rarity: rarityText(t.earnedRate),
            }),
            now,
          }),
        );
        events++;
      }
    }
    if (diff.changed.length > TITLES_PER_RUN) nextRunAt = now + 3 * 60_000;
    await db.batch(statements);
    return { nextRunAt, events, requests };
  },
};
