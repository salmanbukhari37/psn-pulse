import type { AccountConfig } from "../config/env";

/**
 * Mirror configured accounts into D1 (other tables reference them). Write-on-
 * change: the upsert's WHERE clause makes an unchanged account cost no write.
 */
export async function syncAccounts(
  db: D1Database,
  accounts: readonly AccountConfig[],
  now: number,
): Promise<void> {
  if (accounts.length === 0) return;
  const stmt = db.prepare(
    `INSERT INTO accounts (account_key, region, locale, currency, enabled, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
     ON CONFLICT (account_key) DO UPDATE SET
       region = excluded.region, locale = excluded.locale, currency = excluded.currency,
       enabled = excluded.enabled, updated_at = excluded.updated_at
     WHERE accounts.region IS NOT excluded.region OR accounts.locale IS NOT excluded.locale
        OR accounts.currency IS NOT excluded.currency OR accounts.enabled IS NOT excluded.enabled`,
  );
  await db.batch(
    accounts.map((a) => stmt.bind(a.key, a.region, a.locale, a.currency, a.enabled ? 1 : 0, now)),
  );
}
