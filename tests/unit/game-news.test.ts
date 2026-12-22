import { describe, expect, it } from "vitest";
import { matchGameNews, normalizeGameName } from "../../src/detectors/game-news";
import type { RssItem } from "../../src/integrations/news/rss";

const post = (title: string, categories: string[] = []): RssItem => ({
  title,
  link: "https://blog.playstation.com/x",
  guid: title,
  publishedAt: "2026-12-22T10:00:00.000Z",
  categories,
  html: "",
});

describe("normalizeGameName", () => {
  it("ignores case, trademarks, platform suffixes and punctuation", () => {
    expect(normalizeGameName("ASTRO BOT™")).toBe("astro bot");
    expect(normalizeGameName("Marvel's Spider-Man 2")).toBe("marvels spider man 2");
    expect(normalizeGameName("Ghost of Tsushima (PS5)")).toBe("ghost of tsushima");
    expect(normalizeGameName("Horizon Forbidden West PS4 & PS5")).toBe("horizon forbidden west");
    expect(normalizeGameName("Pokémon Trophies")).toBe("pokemon");
  });
});

describe("matchGameNews", () => {
  const games = ["ASTRO BOT™", "Until Dawn 2", "Inside", "Hades II"];

  it("matches by tag and by full name in the title", () => {
    const items = [
      post("The music of Until Dawn 2: composer revealed", ["PS5", "Firesprite"]),
      post("Astro Bot joins the Game Catalog today", ["PS5", "PlayStation Plus"]),
      post("7 indie games", ["PS5", "Hades II", "Cairn"]),
    ];
    expect(matchGameNews(items, games).map((m) => m.game)).toEqual([
      "Until Dawn 2",
      "ASTRO BOT™",
      "Hades II",
    ]);
  });

  it("does not match short names inside titles, unrelated posts, or partial words", () => {
    const items = [
      post("Inside the making of a new studio"),
      post("Seasons greetings from PlayStation Blog", ["PS4", "PS5"]),
      post("Astro Botanist announced"),
    ];
    expect(matchGameNews(items, games)).toEqual([]);
    expect(matchGameNews([post("x", ["Inside"])], games).map((m) => m.game)).toEqual(["Inside"]);
  });

  it("returns nothing when the account has no games", () => {
    expect(matchGameNews([post("Astro Bot news", ["Astro Bot"])], [])).toEqual([]);
  });
});
