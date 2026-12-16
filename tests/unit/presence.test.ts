/**
 * Presence change detection and response parsing (pure; no network).
 */
import { describe, expect, it } from "vitest";
import {
  detectPresence,
  OFFLINE_DEBOUNCE_MS,
  type PresenceRow,
} from "../../src/detectors/presence";
import { toPresence, type Presence } from "../../src/integrations/psn/presence";

const T0 = 1_800_000_000_000;
const ID = "1234567890123456789";

const online = (over: Partial<Presence> = {}): Presence => ({
  accountId: ID,
  status: "online",
  platform: "PS5",
  titleId: null,
  titleName: null,
  lastOnlineAt: "2026-12-16T10:00:00.000Z",
  ...over,
});
const offline = (lastOnlineAt = "2026-12-16T11:00:00.000Z"): Presence => ({
  accountId: ID,
  status: "offline",
  platform: "PS5",
  titleId: null,
  titleName: null,
  lastOnlineAt,
});
const row = (over: Partial<PresenceRow> = {}): PresenceRow => ({
  friendId: ID,
  status: "offline",
  platform: "PS5",
  titleId: null,
  titleName: null,
  lastOnlineAt: "2026-12-16T09:00:00.000Z",
  statusChangedAt: T0 - 3_600_000,
  offlineCandidateAt: null,
  ...over,
});
const run = (prev: PresenceRow | null, cur: Presence | null, now = T0) =>
  detectPresence(new Map(prev ? [[ID, prev]] : []), new Map(cur ? [[ID, cur]] : []), [ID], now);

describe("detectPresence", () => {
  it("treats the first sighting as a silent baseline", () => {
    const d = run(null, online({ titleId: "PPSA01521_00", titleName: "Horizon" }));
    expect(d.events).toEqual([]);
    expect(d.rows).toHaveLength(1);
    expect(d.rows[0]?.status).toBe("online");
  });

  it("fires 'online' when an offline friend comes online", () => {
    const d = run(row(), online());
    expect(d.events.map((e) => e.type)).toEqual(["online"]);
    expect(d.rows[0]?.statusChangedAt).toBe(T0);
  });

  it("fires 'online' and 'playing' when they come online in a game, and starts a session", () => {
    const d = run(row(), online({ titleId: "PPSA01521_00", titleName: "Horizon Forbidden West" }));
    expect(d.events.map((e) => e.type)).toEqual(["online", "playing"]);
    expect(d.activity).toEqual([expect.objectContaining({ op: "start", titleId: "PPSA01521_00" })]);
  });

  it("fires 'playing' when an online friend starts or switches a game", () => {
    const start = run(row({ status: "online" }), online({ titleId: "A", titleName: "Game A" }));
    expect(start.events.map((e) => e.type)).toEqual(["playing"]);
    const sw = run(
      row({ status: "online", titleId: "A", titleName: "Game A" }),
      online({ titleId: "B", titleName: "Game B" }),
    );
    expect(sw.events.map((e) => e.type)).toEqual(["playing"]);
    expect(sw.activity.map((a) => a.op)).toEqual(["end", "start"]);
  });

  it("writes nothing when nothing changed", () => {
    const d = run(
      row({ status: "online", titleId: "A", titleName: "Game A" }),
      online({ titleId: "A", titleName: "Game A" }),
    );
    expect(d).toEqual({ rows: [], events: [], activity: [] });
  });

  it("debounces offline: candidate first, event only when still offline later", () => {
    const first = run(row({ status: "online", titleId: "A" }), offline());
    expect(first.events).toEqual([]);
    expect(first.rows[0]).toMatchObject({ status: "online", offlineCandidateAt: T0 });

    const tooSoon = run(first.rows[0] ?? null, offline(), T0 + OFFLINE_DEBOUNCE_MS - 1);
    expect(tooSoon).toEqual({ rows: [], events: [], activity: [] });

    const confirmed = run(first.rows[0] ?? null, offline(), T0 + OFFLINE_DEBOUNCE_MS);
    expect(confirmed.events).toEqual([
      expect.objectContaining({
        type: "offline",
        at: T0,
        key: `friend_offline|${ID}|2026-12-16T11:00:00.000Z`,
      }),
    ]);
    expect(confirmed.rows[0]).toMatchObject({
      status: "offline",
      offlineCandidateAt: null,
      titleId: null,
    });
    expect(confirmed.activity).toEqual([{ op: "end", friendId: ID, at: T0 }]);
  });

  it("cancels a pending offline silently when the friend is online again (no duplicate online)", () => {
    const d = run(row({ status: "online", offlineCandidateAt: T0 - 60_000 }), online(), T0);
    expect(d.events).toEqual([]);
    expect(d.rows[0]).toMatchObject({ status: "online", offlineCandidateAt: null });
  });

  it("leaves a friend untouched when the presence answer omits them", () => {
    expect(run(row({ status: "online" }), null)).toEqual({ rows: [], events: [], activity: [] });
  });

  it("records a missed short session without notifying", () => {
    const d = run(row(), offline("2026-12-16T12:00:00.000Z"));
    expect(d.events).toEqual([]);
    expect(d.rows[0]?.lastOnlineAt).toBe("2026-12-16T12:00:00.000Z");
  });

  it("produces deterministic event keys for the same observation", () => {
    const a = run(row(), online({ titleId: "A" }));
    const b = run(row(), online({ titleId: "A" }));
    expect(a.events.map((e) => e.key)).toEqual(b.events.map((e) => e.key));
  });
});

describe("toPresence", () => {
  it("parses an online, in-game presence (psn-api documented shape)", () => {
    expect(
      toPresence({
        accountId: ID,
        availability: "availableToPlay",
        primaryPlatformInfo: { onlineStatus: "online", platform: "PS5", lastOnlineDate: "x" },
        gameTitleInfoList: [
          { npTitleId: "PPSA01521_00", titleName: "Horizon Forbidden West", launchPlatform: "PS5" },
        ],
      }),
    ).toMatchObject({
      status: "online",
      titleId: "PPSA01521_00",
      titleName: "Horizon Forbidden West",
    });
  });

  it("parses the live-verified offline shape and ignores game info when offline", () => {
    expect(
      toPresence({
        accountId: ID,
        availability: "unavailable",
        primaryPlatformInfo: { onlineStatus: "offline", platform: "PS5", lastOnlineDate: "y" },
        gameTitleInfoList: [{ npTitleId: "Z" }],
      }),
    ).toMatchObject({ status: "offline", titleId: null, lastOnlineAt: "y" });
  });

  it("returns null for an unknown status instead of guessing", () => {
    expect(toPresence({ accountId: ID, primaryPlatformInfo: { onlineStatus: "busy" } })).toBeNull();
    expect(toPresence({ accountId: ID })).toBeNull();
  });
});
