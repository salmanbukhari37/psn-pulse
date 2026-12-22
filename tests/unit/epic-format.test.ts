import { describe, expect, it } from "vitest";
import { freeGameMessage, pktTime } from "../../src/epic/format";
import type { FreeGame } from "../../src/epic/api";

describe("Epic claim deadline", () => {
  // Epic promotions end at 16:00 UTC = 9:00 PM in Pakistan (UTC+5).
  const END = Date.UTC(2026, 11, 25, 16, 0);

  it("is written in Pakistan time, with weekday", () => {
    expect(pktTime(END)).toBe("Fri, Dec 25, 9:00 PM PKT");
  });

  it("puts the PKT deadline in the message and the push text, not a Slack date token", () => {
    const g = {
      title: "Some Game",
      url: "https://store.epicgames.com/en-US/p/some-game",
      endsAt: END,
      startsAt: END - 7 * 86_400_000,
    } as unknown as FreeGame;
    const msg = freeGameMessage(g, undefined);
    const body = JSON.stringify(msg);
    expect(body).toContain("Claim before Fri, Dec 25, 9:00 PM PKT");
    expect(msg.text).toContain("until Fri, Dec 25, 9:00 PM PKT");
    expect(body).not.toContain("<!date^");
  });
});
