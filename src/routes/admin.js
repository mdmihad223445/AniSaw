const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { getDb } = require('../models/database');
const { requireAdmin } = require('../middleware/auth');

const VIDEO_LANGS = ['Hindi','Bangla','English','Japanese','Hindi Fan Dub','Bangla Fan Dub'];
const VIDEO_KEYS = VIDEO_LANGS.map(l => 'video_' + l.replace(/\s/g,'_').toLowerCase());

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const isVideo = VIDEO_KEYS.includes(file.fieldname);
    const dir = path.join(__dirname, '../../public/uploads', isVideo ? 'videos' : 'thumbnails');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 * 1024 } // 10GB
});

// Build upload fields list
const uploadFields = [
  { name: 'poster', maxCount: 1 },
  { name: 'banner', maxCount: 1 },
  { name: 'thumbnail', maxCount: 1 },
  ...VIDEO_KEYS.map(k => ({ name: k, maxCount: 1 }))
];

router.use(requireAdmin);

// ---- DASHBOARD ----
router.get('/', (req, res) => {
  const db = getDb();
  const stats = {
    anime: db.prepare('SELECT COUNT(*) as c FROM anime').get().c,
    users: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    episodes: db.prepare('SELECT COUNT(*) as c FROM episodes').get().c,
    news: db.prepare('SELECT COUNT(*) as c FROM news').get().c,
  };
  const recentAnime = db.prepare('SELECT * FROM anime ORDER BY created_at DESC LIMIT 5').all();
  const recentUsers = db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 5').all();
  res.render('admin/dashboard', { title: 'Admin Dashboard', stats, recentAnime, recentUsers, messages: req.flash() });
});

// ---- ANIME MANAGEMENT ----
router.get('/anime', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime ORDER BY created_at DESC').all();
  res.render('admin/anime/index', { title: 'Manage Anime', anime, messages: req.flash() });
});

router.get('/anime/create', (req, res) => {
  res.render('admin/anime/create', { title: 'Add Anime', messages: req.flash() });
});

