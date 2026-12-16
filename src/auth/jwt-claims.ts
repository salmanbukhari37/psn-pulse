/**
 * Reads non-secret claims from PSN access tokens (JWT, token_format=jwt).
 * Verified live 2026-12-16: claims include `legal_country` (e.g. "US", "IN").
 * The token is NOT verified here — this is only used as a configuration sanity
 * check (detects an NPSSO pasted into the wrong account's slot). Claims such as
 * user_device_ip and account ids are never logged.
 */
export function decodeJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = new TextDecoder().decode(
      Uint8Array.from(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")), (c) => c.charCodeAt(0)),
    );
    const parsed: unknown = JSON.parse(json);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type RegionCheck =
  | { status: "match"; legalCountry: string }
  | { status: "mismatch"; legalCountry: string; configured: string }
  | { status: "unknown" };

/** Compares the token's legal_country with the account's configured region. */
export function checkAccountRegion(accessToken: string, configuredRegion: string): RegionCheck {
  const c = decodeJwtClaims(accessToken)?.legal_country;
  if (typeof c !== "string" || !/^[A-Za-z]{2}$/.test(c)) return { status: "unknown" };
  const legalCountry = c.toUpperCase();
  return legalCountry === configuredRegion.toUpperCase()
    ? { status: "match", legalCountry }
    : { status: "mismatch", legalCountry, configured: configuredRegion.toUpperCase() };
}
