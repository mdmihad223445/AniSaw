const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

const DB_PATH = path.join(__dirname, '../../data/anisaw.db');

let db;

function getDb() {
  if (!db) {
    const fs = require('fs');
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function initDb() {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT,
      password_hash TEXT NOT NULL,
      avatar TEXT DEFAULT '/img/default-avatar.png',
      banner TEXT DEFAULT '/img/default-banner.jpg',
      is_admin INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      following_count INTEGER DEFAULT 0,
      followers_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS follows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      follower_id INTEGER NOT NULL,
      following_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (follower_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (following_id) REFERENCES users(id) ON DELETE CASCADE,
      UNIQUE(follower_id, following_id)
    );

    CREATE TABLE IF NOT EXISTS anime (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      title_japanese TEXT,
      title_english TEXT,
      synopsis TEXT,
      poster TEXT,
      banner TEXT,
      trailer_url TEXT,
      year INTEGER,
      season TEXT,
      status TEXT DEFAULT 'Ongoing',
      format TEXT DEFAULT 'TV',
      studio TEXT,
      rating REAL DEFAULT 0,
      rating_count INTEGER DEFAULT 0,
      genres TEXT DEFAULT '[]',
      tags TEXT DEFAULT '[]',
      is_featured INTEGER DEFAULT 0,
      is_trending INTEGER DEFAULT 0,
      no_seasons INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS seasons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      anime_id INTEGER NOT NULL,
      season_number INTEGER NOT NULL,
      title TEXT,
      year INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS parts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season_id INTEGER NOT NULL,
      part_number INTEGER NOT NULL,
      title TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (season_id) REFERENCES seasons(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS episodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      season_id INTEGER NOT NULL,
      part_id INTEGER,
      episode_number INTEGER NOT NULL,
      title TEXT,
      description TEXT,
      thumbnail TEXT,
      duration INTEGER DEFAULT 0,
      air_date TEXT,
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
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_anime_list (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      anime_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'watching',
      rating INTEGER,
      current_season INTEGER DEFAULT 1,
      current_episode INTEGER DEFAULT 1,
      current_time INTEGER DEFAULT 0,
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
      language TEXT DEFAULT 'Japanese',
      watched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (anime_id) REFERENCES anime(id) ON DELETE CASCADE,
      FOREIGN KEY (episode_id) REFERENCES episodes(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS collections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      is_public INTEGER DEFAULT 1,
      cover_images TEXT DEFAULT '[]',
      anime_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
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

    CREATE TABLE IF NOT EXISTS news (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT,
      excerpt TEXT,
      thumbnail TEXT,
      author_id INTEGER,
      is_featured INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (author_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expired DATETIME NOT NULL
    );
  `);

  // Create indexes
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_anime_year ON anime(year);
    CREATE INDEX IF NOT EXISTS idx_anime_season ON anime(season);
    CREATE INDEX IF NOT EXISTS idx_episodes_season ON episodes(season_id);
    CREATE INDEX IF NOT EXISTS idx_ual_user ON user_anime_list(user_id);
    CREATE INDEX IF NOT EXISTS idx_history_user ON watch_history(user_id);
  `);


  // Migrations for existing databases
  try { db.exec('ALTER TABLE anime ADD COLUMN no_seasons INTEGER DEFAULT 0'); } catch(e) {}
  // Auto-set no_seasons for Movie/OVA/ONA/Special formats
  db.prepare("UPDATE anime SET no_seasons = 1 WHERE format IN ('Movie','OVA','ONA','Special') AND no_seasons = 0").run();

  // Seed admin user
  const adminExists = db.prepare('SELECT id FROM users WHERE email = ?').get('mdmihad929016@gmail.com');
  if (!adminExists) {
    const hash = bcrypt.hashSync('MDMIHAD22', 12);
    const { v4: uuidv4 } = require('uuid');
    db.prepare(`
      INSERT INTO users (uuid, email, username, full_name, password_hash, is_admin)
      VALUES (?, ?, ?, ?, ?, 1)
    `).run(uuidv4(), 'mdmihad929016@gmail.com', 'PRO_GAMER', 'PRO GAMER', hash);
    console.log('✅ Admin user created');
  }

  // Seed sample anime data
  const animeCount = db.prepare('SELECT COUNT(*) as c FROM anime').get();
  if (animeCount.c === 0) {
    seedSampleData(db);
  }

  console.log('✅ Database initialized');
  return db;
}

function seedSampleData(db) {
  const { v4: uuidv4 } = require('uuid');
  const sampleAnime = [
    { title: 'Chainsaw Man', title_english: 'Chainsaw Man', synopsis: 'Denji has a simple dream—to live a happy and peaceful life, spending time with a girl he likes. This was a far cry from reality, however, as Denji is forced by the yakuza into killing demons in order to pay off his debts.', year: 2022, season: 'Fall', genres: '["Action","Horror"]', tags: '["denji","power","makima","chainsaw","csm"]', format: 'TV', status: 'Finished', is_trending: 1, is_featured: 1 },
    { title: 'Tokyo Revengers', title_english: 'Tokyo Revengers', synopsis: 'Takemichi Hanagaki is a freeter who learns that his middle school girlfriend was killed by the Tokyo Manji Gang.', year: 2021, season: 'Spring', genres: '["Action","Drama"]', tags: '["takemichi","mikey","draken","time travel"]', format: 'TV', status: 'Finished', is_trending: 1 },
    { title: 'Haikyuu!!', title_english: 'Haikyuu!!', synopsis: 'The story of Shoyo Hinata and his volleyball journey.', year: 2014, season: 'Spring', genres: '["Sports","Comedy"]', tags: '["hinata","kageyama","volleyball","karasuno"]', format: 'TV', status: 'Finished', is_trending: 1 },
    { title: 'To Your Eternity', title_english: 'To Your Eternity', synopsis: 'An immortal being is sent to Earth and wanders through time, copying the forms of the people and animals it meets.', year: 2021, season: 'Spring', genres: '["Adventure","Drama"]', tags: '["fushi","immortal","adventure"]', format: 'TV', status: 'Finished' },
    { title: 'Ore Monogatari!!', title_english: 'My Love Story!!', synopsis: 'Takeo Gouda is a giant guy with a kind heart. No girls have ever liked him, but that changes when he meets Rinko Yamato.', year: 2015, season: 'Spring', genres: '["Comedy","Romance"]', tags: '["takeo","yamato","sunakawa","love story"]', format: 'TV', status: 'Finished' },
    { title: 'Tsugu Tsugumomo', title_english: 'Tsugumomo', synopsis: 'Kazuya Kagami has always carried his late mother\'s obi with him everywhere. One day, a beautiful girl named Kiriha appeared before him.', year: 2020, season: 'Spring', genres: '["Action","Comedy"]', tags: '["kazuya","kiriha","obi","tsukumogami"]', format: 'TV', status: 'Finished' },
    { title: 'High School DxD BorN', title_english: 'High School DxD BorN', synopsis: 'Third season of High School DxD.', year: 2015, season: 'Spring', genres: '["Action","Comedy"]', tags: '["issei","rias","akeno","dxd","highschool"]', format: 'TV', status: 'Finished' },
    { title: 'Kekkai Sensen', title_english: 'Blood Blockade Battlefront', synopsis: 'Hellsalem\'s Lot is a city where humans and monsters coexist.', year: 2015, season: 'Spring', genres: '["Action","Adventure"]', tags: '["leonardo","zapp","blood blockade"]', format: 'TV', status: 'Finished' },
    { title: 'Tower of God', title_english: 'Tower of God', synopsis: 'A boy named Bam enters a mysterious tower to find his best friend Rachel.', year: 2020, season: 'Spring', genres: '["Action","Adventure"]', tags: '["bam","rachel","khun","rak","tog"]', format: 'TV', status: 'Ongoing' },
    { title: 'Yahari Ore no Seishun Love Comedy wa Machigatteiru', title_english: 'My Teen Romantic Comedy SNAFU', synopsis: 'Hachiman Hikigaya is a cynic who is forced to join the Volunteer Service Club.', year: 2015, season: 'Spring', genres: '["Comedy","Drama"]', tags: '["hachiman","yukino","yui","snafu","oregairu"]', format: 'TV', status: 'Finished' },
    { title: 'Golden Kamuy', title_english: 'Golden Kamuy', synopsis: 'A war veteran and a young Ainu girl team up to find a stash of gold in Hokkaido.', year: 2018, season: 'Spring', genres: '["Adventure","Action"]', tags: '["sugimoto","asirpa","gold","hokkaido","ainu"]', format: 'TV', status: 'Finished' },
    { title: 'Bleach: Sennen Kessen-hen', title_english: 'Bleach: Thousand-Year Blood War', synopsis: 'Ichigo Kurosaki and his friends must face the Wandenreich, a powerful army of Quincy.', year: 2022, season: 'Fall', genres: '["Action","Adventure"]', tags: '["ichigo","aizen","quincy","yhwach","bleach","tybw"]', format: 'TV', status: 'Ongoing', is_featured: 1 },
    { title: 'Fullmetal Alchemist: Brotherhood', title_english: 'Fullmetal Alchemist: Brotherhood', synopsis: 'Two brothers search for a Philosopher\'s Stone after an attempt to revive their deceased mother goes wrong.', year: 2009, season: 'Spring', genres: '["Action","Adventure"]', tags: '["edward","alphonse","roy","winry","fmab","philosopher stone"]', format: 'TV', status: 'Finished' },
    { title: 'Steins;Gate', title_english: 'Steins;Gate', synopsis: 'A scientist discovers a way to send messages to the past, with catastrophic consequences.', year: 2011, season: 'Spring', genres: '["Drama","Sci-Fi"]', tags: '["okabe","kurisu","mayuri","time machine","divergence","el psy kongroo"]', format: 'TV', status: 'Finished' },
    { title: 'Spy x Family Part 2', title_english: 'Spy x Family Part 2', synopsis: 'Loid, Yor, and Anya Forger continue their unusual family adventures.', year: 2022, season: 'Fall', genres: '["Comedy","Action"]', tags: '["loid","yor","anya","forger","spy","twilight"]', format: 'TV', status: 'Finished', is_trending: 1 },
    { title: 'Mob Psycho 100 III', title_english: 'Mob Psycho 100 III', synopsis: 'Shigeo Kageyama faces new challenges as the most powerful esper.', year: 2022, season: 'Fall', genres: '["Action","Comedy"]', tags: '["mob","reigen","esper","psychic","mp100"]', format: 'TV', status: 'Finished', is_trending: 1 },
  ];

  const insertAnime = db.prepare(`
    INSERT INTO anime (uuid, title, title_english, synopsis, year, season, genres, tags, format, status, is_trending, is_featured, poster)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const a of sampleAnime) {
    insertAnime.run(
      uuidv4(), a.title, a.title_english || a.title, a.synopsis || '',
      a.year || 2022, a.season || 'Spring', a.genres || '[]', a.tags || '[]',
      a.format || 'TV', a.status || 'Ongoing',
      a.is_trending || 0, a.is_featured || 0,
      `/img/posters/${a.title.toLowerCase().replace(/[^a-z0-9]/g, '-')}.jpg`
    );
  }

  // Seed news
  const newsData = [
    { title: 'A New Season Of "Bleach: Sennen Kessen-Hen" Has Been Announced', excerpt: 'The highly anticipated new season of the Bleach Thousand Year Blood War arc has been officially announced.', is_featured: 1 },
    { title: 'Sword Art Online: Progressive Movie - Kuraki Yuuyami No Scherzo Anime Premiere Date', excerpt: 'The premiere date for the new SAO Progressive movie has been revealed.' },
    { title: 'Poster And Lots Of Details On The Anime "Uzaki-Chan Wa Asobitai! Double"', excerpt: 'New promotional material for Uzaki-chan season 2 drops.' },
    { title: 'Trailer And Lots of Details For The Anime "Golden Kamuy 4th Season" Director\'s Mini-Interview', excerpt: 'Golden Kamuy returns with a brand new season.' },
    { title: 'The Second Season Of The Anime "Tsurune: Kazemai Koukou Kyuudoubu" Has Been Announced', excerpt: 'The archery anime gets a second season.' },
    { title: 'New Trailer For The Anime Movie "Natsu e no Tunnel, Sayonara no Deguchi"', excerpt: 'A beautiful new trailer for the upcoming anime movie.' },
    { title: 'A Sequel To The Anime "Volleyball!!!" Has Been Announced, In The Form Of A Two-Part Film', excerpt: 'Haikyuu fans rejoice!' },
    { title: 'First Trailer And Details Of The Anime "Yowamushi Pedal: Limit Break"', excerpt: 'The cycling anime continues with a new season.' },
  ];

  const insertNews = db.prepare(`INSERT INTO news (title, excerpt, is_featured, thumbnail) VALUES (?, ?, ?, ?)`);
  for (const n of newsData) {
    insertNews.run(n.title, n.excerpt || '', n.is_featured || 0, '/img/news-placeholder.jpg');
  }

  console.log('✅ Sample data seeded');
}

module.exports = { getDb, initDb };
