// =============================================================================
//  AniSaw v14 — File-based SQLite (data.db) edition
// -----------------------------------------------------------------------------
//  CHANGE FROM v13:
//    • Turso / cloud libSQL REMOVED.  No network DB, no auth token, no
//      turso-config.json, no .env TURSO_URL / TURSO_TOKEN.
//    • The ONLY database is a local file:  ./data.db  (created on first run).
//    • The frontend's localStorage cache ("temp memory database") is also
//      gone — the server's data.db is the single source of truth.  When
//      data.db changes (password, email, anime list, settings, …) the next
//      /api/data read reflects it on the website automatically.
//    • Login (offline mode) is fixed:
//        - If the browser has a saved session token, /api/auth/verify is
//          tried first.  If it fails because the server is briefly
//          unreachable, the cached user id in localStorage is kept (no
//          forced logout).
//        - If /api/auth/login is unreachable, the legacy local-only check
//          against the cached user list is used (true offline login).
// =============================================================================

import "dotenv/config";
import http from "node:http";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";
import { Client, GatewayIntentBits } from "discord.js";
import nodemailer from "nodemailer";
import { createClient } from "@libsql/client";
import { verify as otpVerify } from "otplib";

// MegaPlay scraper modules — merged from tool.zip so Ani AI can add/update
// anime by title and embed the MegaPlay player on the watch page.
import {
  searchAnimeCombined,
  searchJikanByTitle,
  searchAniListByTitle,
  getAniListByMalId,
  getSeasonsByMalId,
  probeMegaPlayEpisode,
  probeMegaPlayEpisodeCount,
  quickProbeMegaPlay,
  parseCommand,
} from "./lib/scraper.js";
import { buildMegaPlayUrl, buildMegaPlayUrlAniList } from "./lib/megaplay.js";
import { fetchRecentAnime, findAnikotoByMalId } from "./lib/anikoto.js";
import {
  addAnimeByTitle,
  addAnimeWithSeasons,
  updateAnime,
  updateAllAnime,
  toAnisawAnime,
} from "./lib/importer.js";

// Auto Add Anime — ported from the standalone "anime-site" tool.
// Provides the long-running background importer + SSE log stream + toggle
// persistence used by the new "Auto Add Anime" admin page.
import {
  startAutoAdd,
  stopAutoAdd,
  getAutoAddState,
  refreshAutoAddStateFromDb,
  onAutoAddProgress,
  isAutoAddEnabled,
  setAutoAddEnabled,
  hasResumePoint,
  clearResume,
  clearLibrary,
  clearLogs,
  getLogs,
  onLog,
  addAnime,
  maybeAutoResumeOnBoot,
} from "./lib/auto-add.js";
import { setDbClient as autoAddSetDbClient } from "./lib/auto-add-db.js";
import { setAppmetaClient as autoAddSetAppmetaClient } from "./lib/auto-add.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "dist");
const port = Number(process.env.PORT || 8080);

// ---------------------------------------------------------------------------
//  File-based SQLite database (data.db)
// ---------------------------------------------------------------------------
//  The single source of truth.  Created automatically on first run via
//  CREATE TABLE IF NOT EXISTS statements in initSchema() below.
//
//  Location:  <project_root>/data.db   (same dir as package.json)
//
//  Back it up by copying this one file.  Delete it to reset everything.
// ---------------------------------------------------------------------------
const dbFile = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.resolve(__dirname, "..", "data.db");

// Path to database.sql - served at /api/db/schema.sql and executed at startup.
const schemaSqlFile = path.resolve(__dirname, "..", "database.sql");

let discordStatus = "Offline";
let discordClient = null;
const otpStore = new Map(); // 5-minute OTP codes — intentionally in-memory only

// ---------- libsql client (file: URL = local SQLite, no network) ----------
let dbClient = null;
let currentMode = "file"; // always "file" now

function getDbClient() {
  if (dbClient) return dbClient;
  // libsql client supports file: URLs natively — no HTTP, no auth token,
  // pure local disk I/O.  This is what makes data.db truly "file-based".
  dbClient = createClient({ url: `file:${dbFile}` });
  currentMode = "file";
  return dbClient;
}