router.post('/anime/create', upload.fields([{ name: 'poster', maxCount: 1 }, { name: 'banner', maxCount: 1 }]), (req, res) => {
  const db = getDb();
  const { title, title_japanese, title_english, synopsis, year, season, status, format, studio, genres, tags, trailer_url, is_featured, is_trending } = req.body;
  const poster = req.files?.poster ? '/uploads/thumbnails/' + req.files.poster[0].filename : '';
  const banner = req.files?.banner ? '/uploads/thumbnails/' + req.files.banner[0].filename : '';
  const genresArr = Array.isArray(genres) ? JSON.stringify(genres) : JSON.stringify(genres ? [genres] : []);
  const tagsArr = tags ? JSON.stringify(tags.split(',').map(t => t.trim()).filter(Boolean)) : '[]';
  const noSeasons = ['Movie','OVA','ONA','Special'].includes(format) ? 1 : 0;

  const result = db.prepare(`
    INSERT INTO anime (uuid, title, title_japanese, title_english, synopsis, poster, banner, trailer_url, year, season, status, format, studio, genres, tags, is_featured, is_trending, no_seasons)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(uuidv4(), title, title_japanese||'', title_english||title, synopsis||'', poster, banner, trailer_url||'', year||null, season||'', status||'Ongoing', format||'TV', studio||'', genresArr, tagsArr, is_featured?1:0, is_trending?1:0, noSeasons);

  // For Movie/no-season formats, auto-create a default season so episodes can be attached
  if (noSeasons) {
    db.prepare('INSERT INTO seasons (anime_id, season_number, title) VALUES (?,1,?)').run(result.lastInsertRowid, format === 'Movie' ? 'Movie' : 'Episodes');
    req.flash('success', 'Anime created! Add episodes directly below.');
    const autoSeason = db.prepare('SELECT id FROM seasons WHERE anime_id = ? LIMIT 1').get(result.lastInsertRowid);
    return res.redirect(`/admin/seasons/${autoSeason.id}/episodes`);
  }

  req.flash('success', 'Anime created! Now add seasons.');
  res.redirect(`/admin/anime/${result.lastInsertRowid}/seasons`);
});

router.get('/anime/:id/edit', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE id = ?').get(req.params.id);
  if (!anime) return res.redirect('/admin/anime');
  anime.genres = JSON.parse(anime.genres || '[]');
  anime.tags = JSON.parse(anime.tags || '[]');
  res.render('admin/anime/edit', { title: 'Edit Anime', anime, messages: req.flash() });
});

router.post('/anime/:id/edit', upload.fields([{ name: 'poster', maxCount: 1 }, { name: 'banner', maxCount: 1 }]), (req, res) => {
  const db = getDb();
  const { title, title_japanese, title_english, synopsis, year, season, status, format, studio, genres, tags, trailer_url, is_featured, is_trending } = req.body;
  const poster = req.files?.poster ? '/uploads/thumbnails/' + req.files.poster[0].filename : req.body.existing_poster;
  const banner = req.files?.banner ? '/uploads/thumbnails/' + req.files.banner[0].filename : req.body.existing_banner;
  const genresArr = Array.isArray(genres) ? JSON.stringify(genres) : JSON.stringify(genres ? [genres] : []);
  const tagsArr = tags ? JSON.stringify(tags.split(',').map(t=>t.trim()).filter(Boolean)) : '[]';
  const noSeasons = ['Movie','OVA','ONA','Special'].includes(format) ? 1 : 0;

  db.prepare(`UPDATE anime SET title=?,title_japanese=?,title_english=?,synopsis=?,poster=?,banner=?,trailer_url=?,year=?,season=?,status=?,format=?,studio=?,genres=?,tags=?,is_featured=?,is_trending=?,no_seasons=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(title, title_japanese||'', title_english||title, synopsis||'', poster, banner, trailer_url||'', year||null, season||'', status||'Ongoing', format||'TV', studio||'', genresArr, tagsArr, is_featured?1:0, is_trending?1:0, noSeasons, req.params.id);

  req.flash('success', 'Anime updated!');
  res.redirect('/admin/anime');
});

router.post('/anime/:id/delete', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM anime WHERE id = ?').run(req.params.id);
  req.flash('success', 'Anime deleted.');
  res.redirect('/admin/anime');
});

// ---- SEASONS ----
router.get('/anime/:id/seasons', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE id = ?').get(req.params.id);
  if (!anime) return res.redirect('/admin/anime');

  // If no-season anime, redirect to episodes directly
  if (anime.no_seasons) {
    const season = db.prepare('SELECT id FROM seasons WHERE anime_id = ? LIMIT 1').get(anime.id);
    if (season) return res.redirect(`/admin/seasons/${season.id}/episodes`);
  }

  const seasons = db.prepare('SELECT * FROM seasons WHERE anime_id = ? ORDER BY season_number').all(req.params.id);
  for (const s of seasons) {
    s.episodeCount = db.prepare('SELECT COUNT(*) as c FROM episodes WHERE season_id = ?').get(s.id).c;
  }
  res.render('admin/anime/seasons', { title: 'Manage Seasons', anime, seasons, messages: req.flash() });
});

router.post('/anime/:id/seasons/create', (req, res) => {
  const db = getDb();
  const { season_number, title, year } = req.body;
  db.prepare('INSERT INTO seasons (anime_id, season_number, title, year) VALUES (?,?,?,?)').run(req.params.id, season_number, title||'', year||null);
  req.flash('success', 'Season created!');
  res.redirect(`/admin/anime/${req.params.id}/seasons`);
});

router.post('/seasons/:seasonId/delete', (req, res) => {
  const db = getDb();
  const season = db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.seasonId);
  db.prepare('DELETE FROM seasons WHERE id = ?').run(req.params.seasonId);
  req.flash('success', 'Season deleted.');
  res.redirect(`/admin/anime/${season.anime_id}/seasons`);
});

