import { describe, expect, it } from "vitest";
import {
  detectFriendRequests,
  detectMessages,
  NEW_THREAD_WINDOW_MS,
} from "../../src/detectors/inbox";
import { detectTrophyTitles, newTrophies } from "../../src/detectors/trophies";
import type { LatestMessage } from "../../src/integrations/psn/messages";
import type { TrophyTitle } from "../../src/integrations/psn/trophies";
import { parseConceptPrice } from "../../src/integrations/store/concept-price";
import { displayToMinor } from "../../src/integrations/store/pricing";
import { safeLinkUrl } from "../../src/notifications/format";
import { messagePreview } from "../../src/services/jobs/inbox";
import { rarityText } from "../../src/services/jobs/trophies";

const NOW = Date.UTC(2026, 11, 16, 12);
const ME = "900";
const msg = (o: Partial<LatestMessage> = {}): LatestMessage => ({
  groupId: "g",
  groupName: null,
  memberCount: 2,
  uid: "u1",
  type: 1,
  kind: "text",
  body: "hi",
  createdAt: NOW - 1000,
  senderId: "100",
  senderName: "Pal",
  ...o,
});

describe("detectMessages", () => {
  it("records everything silently on the baseline run", () => {
    const d = detectMessages(new Map(), [msg()], ME, { baseline: true, now: NOW });
    expect(d.cursors).toHaveLength(1);
    expect(d.notify).toHaveLength(0);
  });

  it("announces a newer message in a known conversation", () => {
    const prev = new Map([["g", { lastUid: "u0", lastCreatedAt: NOW - 60_000 }]]);
    expect(detectMessages(prev, [msg()], ME, { baseline: false, now: NOW }).notify).toHaveLength(1);
  });

  it("ignores unchanged conversations and the owner's own messages", () => {
    const prev = new Map([["g", { lastUid: "u1", lastCreatedAt: NOW - 1000 }]]);
    expect(detectMessages(prev, [msg()], ME, { baseline: false, now: NOW }).cursors).toHaveLength(
      0,
    );
    const own = detectMessages(new Map(), [msg({ senderId: ME })], ME, {
      baseline: false,
      now: NOW,
    });
    expect(own.cursors).toHaveLength(1);
    expect(own.notify).toHaveLength(0);
  });

  it("announces a new conversation only if its message is recent", () => {
    const old = msg({ createdAt: NOW - NEW_THREAD_WINDOW_MS - 1 });
    expect(detectMessages(new Map(), [old], ME, { baseline: false, now: NOW }).notify).toHaveLength(
      0,
    );
    expect(
      detectMessages(new Map(), [msg()], ME, { baseline: false, now: NOW }).notify,
    ).toHaveLength(1);
  });

  it("does not announce a message older than the stored cursor (reordering)", () => {
    const prev = new Map([["g", { lastUid: "u9", lastCreatedAt: NOW }]]);
    expect(detectMessages(prev, [msg()], ME, { baseline: false, now: NOW }).notify).toHaveLength(0);
  });

  it("previews text, labels media, and hides unknown types", () => {
    expect(messagePreview(msg({ body: "  yo  " }))).toBe("yo");
    expect(messagePreview(msg({ kind: "image", body: "" }))).toBe("📷 Photo");
    expect(messagePreview(msg({ kind: null, type: 2006, body: "raw" }))).toBeNull();
  });
});

describe("detectFriendRequests", () => {
  it("opens new requests, resolves vanished ones, and is silent on baseline", () => {
    const d = detectFriendRequests(new Set(["a"]), new Set(), ["b"], false);
    expect(d).toEqual({ opened: ["b"], resolved: ["a"], notify: ["b"] });
    expect(detectFriendRequests(new Set(), new Set(), ["b"], true).notify).toEqual([]);
  });

  it("does not re-announce a requester that was already resolved before", () => {
    expect(detectFriendRequests(new Set(), new Set(["b"]), ["b"], false)).toEqual({
      opened: ["b"],
      resolved: [],
      notify: [],
    });
  });
});

describe("trophies", () => {
  const title = (o: Partial<TrophyTitle> = {}): TrophyTitle => ({
    npCommunicationId: "NPWR1",
    npServiceName: "trophy2",
    name: "Game",
    platform: "PS5",
    lastUpdatedAt: "2026-12-16T10:00:00Z",
    earnedTotal: 5,
    ...o,
  });

  it("only fetches a title whose earned count went up", () => {
    const prev = new Map([["NPWR1", { lastUpdatedAt: "2026-12-15T10:00:00Z", earnedTotal: 4 }]]);
    const d = detectTrophyTitles(prev, [title()], false);
    expect(d.changed).toEqual([{ title: title(), since: "2026-12-15T10:00:00Z" }]);
    const same = detectTrophyTitles(prev, [title({ earnedTotal: 4 })], false);
    expect(same.changed).toHaveLength(0);
    expect(same.quiet).toHaveLength(1);
    expect(detectTrophyTitles(new Map(), [title()], true).changed).toHaveLength(0);
  });

  it("announces trophies after the cutoff, then anything unrecorded (offline sync)", () => {
    const earned = [
      { trophyId: 1, earnedAt: "2026-12-14T00:00:00Z", type: "bronze", earnedRate: "50" },
      { trophyId: 2, earnedAt: "2026-12-16T09:00:00Z", type: "gold", earnedRate: "3.1" },
    ];
    expect(
      newTrophies(earned, new Set(), "2026-12-15T00:00:00Z", NOW).map((t) => t.trophyId),
    ).toEqual([2]);
    expect(
      newTrophies(earned, new Set([2]), "2026-12-15T00:00:00Z", NOW).map((t) => t.trophyId),
    ).toEqual([1]);
    expect(rarityText("3.1")).toBe("3.1% of players");
    expect(rarityText(null)).toBeUndefined();
  });
});

describe("store concept price", () => {
  it("parses the live response shape (verified 2026-12-16)", () => {
    const p = parseConceptPrice({
      data: {
        conceptRetrieve: {
          id: "10015533",
          defaultProduct: {
            id: "EP0102-PPSA31246_00-REREQUIEM0000000",
            price: {
              basePrice: "Rs 4,399",
              basePriceValue: 4399,
              discountedPrice: "Rs 2,199",
              discountedValue: 2199,
              discountText: "-50%",
              endTime: "1799452740000",
            },
          },
        },
      },
    });
    expect(p).toMatchObject({ onSale: true, salePrice: "Rs 2,199", endsAt: 1799452740000 });
    expect(parseConceptPrice({ data: { conceptRetrieve: null } })).toBeNull();
  });

  it("converts display prices to minor units per currency", () => {
    expect(displayToMinor("$39.89", "USD")).toBe(3989);
    expect(displayToMinor("Rs 2,199", "INR")).toBe(219900);
    expect(displayToMinor("Free", "USD")).toBeNull();
  });
});

describe("safeLinkUrl", () => {
  it("allows only plain https links", () => {
    expect(safeLinkUrl("https://blog.playstation.com/x")).toBe("https://blog.playstation.com/x");
    expect(safeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(safeLinkUrl("https://a.com/|evil>")).toBeNull();
    expect(safeLinkUrl("http://a.com")).toBeNull();
  });
});