// ---------- Schema initialisation ----------
// All tables are CREATE TABLE IF NOT EXISTS, so this is safe to run on every
// startup. The same statements live in database.sql for manual inspection.
async function initSchema() {
  const client = getDbClient();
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
    // Admin-configured spoiler / popup system. See Sponsor type in
    // src/types.ts. The popup is rendered by SpoilerPopup (via
    // SponsorOverlay) in App.tsx. v16 adds: subtitle, poster_url, gif_url,
    // video_url, background_color, button_text, button_link,
    // secondary_button_text, secondary_button_link, guide_items (JSON),
    // priority, show_once, auto_close_seconds, enable_animation,
    // mobile_layout, display_locations (JSON). granted_at / expires_at
    // define the active window (mirror the premium-user pattern).
    `CREATE TABLE IF NOT EXISTS sponsors (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      link_url TEXT NOT NULL DEFAULT '',
      granted_at TEXT,
      expires_at TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // v16 migrations: add the new spoiler columns to existing databases.
    // SQLite's ALTER TABLE ADD COLUMN is idempotent-safe via try/catch
    // (it errors if the column already exists, which we ignore).
    `ALTER TABLE sponsors ADD COLUMN subtitle TEXT`,
    `ALTER TABLE sponsors ADD COLUMN poster_url TEXT`,
    `ALTER TABLE sponsors ADD COLUMN gif_url TEXT`,
    `ALTER TABLE sponsors ADD COLUMN video_url TEXT`,
    `ALTER TABLE sponsors ADD COLUMN background_color TEXT`,
    `ALTER TABLE sponsors ADD COLUMN button_text TEXT`,
    `ALTER TABLE sponsors ADD COLUMN button_link TEXT`,
    `ALTER TABLE sponsors ADD COLUMN secondary_button_text TEXT`,
    `ALTER TABLE sponsors ADD COLUMN secondary_button_link TEXT`,
    `ALTER TABLE sponsors ADD COLUMN guide_items TEXT`,
    `ALTER TABLE sponsors ADD COLUMN priority INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE sponsors ADD COLUMN show_once INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE sponsors ADD COLUMN auto_close_seconds INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE sponsors ADD COLUMN enable_animation INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE sponsors ADD COLUMN mobile_layout INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE sponsors ADD COLUMN display_locations TEXT`,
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
}

// v12.3: Cache the last known connection status so /api/db/status returns
// INSTANTLY without waiting for a SELECT 1 round-trip on every poll.
let lastPingResult = { connected: false, latencyMs: 0, mode: "file", ts: 0 };
const PING_CACHE_MS = 2000;

async function pingDb() {
  const now = Date.now();
  if (now - lastPingResult.ts < PING_CACHE_MS) {
    return { connected: lastPingResult.connected, latencyMs: lastPingResult.latencyMs, mode: lastPingResult.mode };
  }
  try {
    const client = getDbClient();
    const start = Date.now();
    await client.execute("SELECT 1");
    const result = { connected: true, latencyMs: Date.now() - start, mode: currentMode };
    lastPingResult = { ...result, ts: now };
    return result;
  } catch (err) {
    const result = { connected: false, error: err?.message || "Database connection failed.", mode: currentMode };
    lastPingResult = { connected: false, latencyMs: 0, mode: currentMode, ts: now };
    return result;
  }
}

// ---------- Read app data from NORMALIZED TABLES (not appdata) ----------
async function readStoredData() {
  const client = getDbClient();

  // Check ALL major tables in parallel.
  const [animeCountRes, userCountRes, collCountRes, newsCountRes, metaCountRes] = await Promise.all([
    client.execute("SELECT COUNT(*) as c FROM animes").catch(() => ({ rows: [{ c: 0 }] })),
    client.execute("SELECT COUNT(*) as c FROM users").catch(() => ({ rows: [{ c: 0 }] })),
    client.execute("SELECT COUNT(*) as c FROM collections").catch(() => ({ rows: [{ c: 0 }] })),
    client.execute("SELECT COUNT(*) as c FROM news").catch(() => ({ rows: [{ c: 0 }] })),
    client.execute("SELECT COUNT(*) as c FROM appmeta").catch(() => ({ rows: [{ c: 0 }] })),
  ]);
  const animeCount = Number(animeCountRes.rows[0]?.c || 0);
  const userCount  = Number(userCountRes.rows[0]?.c || 0);
  const collCount  = Number(collCountRes.rows[0]?.c || 0);
  const newsCount  = Number(newsCountRes.rows[0]?.c || 0);
  const metaCount  = Number(metaCountRes.rows[0]?.c || 0);
  const hasAnyData = animeCount > 0 || userCount > 0 || collCount > 0 || newsCount > 0 || metaCount > 0;

  if (!hasAnyData) {
    // All normalized tables are empty. Check if there's legacy data in
    // appdata (from v12.0/v12.1) that needs to be migrated.
    const appdataResult = await client.execute("SELECT data FROM appdata WHERE id = 1").catch(() => ({ rows: [] }));
    if (appdataResult.rows.length > 0) {
      const text = typeof appdataResult.rows[0].data === "string"
        ? appdataResult.rows[0].data
        : String(appdataResult.rows[0].data || "");
      try {
        const data = JSON.parse(text);
        await writeToTables(client, data);
        await client.execute("DELETE FROM appdata WHERE id = 1").catch(() => {});
        console.log("[AniSaw] Migrated data from appdata to normalized tables");
        return data;
      } catch (err) {
        console.warn("[AniSaw] Failed to migrate appdata:", err?.message);
        return JSON.parse(text);
      }
    }
    return null; // No data anywhere — genuinely a fresh DB
  }

  return await readFromTables(client);
}

// Reconstruct AppData from the normalized tables.
async function readFromTables(client) {
  const [animesRes, usersRes, collectionsRes, newsRes, apiKeysRes,
         adLogsRes, auditLogsRes, unlocksRes, appmetaRes, sponsorsRes] = await Promise.all([
    client.execute("SELECT * FROM animes ORDER BY title"),
    client.execute("SELECT * FROM users ORDER BY created_at"),
    client.execute("SELECT * FROM collections ORDER BY title"),
    client.execute("SELECT * FROM news ORDER BY time DESC"),
    client.execute("SELECT * FROM api_keys ORDER BY created_at"),
    client.execute("SELECT * FROM ad_logs ORDER BY created_at DESC LIMIT 500"),
    client.execute("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 500"),
    client.execute("SELECT * FROM unlocks ORDER BY unlocked_at DESC"),
    client.execute("SELECT key, value FROM appmeta"),
    client.execute("SELECT * FROM sponsors ORDER BY created_at DESC").catch(() => ({ rows: [] })),
  ]);

  const meta = {};
  for (const row of appmetaRes.rows) {
    try { meta[String(row.key)] = JSON.parse(String(row.value)); } catch {}
  }

  // ─── Premium expiry enforcement ─────────────────────────────────────
  // Auto-revert any "premium user" whose premiumExpiresAt has passed back
  // to "free user". This runs on every read so expiry fires server-side
  // even if the user never logs in. We collect the IDs that need updating
  // and persist the change in a single batch after assembling the response.
  const nowMs = Date.now();
  const expiredIds = [];
  const users = usersRes.rows.map(parseUserRow).map((u) => {
    if (u.role === "premium user" && u.premiumExpiresAt) {
      const expMs = new Date(u.premiumExpiresAt).getTime();
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        expiredIds.push(u.id);
        return { ...u, role: "free user", premiumGrantedAt: undefined, premiumExpiresAt: undefined };
      }
    }
    return u;
  });
  if (expiredIds.length > 0) {
    try {
      await client.batch(
        expiredIds.map((id) => ({
          sql: `UPDATE users SET role = 'free user', premium_granted_at = NULL, premium_expires_at = NULL, updated_at = ? WHERE id = ?`,
          args: [new Date().toISOString(), id],
        })),
        "write"
      );
      console.log(`[AniSaw] Premium expired for ${expiredIds.length} user(s); reverted to free user.`);
    } catch (err) {
      console.warn("[AniSaw] Failed to persist premium expiry:", err?.message || err);
    }
  }

  return {
    animes: animesRes.rows.map(parseAnimeRow),
    users,
    collections: collectionsRes.rows.map(parseCollectionRow),
    news: newsRes.rows.map(parseNewsRow),
    sponsors: sponsorsRes.rows.map(parseSponsorRow),
    apiKeys: apiKeysRes.rows.map(parseApiKeyRow),
    adLogs: adLogsRes.rows.map(parseAdLogRow),
    auditLogs: auditLogsRes.rows.map(parseAuditLogRow),
    unlocks: unlocksRes.rows.map(parseUnlockRow),
    settings: meta.settings || null,
    ai: meta.ai || null,
    ads: meta.ads || null,
    database: meta.database || null,
    discord: meta.discord || null,
    email: meta.email || null,
    adAnalytics: meta.adAnalytics || null,
  };
}

// ---------- Row parsers (DB row -> AppData object) ----------

function safeJson(text, fallback) {
  try {
    if (text === null || text === undefined) return fallback;
    const s = typeof text === "string" ? text : String(text);
    return s === "" ? fallback : JSON.parse(s);
  } catch { return fallback; }
}

function parseAnimeRow(r) {
  return {
    id: String(r.id || ""),
    anilistId: r.anilist_id || undefined,
    malId: r.mal_id || undefined,
    format: String(r.format || "TV"),
    season: r.season || "",
    seasonYear: r.season_year || undefined,
    parentSeriesId: r.parent_series_id || undefined,
    title: String(r.title || ""),
    year: Number(r.year) || 0,
    studio: r.studio || undefined,
    genre: String(r.genre || ""),
    genres: safeJson(r.genres, []),
    tags: safeJson(r.tags, []),
    rating: Number(r.rating) || 0,
    status: String(r.status || ""),
    poster: String(r.poster || ""),
    banner: String(r.banner || ""),
    synopsis: String(r.synopsis || ""),
    staff: safeJson(r.staff, []),
    characters: safeJson(r.characters, []),
    seasons: safeJson(r.seasons, []),
  };
}

function parseUserRow(r) {
  return {
    id: String(r.id || ""),
    customId: r.custom_id || undefined,
    email: String(r.email || ""),
    username: String(r.username || ""),
    fullName: r.full_name || undefined,
    role: String(r.role || "free user"),
    passwordHash: String(r.password_hash || ""),
    emailVerified: Boolean(r.email_verified),
    twoFactorEnabled: Boolean(r.two_factor_enabled),
    twoFactorSecret: r.two_factor_secret || undefined,
    avatarUrl: r.avatar_url || undefined,
    bannerUrl: r.banner_url || undefined,
    bannerSize: r.banner_size || undefined,
    watching: safeJson(r.watching, []),
    toWatch: safeJson(r.to_watch, []),
    watched: safeJson(r.watched, []),
    favorites: safeJson(r.favorites, []),
    watchHistory: safeJson(r.watch_history, []),
    following: safeJson(r.following, []),
    followers: safeJson(r.followers, []),
    premiumGrantedAt: r.premium_granted_at || undefined,
    premiumExpiresAt: r.premium_expires_at || undefined,
  };
}

function parseSponsorRow(r) {
  // v16: parse all spoiler fields. Old rows missing the new columns will
  // have undefined for the optional fields, which the frontend handles.
  let guideItems = undefined;
  try {
    if (r.guide_items) guideItems = JSON.parse(r.guide_items);
  } catch { guideItems = undefined; }
  let displayLocations = undefined;
  try {
    if (r.display_locations) displayLocations = JSON.parse(r.display_locations);
  } catch { displayLocations = undefined; }
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    imageUrl: String(r.image_url || ""),
    linkUrl: String(r.link_url || ""),
    grantedAt: r.granted_at || undefined,
    expiresAt: r.expires_at || undefined,
    enabled: Boolean(r.enabled),
    createdAt: String(r.created_at || ""),
    // v16 spoiler fields
    subtitle: r.subtitle || undefined,
    posterUrl: r.poster_url || undefined,
    gifUrl: r.gif_url || undefined,
    videoUrl: r.video_url || undefined,
    backgroundColor: r.background_color || undefined,
    buttonText: r.button_text || undefined,
    buttonLink: r.button_link || undefined,
    secondaryButtonText: r.secondary_button_text || undefined,
    secondaryButtonLink: r.secondary_button_link || undefined,
    guideItems,
    priority: Number(r.priority) || 1,
    showOnce: Boolean(r.show_once),
    autoCloseSeconds: Number(r.auto_close_seconds) || 0,
    enableAnimation: r.enable_animation === null || r.enable_animation === undefined ? true : Boolean(r.enable_animation),
    mobileLayout: Boolean(r.mobile_layout),
    displayLocations,
  };
}

function parseCollectionRow(r) {
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    description: String(r.description || ""),
    ownerId: r.owner_id || undefined,
    animeIds: safeJson(r.anime_ids, []),
  };
}

function parseNewsRow(r) {
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    time: r.time || undefined,
    image: r.image || undefined,
    body: safeJson(r.body, []),
    pinned: Boolean(r.pinned),
  };
}

function parseApiKeyRow(r) {
  return {
    id: String(r.id || ""),
    name: String(r.name || ""),
    key: String(r.key || ""),
    permissions: safeJson(r.permissions, []),
    createdAt: String(r.created_at || ""),
  };
}

function parseAdLogRow(r) {
  return {
    id: String(r.id || ""),
    userId: r.user_id || undefined,
    animeId: r.anime_id || undefined,
    episodeId: r.episode_id || undefined,
    provider: String(r.provider || ""),
    completed: Boolean(r.completed),
    watchedSeconds: Number(r.watched_seconds) || 0,
    createdAt: String(r.created_at || ""),
  };
}

function parseAuditLogRow(r) {
  return {
    id: String(r.id || ""),
    actorId: r.actor_id || undefined,
    actorEmail: r.actor_email || undefined,
    actorUsername: r.actor_username || undefined,
    actorAvatar: r.actor_avatar || undefined,
    actorRole: String(r.actor_role || ""),
    action: String(r.action || ""),
    target: String(r.target || ""),
    details: String(r.details || ""),
    createdAt: String(r.created_at || ""),
  };
}

function parseUnlockRow(r) {
  return {
    id: String(r.id || ""),
    userId: String(r.user_id || ""),
    animeId: String(r.anime_id || ""),
    episodeId: String(r.episode_id || ""),
    unlockedAt: String(r.unlocked_at || ""),
  };
}

// ---------- Write app data to NORMALIZED TABLES ----------
async function writeStoredData(data) {
  const client = getDbClient();
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  await writeToTables(client, data);
  lastStats = null;
  lastStatsTs = 0;
  lastPingResult = { connected: true, latencyMs: 0, mode: currentMode, ts: Date.now() };
  return bytes;
}

// Write AppData to normalized tables. Uses SELECT+diff to find rows to
// DELETE (handles CASCADE correctly), then UPSERTs all incoming rows.
async function writeToTables(client, data) {
  const now = new Date().toISOString();
  const animes = Array.isArray(data?.animes) ? data.animes : [];
  const users  = Array.isArray(data?.users)  ? data.users  : [];
  const collections = Array.isArray(data?.collections) ? data.collections : [];
  const news = Array.isArray(data?.news) ? data.news : [];
  const sponsors = Array.isArray(data?.sponsors) ? data.sponsors : [];
  const apiKeys = Array.isArray(data?.apiKeys) ? data.apiKeys : [];
  const adLogs = Array.isArray(data?.adLogs) ? data.adLogs : [];
  const auditLogs = Array.isArray(data?.auditLogs) ? data.auditLogs : [];
  const unlocks = Array.isArray(data?.unlocks) ? data.unlocks : [];

  const [exAnimes, exUsers, exColl, exNews, exApi, exUnlock, exSponsors] = await Promise.all([
    client.execute("SELECT id FROM animes"),
    client.execute("SELECT id FROM users"),
    client.execute("SELECT id FROM collections"),
    client.execute("SELECT id FROM news"),
    client.execute("SELECT id FROM api_keys"),
    client.execute("SELECT id FROM unlocks"),
    client.execute("SELECT id FROM sponsors").catch(() => ({ rows: [] })),
  ]);

  const inAnimeIds  = new Set(animes.map(a => String(a.id ?? "")));
  const inUserIds   = new Set(users.map(u => String(u.id ?? "")));
  const inCollIds   = new Set(collections.map(c => String(c.id ?? "")));
  const inNewsIds   = new Set(news.map(n => String(n.id ?? "")));
  const inApiIds    = new Set(apiKeys.map(k => String(k.id ?? "")));
  const inUnlockIds = new Set(unlocks.map(u => String(u.id ?? "")));
  const inSponsorIds = new Set(sponsors.map(s => String(s.id ?? "")));

  // v16 CRITICAL FIX: Do NOT auto-delete anime that are missing from the
  // incoming list.  The Auto Add Anime background importer adds anime
  // directly to data.db WITHOUT going through the frontend.  If the
  // frontend's state is stale (doesn't include the newly imported anime)
  // and the user triggers a commit() (e.g. editing settings, adding news),
  // the old code would DELETE every anime in the DB that wasn't in the
  // frontend's stale list — wiping out the background importer's work.
  //
  // Anime deletion is now handled exclusively by the explicit
  // POST /api/anime/delete endpoint (called by the admin's "Delete Anime"
  // button).  The full-sync delete behaviour is kept for users, collections,
  // news, api_keys, and unlocks because those are only ever modified
  // through the frontend.
  const delAnimes  = [];  // <-- NO LONGER auto-deleted
  const delUsers   = exUsers.rows.filter(r => !inUserIds.has(String(r.id))).map(r => String(r.id));
  const delColl    = exColl.rows.filter(r => !inCollIds.has(String(r.id))).map(r => String(r.id));
  const delNews    = exNews.rows.filter(r => !inNewsIds.has(String(r.id))).map(r => String(r.id));
  const delApi     = exApi.rows.filter(r => !inApiIds.has(String(r.id))).map(r => String(r.id));
  const delUnlock  = exUnlock.rows.filter(r => !inUnlockIds.has(String(r.id))).map(r => String(r.id));
  const delSponsors = exSponsors.rows.filter(r => !inSponsorIds.has(String(r.id))).map(r => String(r.id));

  const batch = [];

  // --- Animes: UPSERT only (no auto-delete — see comment above) ---
  // CRITICAL FIX (v17): staff + characters use CONDITIONAL UPSERT.
  // The frontend commit() can be triggered by ANY admin action (settings edit,
  // news add, user update, watchlist toggle, etc.). If the frontend's state
  // is stale (loaded BEFORE Auto-Add Anime enriched the record), the
  // frontend's stale empty/partial staff+characters would OVERWRITE the DB's
  // complete data — destroying the Auto-Add importer's work.
  //
  // The conditional UPSERT below preserves the DB's existing staff/characters
  // when the incoming value is empty OR smaller than what's already stored.
  // This makes AniList the source of truth: once a complete list is in the
  // DB, no stale frontend state can overwrite it with a smaller list.
  for (const id of delAnimes) batch.push({ sql: "DELETE FROM animes WHERE id = ?", args: [id] });
  for (const a of animes) {
    batch.push({
      sql: `INSERT INTO animes (id, anilist_id, mal_id, format, season, season_year, parent_series_id,
              title, year, studio, genre, genres, tags, rating, status, poster, banner, synopsis,
              staff, characters, seasons, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              anilist_id=excluded.anilist_id, mal_id=excluded.mal_id, format=excluded.format,
              season=excluded.season, season_year=excluded.season_year, parent_series_id=excluded.parent_series_id,
              title=excluded.title, year=excluded.year, studio=excluded.studio, genre=excluded.genre,
              genres=excluded.genres, tags=excluded.tags, rating=excluded.rating, status=excluded.status,
              poster=CASE WHEN excluded.poster != '' THEN excluded.poster ELSE animes.poster END,
              banner=CASE WHEN excluded.banner != '' THEN excluded.banner ELSE animes.banner END,
              synopsis=CASE WHEN excluded.synopsis != '' THEN excluded.synopsis ELSE animes.synopsis END,
              staff=CASE
                      WHEN excluded.staff IS NULL OR excluded.staff = '[]' THEN animes.staff
                      WHEN animes.staff IS NULL OR animes.staff = '[]' THEN excluded.staff
                      WHEN json_array_length(excluded.staff) >= json_array_length(animes.staff) THEN excluded.staff
                      ELSE animes.staff
                    END,
              characters=CASE
                      WHEN excluded.characters IS NULL OR excluded.characters = '[]' THEN animes.characters
                      WHEN animes.characters IS NULL OR animes.characters = '[]' THEN excluded.characters
                      WHEN json_array_length(excluded.characters) >= json_array_length(animes.characters) THEN excluded.characters
                      ELSE animes.characters
                    END,
              seasons=excluded.seasons,
              updated_at=excluded.updated_at`,
      args: [
        String(a.id ?? ""), String(a.anilistId ?? ""), String(a.malId ?? ""),
        String(a.format ?? ""), a.season ?? null, a.seasonYear ?? null, a.parentSeriesId ?? null,
        String(a.title ?? ""), a.year ?? null, a.studio ?? null, a.genre ?? null,
        JSON.stringify(a.genres ?? []), JSON.stringify(a.tags ?? []),
        Number(a.rating ?? 0), String(a.status ?? ""), String(a.poster ?? ""), String(a.banner ?? ""),
        String(a.synopsis ?? ""), JSON.stringify(a.staff ?? []), JSON.stringify(a.characters ?? []),
        JSON.stringify(a.seasons ?? []), now
      ]
    });
  }

  // --- Users: delete missing (CASCADE removes devices/sessions) + upsert all ---
  for (const id of delUsers) batch.push({ sql: "DELETE FROM users WHERE id = ?", args: [id] });
  for (const u of users) {
    batch.push({
      sql: `INSERT INTO users (id, custom_id, email, username, full_name, role, password_hash,
              email_verified, two_factor_enabled, two_factor_secret, avatar_url, banner_url, banner_size,
              watching, to_watch, watched, favorites, watch_history, following, followers,
              premium_granted_at, premium_expires_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              custom_id=excluded.custom_id, email=excluded.email, username=excluded.username,
              full_name=excluded.full_name, role=excluded.role, password_hash=excluded.password_hash,
              email_verified=excluded.email_verified, two_factor_enabled=excluded.two_factor_enabled,
              two_factor_secret=excluded.two_factor_secret, avatar_url=excluded.avatar_url,
              banner_url=excluded.banner_url, banner_size=excluded.banner_size,
              watching=excluded.watching, to_watch=excluded.to_watch, watched=excluded.watched,
              favorites=excluded.favorites, watch_history=excluded.watch_history,
              following=excluded.following, followers=excluded.followers,
              premium_granted_at=excluded.premium_granted_at, premium_expires_at=excluded.premium_expires_at,
              updated_at=excluded.updated_at`,
      args: [
        String(u.id ?? ""), String(u.customId ?? ""), String(u.email ?? "").toLowerCase(),
        String(u.username ?? ""), u.fullName ?? null, String(u.role ?? "free user"),
        String(u.passwordHash ?? ""), u.emailVerified ? 1 : 0, u.twoFactorEnabled ? 1 : 0,
        u.twoFactorSecret ?? null, u.avatarUrl ?? null, u.bannerUrl ?? null, u.bannerSize ?? null,
        JSON.stringify(u.watching ?? []), JSON.stringify(u.toWatch ?? []),
        JSON.stringify(u.watched ?? []), JSON.stringify(u.favorites ?? []),
        JSON.stringify(u.watchHistory ?? []), JSON.stringify(u.following ?? []),
        JSON.stringify(u.followers ?? []), u.premiumGrantedAt ?? null, u.premiumExpiresAt ?? null, now
      ]
    });
  }

  // --- Collections ---
  for (const id of delColl) batch.push({ sql: "DELETE FROM collections WHERE id = ?", args: [id] });
  for (const c of collections) {
    batch.push({
      sql: `INSERT INTO collections (id, title, description, owner_id, anime_ids, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, description=excluded.description, owner_id=excluded.owner_id,
              anime_ids=excluded.anime_ids, updated_at=excluded.updated_at`,
      args: [
        String(c.id ?? ""), String(c.title ?? ""), String(c.description ?? ""),
        c.ownerId ?? null, JSON.stringify(c.animeIds ?? []), now
      ]
    });
  }

  // --- News ---
  for (const id of delNews) batch.push({ sql: "DELETE FROM news WHERE id = ?", args: [id] });
  for (const n of news) {
    batch.push({
      sql: `INSERT INTO news (id, title, time, image, body, pinned, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, time=excluded.time, image=excluded.image,
              body=excluded.body, pinned=excluded.pinned, updated_at=excluded.updated_at`,
      args: [
        String(n.id ?? ""), String(n.title ?? ""), n.time ?? null,
        n.image ?? null, JSON.stringify(n.body ?? []), n.pinned ? 1 : 0, now
      ]
    });
  }

  // --- Sponsors ---
  // v16 spoiler/popup system. The full field set is persisted here. JSON
  // fields (guide_items, display_locations) are stringified. Booleans are
  // stored as 0/1. The image_url / link_url columns are kept for backward
  // compat with old rows; button_link is the preferred action link going
  // forward (the frontend falls back to link_url if button_link is empty).
  for (const id of delSponsors) batch.push({ sql: "DELETE FROM sponsors WHERE id = ?", args: [id] });
  for (const s of sponsors) {
    batch.push({
      sql: `INSERT INTO sponsors (
              id, title, image_url, link_url, granted_at, expires_at, enabled, created_at, updated_at,
              subtitle, poster_url, gif_url, video_url, background_color,
              button_text, button_link, secondary_button_text, secondary_button_link,
              guide_items, priority, show_once, auto_close_seconds, enable_animation, mobile_layout, display_locations
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, image_url=excluded.image_url, link_url=excluded.link_url,
              granted_at=excluded.granted_at, expires_at=excluded.expires_at,
              enabled=excluded.enabled, updated_at=excluded.updated_at,
              subtitle=excluded.subtitle, poster_url=excluded.poster_url, gif_url=excluded.gif_url,
              video_url=excluded.video_url, background_color=excluded.background_color,
              button_text=excluded.button_text, button_link=excluded.button_link,
              secondary_button_text=excluded.secondary_button_text, secondary_button_link=excluded.secondary_button_link,
              guide_items=excluded.guide_items, priority=excluded.priority, show_once=excluded.show_once,
              auto_close_seconds=excluded.auto_close_seconds, enable_animation=excluded.enable_animation,
              mobile_layout=excluded.mobile_layout, display_locations=excluded.display_locations`,
      args: [
        String(s.id ?? ""), String(s.title ?? ""), String(s.imageUrl ?? ""), String(s.linkUrl ?? ""),
        s.grantedAt ?? null, s.expiresAt ?? null, s.enabled ? 1 : 0,
        String(s.createdAt ?? now), now,
        // v16 fields
        s.subtitle ?? null, s.posterUrl ?? null, s.gifUrl ?? null, s.videoUrl ?? null,
        s.backgroundColor ?? null,
        s.buttonText ?? null, s.buttonLink ?? null,
        s.secondaryButtonText ?? null, s.secondaryButtonLink ?? null,
        Array.isArray(s.guideItems) ? JSON.stringify(s.guideItems) : null,
        Math.max(1, Number(s.priority) || 1),
        s.showOnce ? 1 : 0,
        Math.max(0, Number(s.autoCloseSeconds) || 0),
        (s.enableAnimation === false) ? 0 : 1,
        s.mobileLayout ? 1 : 0,
        Array.isArray(s.displayLocations) ? JSON.stringify(s.displayLocations) : null,
      ]
    });
  }

  // --- API Keys ---
  for (const id of delApi) batch.push({ sql: "DELETE FROM api_keys WHERE id = ?", args: [id] });
  for (const k of apiKeys) {
    batch.push({
      sql: `INSERT INTO api_keys (id, name, key, permissions)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name=excluded.name, key=excluded.key, permissions=excluded.permissions`,
      args: [
        String(k.id ?? ""), String(k.name ?? ""), String(k.key ?? ""),
        JSON.stringify(k.permissions ?? [])
      ]
    });
  }

  // --- Unlocks ---
  for (const id of delUnlock) batch.push({ sql: "DELETE FROM unlocks WHERE id = ?", args: [id] });
  for (const un of unlocks) {
    batch.push({
      sql: `INSERT OR IGNORE INTO unlocks (id, user_id, anime_id, episode_id, unlocked_at)
            VALUES (?, ?, ?, ?, ?)`,
      args: [
        String(un.id ?? ""), String(un.userId ?? ""), String(un.animeId ?? ""),
        String(un.episodeId ?? ""), String(un.unlockedAt ?? now)
      ]
    });
  }

  // --- Ad Logs (append-only — INSERT OR IGNORE) ---
  for (const al of adLogs) {
    batch.push({
      sql: `INSERT OR IGNORE INTO ad_logs (id, user_id, anime_id, episode_id, provider, completed, watched_seconds, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        String(al.id ?? ""), al.userId ?? null, al.animeId ?? null, al.episodeId ?? null,
        String(al.provider ?? ""), al.completed ? 1 : 0, Number(al.watchedSeconds ?? 0),
        String(al.createdAt ?? now)
      ]
    });
  }

  // --- Audit Logs (append-only) ---
  for (const al of auditLogs) {
    batch.push({
      sql: `INSERT OR IGNORE INTO audit_logs (id, actor_id, actor_email, actor_username, actor_avatar, actor_role, action, target, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        String(al.id ?? ""), al.actorId ?? null, al.actorEmail ?? null,
        al.actorUsername ?? null, al.actorAvatar ?? null, String(al.actorRole ?? ""),
        String(al.action ?? ""), String(al.target ?? ""), String(al.details ?? ""),
        String(al.createdAt ?? now)
      ]
    });
  }

  // --- AppMeta (UPSERT) ---
  const metaKeys = ["settings", "ai", "ads", "database", "discord", "email", "adAnalytics"];
  for (const key of metaKeys) {
    if (data?.[key] !== undefined) {
      batch.push({
        sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        args: [key, JSON.stringify(data[key]), now]
      });
    }
  }

  // Execute in chunks of 80 (safe under libsql batch limit)
  const CHUNK_SIZE = 80;
  for (let i = 0; i < batch.length; i += CHUNK_SIZE) {
    const chunk = batch.slice(i, i + CHUNK_SIZE);
    try {
      await client.batch(chunk, "write");
    } catch (err) {
      console.warn(`[AniSaw] writeToTables batch ${i}-${i + chunk.length} failed:`, err?.message || err);
      throw err;
    }
  }
}

// ---------- Auth helpers ----------

function sha256hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function newToken() {
  return randomBytes(32).toString("hex");
}

function deriveDeviceId(userId, fingerprint) {
  return `dev-${sha256hex(`${userId}|${fingerprint}`).slice(0, 24)}`;
}

function parseDeviceName(ua) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /CriOS\//.test(ua) ? "Chrome (iOS)"
    : /FxiOS\//.test(ua) ? "Firefox (iOS)"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari"
    : "Browser";
  const os = /Windows NT 10/.test(ua) ? "Windows 10/11"
    : /Windows NT 6\.3/.test(ua) ? "Windows 8.1"
    : /Windows NT 6\.2/.test(ua) ? "Windows 8"
    : /Windows NT 6\.1/.test(ua) ? "Windows 7"
    : /Windows NT/.test(ua) ? "Windows"
    : /iPhone OS 1[7-9]/.test(ua) ? "iOS 17+"
    : /iPhone OS 1[0-6]/.test(ua) ? "iOS"
    : /iPhone/.test(ua) ? "iOS"
    : /iPad/.test(ua) ? "iPadOS"
    : /Mac OS X 1[0-4]/.test(ua) ? "macOS"
    : /Mac OS X/.test(ua) ? "macOS"
    : /Android 1[0-4]/.test(ua) ? `Android ${ua.match(/Android (\d+)/)?.[1] || ""}`
    : /Android/.test(ua) ? "Android"
    : /CrOS/.test(ua) ? "Chrome OS"
    : /Linux/.test(ua) ? "Linux"
    : "Unknown OS";
  return `${browser} on ${os}`;
}

function clientIp(req) {
  const headers = [
    "cf-connecting-ip", "x-client-ip", "x-real-ip", "true-client-ip",
    "x-forwarded-for", "x-forwarded", "forwarded-for", "forwarded",
    "x-cluster-client-ip",
  ];
  for (const header of headers) {
    const value = req.headers[header];
    if (typeof value === "string" && value.trim()) {
      const ip = value.split(",")[0].trim();
      if (ip && ip !== "unknown") return ip;
    }
    if (Array.isArray(value) && value.length && String(value[0]).trim()) {
      return String(value[0]).trim();
    }
  }
  if (req.socket?.remoteAddress) {
    return req.socket.remoteAddress.replace(/^::ffff:/, "");
  }
  return "unknown";
}

async function recordDevice(client, { userId, fingerprint, userAgent, mac, ip }) {
  const deviceId = deriveDeviceId(userId, fingerprint);
  const deviceName = parseDeviceName(userAgent);
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO user_devices (id, user_id, ip, mac, fingerprint, user_agent, device_name, last_seen_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            ip=excluded.ip, mac=excluded.mac, user_agent=excluded.user_agent,
            device_name=excluded.device_name, last_seen_at=excluded.last_seen_at`,
    args: [deviceId, userId, ip, mac || "hidden-by-browser", fingerprint, userAgent || "", deviceName, now, now]
  });
  return { id: deviceId, userId, ip, mac: mac || "hidden-by-browser", fingerprint, userAgent, deviceName, lastSeenAt: now };
}

// ---------- Stats ----------

let lastStats = null;
let lastStatsTs = 0;
const STATS_CACHE_MS = 2000;

async function getDbStats() {
  const now = Date.now();
  if (lastStats && now - lastStatsTs < STATS_CACHE_MS) {
    return lastStats;
  }

  const ping = await pingDb();
  // For a local file DB, "total quota" is the disk free space (best effort).
  // We use a generous 5 GB default so the dashboard always shows a sensible
  // bar; the actual file size is what matters and is reported as usedBytes.
  const totalBytes = 5 * 1024 * 1024 * 1024;
  if (!ping.connected) {
    return {
      connected: false,
      error: ping.error,
      usedBytes: 0,
      totalBytes,
      availableBytes: totalBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
  try {
    const client = getDbClient();
    // For a local file, the ACTUAL database size is the file size on disk.
    let actualDbBytes = 0;
    try {
      const st = await stat(dbFile);
      actualDbBytes = st.size;
    } catch (err) {
      console.warn("[AniSaw] Could not stat data.db file:", err?.message);
    }
    // Fallback: PRAGMA page_size * page_count
    if (actualDbBytes === 0) {
      try {
        const pageSizeRes = await client.execute("PRAGMA page_size");
        const pageCountRes = await client.execute("PRAGMA page_count");
        const pageSize = Number(pageSizeRes.rows[0]?.["page_size"] || pageSizeRes.rows[0]?.ps || 0);
        const pageCount = Number(pageCountRes.rows[0]?.["page_count"] || pageCountRes.rows[0]?.pc || 0);
        actualDbBytes = pageSize * pageCount;
      } catch (err) {
        console.warn("[AniSaw] Could not read PRAGMA page_size/page_count:", err?.message);
      }
    }

    const [animeStats, userStats, collStats, newsStats, seasonsRes] = await Promise.all([
      client.execute("SELECT COUNT(*) as c FROM animes"),
      client.execute("SELECT COUNT(*) as c FROM users"),
      client.execute("SELECT COUNT(*) as c FROM collections"),
      client.execute("SELECT COUNT(*) as c FROM news"),
      client.execute("SELECT seasons FROM animes").catch(() => ({ rows: [] })),
    ]);

    const animeCount = Number(animeStats.rows[0]?.c || 0);
    const userCount = Number(userStats.rows[0]?.c || 0);
    const collectionCount = Number(collStats.rows[0]?.c || 0);
    const newsCount = Number(newsStats.rows[0]?.c || 0);

    let episodeCount = 0, sourceCount = 0;
    for (const row of seasonsRes.rows) {
      try {
        const seasons = safeJson(row.seasons, []);
        for (const s of seasons) {
          for (const p of (s.parts || [])) {
            episodeCount += (p.episodes || []).length;
            for (const e of (p.episodes || [])) {
              sourceCount += (e.sources || []).length;
            }
          }
        }
      } catch {}
    }

    const [
      animeBytesRes, userBytesRes, collBytesRes, newsBytesRes,
      metaBytesRes, apiBytesRes, adLogBytesRes, auditBytesRes
    ] = await Promise.all([
      client.execute("SELECT COALESCE(SUM(LENGTH(id) + LENGTH(title) + LENGTH(COALESCE(seasons,'')) + LENGTH(COALESCE(synopsis,'')) + LENGTH(COALESCE(poster,'')) + LENGTH(COALESCE(banner,'')) + LENGTH(COALESCE(staff,'')) + LENGTH(COALESCE(characters,'')) + LENGTH(COALESCE(genres,'')) + LENGTH(COALESCE(tags,''))), 0) as b FROM animes").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(email) + LENGTH(username) + LENGTH(password_hash) + LENGTH(COALESCE(watching,'')) + LENGTH(COALESCE(watched,'')) + LENGTH(COALESCE(favorites,'')) + LENGTH(COALESCE(watch_history,''))), 0) as b FROM users").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(title) + LENGTH(description) + LENGTH(anime_ids)), 0) as b FROM collections").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(title) + LENGTH(body) + LENGTH(COALESCE(image,''))), 0) as b FROM news").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(value)), 0) as b FROM appmeta").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(key) + LENGTH(name)), 0) as b FROM api_keys").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(id) + LENGTH(COALESCE(provider,''))), 0) as b FROM ad_logs").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(action) + LENGTH(target) + LENGTH(details)), 0) as b FROM audit_logs").catch(() => ({ rows: [{ b: 0 }] })),
    ]);

    const animeBytes = Number(animeBytesRes.rows[0]?.b || 0);
    const userBytes = Number(userBytesRes.rows[0]?.b || 0);
    const siteBytes = Number(collBytesRes.rows[0]?.b || 0) + Number(newsBytesRes.rows[0]?.b || 0) + Number(metaBytesRes.rows[0]?.b || 0) + Number(apiBytesRes.rows[0]?.b || 0) + Number(adLogBytesRes.rows[0]?.b || 0) + Number(auditBytesRes.rows[0]?.b || 0);

    const result = {
      connected: true,
      latencyMs: ping.latencyMs,
      usedBytes: actualDbBytes,
      totalBytes,
      availableBytes: Math.max(0, totalBytes - actualDbBytes),
      animeBytes,
      userBytes,
      siteBytes,
      animeCount,
      userCount,
      episodeCount,
      sourceCount,
      collectionCount,
      newsCount,
      updatedAt: new Date().toISOString()
    };
    lastStats = result;
    lastStatsTs = Date.now();
    return result;
  } catch (err) {
    return {
      connected: false,
      error: err?.message || "Failed to read stats.",
      usedBytes: 0,
      totalBytes,
      availableBytes: totalBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
}

// ---------- Helpers ----------

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

function discordMessage(config, sample = {}) {
  const shouldMention =
    sample.type === "anime"
      ? config.mentionRoleOnAnime
      : config.mentionRoleOnEpisode;

  const role =
    shouldMention && config.roleId ? `<@&${config.roleId}>` : "";

  return String(config.messageTemplate || "{animename} episode {episode} just released")
    .replaceAll("{role}", role)
    .replaceAll("{animename}", sample.animeName || "Test Anime")
    .replaceAll("{episodename}", sample.episodeName || "Test Episode")
    .replaceAll("{episode}", String(sample.episodeNumber || 1))
    .replaceAll("{episodenumber}", String(sample.episodeNumber || 1))
    .replaceAll("{season}", String(sample.season || 1))
    .replaceAll("{url}", sample.url || "https://example.com/watch/test");
}

function discordEmbed(config, sample = {}) {
  const title =
    sample.type === "anime"
      ? `New anime: ${sample.animeName || "Test Anime"}`
      : `${sample.animeName || "Test Anime"} episode ${sample.episodeNumber || 1}`;

  return {
    title,
    description: sample.episodeName || config.bio || "New release is now available.",
    color:
      Number.parseInt(
        String(config.embedColor || "#4ade80").replace("#", ""),
        16
      ) || 4902528,
    url: sample.url || undefined,
    image:
      config.includePoster && sample.poster
        ? { url: sample.poster }
        : undefined,
    footer: config.bio ? { text: config.bio } : undefined
  };
}

async function closeDiscordClient() {
  if (discordClient) {
    await discordClient.destroy();
    discordClient = null;
  }
  discordStatus = "Offline";
}

async function startDiscordClient(config) {
  await closeDiscordClient();
  discordStatus = "Connecting to Discord...";
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  discordClient = client;

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Discord login timed out. Check token, intents, and network."));
    }, 15000);
    client.once("ready", () => { clearTimeout(timer); resolve(); });
    client.once("error", (err) => { clearTimeout(timer); reject(err); });
  });

  client.once("ready", async () => {
    discordStatus = `Online as ${client.user?.tag || client.user?.username || "Discord bot"}`;
    const status = ["online", "idle", "dnd", "invisible"].includes(config.botStatus) ? config.botStatus : "online";
    try { client.user?.setPresence({ status, activities: [] }); } catch (err) { console.log("Presence error:", err); }
  });

  await client.login(config.botToken);
  await ready;
  return client;
}

