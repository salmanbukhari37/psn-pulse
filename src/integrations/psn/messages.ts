/**
 * Messages and friend requests (read-only).
 *  - groups + mainThread.latestMessage: VERIFIED live (2026-12-16, both accounts).
 *    One request returns the newest message of every conversation.
 *  - receivedRequests: endpoint VERIFIED live (empty lists). psn-api documents
 *    the items as accountId strings; objects with an accountId are accepted too.
 *  - own accountId (dms devices/accounts/me): VERIFIED live.
 * Message bodies are only passed to the Slack formatter, never stored.
 */
import { z } from "zod";
import { psnEndpoints } from "./endpoints";
import type { PsnClient } from "./client";

const digits = z.union([z.string(), z.number()]).transform((v) => Number(v));

const MessageSchema = z
  .object({
    messageUid: z.string(),
    messageType: z.number(),
    alternativeMessageType: z.number().nullish(),
    body: z.string().nullish(),
    createdTimestamp: digits,
    sender: z.object({ accountId: z.string(), onlineId: z.string().nullish() }).loose(),
  })
  .loose();

const GroupSchema = z
  .object({
    groupId: z.string(),
    groupType: z.number().nullish(),
    groupName: z.object({ value: z.string().nullish() }).loose().nullish(),
    members: z.array(z.object({ accountId: z.string() }).loose()).nullish(),
    mainThread: z.object({ latestMessage: MessageSchema.nullish() }).loose().nullish(),
  })
  .loose();

const GroupsSchema = z.object({ groups: z.array(GroupSchema).default([]) }).loose();

const RequestsSchema = z
  .object({
    receivedRequests: z
      .array(
        z.union([
          z.string(),
          z
            .object({ accountId: z.string() })
            .loose()
            .transform((o) => o.accountId),
        ]),
      )
      .default([]),
  })
  .loose();

const MyAccountSchema = z.object({ accountId: z.string().regex(/^\d+$/) }).loose();

/** Known message types (verified on the probe unless noted). */
export const MESSAGE_KINDS: Record<number, string> = {
  1: "text",
  3: "image",
  210: "video",
  1011: "voice",
  1013: "sticker",
};

export interface LatestMessage {
  groupId: string;
  /** Custom group name, if the conversation has one. */
  groupName: string | null;
  memberCount: number;
  uid: string;
  type: number;
  kind: string | null;
  body: string | null;
  createdAt: number;
  senderId: string;
  senderName: string | null;
}

export async function fetchLatestMessages(client: PsnClient, limit = 20): Promise<LatestMessage[]> {
  const r = await client.get(psnEndpoints.groups(limit, 0), GroupsSchema);
  const out: LatestMessage[] = [];
  for (const g of r.groups) {
    const m = g.mainThread?.latestMessage;
    if (!m || !Number.isFinite(m.createdTimestamp)) continue;
    out.push({
      groupId: g.groupId,
      groupName: g.groupName?.value?.trim() || null,
      memberCount: g.members?.length ?? 0,
      uid: m.messageUid,
      type: m.messageType,
      kind: MESSAGE_KINDS[m.messageType] ?? null,
      body: m.body ?? null,
      createdAt: m.createdTimestamp,
      senderId: m.sender.accountId,
      senderName: m.sender.onlineId ?? null,
    });
  }
  return out;
}

export async function fetchReceivedFriendRequests(client: PsnClient): Promise<string[]> {
  const r = await client.get(psnEndpoints.receivedFriendRequests(), RequestsSchema);
  return [...new Set(r.receivedRequests.filter((id) => /^\d+$/.test(id)))];
}

export async function fetchMyAccountId(client: PsnClient): Promise<string> {
  return (await client.get(psnEndpoints.myAccount(), MyAccountSchema)).accountId;
}
