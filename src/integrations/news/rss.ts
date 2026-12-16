/**
 * Minimal RSS 2.0 item extractor. Workers have no DOMParser, and the feeds we
 * read (WordPress) are well-formed, so a small tolerant parser is enough and
 * avoids a dependency.
 */
import { defaultHttpDeps, fetchWithRetry, HttpError, type HttpDeps } from "../../utils/http";

export interface RssItem {
  title: string;
  link: string;
  guid: string;
  publishedAt: string | null;
  categories: string[];
  /** Raw HTML of content:encoded or description (may be empty). */
  html: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith("#x") || e.startsWith("#X"))
      return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return NAMED_ENTITIES[e.toLowerCase()] ?? m;
  });
}

function unwrapCdata(s: string): string {
  const m = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(s);
  return m?.[1] ?? s;
}

function tag(block: string, name: string): string | null {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i");
  const m = re.exec(block);
  return m?.[1] !== undefined ? unwrapCdata(m[1]) : null;
}

function tags(block: string, name: string): string[] {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "gi");
  return [...block.matchAll(re)].map((m) => decodeEntities(unwrapCdata(m[1] ?? "")).trim());
}

export function parseRss(xml: string): RssItem[] {
  const items: RssItem[] = [];
  for (const m of xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)) {
    const block = m[1] ?? "";
    const title = decodeEntities(tag(block, "title") ?? "").trim();
    const link = decodeEntities(tag(block, "link") ?? "").trim();
    if (!title || !link) continue;
    const pub = tag(block, "pubDate");
    const parsedDate = pub ? Date.parse(pub.trim()) : NaN;
    items.push({
      title,
      link,
      guid: decodeEntities(tag(block, "guid") ?? link).trim(),
      publishedAt: Number.isNaN(parsedDate) ? null : new Date(parsedDate).toISOString(),
      categories: tags(block, "category"),
      html: tag(block, "content:encoded") ?? tag(block, "description") ?? "",
    });
  }
  return items;
}

/** Fetch and parse a public RSS feed (https only, no credentials, 2 attempts). */
export async function fetchRssFeed(
  url: string,
  deps: HttpDeps = defaultHttpDeps(),
): Promise<RssItem[]> {
  if (!url.startsWith("https://")) throw new HttpError(0, "a non-https feed url");
  const res = await fetchWithRetry(
    url,
    {
      headers: {
        Accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8",
        "User-Agent": "psn-pulse/0.1 (+rss reader)",
      },
    },
    { maxAttempts: 2, timeoutMs: 15_000 },
    deps,
  );
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(res.status, new URL(url).host);
  }
  return parseRss(await res.text());
}
