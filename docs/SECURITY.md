# Security

## Secrets

| Secret                                         | Where it lives                                                                       | Never                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `PSN_US_NPSSO`, `PSN_IN_NPSSO`                 | Local `.env` (gitignored); production Cloudflare Worker secrets                      | committed, logged, sent to Slack, stored in D1         |
| `SLACK_US_WEBHOOK_URL`, `SLACK_IN_WEBHOOK_URL` | same                                                                                 | logged (URLs are redacted), shared between accounts    |
| `TOKEN_ENCRYPTION_KEY`                         | same; **different key in production**                                                | reused across environments                             |
| PSN access / refresh tokens                    | D1 `auth_state.sealed_tokens` (AES-256-GCM), local `.local/psn-tokens.<account>.enc` | stored in plaintext, logged, sent anywhere except Sony |

- `.gitignore` covers `.env`, `.env.*` (except `.env.example`), `.dev.vars*`, `.local/`, key files.
- `pnpm env:init` and `pnpm env:sync` print **key names only**.
- `.env.backup`, created by `env:init` before a migration, holds secrets too. It is gitignored, but delete it once you've checked `.env`.

## Token protection

- **AES-256-GCM** via Web Crypto, with a random 96-bit IV per write.
- **AAD** = `psn-pulse:psn-tokens:v2:<account_key>`: ciphertext is bound to its account, and tampering or a cross-account swap fails to decrypt.
- Only expiry timestamps are stored unencrypted, so scheduling works without decrypting.

## Redaction

`src/security/redact.ts` scrubs, in all logs and in every `SafeError` message:

- every registered secret value (NPSSO, tokens, webhook URLs, the encryption key)
- Slack webhook URLs, `Bearer`/`Basic` values, JWTs, OAuth `code=` values
- `npsso=` / `*_token=`-style pairs

Error messages contain host and path only, never query strings. Structured log fields with sensitive names (`token`, `npsso`, `webhook`, `cookie`, …) are replaced wholesale.

## Account isolation

- Config rejects two accounts sharing one webhook.
- `SlackRouter` has no fallback route.
- `UNIQUE(account_key, event_key)` and account-keyed primary keys on all account tables.
- Token AAD binding per account; a JWT `legal_country` check catches an NPSSO placed in the wrong account.
- Covered by tests: `tests/unit/routing.test.ts`, `isolation.test.ts`, `env.test.ts`, `tests/integration/schema.test.ts`.

## PSN interaction policy

- The PSN client is **read-only** by construction (GET only; no write method exists).
- No messages, invites, friend actions, or account or setting changes. Any future write would require explicit owner approval.
- Low request rate with backoff and circuit breakers (see COST_ESTIMATION.md). The NPSSO is exchanged at most about every 8 days per account, never per poll.

## Data minimisation

- Message bodies are never persisted. Previews can be disabled per account.
- Friends: accountId plus display name (`onlineId`) only; real names, avatars and "about me" are not stored.
- The JWT `user_device_ip` claim is never read into logs.
- Retention limits are listed in ARCHITECTURE.md.

## Slack content

Notifications include only event data (names, game, trophy, price). Sensitive auth details are never included: the re-auth alert says _which account_ and _what to do_, not any token or error body. User-provided text is escaped (`<`, `>`, `&`), so names can't trigger `@channel` mentions or links.

## Reporting

This is a personal project. If a secret is exposed:

1. Rotate the Slack webhook (Slack app settings → regenerate) and update the secret.
2. Sign out of PlayStation on all devices to invalidate the NPSSO, then obtain a new one.
3. Generate a new `TOKEN_ENCRYPTION_KEY`; stored tokens are then discarded and re-created.