async function sendDiscordMessage(config, sample = {}) {
  if (!discordClient?.isReady()) {
    await startDiscordClient(config);
  }
  if (!discordClient?.isReady()) throw new Error("Discord bot is not online.");
  const channel = await discordClient.channels.fetch(config.channelId);
  if (!channel || !channel.isTextBased()) throw new Error("Channel ID must point to a text channel.");
  const content = discordMessage(config, sample);
  await channel.send({
    content,
    allowedMentions: { parse: ["roles"] },
    embeds: config.includePoster ? [discordEmbed(config, sample)] : []
  });
}

async function sendOtpEmail(config, email, purpose = "verification") {
  if (!config?.enabled || !config?.smtpHost || !config?.smtpUser || !config?.smtpPassword) {
    throw new Error("Email SMTP is not configured.");
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  otpStore.set(email.toLowerCase(), { code, expiresAt: Date.now() + 5 * 60 * 1000, purpose });
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: Number(config.smtpPort || 587),
    secure: Number(config.smtpPort) === 465,
    auth: { user: config.smtpUser, pass: config.smtpPassword }
  });
  await transporter.sendMail({
    from: config.fromEmail || config.smtpUser,
    to: email,
    subject: `AniSaw ${purpose} OTP`,
    text: `Your AniSaw OTP is ${code}. It expires in 5 minutes.`,
    html: `<div style="font-family:Arial,sans-serif;background:#050505;color:#fff;padding:24px"><h2>AniSaw verification</h2><p>Your OTP is:</p><div style="font-size:28px;font-weight:800;letter-spacing:6px">${code}</div><p>This code expires in 5 minutes.</p></div>`
  });
}

