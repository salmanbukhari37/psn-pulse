-- Epic Pulse: dedicated D1 database `epic-pulse`. Same table shapes as the other
-- Workers so src/db/{lease,jobs,outbox}.ts are reused. Timestamps: epoch ms (UTC).
CREATE TABLE locks (
  name        TEXT PRIMARY KEY,
  holder      TEXT NOT NULL,
  expires_at  INTEGER NOT NULL
);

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

CREATE TABLE notification_outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  account_key     TEXT NOT NULL CHECK (account_key = 'free'),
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

-- Dedupe ledger, outlives outbox purges. Retention: 400 days.
CREATE TABLE notification_history (
  account_key TEXT NOT NULL,
  event_key   TEXT NOT NULL,
  feature     TEXT NOT NULL,
  sent_at     INTEGER NOT NULL,
  PRIMARY KEY (account_key, event_key)
);
