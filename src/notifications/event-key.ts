/**
 * Deterministic event identifiers. The same real-world event always yields the
 * same key, so re-detection (retries, overlapping runs) is idempotent. Keys are
 * deduplicated per account: UNIQUE(account_key, event_key) in D1.
 */
import type { Feature } from "../types/features";

function part(value: string | number): string {
  return String(value).replace(/[|\s]+/g, "_");
}

export function eventKey(feature: Feature, ...parts: (string | number)[]): string {
  return [feature, ...parts.map(part)].join("|");
}

/** Online transition keyed by the presence timestamp PSN reports (stable across polls). */
export const presenceOnlineKey = (friendId: string, since: string) =>
  eventKey("friend_online", friendId, since);
export const presenceOfflineKey = (friendId: string, lastOnline: string) =>
  eventKey("friend_offline", friendId, lastOnline);
/** Bucketed to the observation so a re-launch of the same game later is a new event. */
export const playingKey = (friendId: string, titleId: string, observedSessionStart: string) =>
  eventKey("friend_playing", friendId, titleId, observedSessionStart);
export const messageKey = (groupId: string, messageUid: string) =>
  eventKey("message", groupId, messageUid);
export const friendRequestKey = (requesterId: string) => eventKey("friend_request", requesterId);
export const trophyKey = (npCommunicationId: string, trophyGroupId: string, trophyId: number) =>
  eventKey("trophy", npCommunicationId, trophyGroupId, trophyId);
export const psPlusKey = (announcementId: string) => eventKey("psplus_monthly", announcementId);
export const discountKey = (productId: string, discountedMinor: number, currency: string) =>
  eventKey("wishlist_discount", productId, currency, discountedMinor);
export const gameUpdateKey = (sourceId: string, itemId: string) =>
  eventKey("game_update", sourceId, itemId);
