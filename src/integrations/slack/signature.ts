/**
 * Slack request signing (v0): HMAC-SHA256 of `v0:<timestamp>:<raw body>`.
 * https://docs.slack.dev/authentication/verifying-requests-from-slack
 */
const MAX_AGE_SEC = 5 * 60;

export async function verifySlackSignature(
  secret: string,
  headers: Headers,
  rawBody: string,
  nowMs: number,
): Promise<boolean> {
  const ts = headers.get("x-slack-request-timestamp") ?? "";
  const hex = /^v0=([0-9a-f]{64})$/.exec(headers.get("x-slack-signature") ?? "")?.[1];
  // The age limit stops a captured request from being replayed later.
  if (!hex || !/^\d{1,12}$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > MAX_AGE_SEC) {
    return false;
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
  // subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", key, signature, enc.encode(`v0:${ts}:${rawBody}`));
}
