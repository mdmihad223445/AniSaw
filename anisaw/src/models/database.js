const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const crypto = require('crypto');

// Render mounts persistent disk at /data, use it if available
const DATA_DIR = (() => {
  const renderData = '/data';
  const localData = path.join(__dirname, '../../data');
  try {
    const fs = require('fs');
    if (fs.existsSync(renderData) || process.env.RENDER) {
      if (!fs.existsSync(renderData)) fs.mkdirSync(renderData, { recursive: true });
      return renderData;
    }
  } catch(e) {}
  return localData;
})();
const DB_PATH = path.join(DATA_DIR, 'anisaw.db');
let db;

function getDb() {
  if (!db) {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function makeSlug(title) {
  return (title || 'anime').toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '').trim()
    .replace(/\s+/g, '-').replace(/-+/g, '-').substring(0, 100) || 'anime';
}

function initDb() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_settings (
      key TEXT PRIMARY KEY, value TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT DEFAULT '',
      password_hash TEXT NOT NULL,
      avatar TEXT DEFAULT '',
      banner TEXT DEFAULT '',
      bio TEXT DEFAULT '',
      is_admin INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      is_verified INTEGER DEFAULT 0,
      following_count INTEGER DEFAULT 0,
      followers_count INTEGER DEFAULT 0,
      watch_streak INTEGER DEFAULT 0,
      longest_streak INTEGER DEFAULT 0,
      last_watch_date TEXT DEFAULT '',
      total_watch_time INTEGER DEFAULT 0,
      two_fa_secret TEXT DEFAULT '',
      two_fa_enabled INTEGER DEFAULT 0,
      email_verify_token TEXT DEFAULT '',
      email_verify_expires TEXT DEFAULT '',
      login_alert_email INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      session_token TEXT UNIQUE NOT NULL,
      device_info TEXT DEFAULT '',
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      last_active DATETIME DEFAULT CURRENT_TIMESTAMP,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS follows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      follower_id INTEGER NOT NULL, following_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(follower_id, following_id)
    );
    CREATE TABLE IF NOT EXISTS anime (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE NOT NULL,
      slug TEXT DEFAULT '',
      title TEXT NOT NULL,
      title_japanese TEXT DEFAULT '',
      title_english TEXT DEFAULT '',
      synopsis TEXT DEFAULT '',
      poster TEXT DEFAULT '',
      banner TEXT DEFAULT '',
      trailer_url TEXT DEFAULT '',
      year INTEGER,
      season TEXT DEFAULT '',
      status TEXT DEFAULT 'Ongoing',
      format TEXT DEFAULT 'TV',
      studio TEXT DEFAULT '',
      rating REAL DEFAULT 0,
      rating_count INTEGER DEFAULT 0,
      genres TEXT DEFAULT '[]',
      tags TEXT DEFAULT '[]',
      is_featured INTEGER DEFAULT 0,
      is_trending INTEGER DEFAULT 0,
      no_seasons INTEGER DEFAULT 0,
      view_count INTEGER DEFAULT 0,
      mal_id TEXT DEFAULT '',
      total_episodes INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS seasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anime_id INTEGER NOT NULL,
      season_number INTEGER NOT NULL,
      title TEXT DEFAULT '',
      year INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season_id INTEGER NOT NULL,
      part_number INTEGER NOT NULL,
      title TEXT DEFAULT '',
      FOREIGN KEY (season_id) REFERENCES seasons(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season_id INTEGER NOT NULL,
      part_id INTEGER,
      episode_number INTEGER NOT NULL,
      title TEXT DEFAULT '',
      description TEXT DEFAULT '',
      thumbnail TEXT DEFAULT '',
      duration INTEGER DEFAULT 0,
      air_date TEXT DEFAULT '',
      preview_clip TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (season_id) REFERENCES seasons(id) ON DELETE CASCADE,
      FOREIGN KEY (part_id) REFERENCES parts(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS episode_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      episode_id INTEGER NOT NULL,
      language TEXT NOT NULL,
      quality TEXT DEFAULT '1080p',
      video_url TEXT NOT NULL,
      is_embed INTEGER DEFAULT 0,
      source_type TEXT DEFAULT 'direct',
      is_broken INTEGER DEFAULT 0,
      last_checked DATETIME,
      FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS user_anime_list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      status TEXT DEFAULT 'watching',
      rating INTEGER,
      current_season INTEGER DEFAULT 1,
      current_episode INTEGER DEFAULT 1,
      current_episode_id INTEGER,
      current_time INTEGER DEFAULT 0,
      progress_percent REAL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE,
      UNIQUE(user_id, anime_id)
    );
    CREATE TABLE IF NOT EXISTS watch_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      season_id INTEGER,
      episode_id INTEGER NOT NULL,
      watch_time INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0,
      progress_percent REAL DEFAULT 0,
      language TEXT DEFAULT 'Japanese',
      watched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS watch_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      watch_date TEXT NOT NULL,
      minutes_watched INTEGER DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(user_id, watch_date)
    );
    CREATE TABLE IF NOT EXISTS collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT DEFAULT '',
      is_public INTEGER DEFAULT 1,
      slug TEXT DEFAULT '',
      anime_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS collection_anime (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE,
      UNIQUE(collection_id, anime_id)
    );
    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      episode_id INTEGER,
      timestamp_sec INTEGER,
      content TEXT NOT NULL,
      likes INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS watch_parties (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      host_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      episode_id INTEGER NOT NULL,
      room_code TEXT UNIQUE NOT NULL,
      is_active INTEGER DEFAULT 1,
      current_time INTEGER DEFAULT 0,
      is_playing INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (host_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS news (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT DEFAULT '',
      excerpt TEXT DEFAULT '',
      thumbnail TEXT DEFAULT '',
      author_id INTEGER,
      is_featured INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (author_id) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS system_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT DEFAULT 'info',
      message TEXT NOT NULL,
      data TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expired DATETIME NOT NULL
    );
  `);

  // Migrations for existing dbs
  const migrations = [
    "ALTER TABLE anime ADD COLUMN slug TEXT DEFAULT ''",
    "ALTER TABLE anime ADD COLUMN no_seasons INTEGER DEFAULT 0",
    "ALTER TABLE anime ADD COLUMN view_count INTEGER DEFAULT 0",
    "ALTER TABLE anime ADD COLUMN mal_id TEXT DEFAULT ''",
    "ALTER TABLE anime ADD COLUMN total_episodes INTEGER DEFAULT 0",
    "ALTER TABLE anime ADD COLUMN preview_clip TEXT DEFAULT ''",
    "ALTER TABLE episodes ADD COLUMN preview_clip TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN watch_streak INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN longest_streak INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN last_watch_date TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN total_watch_time INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN two_fa_secret TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN two_fa_enabled INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN email_verify_token TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN email_verify_expires TEXT DEFAULT ''",
    "ALTER TABLE users ADD COLUMN login_alert_email INTEGER DEFAULT 1",
    "ALTER TABLE users ADD COLUMN is_verified INTEGER DEFAULT 0",
    "ALTER TABLE watch_history ADD COLUMN progress_percent REAL DEFAULT 0",
    "ALTER TABLE user_anime_list ADD COLUMN current_episode_id INTEGER",
    "ALTER TABLE user_anime_list ADD COLUMN progress_percent REAL DEFAULT 0",
    "ALTER TABLE episode_sources ADD COLUMN source_type TEXT DEFAULT 'direct'",
    "ALTER TABLE episode_sources ADD COLUMN is_broken INTEGER DEFAULT 0",
    "ALTER TABLE episode_sources ADD COLUMN last_checked DATETIME",
    "ALTER TABLE collections ADD COLUMN slug TEXT DEFAULT ''",
  ];
  for (const m of migrations) { try { db.exec(m); } catch(e) {} }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_anime_year ON anime(year);
    CREATE INDEX IF NOT EXISTS idx_anime_slug ON anime(slug);
    CREATE INDEX IF NOT EXISTS idx_anime_trending ON anime(is_trending);
    CREATE INDEX IF NOT EXISTS idx_episodes_season ON episodes(season_id);
    CREATE INDEX IF NOT EXISTS idx_ual_user ON user_anime_list(user_id);
    CREATE INDEX IF NOT EXISTS idx_history_user ON watch_history(user_id);
    CREATE INDEX IF NOT EXISTS idx_history_anime ON watch_history(anime_id);
    CREATE INDEX IF NOT EXISTS idx_comments_anime ON comments(anime_id);
    CREATE INDEX IF NOT EXISTS idx_logs_created ON system_logs(created_at);
    CREATE INDEX IF NOT EXISTS idx_activity_user ON watch_activity(user_id);
  `);

  // Default settings
  const defaultSettings = {
    site_name: 'AniSaw', site_tagline: 'Watch Anime Online Free',
    site_logo: '', site_favicon: '', site_name_color: '#ffffff',
    hero_anime_uuid: '', hero_media_url: '', hero_media_type: 'image',
    maintenance_mode: '0', allow_registration: '1',
    social_telegram: '', social_discord: '', social_youtube: '', social_instagram: '',
    social_telegram_enabled: '1', social_discord_enabled: '1',
    social_youtube_enabled: '1', social_instagram_enabled: '1',
    ai_api_key: '',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO site_settings (key,value) VALUES (?,?)');
  for (const [k,v] of Object.entries(defaultSettings)) ins.run(k, v);

  // Seed admin
  const adminExists = db.prepare('SELECT id FROM users WHERE email=?').get('mdmihad929016@gmail.com');
  if (!adminExists) {
    const { v4: uuidv4 } = require('uuid');
    const hash = bcrypt.hashSync('MDMIHAD22', 12);
    db.prepare('INSERT INTO users (uuid,email,username,full_name,password_hash,is_admin,is_verified) VALUES (?,?,?,?,?,1,1)')
      .run(uuidv4(), 'mdmihad929016@gmail.com', 'PRO_GAMER', 'PRO GAMER', hash);
    systemLog(db, 'info', 'Admin user created');
  }

  // Auto no_seasons for movies
  db.prepare("UPDATE anime SET no_seasons=1 WHERE format IN ('Movie','OVA','ONA','Special') AND no_seasons=0").run();

  // Auto-generate slugs
  const noSlug = db.prepare("SELECT id,title,title_english FROM anime WHERE slug IS NULL OR slug=''").all();
  const slugSet = new Set(db.prepare("SELECT slug FROM anime WHERE slug!=''").all().map(r=>r.slug));
  const slugStmt = db.prepare("UPDATE anime SET slug=? WHERE id=?");
  for (const a of noSlug) {
    const base = makeSlug(a.title_english || a.title);
    let s = base, i = 2;
    while (slugSet.has(s)) { s = base + '-' + i++; }
    slugSet.add(s);
    slugStmt.run(s, a.id);
  }

  console.log('✅ AniSaw database ready');
  return db;
}

function systemLog(db, level, message, data = '') {
  try {
    db.prepare('INSERT INTO system_logs (level,message,data) VALUES (?,?,?)').run(level, message, String(data).substring(0,500));
    db.prepare('DELETE FROM system_logs WHERE id NOT IN (SELECT id FROM system_logs ORDER BY id DESC LIMIT 2000)').run();
  } catch(e) {}
}

function getSetting(key) {
  const db = getDb();
  const row = db.prepare('SELECT value FROM site_settings WHERE key=?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  getDb().prepare('INSERT OR REPLACE INTO site_settings (key,value,updated_at) VALUES (?,?,CURRENT_TIMESTAMP)').run(key, value);
}

module.exports = { getDb, initDb, systemLog, getSetting, setSetting, makeSlug };
