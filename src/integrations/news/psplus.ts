/**
 * PlayStation Plus monthly games, sourced from the official PlayStation.Blog
 * "PlayStation Plus" category RSS feed. Verified reachable without auth
 * (HTTP 200, application/rss+xml) on 2026-12-16.
 */
import { fetchWithRetry, defaultHttpDeps, type HttpDeps, HttpError } from "../../utils/http";
import { parseRss, type RssItem } from "./rss";

export const PS_PLUS_FEED_URL = "https://blog.playstation.com/category/ps-plus/feed/";

export interface PsPlusMonthlyAnnouncement {
  /** Stable id: the post GUID. */
  id: string;
  month: string;
  games: string[];
  title: string;
  url: string;
  publishedAt: string | null;
}

// "PlayStation Plus Monthly Games for November: Dead Island 2, Tomb Raider IV – VI Remastered, Monster Train 2"
const MONTHLY_TITLE = /^PlayStation\s+Plus\s+Monthly\s+Games\s+for\s+([A-Za-z]+)\s*:\s*(.+)$/i;

/** Split the title's game list on commas and a final "and"; keeps "IV – VI" intact. */
export function splitGameList(list: string): string[] {
  return list
    .split(/,\s*|\s+and\s+(?=[^,]+$)/i)
    .map((s) => s.trim().replace(/\s*(?:and more|& more)\.?$/i, ""))
    .filter((s) => s.length > 0);
}

export function extractMonthlyGames(items: readonly RssItem[]): PsPlusMonthlyAnnouncement[] {
  const out: PsPlusMonthlyAnnouncement[] = [];
  for (const item of items) {
    const m = MONTHLY_TITLE.exec(item.title);
    if (!m?.[1] || !m[2]) continue;
    out.push({
      id: item.guid,
      month: m[1],
      games: splitGameList(m[2]),
      title: item.title,
      url: item.link,
      publishedAt: item.publishedAt,
    });
  }
  return out;
}

export async function fetchPsPlusMonthly(
  deps: HttpDeps = defaultHttpDeps(),
): Promise<PsPlusMonthlyAnnouncement[]> {
  const res = await fetchWithRetry(
    PS_PLUS_FEED_URL,
    {
      headers: {
        Accept: "application/rss+xml, application/xml;q=0.9",
        "User-Agent": "psn-pulse/0.1 (+rss reader)",
      },
    },
    { maxAttempts: 2, timeoutMs: 15_000 },
    deps,
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(res.status, "blog.playstation.com/category/ps-plus/feed/");
  }
  return extractMonthlyGames(parseRss(await res.text()));
}
