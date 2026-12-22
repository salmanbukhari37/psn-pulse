/**
 * Public news sources, no PSN session needed:
 *  - PS Plus monthly games from the official PlayStation.Blog feed (VERIFIED
 *    reachable 2026-12-16), announced when published in the last 7 days.
 *  - Game updates from feeds the owner adds per account (EXPERIMENTAL; Sony
 *    has no patch-notes API, so these are developer/Steam/blog RSS feeds).
 * Dedupe is by event key per account (notification history keeps 90 days).
 */
import { enqueueStatement } from "../../db/outbox";
import { gameUpdateRecordStatement, loadUpdateSources, psPlusRecordStatement } from "../../db/news";
import { fetchPsPlusMonthly } from "../../integrations/news/psplus";
import { fetchRssFeed } from "../../integrations/news/rss";
import { matchGameNews } from "../../detectors/game-news";
import { loadPlayedGameNames } from "../../db/trophies";
import { gameUpdateKey, psPlusKey } from "../../notifications/event-key";
import { formatters } from "../../notifications/format";
import type { JobDefinition, JobOutcome } from "./context";

const DAY = 86_400_000;
export const PSPLUS_WINDOW_MS = 7 * DAY;
export const UPDATE_WINDOW_MS = 30 * DAY;
const NEWS_INTERVAL_SEC = 6 * 3600;
const SOURCES_PER_RUN = 5;
const ITEMS_PER_SOURCE = 3;

export const psPlusJob: JobDefinition = {
  name: "psplus",
  intervalSec: NEWS_INTERVAL_SEC,
  async run(ctx): Promise<JobOutcome> {
    const nextRunAt = ctx.now() + NEWS_INTERVAL_SEC * 1000;
    if (!(await ctx.prefs()).isEnabled("psplus_monthly")) {
      return { nextRunAt, events: 0, requests: 0, idle: true };
    }
    const items = await fetchPsPlusMonthly(ctx.http);
    const now = ctx.now();
    const fresh = items.filter((a) => {
      const at = a.publishedAt ? Date.parse(a.publishedAt) : NaN;
      return Number.isFinite(at) && at > now - PSPLUS_WINDOW_MS && at <= now + DAY;
    });
    if (fresh.length === 0) return { nextRunAt, events: 0, requests: 1, idle: true };
    const fc = { account: ctx.account, timeZone: ctx.cfg.TIMEZONE };
    await ctx.db.batch(
      fresh.flatMap((a) => [
        psPlusRecordStatement(ctx.db, a, now),
        enqueueStatement(ctx.db, {
          accountKey: ctx.account.key,
          eventKey: psPlusKey(a.id),
          feature: "psplus_monthly",
          message: formatters.psPlusMonthly(fc, {
            month: a.month,
            games: a.games,
            url: a.url,
            publishedAt: a.publishedAt,
          }),
          now,
        }),
      ]),
    );
    return { nextRunAt, events: fresh.length, requests: 1 };
  },
};

