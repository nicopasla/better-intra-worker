CREATE TABLE IF NOT EXISTS users (
  hash TEXT PRIMARY KEY,
  forty_two_token TEXT,
  forty_two_user_id INTEGER,
  evals_enabled INTEGER NOT NULL DEFAULT 0,
  last_checked INTEGER,
  country TEXT,
  campus_id INTEGER,
  campus_name TEXT,
  pool TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS eval_users (
  hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS eval_states (
  hash TEXT NOT NULL,
  eval_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('evaluator')),
  state TEXT NOT NULL CHECK(state IN ('booked', 'revealed')),
  project_id INTEGER,
  notified_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  begin_at TEXT,
  correcteds TEXT,
  PRIMARY KEY (hash, eval_id, role)
);

CREATE TABLE IF NOT EXISTS eval_corrected (
  hash TEXT NOT NULL,
  eval_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('booked', 'revealed')),
  project_id INTEGER,
  corrector TEXT,
  notified_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  begin_at TEXT,
  PRIMARY KEY (hash, eval_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL
);

-- Subject version registry, populated by the extension when it reads a
-- project's subject PDF. A row with `notified_at IS NULL` is a pending push.
CREATE TABLE IF NOT EXISTS subject_versions (
  slug TEXT PRIMARY KEY,
  name TEXT,
  url TEXT NOT NULL,
  modified_at INTEGER,
  changed_at INTEGER,
  notified_at INTEGER
);

CREATE INDEX IF NOT EXISTS subject_versions_pending
  ON subject_versions(notified_at);

-- Ongoing projects per cloud user, written by /me. Used to decide who should
-- receive a subject-update push. Projects are stored as a JSON array.
CREATE TABLE IF NOT EXISTS user_ongoing_projects (
  hash TEXT PRIMARY KEY,
  projects TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS correction_point_historics (
  hash TEXT NOT NULL,
  historic_id INTEGER NOT NULL,
  sum INTEGER NOT NULL,
  total INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (hash, historic_id)
);

CREATE TABLE IF NOT EXISTS outstanding_projects (
  hash TEXT NOT NULL,
  scale_team_id INTEGER NOT NULL,
  projects_user_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (hash, scale_team_id)
);

CREATE TABLE IF NOT EXISTS outstanding_sync_state (
  hash TEXT PRIMARY KEY,
  completed_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS eval_stats_cache (
  target_login TEXT NOT NULL,
  response_body TEXT NOT NULL,
  cached_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (target_login)
);

CREATE TABLE IF NOT EXISTS profile_stats_cache (
  target_hash TEXT NOT NULL,
  response_body BLOB NOT NULL,
  cached_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (target_hash)
);

CREATE TABLE IF NOT EXISTS calendar_ics (
  login_hash TEXT NOT NULL,
  ics_body TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (login_hash)
);

CREATE TABLE IF NOT EXISTS logtime_history (
  login_hash TEXT PRIMARY KEY,
  days_json BLOB NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS online_cache (
  login_hash TEXT PRIMARY KEY,
  seen_at BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS friend_profiles (
  login_hash TEXT PRIMARY KEY,
  payload BLOB NOT NULL,
  cached_at INTEGER NOT NULL,
  location TEXT,
  location_at INTEGER
);

CREATE TABLE IF NOT EXISTS cursus (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  kind TEXT,
  cached_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS themes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  author TEXT NOT NULL,
  author_hash TEXT,
  mode TEXT NOT NULL,
  colors_json TEXT NOT NULL,
  likes INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS campus_locations (
  id TEXT PRIMARY KEY,
  latitude REAL,
  longitude REAL,
  timezone TEXT,
  not_found INTEGER NOT NULL DEFAULT 0,
  cached_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS cluster_occupancy_cache (
  campus TEXT PRIMARY KEY,
  response_body BLOB NOT NULL,
  cached_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS custom_avatars (
  login TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS custom_badges (
  badge TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  color TEXT,
  icon TEXT,
  tooltip TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  logins TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Anonymous cluster-computer reports (Belgium campus only). No reporter
-- identity is stored: reports are keyed by seat + component.
-- Existing deployments: SQLite has no ADD COLUMN IF NOT EXISTS, so run these
-- once before deploying the worker that writes `reporter`:
--   ALTER TABLE seat_components ADD COLUMN reporter TEXT;
--   ALTER TABLE seat_component_events ADD COLUMN reporter TEXT;

CREATE TABLE IF NOT EXISTS seat_components (
  campus TEXT NOT NULL,
  host TEXT NOT NULL,
  cluster TEXT,
  component TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('broken', 'works')),
  updated_at INTEGER NOT NULL,
  confirmations INTEGER NOT NULL DEFAULT 1,
  reporter TEXT,
  PRIMARY KEY (campus, host, component)
);

CREATE INDEX IF NOT EXISTS idx_seat_components_campus
  ON seat_components (campus);

-- Status-change log for the seat sheet's history. `reporter` is the 42 login
-- that made the change (NULL for rows written before reporter tracking).
CREATE TABLE IF NOT EXISTS seat_component_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campus TEXT NOT NULL,
  host TEXT NOT NULL,
  cluster TEXT,
  component TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('broken', 'works')),
  created_at INTEGER NOT NULL,
  reporter TEXT
);

CREATE INDEX IF NOT EXISTS idx_seat_component_events_seat
  ON seat_component_events (campus, host, created_at);

-- Beta features (general) + admin audit (Better Intra admin site)
CREATE TABLE IF NOT EXISTS user_features (
  login TEXT NOT NULL,
  feature TEXT NOT NULL,
  added_by TEXT,
  added_at INTEGER NOT NULL DEFAULT (unixepoch()),
  note TEXT,
  PRIMARY KEY (login, feature)
);

CREATE TABLE IF NOT EXISTS feature_state (
  feature TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_created
  ON admin_audit (created_at DESC);

-- Admin-managed birthdays (month/day only, displayed with the person's name as
-- a birthday easter egg on their profile).
CREATE TABLE IF NOT EXISTS birthdays (
  login TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  month INTEGER NOT NULL,
  day INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