// ---- PARTS ----
router.post('/seasons/:seasonId/parts/create', (req, res) => {
  const db = getDb();
  const { part_number, title } = req.body;
  const season = db.prepare('SELECT * FROM seasons WHERE id = ?').get(req.params.seasonId);
  db.prepare('INSERT INTO parts (season_id, part_number, title) VALUES (?,?,?)').run(req.params.seasonId, part_number, title||'');
  req.flash('success', 'Part created!');
  res.redirect(`/admin/anime/${season.anime_id}/seasons`);
});

// ---- EPISODES ----
router.get('/seasons/:seasonId/episodes', (req, res) => {
  const db = getDb();
  const season = db.prepare('SELECT s.*, a.title as anime_title, a.id as anime_id, a.format, a.no_seasons FROM seasons s JOIN anime a ON s.anime_id = a.id WHERE s.id = ?').get(req.params.seasonId);
  if (!season) return res.redirect('/admin/anime');
  const episodes = db.prepare('SELECT * FROM episodes WHERE season_id = ? ORDER BY episode_number').all(req.params.seasonId);
  for (const ep of episodes) {
    ep.sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id = ?').all(ep.id);
  }
  const parts = db.prepare('SELECT * FROM parts WHERE season_id = ?').all(req.params.seasonId);
  res.render('admin/anime/episodes', { title: 'Manage Episodes', season, episodes, parts, VIDEO_LANGS, messages: req.flash() });
});

router.post('/seasons/:seasonId/episodes/create', upload.fields(uploadFields), (req, res) => {
  const db = getDb();
  const { episode_number, title, description, duration, air_date, part_id } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/' + req.files.thumbnail[0].filename : '';
  const result = db.prepare('INSERT INTO episodes (season_id, part_id, episode_number, title, description, thumbnail, duration, air_date) VALUES (?,?,?,?,?,?,?,?)')
    .run(req.params.seasonId, part_id||null, episode_number, title||'', description||'', thumbnail, duration||0, air_date||'');

  // Process each language — file upload takes priority over URL input
  for (const lang of VIDEO_LANGS) {
    const key = 'video_' + lang.replace(/\s/g,'_').toLowerCase();
    const embedKey = 'embed_' + lang.replace(/\s/g,'_').toLowerCase();
    const urlKey = 'url_' + lang.replace(/\s/g,'_').toLowerCase();
    
    let videoUrl = '';
    let isEmbed = 0;

    if (req.files?.[key]?.[0]) {
      // File was uploaded
      videoUrl = '/uploads/videos/' + req.files[key][0].filename;
      isEmbed = 0;
    } else if (req.body[urlKey]) {
      // External URL provided
      videoUrl = req.body[urlKey];
      isEmbed = req.body[embedKey] ? 1 : 0;
    }

    if (videoUrl) {
      db.prepare('INSERT INTO episode_sources (episode_id, language, video_url, is_embed) VALUES (?,?,?,?)')
        .run(result.lastInsertRowid, lang, videoUrl, isEmbed);
    }
  }

  req.flash('success', 'Episode added!');
  res.redirect(`/admin/seasons/${req.params.seasonId}/episodes`);
});

