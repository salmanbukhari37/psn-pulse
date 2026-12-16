-- PSN Pulse — initial schema (multi-account).
-- Conventions:
--   * account_key ('us', 'in', ...) scopes every account-specific row. All
--     account tables have it as the leading primary/unique key column, and every
--     query filters by it, so data cannot cross accounts.
--   * Timestamps are INTEGER epoch milliseconds (UTC).
--   * Personal data is minimised: no message bodies, no real names, no avatars.
--   * Retention is enforced by the daily cleanup job (see docs/ARCHITECTURE.md).

-- ---------------------------------------------------------------- accounts
CREATE TABLE accounts (
  account_key     TEXT PRIMARY KEY CHECK (account_key GLOB '[a-z][a-z0-9]*'),
  region          TEXT NOT NULL CHECK (length(region) = 2),
  locale          TEXT NOT NULL,
  currency        TEXT NOT NULL CHECK (length(currency) = 3),
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  psn_account_id  TEXT,                -- the owner's own PSN accountId (from /devices/accounts/me)
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- Encrypted authentication state. sealed_tokens is AES-256-GCM ciphertext whose
-- AAD is bound to account_key; plaintext tokens never touch the database.
CREATE TABLE auth_state (
  account_key            TEXT PRIMARY KEY REFERENCES accounts(account_key) ON DELETE CASCADE,
  sealed_tokens          TEXT NOT NULL,
  access_expires_at      INTEGER NOT NULL,
  refresh_expires_at     INTEGER NOT NULL,
  last_refresh_at        INTEGER,
  last_npsso_exchange_at INTEGER,
  consecutive_failures   INTEGER NOT NULL DEFAULT 0,
  last_error_kind        TEXT,
  reauth_alert_sent_at   INTEGER,      -- dedupes the "sign-in needed" Slack alert
  updated_at             INTEGER NOT NULL
);

-- Short-lived leases: per-account token refresh, scheduler overlap prevention.
CREATE TABLE locks (
  name        TEXT PRIMARY KEY,        -- e.g. 'auth:us', 'run:scheduler'
  holder      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Per-account, per-job scheduling, baseline tracking and circuit breaking.
CREATE TABLE job_state (
  account_key          TEXT NOT NULL,  -- '*' for global jobs (e.g. PS Plus feed fetch)
  job                  TEXT NOT NULL,  -- presence | messages | friend_requests | trophies | wishlist | psplus | game_updates | maintenance
  interval_sec         INTEGER NOT NULL,
  next_run_at          INTEGER NOT NULL DEFAULT 0,
  baseline_done_at     INTEGER,        -- NULL until the first successful sync (no notifications before)
  last_success_at      INTEGER,
  last_failure_at      INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_open_until   INTEGER,
  last_error           TEXT,           -- redacted
  PRIMARY KEY (account_key, job)
);

-- ------------------------------------------------------------- preferences
CREATE TABLE notification_preferences (
  account_key  TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  feature      TEXT NOT NULL,
  enabled      INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  options_json TEXT,                    -- e.g. {"messagePreview": false}
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (account_key, feature)
);

-- ---------------------------------------------------- friends and presence
CREATE TABLE friends (
  account_key       TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  friend_account_id TEXT NOT NULL,
  online_id         TEXT,               -- display name only; refreshed at most daily
  profile_synced_at INTEGER,
  is_active         INTEGER NOT NULL DEFAULT 1,  -- 0 after unfriending (kept briefly, then purged)
  first_seen_at     INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (account_key, friend_account_id)
);

-- Latest known presence per friend. Written only when something changes.
CREATE TABLE presence_state (
  account_key       TEXT NOT NULL,
  friend_account_id TEXT NOT NULL,
  online_status     TEXT NOT NULL CHECK (online_status IN ('online', 'offline', 'unknown')),
  platform          TEXT,
  title_id          TEXT,
  title_name        TEXT,
  last_online_at    TEXT,              -- PSN's lastOnlineDate (ISO), used in event keys
  status_changed_at INTEGER NOT NULL,
  observed_at       INTEGER NOT NULL,
  PRIMARY KEY (account_key, friend_account_id),
  FOREIGN KEY (account_key, friend_account_id)
    REFERENCES friends(account_key, friend_account_id) ON DELETE CASCADE
);

-- Game sessions observed via presence (history). Retention: 30 days.
CREATE TABLE game_activity (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key       TEXT NOT NULL,
  friend_account_id TEXT NOT NULL,
  title_id          TEXT NOT NULL,
  title_name        TEXT,
  platform          TEXT,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER
);
CREATE INDEX idx_game_activity_open ON game_activity (account_key, friend_account_id, ended_at);
CREATE INDEX idx_game_activity_started ON game_activity (started_at);

CREATE TABLE friend_requests (
  account_key          TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  requester_account_id TEXT NOT NULL,
  first_seen_at        INTEGER NOT NULL,
  resolved_at          INTEGER,          -- disappeared from the pending list
  PRIMARY KEY (account_key, requester_account_id)
);

-- ------------------------------------------------------------- messaging
-- Per-thread cursor only. Message bodies are NEVER stored.
CREATE TABLE message_threads (
  account_key             TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  group_id                TEXT NOT NULL,
  last_message_uid        TEXT,
  last_message_created_at INTEGER,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (account_key, group_id)
);

-- Reserved for invitation sources if one is ever verified (currently none).
CREATE TABLE invitations (
  account_key       TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  invitation_id     TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('game', 'party')),
  from_account_id   TEXT,
  title_name        TEXT,
  received_at       INTEGER NOT NULL,
  PRIMARY KEY (account_key, invitation_id)
);

-- ---------------------------------------------------------------- trophies
CREATE TABLE trophy_titles (
  account_key          TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  np_communication_id  TEXT NOT NULL,
  np_service_name      TEXT NOT NULL CHECK (np_service_name IN ('trophy', 'trophy2')),
  title_name           TEXT,
  last_updated_at      TEXT NOT NULL,   -- PSN lastUpdatedDateTime; change = fetch earned list
  earned_total         INTEGER NOT NULL DEFAULT 0,
  synced_at            INTEGER NOT NULL,
  PRIMARY KEY (account_key, np_communication_id)
);

CREATE TABLE trophies_earned (
  account_key         TEXT NOT NULL,
  np_communication_id TEXT NOT NULL,
  trophy_group_id     TEXT NOT NULL,
  trophy_id           INTEGER NOT NULL,
  earned_at           TEXT,
  recorded_at         INTEGER NOT NULL,
  PRIMARY KEY (account_key, np_communication_id, trophy_group_id, trophy_id),
  FOREIGN KEY (account_key, np_communication_id)
    REFERENCES trophy_titles(account_key, np_communication_id) ON DELETE CASCADE
);

-- ------------------------------------------------------------------- store
-- Prices are per account because store region and currency differ (US/USD vs IN/INR).
CREATE TABLE wishlist_items (
  account_key  TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  product_id   TEXT NOT NULL,
  concept_id   TEXT,
  name         TEXT,
  source       TEXT NOT NULL CHECK (source IN ('psn_wishlist', 'manual')),
  active       INTEGER NOT NULL DEFAULT 1,
  added_at     INTEGER NOT NULL,
  PRIMARY KEY (account_key, product_id)
);

-- Retention: 180 days. Rows are written only when the price changes.
CREATE TABLE price_history (
  account_key          TEXT NOT NULL,
  product_id           TEXT NOT NULL,
  observed_at          INTEGER NOT NULL,
  currency             TEXT NOT NULL CHECK (length(currency) = 3),
  base_price_minor     INTEGER NOT NULL CHECK (base_price_minor >= 0),
  discounted_price_minor INTEGER NOT NULL CHECK (discounted_price_minor >= 0),
  discount_ends_at     TEXT,
  PRIMARY KEY (account_key, product_id, observed_at),
  FOREIGN KEY (account_key, product_id)
    REFERENCES wishlist_items(account_key, product_id) ON DELETE CASCADE
);

-- ----------------------------------------------------- global news sources
-- Fetched once and fanned out to every account (no per-account API cost).
CREATE TABLE psplus_announcements (
  announcement_id TEXT PRIMARY KEY,     -- PlayStation.Blog post GUID
  month           TEXT NOT NULL,
  games_json      TEXT NOT NULL,
  url             TEXT NOT NULL,
  published_at    TEXT,
  first_seen_at   INTEGER NOT NULL
);

CREATE TABLE game_update_sources (
  account_key TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  source_id   TEXT NOT NULL,
  label       TEXT NOT NULL,
  feed_url    TEXT NOT NULL CHECK (feed_url LIKE 'https://%'),
  enabled     INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_key, source_id)
);

