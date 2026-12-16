/**
 * Pure trophy change detection. A title's lastUpdatedDateTime moving together
 * with a higher earned count means new trophies; only then is the (more
 * expensive) per-title earned list fetched.
 */
import type { EarnedTrophy, TrophyTitle } from "../integrations/psn/trophies";

export interface TitleState {
  lastUpdatedAt: string;
  earnedTotal: number;
}

export interface ChangedTitle {
  title: TrophyTitle;
  /** Trophies earned after this instant are new (ISO); null = first time we see the title. */
  since: string | null;
}

export interface TitleDiff {
  /** Titles whose stored row should be written (excludes changed titles; the job writes those after processing). */
  quiet: TrophyTitle[];
  changed: ChangedTitle[];
}

/** A title we never saw (first trophy in a new game) only announces trophies this recent. */
export const NEW_TITLE_WINDOW_MS = 24 * 3_600_000;

export function detectTrophyTitles(
  previous: ReadonlyMap<string, TitleState>,
  titles: readonly TrophyTitle[],
  baseline: boolean,
): TitleDiff {
  const quiet: TrophyTitle[] = [];
  const changed: ChangedTitle[] = [];
  for (const t of titles) {
    const prev = previous.get(t.npCommunicationId);
    if (prev && prev.lastUpdatedAt === t.lastUpdatedAt && prev.earnedTotal === t.earnedTotal) {
      continue;
    }
    if (baseline) {
      quiet.push(t);
    } else if (!prev) {
      if (t.earnedTotal > 0) changed.push({ title: t, since: null });
      else quiet.push(t);
    } else if (t.earnedTotal > prev.earnedTotal) {
      changed.push({ title: t, since: prev.lastUpdatedAt });
    } else {
      quiet.push(t);
    }
  }
  return { quiet, changed };
}

/**
 * Earned trophies to announce, oldest first. Once a title's earned list has
 * been recorded, anything not recorded is new (this also catches trophies
 * earned offline that sync later with an older timestamp). Before that, only
 * trophies earned after `since` count, so old trophies are never announced.
 */
export function newTrophies(
  earned: readonly EarnedTrophy[],
  recorded: ReadonlySet<number>,
  since: string | null,
  now: number,
): EarnedTrophy[] {
  const cutoff = since ? Date.parse(since) : now - NEW_TITLE_WINDOW_MS;
  return earned
    .filter((t) => !recorded.has(t.trophyId))
    .filter((t) => {
      if (recorded.size > 0) return true;
      const at = Date.parse(t.earnedAt);
      return Number.isFinite(at) && at > cutoff;
    })
    .sort((a, b) => Date.parse(a.earnedAt) - Date.parse(b.earnedAt));
}