router.post('/episodes/:epId/delete', (req, res) => {
  const db = getDb();
  const ep = db.prepare('SELECT * FROM episodes WHERE id = ?').get(req.params.epId);
  // Delete uploaded video files
  const sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id = ?').all(req.params.epId);
  for (const src of sources) {
    if (src.video_url.startsWith('/uploads/videos/')) {
      const filePath = path.join(__dirname, '../../public', src.video_url);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
  }
  db.prepare('DELETE FROM episodes WHERE id = ?').run(req.params.epId);
  req.flash('success', 'Episode deleted.');
  res.redirect(`/admin/seasons/${ep.season_id}/episodes`);
});

router.get('/episodes/:epId/edit', (req, res) => {
  const db = getDb();
  const episode = db.prepare('SELECT e.*, s.anime_id, s.id as season_id_val FROM episodes e JOIN seasons s ON e.season_id = s.id WHERE e.id = ?').get(req.params.epId);
  const sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id = ?').all(req.params.epId);
  res.render('admin/anime/edit-episode', { title: 'Edit Episode', episode, sources, VIDEO_LANGS, messages: req.flash() });
});

router.post('/episodes/:epId/edit', upload.fields(uploadFields), (req, res) => {
  const db = getDb();
  const { episode_number, title, description, duration, air_date } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/' + req.files.thumbnail[0].filename : req.body.existing_thumbnail;
  db.prepare('UPDATE episodes SET episode_number=?,title=?,description=?,thumbnail=?,duration=?,air_date=? WHERE id=?')
    .run(episode_number, title||'', description||'', thumbnail, duration||0, air_date||'', req.params.epId);

  db.prepare('DELETE FROM episode_sources WHERE episode_id = ?').run(req.params.epId);

  for (const lang of VIDEO_LANGS) {
    const key = 'video_' + lang.replace(/\s/g,'_').toLowerCase();
    const embedKey = 'embed_' + lang.replace(/\s/g,'_').toLowerCase();
    const urlKey = 'url_' + lang.replace(/\s/g,'_').toLowerCase();

    let videoUrl = '';
    let isEmbed = 0;

    if (req.files?.[key]?.[0]) {
      videoUrl = '/uploads/videos/' + req.files[key][0].filename;
      isEmbed = 0;
    } else if (req.body[urlKey]) {
      videoUrl = req.body[urlKey];
      isEmbed = req.body[embedKey] ? 1 : 0;
    } else if (req.body['keep_' + key]) {
      videoUrl = req.body['keep_' + key];
      isEmbed = req.body['keep_embed_' + lang.replace(/\s/g,'_').toLowerCase()] === '1' ? 1 : 0;
    }

    if (videoUrl) {
      db.prepare('INSERT INTO episode_sources (episode_id, language, video_url, is_embed) VALUES (?,?,?,?)')
        .run(req.params.epId, lang, videoUrl, isEmbed);
    }
  }

  req.flash('success', 'Episode updated!');
  res.redirect('back');
});

// ---- USER MANAGEMENT ----
router.get('/users', (req, res) => {
  const db = getDb();
  const users = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
  res.render('admin/users', { title: 'Manage Users', users, messages: req.flash() });
});

router.post('/users/create', (req, res) => {
  const db = getDb();
  const { email, username, full_name, password, is_admin } = req.body;
  if (!email || !username || !password) { req.flash('error', 'Fill in all required fields.'); return res.redirect('/admin/users'); }
  const hash = bcrypt.hashSync(password, 12);
  try {
    db.prepare('INSERT INTO users (uuid, email, username, full_name, password_hash, is_admin) VALUES (?,?,?,?,?,?)').run(uuidv4(), email, username, full_name||username, hash, is_admin?1:0);
    req.flash('success', 'User created!');
  } catch (e) { req.flash('error', 'Email or username already exists.'); }
  res.redirect('/admin/users');
});

router.post('/users/:id/toggle-admin', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (user && user.id !== req.session.userId) db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(user.is_admin?0:1, req.params.id);
  req.flash('success', 'User role updated.');
  res.redirect('/admin/users');
});

router.post('/users/:id/toggle-active', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (user && user.id !== req.session.userId) db.prepare('UPDATE users SET is_active = ? WHERE id = ?').run(user.is_active?0:1, req.params.id);
  req.flash('success', 'User status updated.');
  res.redirect('/admin/users');
});

router.post('/users/:id/delete', (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id);
  if (user && user.id !== req.session.userId) db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  req.flash('success', 'User deleted.');
  res.redirect('/admin/users');
});