// ---------- HTTP server ----------

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Session-Token");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---------- DB status ----------
  if (req.url === "/api/db/status" && req.method === "GET") {
    const ping = await pingDb();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(ping));
    return;
  }

  // ---------- DB stats ----------
  if (req.url === "/api/db/stats" && req.method === "GET") {
    const stats = await getDbStats();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(stats));
    return;
  }

  // ---------- DB config (GET returns local file info) ----------
  // v14: There is no Turso URL/token anymore. We always use the local
  // file data.db. This endpoint just reports that fact so the admin
  // panel can show "File-based (data.db)" instead of asking for a URL.
  if (req.url === "/api/db/config" && req.method === "GET") {
    let fileSize = 0;
    try { fileSize = (await stat(dbFile)).size; } catch {}
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      mode: "file",
      dbPath: dbFile,
      dbFileName: path.basename(dbFile),
      fileSizeBytes: fileSize,
      // Keep these fields for backwards-compat with the old admin UI shape
      tursoUrl: "",
      tursoTokenMasked: "",
      hasToken: false,
      totalQuotaBytes: 5 * 1024 * 1024 * 1024
    }));
    return;
  }

  // v14: POST to /api/db/config is now a no-op (we always use data.db).
  // Returns success so the old admin UI's "Save" button doesn't break.
  if (req.url === "/api/db/config" && req.method === "POST") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      connected: true,
      mode: "file",
      latencyMs: 0,
      error: null
    }));
    return;
  }

  // ---------- database.sql (GET returns the SQL schema) ----------
  if (req.url === "/api/db/schema.sql" && req.method === "GET") {
    try {
      const sql = existsSync(schemaSqlFile)
        ? await readFile(schemaSqlFile, "utf8")
        : "-- database.sql not found";
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(sql);
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to read schema." }));
    }
    return;
  }

  // v14: /api/db/reconnect is now a no-op (the local file is always
  // reachable). Returns success so the old admin UI button doesn't break.
  if (req.url === "/api/db/reconnect" && req.method === "POST") {
    const ping = await pingDb();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: ping.connected,
      connected: ping.connected,
      error: ping.error || null,
      latencyMs: ping.latencyMs || null,
      mode: "file"
    }));
    return;
  }

  // ---------- Read all app data from data.db ----------
  if (req.url === "/api/data" && req.method === "GET") {
    try {
      const data = await readStoredData();
      if (!data) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "No data yet. Save something to initialize data.db." }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to read from data.db." }));
    }
    return;
  }

  // ---------- Write all app data to data.db ----------
  if (req.url === "/api/data" && req.method === "POST") {
    try {
      const body = await readJson(req);
      // v14: Strip any stale Turso credentials from the body — we don't
      // need them. The database field is forced to "file" mode.
      if (body?.database) {
        body.database = {
          mode: "File",
          dbPath: dbFile,
          dbFileName: path.basename(dbFile),
          totalQuotaBytes: 5 * 1024 * 1024 * 1024
        };
      }
      const bytes = await writeStoredData(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, bytes }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "data.db save failed" }));
    }
    return;
  }

  // ---------- Explicit anime deletion (v16) ----------
  // POST /api/anime/delete  { animeId: "..." }
  //
  // Since writeToTables no longer auto-deletes anime (to protect
  // background-imported anime from stale frontend commits), the admin's
  // "Delete Anime" button calls this explicit endpoint to remove a
  // single anime by ID. Also deletes its rows from anime_seasons.
  if (req.url === "/api/anime/delete" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const animeId = String(body.animeId || "");
      if (!animeId) throw new Error("animeId is required.");
      const client = getDbClient();
      await client.batch([
        { sql: "DELETE FROM anime_seasons WHERE anime_id = ?", args: [animeId] },
        { sql: "DELETE FROM animes WHERE id = ?", args: [animeId] },
      ], "write");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, deletedId: animeId }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to delete anime." }));
    }
    return;
  }

  // ---------- Bulk anime deletion (v16) ----------
  // POST /api/anime/delete-bulk  { animeIds: ["id1", "id2", ...] }
  //
  // Used by Ani Ai's "remove N anime by genre" and similar batch
  // operations. Deletes each anime + its anime_seasons rows.
  if (req.url === "/api/anime/delete-bulk" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const animeIds = Array.isArray(body.animeIds) ? body.animeIds.map(String).filter(Boolean) : [];
      if (animeIds.length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, deletedCount: 0 }));
        return;
      }
      const client = getDbClient();
      const batch = [];
      for (const id of animeIds) {
        batch.push({ sql: "DELETE FROM anime_seasons WHERE anime_id = ?", args: [id] });
        batch.push({ sql: "DELETE FROM animes WHERE id = ?", args: [id] });
      }
      // Execute in chunks of 80
      const CHUNK = 80;
      for (let i = 0; i < batch.length; i += CHUNK) {
        await client.batch(batch.slice(i, i + CHUNK), "write");
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, deletedCount: animeIds.length }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to delete anime." }));
    }
    return;
  }

  // ---------- Delete ALL anime (v16) ----------
  // POST /api/anime/delete-all
  //
  // Used by Ani Ai's "delete all anime" founder command. Wipes the
  // entire animes + anime_seasons tables.
  if (req.url === "/api/anime/delete-all" && req.method === "POST") {
    try {
      const client = getDbClient();
      await client.batch([
        { sql: "DELETE FROM anime_seasons", args: [] },
        { sql: "DELETE FROM animes", args: [] },
      ], "write");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to delete all anime." }));
    }
    return;
  }

  // ---------- Auth: login ----------
  // Body: { email, password, fingerprint, userAgent, mac? }
  //   password must be the SHA-256 hex of the user's plaintext password
  //   (the frontend already hashes before sending).
  // Resp: { ok, token, user } on success, { ok: false, error } on failure.
  if (req.url === "/api/auth/login" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const email = String(body.email || "").toLowerCase().trim();
      const passwordHash = String(body.passwordHash || "");
      const fingerprint = String(body.fingerprint || "");
      const userAgent = String(body.userAgent || req.headers["user-agent"] || "");
      const mac = body.mac ? String(body.mac) : "";
      const ip = clientIp(req);

      if (!email || !passwordHash || !fingerprint) {
        throw new Error("email, passwordHash, and fingerprint are required.");
      }

      const client = getDbClient();

      // Ensure founder accounts exist (auto-seed if missing). This handles
      // the case where the DB was created but the bootstrap seeder didn't
      // run yet (e.g. the DB file was copied from somewhere else).
      await seedDefaultData();

      const stored = await readStoredData();
      if (!stored) throw new Error("Database is not ready. Please try again in a moment.");

      const user = (stored.users || []).find((u) =>
        (String(u.email).toLowerCase() === email ||
         String(u.username).toLowerCase() === email) &&
        String(u.passwordHash) === passwordHash
      );
      if (!user) throw new Error("Email or password is wrong.");

      // Record / refresh device
      const device = await recordDevice(client, { userId: user.id, fingerprint, userAgent, mac, ip });

      // Mint a session token. Deterministic per (userId + fingerprint) so
      // the same browser always gets the same token — survives rehosts.
      const token = sha256hex(`${user.id}|${fingerprint}|anisaw-v14`).slice(0, 64);
      const now = new Date().toISOString();
      await client.execute({
        sql: `INSERT INTO user_sessions (token, user_id, device_id, ip, fingerprint, created_at, last_used_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
              ON CONFLICT(token) DO UPDATE SET
                user_id=excluded.user_id, device_id=excluded.device_id,
                ip=excluded.ip, fingerprint=excluded.fingerprint,
                last_used_at=excluded.last_used_at`,
        args: [token, user.id, device.id, ip, fingerprint, now, now]
      });

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        token,
        user: { id: user.id, email: user.email, username: user.username, role: user.role }
      }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Login failed." }));
    }
    return;
  }

  // ---------- Auth: verify session token ----------
  if (req.url === "/api/auth/verify" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const token = String(body.token || "");
      if (!token) throw new Error("Token required.");
      const client = getDbClient();

      const result = await client.execute({
        sql: `SELECT token, user_id, device_id, ip, fingerprint, expires_at FROM user_sessions WHERE token = ?`,
        args: [token]
      });
      if (result.rows.length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Session not found." }));
        return;
      }
      const row = result.rows[0];
      if (row.expires_at) {
        const exp = new Date(String(row.expires_at));
        if (exp.getTime() < Date.now()) {
          await client.execute({ sql: `DELETE FROM user_sessions WHERE token = ?`, args: [token] });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Session expired." }));
          return;
        }
      }
      const now = new Date().toISOString();
      await client.execute({
        sql: `UPDATE user_sessions SET last_used_at = ? WHERE token = ?`,
        args: [now, token]
      });

      const stored = await readStoredData();
      const user = stored?.users?.find((u) => String(u.id) === String(row.user_id));
      if (!user) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "User not found." }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        user: { id: user.id, email: user.email, username: user.username, role: user.role }
      }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Verify failed." }));
    }
    return;
  }

  // ---------- Auth: logout ----------
  if (req.url === "/api/auth/logout" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const token = String(body.token || "");
      const client = getDbClient();
      if (token) {
        try { await client.execute({ sql: `DELETE FROM user_sessions WHERE token = ?`, args: [token] }); } catch {}
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Logout failed." }));
    }
    return;
  }

  // ---------- User: list devices ----------
  if (req.url?.startsWith("/api/user/devices") && req.method === "GET") {
    try {
      const url = new URL(req.url, "http://localhost");
      const userId = url.searchParams.get("userId") || "";
      if (!userId) throw new Error("userId is required.");
      const client = getDbClient();
      const result = await client.execute({
        sql: `SELECT id, user_id, ip, mac, fingerprint, user_agent, device_name, last_seen_at, created_at
              FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
        args: [userId]
      });
      const devices = result.rows.map((r) => ({
        id: String(r.id),
        userId: String(r.user_id),
        ip: r.ip ? String(r.ip) : "unknown",
        mac: r.mac ? String(r.mac) : "hidden-by-browser",
        fingerprint: r.fingerprint ? String(r.fingerprint) : "",
        userAgent: r.user_agent ? String(r.user_agent) : "",
        deviceName: r.device_name ? String(r.device_name) : "Unknown device",
        lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
        createdAt: r.created_at ? String(r.created_at) : null
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, devices }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to list devices." }));
    }
    return;
  }

  // ---------- User: get current client IP ----------
  if (req.url === "/api/user/ip" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ip: clientIp(req) }));
    return;
  }

  // ---------- User: update MAC for current device ----------
  if (req.url === "/api/user/device/mac" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const userId = String(body.userId || "");
      const fingerprint = String(body.fingerprint || "");
      const mac = String(body.mac || "");
      if (!userId || !fingerprint || !mac) throw new Error("userId, fingerprint, and mac are required.");
      const client = getDbClient();
      const deviceId = deriveDeviceId(userId, fingerprint);
      await client.execute({
        sql: `UPDATE user_devices SET mac = ? WHERE id = ?`,
        args: [mac, deviceId]
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to update MAC." }));
    }
    return;
  }

  if (req.url === "/api/anilist" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const upstream = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json", "user-agent": "AniSaw/1.0" },
        body: JSON.stringify({ query: body.query, variables: body.variables || {} })
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "AniList proxy failed" }));
    }
    return;
  }

  if (req.url === "/api/jikan" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const rawPath = String(body.path || "/anime");
      const safePath = /^\/anime(\/\d+)?(\/full|\/characters|\/staff)?$/.test(rawPath) ? rawPath : "/anime";
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body.params || {})) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
      }
      const query = params.toString();
      const upstream = await fetch(`https://api.jikan.moe/v4${safePath}${query ? `?${query}` : ""}`, {
        headers: { "accept": "application/json", "user-agent": "AniSaw/1.0" }
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MAL/Jikan proxy failed" }));
    }
    return;
  }

  // ==========================================================================
  // MegaPlay scraper endpoints — merged from tool.zip
  // --------------------------------------------------------------------------
  // These endpoints let Ani AI (or any admin client) add/update anime by
  // title. The server does the heavy lifting (no CORS issues, no Vite proxy
  // needed) and returns Anisaw-shaped Anime objects that the frontend can
  // commit via the existing /api/data POST.
  // ==========================================================================

  // --- MegaPlay URL builder (no network call, just returns the embed URL) ---
  // GET /api/megaplay/url?malId=20&ep=1&lang=sub
  if (req.url?.startsWith("/api/megaplay/url") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const anilistId = u.searchParams.get("anilistId");
      const ep = u.searchParams.get("ep") || "1";
      const lang = u.searchParams.get("lang") || "sub";
      let url;
      if (malId) url = buildMegaPlayUrl(malId, ep, lang);
      else if (anilistId) url = buildMegaPlayUrlAniList(anilistId, ep, lang);
      else throw new Error("malId or anilistId is required.");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, url }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay URL build failed." }));
    }
    return;
  }

  // --- MegaPlay episode probe (single episode) ---
  // GET /api/megaplay/probe?malId=20&ep=1&lang=sub
  if (req.url?.startsWith("/api/megaplay/probe") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const ep = Number(u.searchParams.get("ep") || "1");
      const lang = u.searchParams.get("lang") || "sub";
      if (!malId) throw new Error("malId is required.");
      const exists = await probeMegaPlayEpisode(malId, ep, lang);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, exists }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay probe failed." }));
    }
    return;
  }

  // --- MegaPlay episode count probe (binary search) ---
  // GET /api/megaplay/count?malId=20&lang=sub
  if (req.url?.startsWith("/api/megaplay/count") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const lang = u.searchParams.get("lang") || "sub";
      if (!malId) throw new Error("malId is required.");
      const count = await probeMegaPlayEpisodeCount(malId, lang);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay count probe failed." }));
    }
    return;
  }

  // --- Anikoto catalog proxy (paginated recent anime list) ---
  // GET /api/anikoto/recent?page=1&perPage=50
  if (req.url?.startsWith("/api/anikoto/recent") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const page = Number(u.searchParams.get("page") || "1");
      const perPage = Number(u.searchParams.get("perPage") || "50");
      const result = await fetchRecentAnime(page, perPage);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Anikoto fetch failed." }));
    }
    return;
  }

  // --- Anikoto search by MAL ID ---
  // GET /api/anikoto/by-mal/:malId
  if (req.url?.startsWith("/api/anikoto/by-mal/") && req.method === "GET") {
    try {
      const malId = Number(req.url.split("/api/anikoto/by-mal/")[1]?.split("?")[0]);
      if (!malId) throw new Error("malId is required.");
      const anime = await findAnikotoByMalId(malId, 60);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, anime }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Anikoto lookup failed." }));
    }
    return;
  }

  // --- Combined search (Jikan first, AniList fallback) ---
  // GET /api/scraper/search?q=naruto
  if (req.url?.startsWith("/api/scraper/search") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const q = u.searchParams.get("q") || "";
      if (!q) throw new Error("q (query) is required.");
      const results = await searchAnimeCombined(q);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, results }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Search failed." }));
    }
    return;
  }

  // --- Add anime by title (with sequel seasons) ---
  // POST /api/scraper/add  { title, includeSeasons: true }
  //
  // Returns one or more Anisaw-shaped Anime objects ready to be UPSERTed
  // into the `animes` table. The frontend commits them via /api/data.
  if (req.url === "/api/scraper/add" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const title = parseCommand(body.title || "");
      const includeSeasons = body.includeSeasons !== false; // default true
      if (!title) throw new Error("title is required.");

      // Server-Sent Events stream for live progress (optional — the body
      // can also include `stream: true` to get SSE instead of a single
      // JSON response). When stream is false (default), we collect all
      // progress messages into the response so the caller can show them
      // after the fact.
      const messages = [];
      const onProgress = (msg) => messages.push({ ts: Date.now(), msg });

      const result = includeSeasons
        ? await addAnimeWithSeasons(title, { onProgress })
        : await addAnimeByTitle(title, { onProgress });

      res.writeHead(result.ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Add failed." }));
    }
    return;
  }

  // --- Update one anime by title or id ---
  // POST /api/scraper/update  { title?, animeId?, anime? }
  //
  // If `anime` (the full Anisaw Anime object) is provided, we use it
  // directly. Otherwise we look it up by title or animeId in the DB.
  if (req.url === "/api/scraper/update" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const messages = [];
      const onProgress = (msg) => messages.push({ ts: Date.now(), msg });

      // Resolve the existing anime
      let existingAnime = body.anime;
      if (!existingAnime) {
        const client = getDbClient();
        let row = null;
        if (body.animeId) {
          const r = await client.execute({
            sql: "SELECT * FROM animes WHERE id = ?",
            args: [String(body.animeId)],
          });
          row = r.rows[0];
        } else if (body.title) {
          const r = await client.execute({
            sql: "SELECT * FROM animes WHERE LOWER(title) = LOWER(?) ORDER BY updated_at DESC LIMIT 1",
            args: [String(body.title)],
          });
          row = r.rows[0];
        }
        if (!row) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Anime not found in the database." }));
          return;
        }
        existingAnime = parseAnimeRow(row);
      }

      const result = await updateAnime(existingAnime, { onProgress });
      res.writeHead(result.ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Update failed." }));
    }
    return;
  }

  // --- Update ALL anime (batch) ---
  // POST /api/scraper/update-all  { animes: Anime[] }
  //
  // The frontend sends the current anime list. The server re-probes each
  // one and returns a list of updated Anime objects (in the same order)
  // plus a list of failures. The frontend commits the updated list via
  // /api/data.
  if (req.url === "/api/scraper/update-all" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const animes = Array.isArray(body.animes) ? body.animes : [];
      if (animes.length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, updated: [], newEpisodesTotal: 0, failed: [], messages: [{ msg: "No anime to update." }] }));
        return;
      }

      const messages = [];
      const onProgress = (done, total, msg) => {
        // keep the message log bounded — push at most every 5% of progress
        if (done % Math.max(1, Math.ceil(total / 100)) === 0 || done === total) {
          messages.push({ ts: Date.now(), msg: `[${done}/${total}] ${msg}` });
        }
      };

      const result = await updateAllAnime(animes, { onProgress });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Update-all failed." }));
    }
    return;
  }

  // =========================================================================
  //  AUTO ADD ANIME  —  /api/auto-add/*
  //  -------------------------------------------------------------------------
  //  All endpoints for the new "Auto Add Anime" admin page.  The actual
  //  importing logic lives in server/lib/auto-add.js (ported from the
  //  standalone "anime-site" tool).  These routes are thin HTTP wrappers
  //  around that module's exports.
  // =========================================================================

  // POST /api/auto-add/start  — kick off the background importer (no body needed)
  if (req.url === "/api/auto-add/start" && req.method === "POST") {
    try {
      // If toggle is OFF, refuse to start (matches the user requirement:
      // "When OFF, no background importing should run").
      const enabled = await isAutoAddEnabled();
      if (!enabled) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Toggle is OFF. Turn ON the Auto Add Anime toggle first." }));
        return;
      }
      // Fire-and-forget — startAutoAdd runs as a long async task.
      void startAutoAdd().catch((e) => console.warn("[auto-add] start failed:", e?.message || e));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to start Auto Add." }));
    }
    return;
  }

  // POST /api/auto-add/stop  — request a graceful stop
  if (req.url === "/api/auto-add/stop" && req.method === "POST") {
    try {
      stopAutoAdd();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to stop Auto Add." }));
    }
    return;
  }

  // GET /api/auto-add/status  — current state (running flag, phase, counters, queue, etc.)
  if (req.url === "/api/auto-add/status" && req.method === "GET") {
    try {
      const state = getAutoAddState();
      const enabled = await isAutoAddEnabled();
      const resumable = await hasResumePoint();
      const libraryCount = await (async () => {
        try {
          const client = getDbClient();
          const r = await client.execute("SELECT COUNT(*) as c FROM animes");
          return Number(r.rows[0]?.c || 0);
        } catch { return 0; }
      })();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, state, enabled, resumable, libraryCount }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Status fetch failed." }));
    }
    return;
  }

  // GET /api/auto-add/toggle  — read the persisted ON/OFF state
  if (req.url === "/api/auto-add/toggle" && req.method === "GET") {
    try {
      const enabled = await isAutoAddEnabled();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, enabled }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Toggle fetch failed." }));
    }
    return;
  }

  // POST /api/auto-add/toggle  { enabled: true|false }  — set the toggle (persisted)
  if (req.url === "/api/auto-add/toggle" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const enabled = !!body.enabled;
      await setAutoAddEnabled(enabled);
      // If switching OFF, also request a stop on any in-flight run.
      if (!enabled) {
        stopAutoAdd();
      }
      // Refresh the in-memory state so the next /status reflects the change.
      await refreshAutoAddStateFromDb();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, enabled }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Toggle update failed." }));
    }
    return;
  }

  // GET /api/auto-add/logs  — return the current in-memory log buffer (newest last)
  if (req.url === "/api/auto-add/logs" && req.method === "GET") {
    try {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, logs: getLogs() }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Logs fetch failed." }));
    }
    return;
  }

  // POST /api/auto-add/logs/clear  — wipe the in-memory log buffer
  if (req.url === "/api/auto-add/logs/clear" && req.method === "POST") {
    try {
      clearLogs();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Logs clear failed." }));
    }
    return;
  }

  // POST /api/auto-add/clear-resume  — forget the resume point (forces fresh start next time)
  if (req.url === "/api/auto-add/clear-resume" && req.method === "POST") {
    try {
      await clearResume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Resume clear failed." }));
    }
    return;
  }

  // POST /api/auto-add/clear-library  — DANGER: deletes ALL anime from the library
  if (req.url === "/api/auto-add/clear-library" && req.method === "POST") {
    try {
      await clearLibrary();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Library clear failed." }));
    }
    return;
  }

  // POST /api/auto-add/manual  { title: "..." }  — Manual Add Anime (uses the same
  // importFranchise pipeline as the auto run, but for a single user-supplied title)
  if (req.url === "/api/auto-add/manual" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const title = String(body.title || "").trim();
      if (!title) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Title is required." }));
        return;
      }
      const result = await addAnime(title, {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Manual add failed." }));
    }
    return;
  }

  // GET /api/auto-add/events  — Server-Sent Events stream for live logs + state
  // Each line is `data: {json}\n\n`.  The connection stays open until the
  // client disconnects.  This is how the admin UI gets the "scrolling live
  // log panel" + real-time progress card updates.
  if (req.url === "/api/auto-add/events" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Send an initial hello + current state + buffered logs so the panel
    // has something to show immediately.
    const sendState = () => {
      try {
        res.write(`data: ${JSON.stringify({ type: "state", state: getAutoAddState() })}\n\n`);
      } catch {}
    };
    const sendLogs = () => {
      try {
        for (const entry of getLogs()) {
          res.write(`data: ${JSON.stringify({ type: "log", entry })}\n\n`);
        }
      } catch {}
    };
    sendState();
    sendLogs();

    const unsubProgress = onAutoAddProgress(() => sendState());
    const unsubLog = onLog((entry) => {
      try {
        res.write(`data: ${JSON.stringify({ type: "log", entry })}\n\n`);
      } catch {}
    });

    // Heartbeat every 25s to keep proxies from closing the idle connection.
    const heartbeat = setInterval(() => {
      try { res.write(`: heartbeat\n\n`); } catch {}
    }, 25000);

    // Clean up on disconnect.
    const cleanup = () => {
      clearInterval(heartbeat);
      try { unsubProgress(); } catch {}
      try { unsubLog(); } catch {}
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    return;
  }

  // =========================================================================
  //  v17: ANIME VALIDATION ENDPOINT
  //  POST /api/anime/validate  { anilistId?, malId?, animeId? }
  //
  //  Compares the database's stored character/staff counts for one anime
  //  against AniList's authoritative counts (pageInfo.total). Returns:
  //    {
  //      ok: true,
  //      anilistCharTotal: 36,       // AniList's reported total
  //      anilistStaffTotal: 80,      // AniList's reported total
  //      dbCharCount: 25,            // what's in the DB
  //      dbStaffCount: 75,           // what's in the DB
  //      mismatch: true,             // true if DB < AniList (partial data)
  //      message: "DB has 25 characters, AniList has 36 — partial fetch."
  //    }
  //
  //  The frontend can call this after a sync to verify the import matched
  //  AniList, and re-trigger sync if mismatched.
  // =========================================================================
  if (req.url === "/api/anime/validate" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const client = getDbClient();

      // Resolve the anime from the DB.
      let row = null;
      if (body.animeId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE id = ?", args: [String(body.animeId)] });
        row = r.rows[0];
      } else if (body.malId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE mal_id = ? LIMIT 1", args: [String(body.malId)] });
        row = r.rows[0];
      } else if (body.anilistId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE anilist_id = ? LIMIT 1", args: [String(body.anilistId)] });
        row = r.rows[0];
      }
      if (!row) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Anime not found in the database." }));
        return;
      }

      const dbStaff = safeJson(row.staff, []);
      const dbChars = safeJson(row.characters, []);
      const anilistId = row.anilist_id ? Number(row.anilist_id) : null;
      const malId = row.mal_id ? Number(row.mal_id) : null;

      if (!anilistId && !malId) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, mismatch: false, message: "Anime has no AniList ID — cannot validate.", dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }

      // Use the scraper's getAniListByMalId/getAniListById to get the
      // authoritative counts. These functions paginate and return the
      // FULL list, so we can compare lengths directly.
      const { getAniListByMalId, getAniListById } = await import("./lib/scraper.js");
      let fullMeta = null;
      try {
        fullMeta = malId ? await getAniListByMalId(malId) : await getAniListById(anilistId);
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `AniList fetch failed: ${err?.message || err}`, dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }
      if (!fullMeta) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "AniList returned null.", dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }

      const anilistCharTotal = typeof fullMeta.anilist_char_fetched === "number"
        ? fullMeta.anilist_char_fetched
        : (fullMeta.characters?.length ?? 0);
      const anilistStaffTotal = typeof fullMeta.anilist_staff_fetched === "number"
        ? fullMeta.anilist_staff_fetched
        : (fullMeta.staff?.length ?? 0);
      const charMismatch = dbChars.length < anilistCharTotal;
      const staffMismatch = dbStaff.length < anilistStaffTotal;
      const mismatch = charMismatch || staffMismatch;

      // If mismatched AND the fresh fetch is more complete, auto-update
      // the DB with the fresh complete data. This is the "retry" the user
      // asked for: "If AniList has 36 characters, Database has 35, Import
      // failed. Retry."
      let autoUpdated = false;
      if (mismatch && fullMeta.characters?.length > dbChars.length) {
        // Write the fresh complete data. The auto-add-db.js update()
        // function's no-downgrade rule ensures we only write if the new
        // data is equally or more complete.
        try {
          const { setDbClient } = await import("./lib/auto-add-db.js");
          // The DB client is already set globally; we just need to call
          // the update. We use a direct SQL UPDATE here for simplicity.
          const charactersJson = JSON.stringify(fullMeta.characters);
          const staffJson = JSON.stringify(fullMeta.staff);
          await client.execute({
            sql: `UPDATE animes SET characters = ?, staff = ?, updated_at = ? WHERE id = ?`,
            args: [charactersJson, staffJson, new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z"), row.id],
          });
          autoUpdated = true;
        } catch (updateErr) {
          console.warn("[validate] auto-update failed:", updateErr?.message);
        }
      }

      const message = mismatch
        ? (autoUpdated
            ? `DB had ${dbChars.length} characters + ${dbStaff.length} staff; AniList has ${anilistCharTotal} + ${anilistStaffTotal}. Auto-updated DB with fresh complete data.`
            : `DB has ${dbChars.length} characters + ${dbStaff.length} staff; AniList has ${anilistCharTotal} + ${anilistStaffTotal}. Mismatch detected.`)
        : `DB matches AniList: ${dbChars.length} characters + ${dbStaff.length} staff.`;

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        anilistCharTotal,
        anilistStaffTotal,
        dbCharCount: dbChars.length,
        dbStaffCount: dbStaff.length,
        mismatch,
        autoUpdated,
        message,
      }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Validation failed." }));
    }
    return;
  }

  if (req.url === "/api/email/send-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      if (!body.email) throw new Error("Email is required.");
      await sendOtpEmail(body.config, body.email, body.purpose || "verification");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP send failed" }));
    }
    return;
  }

  if (req.url === "/api/email/verify-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const record = otpStore.get(String(body.email || "").toLowerCase());
      if (!record || record.expiresAt < Date.now()) throw new Error("OTP expired. Send a new code.");
      if (String(body.code || "") !== record.code) throw new Error("Wrong OTP.");
      otpStore.delete(String(body.email || "").toLowerCase());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP verify failed" }));
    }
    return;
  }

  // 2FA TOTP code verification
  if (req.url === "/api/2fa/verify" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const secret = String(body.secret || "").replace(/\s+/g, "");
      const token = String(body.token || "").replace(/\D/g, "");
      if (!secret) throw new Error("2FA secret is missing.");
      if (!/^\d{6}$/.test(token)) throw new Error("Enter a valid 6 digit code.");
      const result = await otpVerify({ secret, token, epochTolerance: 30 });
      if (!result || !result.valid) throw new Error("Wrong authenticator code.");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "2FA verify failed" }));
    }
    return;
  }

  if (req.url === "/api/discord/test" && req.method === "POST") {
    try {
      const config = await readJson(req);
      if (!config.botToken || !config.channelId) throw new Error("Bot token and channel ID are required.");
      await sendDiscordMessage(config);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Discord test failed" }));
    }
    return;
  }

  if (req.url === "/api/discord/announce" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const config = body.config || {};
      const sample = body.sample || {};
      if (!config.enabled) throw new Error("Discord bot is disabled.");
      if (!config.botToken || !config.channelId) throw new Error("Bot token and channel ID are required.");
      await sendDiscordMessage(config, sample);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Discord announcement failed" }));
    }
    return;
  }

  if (req.url === "/api/discord/status" && req.method === "POST") {
    if (discordClient?.isReady()) {
      discordStatus = `Online as ${discordClient.user?.tag || discordClient.user?.username || "Discord bot"}`;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: discordStatus }));
    return;
  }

  if (req.url === "/api/discord/stop" && req.method === "POST") {
    await closeDiscordClient();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, status: discordStatus }));
    return;
  }

  if (req.url === "/api/discord/restart" && req.method === "POST") {
    try {
      const config = await readJson(req);
      if (!config.enabled) throw new Error("Bot is disabled.");
      if (!config.botToken) throw new Error("Bot token is required.");
      await startDiscordClient(config);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      discordStatus = error?.message || "Discord restart failed";
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: discordStatus }));
    }
    return;
  }

  if (req.url === "/api/discord/start" && req.method === "POST") {
    try {
      const config = await readJson(req);
      if (!config.enabled) throw new Error("Bot is disabled.");
      if (!config.botToken) throw new Error("Bot token is required.");
      await startDiscordClient(config);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      discordStatus = error?.message || "Discord start failed";
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: discordStatus }));
    }
    return;
  }

  const requested = decodeURIComponent((req.url || "/").split("?")[0]);

  if (!existsSync(root)) {
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: frontend not built</h2>
      <p>The <code>dist/</code> folder is missing. Run <code>npm run build</code> first, then restart the server.</p>
    </body></html>`);
    return;
  }

  let file = path.join(root, requested === "/" ? "index.html" : requested);

  if (!existsSync(file)) {
    file = path.join(root, "index.html");
  }

  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": mime[path.extname(file)] || "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: build output missing</h2>
      <p>Run <code>npm run build</code> then restart the server.</p>
    </body></html>`);
  }
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.log(`Port ${port} is already in use. Another AniSaw server is already running, so this start command is stopping safely.`);
    process.exit(0);
  }
  throw error;
});

