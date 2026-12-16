import { FEATURES, isFeature, type Feature } from "../types/features";

export interface Preferences {
  isEnabled(feature: Feature): boolean;
  options(feature: Feature): Record<string, unknown>;
}

/** Per-account feature toggles; a missing row means the feature's default. */
export async function loadPreferences(db: D1Database, accountKey: string): Promise<Preferences> {
  const { results } = await db
    .prepare(
      "SELECT feature, enabled, options_json FROM notification_preferences WHERE account_key = ?1",
    )
    .bind(accountKey)
    .all<{ feature: string; enabled: number; options_json: string | null }>();
  const rows = new Map<Feature, { enabled: boolean; options: Record<string, unknown> }>();
  for (const r of results) {
    if (!isFeature(r.feature)) continue;
    let options: Record<string, unknown> = {};
    try {
      const parsed: unknown = r.options_json ? JSON.parse(r.options_json) : {};
      if (parsed && typeof parsed === "object") options = parsed as Record<string, unknown>;
    } catch {
      options = {};
    }
    rows.set(r.feature, { enabled: r.enabled === 1, options });
  }
  return {
    isEnabled: (f) => rows.get(f)?.enabled ?? FEATURES[f].defaultEnabled,
    options: (f) => rows.get(f)?.options ?? {},
  };
}
