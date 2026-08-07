-- =====================================================================
--  AniSaw v14 - Complete SQLite Schema (file-based data.db)
-- ---------------------------------------------------------------------
--  This file is the FULL normalized schema for the AniSaw streaming app.
--  v14 CHANGE: This schema now lives in a LOCAL FILE (data.db) on the
--  server, NOT in Turso.  The Node server runs every statement below
--  on startup (CREATE TABLE IF NOT EXISTS) so the database is always
--  ready - you do NOT need to run this manually.
--
--  But you CAN run it manually if you want to inspect or reset the DB:
--      sqlite3 data.db < database.sql
--
--  Design notes
--  ------------
--  * `appdata`         - the legacy singleton row that holds the entire
--                        AppData JSON blob. Kept for backwards-compat
--                        and as the source of truth the frontend reads.
--  * `animes`          - 1 row per anime. Complex nested fields
--                        (seasons, genres, tags, staff, characters) are
--                        stored as JSON text columns. You can query the
--                        scalar fields (title, year, rating, ...) directly.
--  * `anime_seasons`   - 1 row per (anime, season, part, episode). Flat
--                        representation of the nested seasons[] structure.
--  * `users`           - 1 row per user. List fields (watching, watched,
--                        favorites, watchHistory, ...) stored as JSON.
--  * `user_devices`    - 1 row per (user, device, ip). Used to remember
--                        the user across rehosts and to show on the
--                        user panel which IP / MAC / device logged in.
--  * `user_sessions`   - 1 row per active login token. A token in the
--                        user's browser + a row in this table = a
--                        persistent session that survives rehosts.
--  * `collections`     - 1 row per anime collection.
--  * `news`            - 1 row per news article.
--  * `audit_logs`      - admin audit trail.
--  * `api_keys`        - admin-issued API keys.
--  * `ad_logs`         - per-ad-watch analytics rows.
--  * `unlocks`         - reward-ad-unlock sessions.
--  * `appmeta`         - key/value store for site settings, ads, ai,
--                        discord, email, database config, adAnalytics.
--                        The frontend's `settings`, `ads`, `ai`,
--                        `discord`, `email`, `database`, `adAnalytics`
--                        objects each live in their own row.
-- =====================================================================


-- ---------------------------------------------------------------------
-- Legacy: the singleton JSON blob (kept for backwards compatibility).
-- The frontend reads/writes this row via /api/data. The server also
-- mirrors the blob's contents into the normalized tables below so the
-- DBA can query them directly.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS appdata (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  data        TEXT NOT NULL,
  bytes       INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
);