// ---------------------------------------------------------------------------
//  Auto-seed default data on first run
// ---------------------------------------------------------------------------
//  CRITICAL FIX: When data.db is freshly created (empty), the server MUST
//  seed it with the founder accounts + default settings.  Without this:
//    • /api/auth/login fails with "No data yet — initialize the database"
//    • The frontend falls back to a legacy local-only login that stores NO
//      session token in localStorage.
//    • On refresh, verifySession() returns null (no token) → user is logged
//      out.
//  By seeding the founder accounts here, login always goes through the
//  proper /api/auth/login endpoint, a token is minted and stored, and the
//  session survives refreshes.
// ---------------------------------------------------------------------------
const FOUNDER_ACCOUNTS = [
  { email: "mdmihad929016@gmail.com", password: "PROGAMER@DUNIYAKAPAPA.COM", username: "Founder Mihad", id: "founder-mihad" },
  { email: "shadowpeakkk929016@gmail.com", password: "SHADOWPEAK@DUNIYAKAPAPA.COM", username: "Founder ShadowPeak", id: "founder-shadowpeak" }
];

function gravatarUrl(email) {
  // Simple synchronous fallback hash (browsers can't use crypto.subtle here,
  // and we're on the server anyway — use Node's createHash for stability).
  const hash = createHash("sha256").update(String(email || "").trim().toLowerCase()).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=160`;
}

function defaultSettings() {
  return {
    siteName: "Anisaw",
    siteNameColor: "#ffffff",
    accentColor: "#4ade80",
    faviconUrl: "",
    appIconUrl: "",
    heroBannerUrl: "",
    heroAnimeId: "",
    heroBannerSize: "leaderboard",
    heroBrightness: 68,
    heroRotationSeconds: 4,
    heroBanners: [],
    termsText: "Welcome to AniSaw. By using this website, you agree to follow platform rules, respect creator content, and avoid abusing accounts, comments, downloads, APIs, or streaming access.",
    footerText: "AniSaw.com",
    footerLinks: [
      { id: "discord", label: "Discord", url: "", enabled: false },
      { id: "telegram", label: "Telegram", url: "", enabled: false },
      { id: "instagram", label: "Instagram", url: "", enabled: false },
      { id: "youtube", label: "YouTube", url: "", enabled: false },
      { id: "facebook", label: "Facebook", url: "", enabled: false }
    ],
    layoutDensity: "comfortable",
    cardCornerRadius: "rounded",
    cardShadow: "subtle",
    gridColumnsDesktop: 6,
    showRatingBadge: true,
    showYearOnCards: true,
    defaultCatalogSort: "rating",
    animationSpeed: "normal",
    episodeListStyle: "list",
    heroOverlayStyle: "gradient",
    fontFamily: "DM Sans",
    headingFontFamily: "Playfair Display"
  };
}

async function seedDefaultData() {
  const client = getDbClient();
  const now = new Date().toISOString();

  // Check if ANY data exists already.
  try {
    const [animeCountRes, userCountRes, metaCountRes] = await Promise.all([
      client.execute("SELECT COUNT(*) as c FROM animes").catch(() => ({ rows: [{ c: 0 }] })),
      client.execute("SELECT COUNT(*) as c FROM users").catch(() => ({ rows: [{ c: 0 }] })),
      client.execute("SELECT COUNT(*) as c FROM appmeta").catch(() => ({ rows: [{ c: 0 }] })),
    ]);
    const animeCount = Number(animeCountRes.rows[0]?.c || 0);
    const userCount = Number(userCountRes.rows[0]?.c || 0);
    const metaCount = Number(metaCountRes.rows[0]?.c || 0);
    const hasData = animeCount > 0 || userCount > 0 || metaCount > 0;
    if (hasData) {
      // Data already exists — but make sure BOTH founder accounts exist.
      // (A previous run may have created only one, or the user may have
      // registered with the founder email before the seeder ran.)
      for (const founder of FOUNDER_ACCOUNTS) {
        const existing = await client.execute({
          sql: "SELECT id FROM users WHERE LOWER(email) = LOWER(?)",
          args: [founder.email]
        });
        if (existing.rows.length === 0) {
          const passwordHash = createHash("sha256").update(founder.password, "utf8").digest("hex");
          await client.execute({
            sql: `INSERT INTO users (id, custom_id, email, username, role, password_hash,
                    email_verified, two_factor_enabled, avatar_url, banner_size,
                    watching, to_watch, watched, favorites, watch_history, following, followers,
                    created_at, updated_at)
                  VALUES (?, ?, ?, ?, 'founder', ?, 1, 0, ?, 'wide', '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?, ?)`,
            args: [
              founder.id,
              founder.username.toLowerCase().replaceAll(" ", "-"),
              founder.email.toLowerCase(),
              founder.username,
              passwordHash,
              gravatarUrl(founder.email),
              now, now
            ]
          });
          console.log(`[AniSaw] Seeded founder account: ${founder.username} (${founder.email})`);
        } else {
          // Ensure the existing founder has role='founder' and email_verified=1.
          const existingId = String(existing.rows[0].id);
          await client.execute({
            sql: `UPDATE users SET role = 'founder', email_verified = 1 WHERE id = ? AND (role != 'founder' OR email_verified = 0)`,
            args: [existingId]
          }).catch(() => {});
        }
      }
      return; // Don't re-seed settings if data already exists
    }

    // --- Fresh DB: seed founder accounts + default settings ---
    console.log("[AniSaw] Database is empty — seeding default data (founder accounts + settings)…");

    for (const founder of FOUNDER_ACCOUNTS) {
      const passwordHash = createHash("sha256").update(founder.password, "utf8").digest("hex");
      await client.execute({
        sql: `INSERT OR IGNORE INTO users (id, custom_id, email, username, role, password_hash,
                email_verified, two_factor_enabled, avatar_url, banner_size,
                watching, to_watch, watched, favorites, watch_history, following, followers,
                created_at, updated_at)
              VALUES (?, ?, ?, ?, 'founder', ?, 1, 0, ?, 'wide', '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?, ?)`,
        args: [
          founder.id,
          founder.username.toLowerCase().replaceAll(" ", "-"),
          founder.email.toLowerCase(),
          founder.username,
          passwordHash,
          gravatarUrl(founder.email),
          now, now
        ]
      });
      console.log(`[AniSaw] Created founder account: ${founder.username} (${founder.email})`);
    }

    // Seed default settings into appmeta
    const metaKeys = {
      settings: defaultSettings(),
      ai: {
        openRouterKey: "",
        model: "openai/gpt-4o-mini",
        systemPrompt: "You are Ani Ai, the admin agent for this anime streaming website. Help admins understand the site, manage content safely, and explain what actions you can take before changing data."
      },
      ads: {
        enabled: false,
        provider: "Google Ad Manager",
        providerScript: "",
        rewardedUnitId: "",
        adsBeforeEpisode: 1,
        antiAdblock: false
      },
      database: {
        mode: "File",
        dbFileName: "data.db",
        tursoUrl: "",
        tursoToken: "",
        totalQuotaBytes: 5 * 1024 * 1024 * 1024
      },
      discord: {
        enabled: false,
        botToken: "",
        botName: "AniSaw Bot",
        displayName: "AniSaw Bot",
        botStatus: "online",
        customRpEnabled: false,
        customRpDetails: "new anime releases",
        statusText: "new anime releases",
        bio: "Watching new anime releases on AniSaw",
        pronouns: "",
        avatarUrl: "",
        bannerUrl: "",
        channelId: "",
        roleId: "",
        messageTemplate: "{role} {animename} episode {episode} just released: {episodename} {url}",
        announceNewAnime: true,
        announceNewEpisode: true,
        mentionRoleOnAnime: true,
        mentionRoleOnEpisode: true,
        embedColor: "#4ade80",
        includePoster: true,
        includeEpisodeLink: true,
        lastStatus: "Not connected"
      },
      email: {
        enabled: false,
        fromEmail: "",
        smtpHost: "",
        smtpPort: "587",
        smtpUser: "",
        smtpPassword: "",
        requireOtp: false
      },
      adAnalytics: {
        totalViews: 0,
        rewardedCompletions: 0,
        failedCompletions: 0,
        revenueEstimate: 0,
        rpm: 0
      }
    };

    for (const [key, value] of Object.entries(metaKeys)) {
      await client.execute({
        sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        args: [key, JSON.stringify(value), now]
      });
    }

    console.log("[AniSaw] Default data seeded successfully. Login is now ready.");
  } catch (err) {
    console.warn("[AniSaw] seedDefaultData error:", err?.message || err);
  }
}

