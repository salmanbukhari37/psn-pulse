export const HOOKS = {
  wishlist: "https://hooks.slack.com/services/T0/B1/steam-wishlist-secret",
  deals: "https://hooks.slack.com/services/T0/B2/steam-deals-secret",
  free: "https://hooks.slack.com/services/T0/B3/steam-free-secret",
} as const;

export const PSN_HOOK_US = "https://hooks.slack.com/services/T0/BUS/psn-us-secret";

export const STEAM_ENV: Record<string, string> = {
  STEAM_ENABLED: "true",
  STEAM_ID64: "76561198000000001",
  STEAM_REGION: "IN",
  STEAM_CURRENCY: "INR",
  STEAM_POLL_INTERVAL_MINUTES: "15",
  STEAM_WISHLIST_MIN_DISCOUNT: "1",
  STEAM_TOP_DEALS_MIN_DISCOUNT: "50",
  STEAM_DEALS_DIGEST_HOUR: "20",
  STEAM_SLACK_WISHLIST_WEBHOOK_URL: HOOKS.wishlist,
  STEAM_SLACK_DEALS_WEBHOOK_URL: HOOKS.deals,
  STEAM_SLACK_FREE_GAMES_WEBHOOK_URL: HOOKS.free,
  TIMEZONE: "Asia/Karachi",
  LOCAL_CURRENCY: "PKR",
};

/** 2026-12-21 10:00 PKT (05:00 UTC): outside the digest hour. */
export const T0 = Date.UTC(2026, 11, 21, 5, 0);
export const MIN = 60_000;