-- ---------------------------------------------------------------------
-- ANIMES (1 row per anime)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS animes (
  id              TEXT PRIMARY KEY,
  anilist_id      TEXT,
  mal_id          TEXT,
  format          TEXT,                  -- TV | MOVIE | OVA | ONA | SPECIAL
  season          TEXT,                  -- WINTER | SPRING | SUMMER | FALL | ''
  season_year     INTEGER,
  parent_series_id TEXT,
  title           TEXT NOT NULL,
  year            INTEGER,
  studio          TEXT,
  genre           TEXT,
  genres          TEXT,                  -- JSON array of strings
  tags            TEXT,                  -- JSON array of strings
  rating          REAL,
  status          TEXT,
  poster          TEXT,
  banner          TEXT,
  synopsis        TEXT,
  staff           TEXT,                  -- JSON array of AnimeCredit
  characters      TEXT,                  -- JSON array of AnimeCredit
  seasons         TEXT,                  -- JSON array of Season (full nested tree)
  franchise_key   TEXT,                  -- Auto-Add importer: groups all entries of one franchise (AniList root ID)
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_animes_title       ON animes (title);
CREATE INDEX IF NOT EXISTS idx_animes_year        ON animes (year);
CREATE INDEX IF NOT EXISTS idx_animes_rating      ON animes (rating);
CREATE INDEX IF NOT EXISTS idx_animes_format      ON animes (format);
CREATE INDEX IF NOT EXISTS idx_animes_status      ON animes (status);
CREATE INDEX IF NOT EXISTS idx_animes_anilist_id  ON animes (anilist_id);
CREATE INDEX IF NOT EXISTS idx_animes_mal_id      ON animes (mal_id);
CREATE INDEX IF NOT EXISTS idx_animes_franchise   ON animes (franchise_key);


-- ---------------------------------------------------------------------
-- ANIME_SEASONS - flat representation of the nested seasons/parts/episodes
-- tree, so you can query "all episodes of anime X" without parsing JSON.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS anime_seasons (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  anime_id     TEXT NOT NULL,
  season_id    TEXT,
  season_title TEXT,
  season_number INTEGER,
  part_id      TEXT,
  part_title   TEXT,
  episode_id   TEXT NOT NULL,
  episode_title TEXT,
  episode_number INTEGER,
  episode_synopsis TEXT,
  sources      TEXT,                      -- JSON array of EpisodeSource
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (anime_id) REFERENCES animes (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_anime_seasons_anime    ON anime_seasons (anime_id);
CREATE INDEX IF NOT EXISTS idx_anime_seasons_episode  ON anime_seasons (episode_id);


-- ---------------------------------------------------------------------
-- USERS (1 row per user)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id                 TEXT PRIMARY KEY,
  custom_id          TEXT,
  email              TEXT NOT NULL UNIQUE,
  username           TEXT NOT NULL UNIQUE,
  full_name          TEXT,
  role               TEXT NOT NULL DEFAULT 'free user',
                        -- founder | co-founder | owner | admin | staff |
                        --   premium user | free user
  password_hash      TEXT NOT NULL,
  email_verified     INTEGER NOT NULL DEFAULT 0,  -- 0/1 boolean
  two_factor_enabled INTEGER NOT NULL DEFAULT 0,
  two_factor_secret  TEXT,
  avatar_url         TEXT,
  banner_url         TEXT,
  banner_size        TEXT,                -- compact | wide | cinema | full

  -- List fields stored as JSON text
  watching           TEXT NOT NULL DEFAULT '[]',
  to_watch           TEXT NOT NULL DEFAULT '[]',
  watched            TEXT NOT NULL DEFAULT '[]',
  favorites          TEXT NOT NULL DEFAULT '[]',
  watch_history      TEXT NOT NULL DEFAULT '[]',
  following          TEXT NOT NULL DEFAULT '[]',
  followers          TEXT NOT NULL DEFAULT '[]',

  -- Premium role time management (added v15).
  -- premium_granted_at  — ISO timestamp of when the user was granted the
  --                       "premium user" role. NULL when role != premium user.
  -- premium_expires_at  — ISO timestamp of when the premium role expires.
  --                       When now() > premium_expires_at, the server's
  --                       readFromTables() auto-reverts the user to
  --                       "free user" and clears both columns.
  premium_granted_at TEXT,
  premium_expires_at TEXT,

  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_users_email    ON users (email);
CREATE INDEX IF NOT EXISTS idx_users_username ON users (username);
CREATE INDEX IF NOT EXISTS idx_users_role     ON users (role);


-- ---------------------------------------------------------------------
-- USER_DEVICES - one row per (user, device fingerprint, ip).
-- This is the table that lets a user stay logged in after a rehost
-- AND that powers the "Devices" panel in the user profile.
--
-- Notes on the columns:
--   ip           - captured server-side from req.socket.remoteAddress
--                  (or x-forwarded-for if behind a proxy). Always real.
--   mac          - browsers do NOT expose MAC addresses. We store a
--                  best-effort value: the user's stored MAC if they
--                  typed it in the user panel, otherwise the literal
--                  string "hidden-by-browser".
--   fingerprint  - a stable hash of navigator.userAgent + screen size +
--                  timezone + language. Stable across rehosts for the
--                  same browser, so we can recognise the same device.
--   user_agent   - raw navigator.userAgent string.
--   device_name  - human-readable label parsed from UA, e.g.
--                  "Chrome on Windows 10" or "Safari on iPhone".
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_devices (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  ip            TEXT,
  mac           TEXT NOT NULL DEFAULT 'hidden-by-browser',
  fingerprint   TEXT,                    -- stable per-browser hash
  user_agent    TEXT,
  device_name   TEXT,
  last_seen_at  TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_user_devices_user       ON user_devices (user_id);
CREATE INDEX IF NOT EXISTS idx_user_devices_fingerprint ON user_devices (fingerprint);
CREATE INDEX IF NOT EXISTS idx_user_devices_ip         ON user_devices (ip);


-- ---------------------------------------------------------------------
-- USER_SESSIONS - persistent login tokens.
-- When a user logs in, the server mints a random token, stores it here,
-- and returns it to the browser. The browser stores the token in
-- localStorage and sends it on every request. On rehost, the localStorage
-- is gone BUT the row in this table is still in Turso - so as soon as
-- the user types the same email/password again OR re-uses a remembered
-- token, the session is restored.
--
-- To make sessions survive a full browser wipe, the user can also
-- re-login: the same user_id + same device fingerprint will produce the
-- SAME session token (deterministic), so a rehosted site will recognise
-- them automatically.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_sessions (
  token         TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL,
  device_id     TEXT,                    -- FK to user_devices.id
  ip            TEXT,
  fingerprint   TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at    TEXT,                    -- NULL = never expires
  FOREIGN KEY (user_id)   REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (device_id) REFERENCES user_devices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user   ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_device ON user_sessions (device_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_fp     ON user_sessions (fingerprint);


-- ---------------------------------------------------------------------
-- COLLECTIONS (1 row per anime collection)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS collections (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  owner_id     TEXT,                     -- user who created this collection
  anime_ids    TEXT NOT NULL DEFAULT '[]', -- JSON array of anime IDs
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_collections_owner ON collections (owner_id);


-- ---------------------------------------------------------------------
-- NEWS (1 row per news article)
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS news (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  time        TEXT,                      -- ISO timestamp string
  image       TEXT,
  body        TEXT NOT NULL DEFAULT '[]',-- JSON array of paragraph strings
  pinned      INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_news_time   ON news (time);
CREATE INDEX IF NOT EXISTS idx_news_pinned ON news (pinned);


-- ---------------------------------------------------------------------
-- AUDIT_LOGS - admin audit trail
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_logs (
  id             TEXT PRIMARY KEY,
  actor_id       TEXT,
  actor_email    TEXT,
  actor_username TEXT,
  actor_avatar   TEXT,
  actor_role     TEXT,
  action         TEXT,
  target         TEXT,
  details        TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor   ON audit_logs (actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action  ON audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at);


-- ---------------------------------------------------------------------
-- API_KEYS - admin-issued API keys
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  key         TEXT NOT NULL UNIQUE,
  permissions TEXT NOT NULL DEFAULT '[]',  -- JSON array of ApiPermission
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------
-- AD_LOGS - per-ad-watch analytics rows
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ad_logs (
  id              TEXT PRIMARY KEY,
  user_id         TEXT,
  anime_id        TEXT,
  episode_id      TEXT,
  provider        TEXT,
  completed       INTEGER NOT NULL DEFAULT 0,
  watched_seconds INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ad_logs_user    ON ad_logs (user_id);
CREATE INDEX IF NOT EXISTS idx_ad_logs_created ON ad_logs (created_at);


-- ---------------------------------------------------------------------
-- UNLOCKS - reward-ad-unlock sessions
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS unlocks (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  anime_id    TEXT NOT NULL,
  episode_id  TEXT NOT NULL,
  unlocked_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_unlocks_user   ON unlocks (user_id);
CREATE INDEX IF NOT EXISTS idx_unlocks_anime  ON unlocks (anime_id);


-- ---------------------------------------------------------------------
-- SPONSORS / SPOILER POPUPS - admin-configured modern popups (v15 + v16).
-- One row per popup. The SpoilerOverlay component (delegating to
-- SpoilerPopup) on the frontend picks the highest-priority enabled &
-- in-window popup whose display_locations includes the current page, and
-- renders it as a modern modal (dark blurred overlay, large rounded white
-- container, smooth scale-in animation). Supports banner / poster / GIF /
-- video, primary + secondary buttons, guide box, priority, auto-close,
-- and show-once logic.
--
-- v16 columns (subtitle ... display_locations) are added via ALTER TABLE
-- migrations in server/index.js for existing databases. New databases
-- created from this SQL file get them inline.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sponsors (
  id                        TEXT PRIMARY KEY,
  title                     TEXT NOT NULL DEFAULT '',
  image_url                 TEXT NOT NULL DEFAULT '',         -- banner (16:9)
  link_url                  TEXT NOT NULL DEFAULT '',         -- legacy click target (button_link preferred)
  granted_at                TEXT,                             -- ISO timestamp or NULL
  expires_at                TEXT,                             -- ISO timestamp or NULL
  enabled                   INTEGER NOT NULL DEFAULT 1,       -- 0/1 boolean
  created_at                TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at                TEXT NOT NULL DEFAULT (datetime('now')),
  -- v16 spoiler fields
  subtitle                  TEXT,
  poster_url                TEXT,                             -- 9:16 portrait
  gif_url                   TEXT,                             -- animation preserved
  video_url                 TEXT,                             -- mp4/webm
  background_color          TEXT,                             -- hex / css color
  button_text               TEXT,
  button_link               TEXT,
  secondary_button_text     TEXT,
  secondary_button_link     TEXT,
  guide_items               TEXT,                             -- JSON array of {id,icon,text}
  priority                  INTEGER NOT NULL DEFAULT 1,       -- higher = shown first
  show_once                 INTEGER NOT NULL DEFAULT 0,       -- 0=once per session, 1=once ever (localStorage)
  auto_close_seconds        INTEGER NOT NULL DEFAULT 0,       -- 0 = no auto-close
  enable_animation          INTEGER NOT NULL DEFAULT 1,       -- 1=fade+scale, 0=instant
  mobile_layout             INTEGER NOT NULL DEFAULT 0,       -- 0=default, 1=compact
  display_locations         TEXT                              -- JSON array: ["home","watch","all"]
);
CREATE INDEX IF NOT EXISTS idx_sponsors_enabled ON sponsors (enabled);


-- ---------------------------------------------------------------------
-- APPMETA - key/value store for the remaining AppData fields.
-- Each top-level object in AppData that is NOT a list lives in its
-- own row: settings, ai, ads, database, discord, email, adAnalytics.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS appmeta (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,             -- JSON text
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);


-- ---------------------------------------------------------------------
-- SCHEMA_VERSION - so future migrations can detect which version of
-- the schema is installed.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO schema_version (version) VALUES (14);
INSERT OR IGNORE INTO schema_version (version) VALUES (15);

