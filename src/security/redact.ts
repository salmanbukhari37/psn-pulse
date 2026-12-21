/**
 * Secret redaction. Every log line and every error message that can leave the
 * process passes through `redact()`. Two layers:
 *  1. Known secret values registered at runtime (NPSSO, tokens, webhook URL).
 *  2. Pattern-based scrubbing for anything that *looks* like a credential.
 */

const REDACTED = "[REDACTED]";
const MIN_SECRET_LENGTH = 8;

const knownSecrets = new Set<string>();

/** Register a concrete secret value so it is scrubbed wherever it appears. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= MIN_SECRET_LENGTH) knownSecrets.add(value);
}

/** Test helper. */
export function clearRegisteredSecrets(): void {
  knownSecrets.clear();
}

const PATTERNS: readonly [RegExp, string][] = [
  // Slack incoming webhook URLs.
  [/https:\/\/hooks\.slack(?:-gov)?\.com\/[^\s"'<>]+/gi, `https://hooks.slack.com/${REDACTED}`],
  // Bearer / Basic authorization values.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, `$1 ${REDACTED}`],
  // JWTs (header.payload.signature).
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, REDACTED],
  // OAuth authorization codes as returned by Sony (v3.XXXX).
  [/([?&#]code=)[^&\s"']+/gi, `$1${REDACTED}`],
  // API keys passed as a query parameter (Steam Web API `key=`, ITAD `key=`).
  [/([?&]key=)[^&\s"']+/gi, `$1${REDACTED}`],
  // npsso cookie / key=value pairs for sensitive keys.
  [
    /\b(npsso|access_token|refresh_token|id_token|accessToken|refreshToken|idToken|token|secret|password|webhook_url)(["']?\s*[:=]\s*["']?)[^"'&\s,}]+/gi,
    `$1$2${REDACTED}`,
  ],
];

export function redact(input: string): string {
  let out = input;
  for (const secret of knownSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  for (const [pattern, replacement] of PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Redact an arbitrary value for structured logging. */
export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (value instanceof Error) return { name: value.name, message: redact(value.message) };
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redactValue(v);
    }
    return out;
  }
  return value;
}

const SENSITIVE_KEY = /npsso|token|secret|password|authorization|cookie|webhook/i;

/** Error whose message is guaranteed to be redacted. Never carries a `cause` with raw secrets. */
export class SafeError extends Error {
  constructor(message: string) {
    super(redact(message));
    this.name = new.target.name;
  }
}