// On startup: create data.db (if missing), initialise schema, and verify.
async function bootstrap() {
  console.log(`[AniSaw] Database file: ${dbFile}`);
  try {
    await mkdir(path.dirname(dbFile), { recursive: true });
  } catch {}
  await initSchema();
  const ping = await pingDb();
  if (ping.connected) {
    console.log(`[AniSaw] data.db ready (${ping.latencyMs}ms).`);
  } else {
    console.warn(`[AniSaw] data.db init failed: ${ping.error}`);
  }

  // Auto-seed default data (founder accounts + settings) on first run.
  // This is the critical fix for "refresh logs me out" — without seeded
  // users, /api/auth/login fails and the frontend falls back to a token-less
  // session that can't survive a refresh.
  await seedDefaultData();

  // Wire the Auto Add Anime subsystem to the SAME libsql client the rest of
  // the server uses, then load persisted toggle/resume state and (if the
  // toggle is ON) auto-resume the background importer.
  try {
    const client = getDbClient();
    autoAddSetDbClient(client);
    autoAddSetAppmetaClient(client);
    await refreshAutoAddStateFromDb();
    const enabled = await isAutoAddEnabled();
    const resumePage = (await hasResumePoint()) ? "yes" : "no";
    console.log(`[AniSaw] Auto Add Anime: toggle=${enabled ? "ON" : "OFF"}, resume point present=${resumePage}`);
    if (enabled) {
      maybeAutoResumeOnBoot().catch((e) => console.warn("[AniSaw] Auto-resume error:", e?.message || e));
    }
  } catch (err) {
    console.warn("[AniSaw] Auto Add Anime wiring failed:", err?.message || err);
  }
}

server.listen(port, () => {
  console.log("");
  console.log("================================================================");
  console.log("  AniSaw Node server running at http://127.0.0.1:" + port);
  console.log("  Database file: " + dbFile);
  console.log("----------------------------------------------------------------");
  console.log("  DEV MODE (with hot reload):");
  console.log("    Open http://127.0.0.1:5173 in your browser");
  console.log("    (Vite dev server proxies /api/* to this Node server)");
  console.log("");
  console.log("  PRODUCTION MODE (no hot reload):");
  console.log("    Open http://127.0.0.1:" + port + " in your browser");
  console.log("    Run 'npm run build' first, then 'npm run node'");
  console.log("================================================================");
  console.log("");
  bootstrap().catch((err) => console.warn("[AniSaw] Bootstrap error:", err && err.message));
});
