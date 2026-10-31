// =============================================================================
//  AniSaw schema — server/lib/schema.js
// -----------------------------------------------------------------------------
//  Extracted from server/index.js so the automated test suite can create
//  EXACTLY the same schema on disposable temp databases. Single source of
//  truth: index.js imports initSchema from here.
// =============================================================================

// All tables are CREATE TABLE IF NOT EXISTS, so this is safe to run on every
// startup. The same statements live in database.sql for manual inspection.
export async function initSchema(client) {
  // (was: const client = getDbClient() — now injected so tests reuse it)
  const stmts = [
    `CREATE TABLE IF NOT EXISTS appdata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      data TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS animes (
      id TEXT PRIMARY KEY,
      anilist_id TEXT,
      mal_id TEXT,
      format TEXT,
      season TEXT,
      season_year INTEGER,
      parent_series_id TEXT,
      title TEXT NOT NULL,
      year INTEGER,
      studio TEXT,
      genre TEXT,
      genres TEXT,
      tags TEXT,
      rating REAL,
      status TEXT,
      poster TEXT,
      banner TEXT,
      synopsis TEXT,
      staff TEXT,
      characters TEXT,
      seasons TEXT,
      franchise_key TEXT,
      credits_state TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_animes_title      ON animes (title)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_year       ON animes (year)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_rating     ON animes (rating)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_format     ON animes (format)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_anilist_id ON animes (anilist_id)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_mal_id     ON animes (mal_id)`,
    `CREATE INDEX IF NOT EXISTS idx_animes_franchise  ON animes (franchise_key)`,
    `CREATE TABLE IF NOT EXISTS anime_seasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anime_id TEXT NOT NULL,
      season_id TEXT,
      season_title TEXT,
      season_number INTEGER,
      part_id TEXT,
      part_title TEXT,
      episode_id TEXT NOT NULL,
      episode_title TEXT,
      episode_number INTEGER,
      episode_synopsis TEXT,
      sources TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_anime_seasons_anime   ON anime_seasons (anime_id)`,
    `CREATE INDEX IF NOT EXISTS idx_anime_seasons_episode ON anime_seasons (episode_id)`,
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      custom_id TEXT,
      email TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL UNIQUE,
      full_name TEXT,
      role TEXT NOT NULL DEFAULT 'free user',
      password_hash TEXT NOT NULL,
      email_verified INTEGER NOT NULL DEFAULT 0,
      two_factor_enabled INTEGER NOT NULL DEFAULT 0,
      two_factor_secret TEXT,
      avatar_url TEXT,
      banner_url TEXT,
      banner_size TEXT,
      watching TEXT NOT NULL DEFAULT '[]',
      to_watch TEXT NOT NULL DEFAULT '[]',
      watched TEXT NOT NULL DEFAULT '[]',
      favorites TEXT NOT NULL DEFAULT '[]',
      watch_history TEXT NOT NULL DEFAULT '[]',
      following TEXT NOT NULL DEFAULT '[]',
      followers TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_users_email    ON users (email)`,
    `CREATE INDEX IF NOT EXISTS idx_users_username ON users (username)`,
    `CREATE INDEX IF NOT EXISTS idx_users_role     ON users (role)`,
    `CREATE TABLE IF NOT EXISTS user_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      ip TEXT,
      mac TEXT NOT NULL DEFAULT 'hidden-by-browser',
      fingerprint TEXT,
      user_agent TEXT,
      device_name TEXT,
      last_seen_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_user_devices_user        ON user_devices (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_user_devices_fingerprint ON user_devices (fingerprint)`,
    `CREATE INDEX IF NOT EXISTS idx_user_devices_ip          ON user_devices (ip)`,
    `CREATE TABLE IF NOT EXISTS user_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT,
      ip TEXT,
      fingerprint TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_user_sessions_user   ON user_sessions (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_user_sessions_device ON user_sessions (device_id)`,
    `CREATE INDEX IF NOT EXISTS idx_user_sessions_fp     ON user_sessions (fingerprint)`,
    `CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      owner_id TEXT,
      anime_ids TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_collections_owner ON collections (owner_id)`,
    `CREATE TABLE IF NOT EXISTS news (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      time TEXT,
      image TEXT,
      body TEXT NOT NULL DEFAULT '[]',
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_news_time   ON news (time)`,
    `CREATE INDEX IF NOT EXISTS idx_news_pinned ON news (pinned)`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT,
      actor_email TEXT,
      actor_username TEXT,
      actor_avatar TEXT,
      actor_role TEXT,
      action TEXT,
      target TEXT,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_audit_logs_actor   ON audit_logs (actor_id)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_logs_action  ON audit_logs (action)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at)`,
    `CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key TEXT NOT NULL UNIQUE,
      permissions TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS ad_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      anime_id TEXT,
      episode_id TEXT,
      provider TEXT,
      completed INTEGER NOT NULL DEFAULT 0,
      watched_seconds INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ad_logs_user    ON ad_logs (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_ad_logs_created ON ad_logs (created_at)`,
    `CREATE TABLE IF NOT EXISTS unlocks (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      anime_id TEXT NOT NULL,
      episode_id TEXT NOT NULL,
      unlocked_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_unlocks_user  ON unlocks (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_unlocks_anime ON unlocks (anime_id)`,
    `CREATE TABLE IF NOT EXISTS appmeta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // ─── Sponsors ───────────────────────────────────────────────────────
    // Admin-configured full-screen TALL (portrait, ~9:16) sponsor posters.
    // See Sponsor type in src/types.ts. The poster overlay is rendered by
    // SponsorOverlay in App.tsx; it pops up on every fresh site open and
    // stays on screen until the user clicks the always-visible SKIP button
    // (there is NO auto-skip). Clicking the poster opens link_url.
    // granted_at / expires_at define the active window (mirror the
    // premium-user premiumGrantedAt / premiumExpiresAt pattern); outside
    // that window the sponsor is not shown.
    `CREATE TABLE IF NOT EXISTS sponsors (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      link_url TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'portrait',
      custom_width INTEGER,
      custom_height INTEGER,
      image_id TEXT,
      image_ext TEXT,
      granted_at TEXT,
      expires_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sponsors_enabled ON sponsors (enabled)`,
    `INSERT OR IGNORE INTO schema_version (version) VALUES (14)`
  ];
  for (const sql of stmts) {
    try { await client.execute(sql); } catch (err) {
      console.warn("[AniSaw schema] skipped statement:", err?.message || err);
    }
  }

  // -----------------------------------------------------------------------
  //  Premium-role migration: add premium_granted_at + premium_expires_at
  //  columns to the users table for installs created before this feature
  //  shipped. Both columns are nullable TEXT (ISO timestamps).
  // -----------------------------------------------------------------------
  try {
    const userCols = await client.execute("PRAGMA table_info(users)");
    const userColNames = new Set(userCols.rows.map((r) => r.name));
    if (!userColNames.has("premium_granted_at")) {
      await client.execute("ALTER TABLE users ADD COLUMN premium_granted_at TEXT");
      console.log("[AniSaw schema] added column users.premium_granted_at");
    }
    if (!userColNames.has("premium_expires_at")) {
      await client.execute("ALTER TABLE users ADD COLUMN premium_expires_at TEXT");
      console.log("[AniSaw schema] added column users.premium_expires_at");
    }
  } catch (err) {
    console.warn("[AniSaw schema] premium columns migration skipped:", err?.message || err);
  }

  // -----------------------------------------------------------------------
  //  Auto-Add Anime migrations: add the `franchise_key` column to `animes`
  //  if it doesn't exist (for installs created before this feature shipped).
  //  ALTER TABLE ... ADD COLUMN is idempotent-safe via PRAGMA check.
  // -----------------------------------------------------------------------
  try {
    const cols = await client.execute("PRAGMA table_info(animes)");
    const colNames = new Set(cols.rows.map((r) => r.name));
    if (!colNames.has("franchise_key")) {
      await client.execute("ALTER TABLE animes ADD COLUMN franchise_key TEXT");
      console.log("[AniSaw schema] added column animes.franchise_key");
    }
    try {
      await client.execute("CREATE INDEX IF NOT EXISTS idx_animes_franchise ON animes (franchise_key)");
    } catch {}
  } catch (err) {
    console.warn("[AniSaw schema] franchise_key migration skipped:", err?.message || err);
  }

  // -----------------------------------------------------------------------
  //  v27.2 CREDITS COMPLETENESS: `credits_state` on animes stores a small
  // JSON blob { chars, staff, emptyObservations, updatedAt } with each
  // category independently in "not_fetched" | "partial" | "complete" |
  // "verified_empty". It is the persisted record of WHICH half (characters
  // vs staff) still needs enrichment — the fix for "characters but no staff
  // was treated as already enriched".
  // -----------------------------------------------------------------------
  try {
    const credCols = await client.execute("PRAGMA table_info(animes)");
    const credColNames = new Set(credCols.rows.map((r) => r.name));
    if (!credColNames.has("credits_state")) {
      await client.execute("ALTER TABLE animes ADD COLUMN credits_state TEXT");
      console.log("[AniSaw schema] added column animes.credits_state");
    }
  } catch (err) {
    console.warn("[AniSaw schema] credits_state migration skipped:", err?.message || err);
  }

  // -----------------------------------------------------------------------
  //  Sponsor overlay v15 migrations: add `mode`, `custom_width`,
  //  `custom_height` columns to `sponsors` for installs created before
  //  the 3-mode (portrait / wide / custom) sponsor feature shipped.
  //  All three columns are nullable/optional and default sensibly:
  //    mode          TEXT DEFAULT 'portrait'
  //    custom_width  INTEGER (used only when mode = 'custom')
  //    custom_height INTEGER (used only when mode = 'custom')
  //  ALTER TABLE ... ADD COLUMN is idempotent-safe via PRAGMA check.
  // -----------------------------------------------------------------------
  try {
    const sCols = await client.execute("PRAGMA table_info(sponsors)");
    const sColNames = new Set(sCols.rows.map((r) => r.name));
    if (!sColNames.has("mode")) {
      await client.execute("ALTER TABLE sponsors ADD COLUMN mode TEXT NOT NULL DEFAULT 'portrait'");
      console.log("[AniSaw schema] added column sponsors.mode");
    }
    if (!sColNames.has("custom_width")) {
      await client.execute("ALTER TABLE sponsors ADD COLUMN custom_width INTEGER");
      console.log("[AniSaw schema] added column sponsors.custom_width");
    }
    if (!sColNames.has("custom_height")) {
      await client.execute("ALTER TABLE sponsors ADD COLUMN custom_height INTEGER");
      console.log("[AniSaw schema] added column sponsors.custom_height");
    }
    // v17: sponsor image is now stored ON the site under /uploads/sponsors/.
    // `image_id` is the unique random id of the file, `image_ext` is its
    // extension ("png" | "jpg" | "gif" | "webp").  Both nullable so old
    // sponsors (which used data: URLs in image_url) keep working.
    if (!sColNames.has("image_id")) {
      await client.execute("ALTER TABLE sponsors ADD COLUMN image_id TEXT");
      console.log("[AniSaw schema] added column sponsors.image_id");
    }
    if (!sColNames.has("image_ext")) {
      await client.execute("ALTER TABLE sponsors ADD COLUMN image_ext TEXT");
      console.log("[AniSaw schema] added column sponsors.image_ext");
    }
  } catch (err) {
    console.warn("[AniSaw schema] sponsor columns migration skipped:", err?.message || err);
  }
}

// v12.3: Cache the last known connection status so /api/db/status returns
// INSTANTLY without waiting for a SELECT 1 round-trip on every poll.
let lastPingResult = { connected: false, latencyMs: 0, mode: "file", ts: 0 };
const PING_CACHE_MS = 2000;

