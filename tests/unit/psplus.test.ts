import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { extractMonthlyGames, splitGameList } from "../../src/integrations/news/psplus";
import { decodeEntities, parseRss } from "../../src/integrations/news/rss";

const xml = readFileSync(resolve(import.meta.dirname, "../fixtures/psplus-feed.xml"), "utf8");

describe("rss parser", () => {
  it("parses items, CDATA and entities", () => {
    const items = parseRss(xml);
    expect(items).toHaveLength(3);
    expect(items[0]?.title).toBe(
      "PlayStation Plus Game Catalog for December: Astro Bot, Mass Effect Legendary Edition and more",
    );
    expect(items[1]?.publishedAt).toBe("2026-10-28T15:31:43.000Z");
    expect(items[1]?.categories).toContain("PS Plus");
  });

  it("decodes numeric and named entities", () => {
    expect(decodeEntities("Tomb Raider IV &#8211; VI &amp; more")).toBe(
      "Tomb Raider IV – VI & more",
    );
  });
});

describe("PS Plus monthly games", () => {
  it("only extracts 'Monthly Games' posts, not Game Catalog posts", () => {
    const list = extractMonthlyGames(parseRss(xml));
    expect(list.map((a) => a.month)).toEqual(["November", "October"]);
    expect(list[0]?.games).toEqual([
      "Dead Island 2",
      "Tomb Raider IV – VI Remastered",
      "Monster Train 2",
    ]);
    expect(list[0]?.url).toMatch(/^https:\/\/blog\.playstation\.com\//);
  });

  it("splits lists joined with 'and'", () => {
    expect(splitGameList("Game A, Game B and Game C")).toEqual(["Game A", "Game B", "Game C"]);
  });
});
