/**
 * Friends and presence (read-only).
 *  - friends list: VERIFIED live (2026-12-16, both accounts)
 *  - batch presence v2: VERIFIED live for offline friends; the online/in-game
 *    fields (gameTitleInfoList) follow psn-api's documented model and are
 *    parsed leniently until observed live.
 *  - profiles (onlineId): VERIFIED live. Only onlineId is kept; real-name and
 *    other profile fields are never stored.
 */
import { z } from "zod";
import { psnEndpoints } from "./endpoints";
import type { PsnClient } from "./client";

export const PRESENCE_BATCH_SIZE = 50;

const FriendsSchema = z.object({
  friends: z.array(z.string().regex(/^\d+$/)),
  totalItemCount: z.number().nullish(),
});

const GameTitleSchema = z
  .object({
    npTitleId: z.string().nullish(),
    titleName: z.string().nullish(),
    format: z.string().nullish(),
    launchPlatform: z.string().nullish(),
  })
  .loose();

const PresenceSchema = z
  .object({
    accountId: z.string(),
    availability: z.string().nullish(),
    primaryPlatformInfo: z
      .object({
        onlineStatus: z.string().nullish(),
        platform: z.string().nullish(),
        lastOnlineDate: z.string().nullish(),
      })
      .loose()
      .nullish(),
    gameTitleInfoList: z.array(GameTitleSchema).nullish(),
  })
  .loose();

const PresenceBatchSchema = z
  .object({ basicPresences: z.array(PresenceSchema).default([]) })
  .loose();

const ProfileSchema = z.object({ onlineId: z.string().min(1) }).loose();

export interface Presence {
  accountId: string;
  status: "online" | "offline";
  platform: string | null;
  titleId: string | null;
  titleName: string | null;
  /** PSN's lastOnlineDate (ISO) — stable for one offline period. */
  lastOnlineAt: string | null;
}

export async function fetchFriendIds(client: PsnClient): Promise<string[]> {
  const r = await client.get(psnEndpoints.friends(1000, 0), FriendsSchema);
  return [...new Set(r.friends)];
}

export function toPresence(p: z.infer<typeof PresenceSchema>): Presence | null {
  const raw = (p.primaryPlatformInfo?.onlineStatus ?? "").toLowerCase();
  const status = raw === "online" ? "online" : raw === "offline" ? "offline" : null;
  if (!status) return null; // unknown shape: no transition rather than a guess
  const game = status === "online" ? p.gameTitleInfoList?.find((g) => g.npTitleId) : undefined;
  return {
    accountId: p.accountId,
    status,
    platform: p.primaryPlatformInfo?.platform ?? game?.launchPlatform ?? null,
    titleId: game?.npTitleId ?? null,
    titleName: game?.titleName ?? null,
    lastOnlineAt: p.primaryPlatformInfo?.lastOnlineDate ?? null,
  };
}

/** Presence for many friends, batched; friends missing from the answer are omitted. */
export async function fetchPresences(
  client: PsnClient,
  accountIds: readonly string[],
): Promise<{ presences: Map<string, Presence>; requests: number }> {
  const presences = new Map<string, Presence>();
  let requests = 0;
  for (let i = 0; i < accountIds.length; i += PRESENCE_BATCH_SIZE) {
    const chunk = accountIds.slice(i, i + PRESENCE_BATCH_SIZE);
    const r = await client.get(psnEndpoints.basicPresencesBatch(chunk), PresenceBatchSchema);
    requests++;
    const wanted = new Set(chunk);
    for (const raw of r.basicPresences) {
      if (!wanted.has(raw.accountId)) continue;
      const p = toPresence(raw);
      if (p) presences.set(p.accountId, p);
    }
  }
  return { presences, requests };
}

export async function fetchOnlineId(client: PsnClient, accountId: string): Promise<string> {
  return (await client.get(psnEndpoints.profile(accountId), ProfileSchema)).onlineId;
}
