import { describe, expect, it } from "vitest";
import { hoursSinceLocalHour, localDate, msUntilLocalHour } from "../../src/utils/time";

const TZ = "Asia/Karachi"; // UTC+5, no DST

describe("local time helpers", () => {
  it("uses the local calendar date, not UTC", () => {
    // 21:30 UTC on Dec 16 is 02:30 on Dec 17 in Karachi.
    expect(localDate(new Date(Date.UTC(2026, 11, 16, 21, 30)), TZ)).toBe("2026-12-17");
  });

  it("computes time until the next local hour", () => {
    const at1930 = new Date(Date.UTC(2026, 11, 16, 14, 30)); // 19:30 PKT
    expect(msUntilLocalHour(at1930, TZ, 20)).toBe(30 * 60_000);
    const at2000 = new Date(Date.UTC(2026, 11, 16, 15, 0)); // exactly 20:00 → tomorrow
    expect(msUntilLocalHour(at2000, TZ, 20)).toBe(24 * 3_600_000);
  });

  it("counts hours since the digest hour, wrapping midnight", () => {
    expect(hoursSinceLocalHour(new Date(Date.UTC(2026, 11, 16, 15, 59)), TZ, 20)).toBe(0);
    expect(hoursSinceLocalHour(new Date(Date.UTC(2026, 11, 16, 19, 10)), TZ, 22)).toBe(2); // 00:10
    expect(hoursSinceLocalHour(new Date(Date.UTC(2026, 11, 16, 5, 0)), TZ, 20)).toBe(14);
  });
});
