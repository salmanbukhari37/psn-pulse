-- Steam Pulse — initial schema (dedicated D1 database `steam-pulse`).
-- Independent of the PSN database: PSN migrations in ./migrations are untouched.
-- Conventions: timestamps are INTEGER epoch milliseconds (UTC) unless a column
-- name ends in _ts (Steam's own epoch SECONDS are converted on ingest).
-- Money is stored as integer minor units (1/100 of the currency unit, as Steam
-- reports it) together with the ISO currency it was validated against.
-- Retention is enforced by the daily maintenance job (src/steam/store.ts).

-- Short-lived leases (scheduler overlap prevention). Same shape as the PSN table
-- so src/db/lease.ts is reused unchanged.
CREATE TABLE locks (
  name        TEXT PRIMARY KEY,
  holder      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

-- Per-job scheduling, circuit breaking (src/db/jobs.ts is reused unchanged).
-- account_key is always 'steam' here.
CREATE TABLE job_state (
  account_key          TEXT NOT NULL,
  job                  TEXT NOT NULL,
  interval_sec         INTEGER NOT NULL,
  next_run_at          INTEGER NOT NULL DEFAULT 0,
  baseline_done_at     INTEGER,
  last_success_at      INTEGER,
  last_failure_at      INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  circuit_open_until   INTEGER,
  last_error           TEXT,
  PRIMARY KEY (account_key, job)
);

-- One row per job run. Retention: 14 days. (psn_requests = outbound requests;
-- the name is kept so src/db/jobs.ts can be reused unchanged.)
CREATE TABLE poll_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key   TEXT NOT NULL,
  job           TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  duration_ms   INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
  psn_requests  INTEGER NOT NULL DEFAULT 0,
  events        INTEGER NOT NULL DEFAULT 0,
  error         TEXT
);
CREATE INDEX idx_poll_runs_started ON poll_runs (started_at);

-- Small key/value state: baselines, FX cache, digest markers.
CREATE TABLE steam_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ------------------------------------------------------------------ catalog
-- Cached store metadata (name, cover, release). Refreshed lazily.
CREATE TABLE apps (
  appid            INTEGER PRIMARY KEY,
  name             TEXT,
  app_type         INTEGER,            -- Steam store item type: 0 = game, 4 = DLC, ...
  is_free          INTEGER NOT NULL DEFAULT 0,   -- permanently free-to-play
  image_url        TEXT,
  release_ts       INTEGER,            -- epoch seconds, from the store
  seen_unreleased  INTEGER NOT NULL DEFAULT 0,   -- 1 once observed with a future release date
  release_notified_at INTEGER,
  meta_synced_at   INTEGER NOT NULL
);
CREATE INDEX idx_apps_meta ON apps (meta_synced_at);

-- ---------------------------------------------------------------- watch lists
CREATE TABLE wishlist_items (
  steam_id      TEXT NOT NULL,
  appid         INTEGER NOT NULL,
  priority      INTEGER,
  added_ts      INTEGER,               -- Steam's date_added (epoch seconds)
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  PRIMARY KEY (steam_id, appid)
);
CREATE INDEX idx_wishlist_active ON wishlist_items (active, appid);

-- Manually tracked games (from STEAM_WATCH_APPIDS).
CREATE TABLE watched_games (
  appid    INTEGER PRIMARY KEY,
  active   INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  added_at INTEGER NOT NULL
);

-- Latest top-sellers snapshot (replaced on every successful sync).
CREATE TABLE top_sellers (
  rank        INTEGER PRIMARY KEY,
  appid       INTEGER NOT NULL,
  observed_at INTEGER NOT NULL
);
CREATE INDEX idx_top_sellers_appid ON top_sellers (appid);

-- ------------------------------------------------------------------- prices
-- Current price per (app, region). Rows exist only for validated prices and are
-- written only when something changed (D1 free tier: 100k row writes/day, shared with PSN).
CREATE TABLE prices (
  appid            INTEGER NOT NULL,
  region           TEXT NOT NULL CHECK (length(region) = 2),
  currency         TEXT NOT NULL CHECK (length(currency) = 3),
  initial_minor    INTEGER NOT NULL CHECK (initial_minor >= 0),
  final_minor      INTEGER NOT NULL CHECK (final_minor >= 0),
  discount_pct     INTEGER NOT NULL CHECK (discount_pct BETWEEN 0 AND 100),
  discount_ends_ts INTEGER,            -- epoch seconds, when the store reports it
  observed_at      INTEGER NOT NULL,
  changed_at       INTEGER NOT NULL,
  PRIMARY KEY (appid, region)
);
CREATE INDEX idx_prices_discount ON prices (discount_pct);

-- Written only when the price changes. Retention: 180 days (latest row kept).
CREATE TABLE price_history (
  appid            INTEGER NOT NULL,
  region           TEXT NOT NULL,
  observed_at      INTEGER NOT NULL,
  currency         TEXT NOT NULL,
  initial_minor    INTEGER NOT NULL,
  final_minor      INTEGER NOT NULL,
  discount_pct     INTEGER NOT NULL,
  discount_ends_ts INTEGER,
  PRIMARY KEY (appid, region, observed_at)
);
CREATE INDEX idx_price_history_observed ON price_history (observed_at);

-- One row per sale "episode" (a continuous discount). A new episode (seq + 1)
-- starts after the discount ended or its announced end time passed, so a later
-- sale at the SAME price notifies again. notified_* is what Slack last heard.
CREATE TABLE active_discounts (
  appid               INTEGER NOT NULL,
  region              TEXT NOT NULL,
  seq                 INTEGER NOT NULL,
  started_at          INTEGER NOT NULL,
  ends_ts             INTEGER,
  ended_at            INTEGER,
  start_final_minor   INTEGER NOT NULL,
  lowest_final_minor  INTEGER NOT NULL,
  notified_final_minor INTEGER,
  notified_pct        INTEGER,
  notified_at         INTEGER,
  PRIMARY KEY (appid, region, seq)
);
CREATE INDEX idx_active_discounts_open ON active_discounts (appid, region, ended_at);

-- Verified historical lows from IsThereAnyDeal (optional key). Cache, TTL 7 days.
CREATE TABLE itad_games (
  appid     INTEGER PRIMARY KEY,
  itad_id   TEXT,                       -- NULL = looked up, not found
  checked_at INTEGER NOT NULL
);
CREATE TABLE historical_lows (
  appid      INTEGER NOT NULL,
  region     TEXT NOT NULL,
  currency   TEXT NOT NULL,
  low_minor  INTEGER NOT NULL,
  shop       TEXT,
  low_at     TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (appid, region)
);

-- ------------------------------------------------------------ notifications
-- Transactional outbox, same contract as the PSN one (src/db/outbox.ts is reused).
-- account_key holds the Slack CHANNEL: 'wishlist' | 'deals' | 'free'.
CREATE TABLE notification_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key     TEXT NOT NULL CHECK (account_key IN ('wishlist', 'deals', 'free')),
  event_key       TEXT NOT NULL,
  feature         TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'sending', 'sent', 'dead')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  sent_at         INTEGER,
  last_error      TEXT,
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