export const gameUpdatesJob: JobDefinition = {
  name: "game_updates",
  intervalSec: NEWS_INTERVAL_SEC,
  async run(ctx): Promise<JobOutcome> {
    const nextRunAt = ctx.now() + NEWS_INTERVAL_SEC * 1000;
    if (!(await ctx.prefs()).isEnabled("game_update")) {
      return { nextRunAt, events: 0, requests: 0, idle: true };
    }
    const sources = await loadUpdateSources(ctx.db, ctx.account.key);
    if (sources.length === 0) return { nextRunAt, events: 0, requests: 0, idle: true };

    const fc = { account: ctx.account, timeZone: ctx.cfg.TIMEZONE };
    const statements: D1PreparedStatement[] = [];
    let requests = 0;
    let events = 0;
    let failed = 0;
    for (const s of sources.slice(0, SOURCES_PER_RUN)) {
      let items;
      try {
        items = await fetchRssFeed(s.feedUrl, ctx.http);
        requests++;
      } catch (err) {
        failed++;
        ctx.log.warn("game_updates.feed_failed", { source: s.sourceId, error: err });
        continue;
      }
      const now = ctx.now();
      const cutoff = Math.max(s.addedAt, now - UPDATE_WINDOW_MS);
      const fresh = items
        .filter((i) => {
          const at = i.publishedAt ? Date.parse(i.publishedAt) : NaN;
          return Number.isFinite(at) && at > cutoff && at <= now + DAY;
        })
        .slice(0, ITEMS_PER_SOURCE);
      for (const i of fresh) {
        const item = { id: i.guid, title: i.title, url: i.link, publishedAt: i.publishedAt };
        statements.push(
          gameUpdateRecordStatement(ctx.db, s.sourceId, item, now),
          enqueueStatement(ctx.db, {
            accountKey: ctx.account.key,
            eventKey: gameUpdateKey(s.sourceId, i.guid),
            feature: "game_update",
            message: formatters.gameUpdate(fc, { game: s.label, headline: i.title, url: i.link }),
            now,
          }),
        );
        events++;
      }
    }
    if (failed > 0 && failed === Math.min(sources.length, SOURCES_PER_RUN)) {
      throw new Error(`All ${failed} game-update feeds failed`);
    }
    if (statements.length > 0) await ctx.db.batch(statements);
    return { nextRunAt, events, requests, idle: statements.length === 0 };
  },
};

/** Official PlayStation.Blog feed (all posts). Verified reachable 2026-12-16; posts carry game-name tags. */
export const PS_BLOG_FEED_URL = "https://blog.playstation.com/feed/";
const GAME_NEWS_INTERVAL_SEC = 3 * 3600;
/** The feed holds the latest ~10 posts (about two days), so a 3-hour cadence misses nothing. */
export const GAME_NEWS_WINDOW_MS = 2 * DAY;
const GAME_NEWS_PER_RUN = 3;
export const GAME_NEWS_SOURCE = "psblog";

/**
 * PlayStation.Blog posts about games this account plays (its trophy titles):
 * updates, DLC, events, sales. Nothing to configure. Matching posts from the
 * last 2 days are announced once (at most 3 per run).
 */
export const gameNewsJob: JobDefinition = {
  name: "game_news",
  intervalSec: GAME_NEWS_INTERVAL_SEC,
  async run(ctx): Promise<JobOutcome> {
    const nextRunAt = ctx.now() + GAME_NEWS_INTERVAL_SEC * 1000;
    if (!(await ctx.prefs()).isEnabled("game_update")) {
      return { nextRunAt, events: 0, requests: 0, idle: true };
    }
    const games = await loadPlayedGameNames(ctx.db, ctx.account.key);
    if (games.length === 0) return { nextRunAt, events: 0, requests: 0, idle: true };
    const items = await fetchRssFeed(PS_BLOG_FEED_URL, ctx.http);

    const now = ctx.now();
    const fresh = items.filter((i) => {
      const at = i.publishedAt ? Date.parse(i.publishedAt) : NaN;
      return Number.isFinite(at) && at > now - GAME_NEWS_WINDOW_MS && at <= now + DAY;
    });
    const matches = matchGameNews(fresh, games).slice(0, GAME_NEWS_PER_RUN);
    if (matches.length === 0) return { nextRunAt, events: 0, requests: 1, idle: true };

    const fc = { account: ctx.account, timeZone: ctx.cfg.TIMEZONE };
    await ctx.db.batch(
      matches.map((m) =>
        enqueueStatement(ctx.db, {
          accountKey: ctx.account.key,
          eventKey: gameUpdateKey(GAME_NEWS_SOURCE, m.item.guid),
          feature: "game_update",
          message: formatters.gameNews(fc, {
            game: m.game,
            headline: m.item.title,
            url: m.item.link,
          }),
          now,
        }),
      ),
    );
    return { nextRunAt, events: matches.length, requests: 1 };
  },
};