// ---- NEWS ----
router.get('/news', (req, res) => {
  const db = getDb();
  const news = db.prepare('SELECT * FROM news ORDER BY created_at DESC').all();
  res.render('admin/news', { title: 'Manage News', news, messages: req.flash() });
});

router.post('/news/create', upload.fields([{ name: 'thumbnail', maxCount: 1 }]), (req, res) => {
  const db = getDb();
  const { title, content, excerpt, is_featured } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/' + req.files.thumbnail[0].filename : '';
  db.prepare('INSERT INTO news (title, content, excerpt, thumbnail, author_id, is_featured) VALUES (?,?,?,?,?,?)').run(title, content||'', excerpt||'', thumbnail, req.session.userId, is_featured?1:0);
  req.flash('success', 'News created!');
  res.redirect('/admin/news');
});

router.post('/news/:id/delete', (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM news WHERE id = ?').run(req.params.id);
  req.flash('success', 'News deleted.');
  res.redirect('/admin/news');
});

module.exports = router;

// ---- DATABASE MANAGEMENT ----

router.get('/database', (req, res) => {
  const db = getDb();
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const animeCount = db.prepare('SELECT COUNT(*) as c FROM anime').get().c;
  const episodeCount = db.prepare('SELECT COUNT(*) as c FROM episodes').get().c;
  const sourceCount = db.prepare('SELECT COUNT(*) as c FROM episode_sources').get().c;
  res.render('admin/database', {
    title: 'Database Manager',
    stats: { userCount, animeCount, episodeCount, sourceCount },
    messages: req.flash()
  });
});

