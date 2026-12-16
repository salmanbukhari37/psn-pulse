/** "7:30 PM PKT"-style time in the configured zone (e.g. Asia/Karachi). */
export function formatInTimeZone(date: Date, timeZone: string, withDate = false): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
    ...(withDate ? { month: "short", day: "numeric" } : {}),
  });
  // Intl renders Asia/Karachi as "GMT+5"; use the conventional abbreviation.
  return fmt.format(date).replace("GMT+5", timeZone === "Asia/Karachi" ? "PKT" : "GMT+5");
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Wall-clock parts of `date` in `timeZone`. */
export function localParts(date: Date, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** "2026-12-16": the local calendar date in `timeZone`. */
export function localDate(date: Date, timeZone: string): string {
  const p = localParts(date, timeZone);
  return `${String(p.year)}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Milliseconds from `date` until the next HH:00 local time (always > 0, at most 24h). */
export function msUntilLocalHour(date: Date, timeZone: string, hour: number): number {
  const p = localParts(date, timeZone);
  const nowSec = p.hour * 3600 + p.minute * 60 + p.second;
  let delta = hour * 3600 - nowSec;
  if (delta <= 0) delta += 86_400;
  return delta * 1000 - (date.getTime() % 1000);
}

/** Whole hours since HH:00 local time today (0-23), wrapping past midnight. */
export function hoursSinceLocalHour(date: Date, timeZone: string, hour: number): number {
  return (localParts(date, timeZone).hour - hour + 24) % 24;
}
