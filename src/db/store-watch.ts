/** Manual wishlist (watched games) and their price history, per account/store. */

export interface WatchItem {
  productId: string;
  conceptId: string;
  name: string | null;
}

export interface LastPrice {
  baseMinor: number;
  saleMinor: number;
}

/** Active watched games not checked since `dueBefore`, least recently checked first. */
export async function loadWatchItems(
  db: D1Database,
  accountKey: string,
  limit: number,
  dueBefore: number,
): Promise<{ items: WatchItem[]; due: number }> {
  const where = `account_key = ?1 AND active = 1 AND concept_id IS NOT NULL AND checked_at <= ?2`;
  const [list, count] = await db.batch([
    db
      .prepare(
        `SELECT product_id, concept_id, name FROM wishlist_items WHERE ${where}
         ORDER BY checked_at ASC, product_id ASC LIMIT ?3`,
      )
      .bind(accountKey, dueBefore, limit),
    db
      .prepare(`SELECT COUNT(*) AS n FROM wishlist_items WHERE ${where}`)
      .bind(accountKey, dueBefore),
  ]);
  const items = (
    (list?.results ?? []) as { product_id: string; concept_id: string; name: string | null }[]
  ).map((r) => ({ productId: r.product_id, conceptId: r.concept_id, name: r.name }));
  const due = ((count?.results ?? []) as { n: number }[])[0]?.n ?? 0;
  return { items, due };
}

export async function loadLastPrices(
  db: D1Database,
  accountKey: string,
  productIds: readonly string[],
): Promise<Map<string, LastPrice>> {
  if (productIds.length === 0) return new Map();
  const marks = productIds.map((_, i) => `?${i + 2}`).join(", ");
  const { results } = await db
    .prepare(
      `SELECT p.product_id, p.base_price_minor, p.discounted_price_minor FROM price_history p
       WHERE p.account_key = ?1 AND p.product_id IN (${marks})
         AND p.observed_at = (SELECT MAX(observed_at) FROM price_history
                              WHERE account_key = p.account_key AND product_id = p.product_id)`,
    )
    .bind(accountKey, ...productIds)
    .all<{ product_id: string; base_price_minor: number; discounted_price_minor: number }>();
  return new Map(
    results.map((r) => [
      r.product_id,
      { baseMinor: r.base_price_minor, saleMinor: r.discounted_price_minor },
    ]),
  );
}

export function priceObservationStatement(
  db: D1Database,
  accountKey: string,
  productId: string,
  currency: string,
  baseMinor: number,
  saleMinor: number,
  endsAt: number | null,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO price_history (account_key, product_id, observed_at, currency, base_price_minor,
                                  discounted_price_minor, discount_ends_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT DO NOTHING`,
    )
    .bind(
      accountKey,
      productId,
      now,
      currency,
      baseMinor,
      saleMinor,
      endsAt ? new Date(endsAt).toISOString() : null,
    );
}

export function watchCheckedStatement(
  db: D1Database,
  accountKey: string,
  productId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare("UPDATE wishlist_items SET checked_at = ?3 WHERE account_key = ?1 AND product_id = ?2")
    .bind(accountKey, productId, now);
}

export async function listWatched(
  db: D1Database,
  accountKey: string,
): Promise<{ conceptId: string; name: string | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT concept_id, MAX(name) AS name FROM wishlist_items
       WHERE account_key = ?1 AND active = 1 AND concept_id IS NOT NULL
       GROUP BY concept_id ORDER BY name`,
    )
    .bind(accountKey)
    .all<{ concept_id: string; name: string | null }>();
  return results.map((r) => ({ conceptId: r.concept_id, name: r.name }));
}

/** Watch a game (again). checked_at = 0 puts it first in the next price check. */
export function addWatchStatement(
  db: D1Database,
  w: { accountKey: string; productId: string; conceptId: string; name: string; now: number },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO wishlist_items (account_key, product_id, concept_id, name, source, active, added_at, checked_at)
       VALUES (?1, ?2, ?3, ?4, 'manual', 1, ?5, 0)
       ON CONFLICT (account_key, product_id) DO UPDATE SET
         active = 1, concept_id = excluded.concept_id, name = excluded.name, checked_at = 0`,
    )
    .bind(w.accountKey, w.productId, w.conceptId, w.name, w.now);
}

export function deactivateWatchStatement(
  db: D1Database,
  accountKey: string,
  conceptId: string,
): D1PreparedStatement {
  return db
    .prepare("UPDATE wishlist_items SET active = 0 WHERE account_key = ?1 AND concept_id = ?2")
    .bind(accountKey, conceptId);
}