// ---- EXPORT ----
router.get('/database/export/users', (req, res) => {
  const db = getDb();
  const users = db.prepare('SELECT id, uuid, email, username, full_name, avatar, banner, is_admin, is_active, following_count, followers_count, created_at FROM users').all();
  const follows = db.prepare('SELECT * FROM follows').all();
  const lists = db.prepare('SELECT * FROM user_anime_list').all();
  const history = db.prepare('SELECT * FROM watch_history').all();
  const collections = db.prepare('SELECT * FROM collections').all();
  const collectionAnime = db.prepare('SELECT * FROM collection_anime').all();

  const data = {
    exported_at: new Date().toISOString(),
    version: '2.0',
    type: 'users',
    users, follows, lists, history, collections, collectionAnime
  };

  res.setHeader('Content-Disposition', `attachment; filename="anisaw-users-${Date.now()}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(data, null, 2));
});

router.get('/database/export/anime', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime').all();
  const seasons = db.prepare('SELECT * FROM seasons').all();
  const parts = db.prepare('SELECT * FROM parts').all();
  const episodes = db.prepare('SELECT * FROM episodes').all();
  const sources = db.prepare('SELECT * FROM episode_sources').all();
  const news = db.prepare('SELECT * FROM news').all();

  const data = {
    exported_at: new Date().toISOString(),
    version: '2.0',
    type: 'anime',
    anime, seasons, parts, episodes, sources, news
  };

  res.setHeader('Content-Disposition', `attachment; filename="anisaw-anime-${Date.now()}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(data, null, 2));
});

// ---- IMPORT ----
router.post('/database/import/users', upload.single('import_file'), (req, res) => {
  try {
    const db = getDb();
    let data;

    if (req.file) {
      data = JSON.parse(require('fs').readFileSync(req.file.path, 'utf8'));
      require('fs').unlinkSync(req.file.path);
    } else if (req.body.import_json) {
      data = JSON.parse(req.body.import_json);
    } else {
      req.flash('error', 'No data provided.');
      return res.redirect('/admin/database');
    }

    if (data.type !== 'users') {
      req.flash('error', 'Wrong file type. Please use a users export file.');
      return res.redirect('/admin/database');
    }

    const mode = req.body.import_mode || 'skip'; // 'skip' or 'overwrite'
    let imported = 0, skipped = 0;

    const importTx = db.transaction(() => {
      // Import users
      for (const u of (data.users || [])) {
        const existing = db.prepare('SELECT id FROM users WHERE email = ? OR uuid = ?').get(u.email, u.uuid);
        if (existing) {
          if (mode === 'overwrite') {
            db.prepare(`UPDATE users SET username=?,full_name=?,avatar=?,banner=?,is_admin=?,is_active=?,following_count=?,followers_count=? WHERE email=?`)
              .run(u.username, u.full_name, u.avatar, u.banner, u.is_admin, u.is_active, u.following_count, u.followers_count, u.email);
            imported++;
          } else { skipped++; }
        } else {
          // Insert with a placeholder password if not present
          const hash = u.password_hash || bcrypt.hashSync('ChangeMe123!', 10);
          db.prepare(`INSERT OR IGNORE INTO users (uuid,email,username,full_name,password_hash,avatar,banner,is_admin,is_active,following_count,followers_count,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(u.uuid, u.email, u.username, u.full_name||u.username, hash, u.avatar||'', u.banner||'', u.is_admin||0, u.is_active!==undefined?u.is_active:1, u.following_count||0, u.followers_count||0, u.created_at||new Date().toISOString());
          imported++;
        }
      }

      // Import collections
      for (const c of (data.collections || [])) {
        const owner = db.prepare('SELECT id FROM users WHERE id = ?').get(c.user_id);
        if (!owner) continue;
        db.prepare(`INSERT OR IGNORE INTO collections (id,user_id,title,description,is_public,anime_count,created_at) VALUES (?,?,?,?,?,?,?)`)
          .run(c.id, c.user_id, c.title, c.description||'', c.is_public!==undefined?c.is_public:1, c.anime_count||0, c.created_at||new Date().toISOString());
      }

      for (const ca of (data.collectionAnime || [])) {
        db.prepare(`INSERT OR IGNORE INTO collection_anime (collection_id,anime_id,added_at) VALUES (?,?,?)`)
          .run(ca.collection_id, ca.anime_id, ca.added_at||new Date().toISOString());
      }
    });

    importTx();
    req.flash('success', `Users import complete: ${imported} imported, ${skipped} skipped.`);
  } catch (e) {
    console.error('Import error:', e);
    req.flash('error', 'Import failed: ' + e.message);
  }
  res.redirect('/admin/database');
});

router.post('/database/import/anime', upload.single('import_file'), (req, res) => {
  try {
    const db = getDb();
    let data;

    if (req.file) {
      data = JSON.parse(require('fs').readFileSync(req.file.path, 'utf8'));
      require('fs').unlinkSync(req.file.path);
    } else if (req.body.import_json) {
      data = JSON.parse(req.body.import_json);
    } else {
      req.flash('error', 'No data provided.');
      return res.redirect('/admin/database');
    }

    if (data.type !== 'anime') {
      req.flash('error', 'Wrong file type. Please use an anime export file.');
      return res.redirect('/admin/database');
    }

    const mode = req.body.import_mode || 'skip';
    let imported = 0, skipped = 0;

    const importTx = db.transaction(() => {
      // Build ID remapping tables
      const animeIdMap = {};
      const seasonIdMap = {};
      const partIdMap = {};
      const episodeIdMap = {};

      for (const a of (data.anime || [])) {
        const existing = db.prepare('SELECT id FROM anime WHERE uuid = ?').get(a.uuid);
        if (existing) {
          animeIdMap[a.id] = existing.id;
          if (mode === 'overwrite') {
            db.prepare(`UPDATE anime SET title=?,title_japanese=?,title_english=?,synopsis=?,poster=?,banner=?,trailer_url=?,year=?,season=?,status=?,format=?,studio=?,genres=?,tags=?,is_featured=?,is_trending=?,no_seasons=?,updated_at=CURRENT_TIMESTAMP WHERE uuid=?`)
              .run(a.title,a.title_japanese||'',a.title_english||a.title,a.synopsis||'',a.poster||'',a.banner||'',a.trailer_url||'',a.year||null,a.season||'',a.status||'Ongoing',a.format||'TV',a.studio||'',a.genres||'[]',a.tags||'[]',a.is_featured||0,a.is_trending||0,a.no_seasons||0,a.uuid);
            imported++;
          } else { skipped++; }
        } else {
          const result = db.prepare(`INSERT INTO anime (uuid,title,title_japanese,title_english,synopsis,poster,banner,trailer_url,year,season,status,format,studio,genres,tags,is_featured,is_trending,no_seasons,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(a.uuid,a.title,a.title_japanese||'',a.title_english||a.title,a.synopsis||'',a.poster||'',a.banner||'',a.trailer_url||'',a.year||null,a.season||'',a.status||'Ongoing',a.format||'TV',a.studio||'',a.genres||'[]',a.tags||'[]',a.is_featured||0,a.is_trending||0,a.no_seasons||0,a.created_at||new Date().toISOString());
          animeIdMap[a.id] = result.lastInsertRowid;
          imported++;
        }
      }

      for (const s of (data.seasons || [])) {
        const newAnimeId = animeIdMap[s.anime_id];
        if (!newAnimeId) continue;
        const result = db.prepare(`INSERT OR IGNORE INTO seasons (anime_id,season_number,title,year) VALUES (?,?,?,?)`)
          .run(newAnimeId, s.season_number, s.title||'', s.year||null);
        const newId = result.lastInsertRowid || db.prepare('SELECT id FROM seasons WHERE anime_id=? AND season_number=?').get(newAnimeId,s.season_number)?.id;
        if (newId) seasonIdMap[s.id] = newId;
      }

      for (const p of (data.parts || [])) {
        const newSeasonId = seasonIdMap[p.season_id];
        if (!newSeasonId) continue;
        const result = db.prepare(`INSERT OR IGNORE INTO parts (season_id,part_number,title) VALUES (?,?,?)`)
          .run(newSeasonId, p.part_number, p.title||'');
        if (result.lastInsertRowid) partIdMap[p.id] = result.lastInsertRowid;
      }

      for (const ep of (data.episodes || [])) {
        const newSeasonId = seasonIdMap[ep.season_id];
        if (!newSeasonId) continue;
        const newPartId = ep.part_id ? partIdMap[ep.part_id] : null;
        const result = db.prepare(`INSERT OR IGNORE INTO episodes (season_id,part_id,episode_number,title,description,thumbnail,duration,air_date) VALUES (?,?,?,?,?,?,?,?)`)
          .run(newSeasonId,newPartId||null,ep.episode_number,ep.title||'',ep.description||'',ep.thumbnail||'',ep.duration||0,ep.air_date||'');
        if (result.lastInsertRowid) episodeIdMap[ep.id] = result.lastInsertRowid;
      }

      for (const src of (data.sources || [])) {
        const newEpId = episodeIdMap[src.episode_id];
        if (!newEpId) continue;
        db.prepare(`INSERT OR IGNORE INTO episode_sources (episode_id,language,quality,video_url,is_embed) VALUES (?,?,?,?,?)`)
          .run(newEpId, src.language, src.quality||'1080p', src.video_url, src.is_embed||0);
      }

      for (const n of (data.news || [])) {
        db.prepare(`INSERT OR IGNORE INTO news (title,content,excerpt,thumbnail,is_featured,created_at) VALUES (?,?,?,?,?,?)`)
          .run(n.title,n.content||'',n.excerpt||'',n.thumbnail||'',n.is_featured||0,n.created_at||new Date().toISOString());
      }
    });

    importTx();
    req.flash('success', `Anime import complete: ${imported} imported, ${skipped} skipped.`);
  } catch (e) {
    console.error('Import error:', e);
    req.flash('error', 'Import failed: ' + e.message);
  }
  res.redirect('/admin/database');
});
