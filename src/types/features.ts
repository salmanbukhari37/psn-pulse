/**
 * Notification features. Each has an independent per-account toggle stored in
 * D1 (notification_preferences). `defaultEnabled` applies when no row exists.
 * Features whose data source is not verified default to disabled.
 */
export const FEATURES = {
  friend_online: { label: "Friend comes online", defaultEnabled: true },
  friend_offline: { label: "Friend goes offline", defaultEnabled: false },
  friend_playing: { label: "Friend starts playing a game", defaultEnabled: true },
  message: { label: "New PSN message", defaultEnabled: true },
  game_invite: { label: "Game invitation", defaultEnabled: false },
  party_invite: { label: "Party invitation", defaultEnabled: false },
  friend_request: { label: "Friend request", defaultEnabled: true },
  download_complete: { label: "Game download completed", defaultEnabled: false },
  wishlist_discount: { label: "Watched game price drop", defaultEnabled: true },
  psplus_monthly: { label: "PS Plus monthly games", defaultEnabled: true },
  trophy: { label: "Trophy unlocked", defaultEnabled: true },
  game_update: { label: "Game updates / patch notes", defaultEnabled: true },
  store_deals: { label: "Daily PlayStation Store deals digest", defaultEnabled: true },
} as const;

export type Feature = keyof typeof FEATURES;
export const FEATURE_KEYS = Object.keys(FEATURES) as Feature[];

export function isFeature(value: string): value is Feature {
  return Object.hasOwn(FEATURES, value);
}
