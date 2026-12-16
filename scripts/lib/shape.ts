/**
 * Describes the *structure* of a JSON value without revealing personal data:
 * strings become "string", numbers "number", arrays show length + first-element
 * shape. Only an allowlist of enum-like, non-personal fields keep their values.
 */
const SAFE_VALUE_KEYS = new Set([
  "onlineStatus",
  "availability",
  "platform",
  "format",
  "launchPlatform",
  "messageType",
  "alternativeMessageType",
  "groupType",
  "trophyType",
  "npServiceName",
  "trophyTitlePlatform",
  "hasTrophyGroups",
  "isMute",
  "existsNewArrival",
  "category",
  "type",
  "status",
  "totalItemCount",
  "nextOffset",
  "previousOffset",
  "code",
]);

export type Shape = string | number | boolean | null | Shape[] | { [k: string]: Shape };

export function shapeOf(value: unknown, key = "", depth = 0): Shape {
  if (depth > 8) return "…";
  if (value === null) return null;
  if (Array.isArray(value)) {
    if (value.length === 0) return "array(0)";
    return [`array(${value.length})`, shapeOf(value[0], key, depth + 1)];
  }
  if (typeof value === "object") {
    const out: Record<string, Shape> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = shapeOf(v, k, depth + 1);
    }
    return out;
  }
  if (SAFE_VALUE_KEYS.has(key) && (typeof value !== "string" || value.length <= 40)) {
    return value as string | number | boolean;
  }
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}T/.test(value)) return "string(datetime)";
    if (/^https?:\/\//.test(value)) return "string(url)";
    if (/^\d+$/.test(value)) return "string(digits)";
    return "string";
  }
  return typeof value;
}
