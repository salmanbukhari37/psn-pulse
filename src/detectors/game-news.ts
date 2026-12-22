/**
 * Matches PlayStation.Blog posts to the games an account actually plays (its
 * trophy titles). Pure: no I/O.
 *
 * A post matches a game when one of its tags is that game's name, or when its
 * title contains the full name as whole words. Names are normalized first, so
 * "ASTRO BOT™", "Astro Bot" and "Astro Bot (PS5)" are the same game.
 */
import type { RssItem } from "../integrations/news/rss";

/** Very short names ("Inside", "Rust") match only by tag, never inside a title. */
const MIN_TITLE_MATCH_CHARS = 7;

const PLATFORM_SUFFIX =
  /\s+(?:ps4|ps5|ps vr2?|psvr2?|pc)(?:\s+(?:and|&)\s+(?:ps4|ps5|pc))*(?:\s+(?:edition|version))?$/;

export function normalizeGameName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[™®©]/g, "")
    .replace(/\((?:ps4|ps5|ps4 & ps5|ps4 and ps5|pc)\)/g, " ")
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(PLATFORM_SUFFIX, "")
    .replace(/\s+trophies$/, "")
    .trim();
}

export interface GameNewsMatch {
  item: RssItem;
  /** The account's game name as PSN shows it. */
  game: string;
}

export function matchGameNews(
  items: readonly RssItem[],
  games: readonly string[],
): GameNewsMatch[] {
  const owned = new Map<string, string>();
  for (const g of games) {
    const n = normalizeGameName(g);
    if (n.length >= 2 && !owned.has(n)) owned.set(n, g);
  }
  if (owned.size === 0) return [];
  const out: GameNewsMatch[] = [];
  for (const item of items) {
    const tags = new Set(item.categories.map(normalizeGameName));
    const title = ` ${normalizeGameName(item.title)} `;
    let match: string | undefined;
    for (const [n, original] of owned) {
      if (tags.has(n) || (n.length >= MIN_TITLE_MATCH_CHARS && title.includes(` ${n} `))) {
        match = original;
        break;
      }
    }
    if (match) out.push({ item, game: match });
  }
  return out;
}