-- Retention: 180 days.
CREATE TABLE game_updates (
  source_id     TEXT NOT NULL,
  item_id       TEXT NOT NULL,
  title         TEXT NOT NULL,
  url           TEXT NOT NULL,
  published_at  TEXT,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, item_id)
);

-- ----------------------------------------------------------- notifications
-- Transactional outbox. Detection inserts here in the same batch as the state
-- change; delivery drains it. UNIQUE(account_key, event_key) = idempotency.
-- Retention: sent/dead rows purged after 7 days.
CREATE TABLE notification_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key     TEXT NOT NULL REFERENCES accounts(account_key) ON DELETE CASCADE,
  event_key       TEXT NOT NULL,
  feature         TEXT NOT NULL,
  payload_json    TEXT NOT NULL,        -- rendered Slack message
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'sending', 'sent', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  sent_at         INTEGER,
  last_error      TEXT,                 -- redacted
  UNIQUE (account_key, event_key)
);
CREATE INDEX idx_outbox_due ON notification_outbox (status, next_attempt_at);

-- Long-lived dedupe ledger (outlives outbox purges). Retention: 90 days.
CREATE TABLE notification_history (
  account_key TEXT NOT NULL,
  event_key   TEXT NOT NULL,
  feature     TEXT NOT NULL,
  sent_at     INTEGER NOT NULL,
  PRIMARY KEY (account_key, event_key)
);
CREATE INDEX idx_history_sent ON notification_history (sent_at);

-- --------------------------------------------------------- observability
-- One row per job run. Retention: 14 days.
CREATE TABLE poll_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key   TEXT NOT NULL,          -- '*' for global jobs
  job           TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  duration_ms   INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  psn_requests  INTEGER NOT NULL DEFAULT 0,
  events        INTEGER NOT NULL DEFAULT 0,
  error         TEXT                    -- redacted
);
CREATE INDEX idx_poll_runs_started ON poll_runs (started_at);
CREATE INDEX idx_poll_runs_account_job ON poll_runs (account_key, job, started_at);

-- Rolled-up health per account and integration (psn_auth, psn_presence, slack, ...).
CREATE TABLE integration_health (
  account_key          TEXT NOT NULL,
  integration          TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('ok', 'degraded', 'down')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_success_at      INTEGER,
  last_failure_at      INTEGER,
  last_error           TEXT,            -- redacted
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (account_key, integration)
);
