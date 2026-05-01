const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const { getDb, systemLog, getSetting, setSetting, makeSlug } = require('../models/database');
const { requireAdmin } = require('../middleware/auth');

const VIDEO_LANGS = ['Hindi','Bangla','English','Japanese','Hindi Fan Dub','Bangla Fan Dub'];
const VIDEO_KEYS = VIDEO_LANGS.map(l => 'video_' + l.replace(/\s/g,'_').toLowerCase());

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const isVideo = VIDEO_KEYS.includes(file.fieldname);
    const dir = path.join(__dirname, '../../public/uploads', isVideo ? 'videos' : 'thumbnails');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});
const upload = multer({ storage, limits: { fileSize: 10*1024*1024*1024 } });
const uploadFields = [
  { name: 'poster', maxCount: 1 }, { name: 'banner', maxCount: 1 },
  { name: 'thumbnail', maxCount: 1 }, { name: 'hero_file', maxCount: 1 },
  { name: 'avatar_file', maxCount: 1 }, { name: 'site_logo_file', maxCount: 1 },
  { name: 'site_favicon_file', maxCount: 1 },
  { name: 'import_file', maxCount: 1 },
  ...VIDEO_KEYS.map(k => ({ name: k, maxCount: 1 }))
];

router.use(requireAdmin);

function convertVideoUrl(url) {
  if (!url) return url;
  // YouTube watch -> embed
  if (url.includes('youtube.com/watch')) {
    const m = url.match(/[?&]v=([^&]+)/);
    if (m) return `https://www.youtube.com/embed/${m[1]}?rel=0`;
  }
  // youtu.be -> embed
  const ytShort = url.match(/youtu\.be\/([^?]+)/);
  if (ytShort) return `https://www.youtube.com/embed/${ytShort[1]}?rel=0`;
  // bilibili
  if (url.includes('bilibili.com/video/')) {
    const m = url.match(/video\/(BV[^/?]+)/);
    if (m) return `https://player.bilibili.com/player.html?bvid=${m[1]}&autoplay=0`;
  }
  return url;
}


function gravatar(email, size=80) {
  const hash = crypto.createHash('md5').update((email||'').trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=${size}`;
}

// ===== DASHBOARD =====
router.get('/', (req, res) => {
  const db = getDb();
  const stats = {
    anime: db.prepare('SELECT COUNT(*) as c FROM anime').get().c,
    users: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    episodes: db.prepare('SELECT COUNT(*) as c FROM episodes').get().c,
    watchSessions: db.prepare('SELECT COUNT(*) as c FROM watch_history').get().c,
  };
  const recentAnime = db.prepare('SELECT * FROM anime ORDER BY created_at DESC LIMIT 6').all();
  const recentUsers = db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 5').all();
  recentUsers.forEach(u => { if (!u.avatar) u.avatar = gravatar(u.email); });
  res.render('admin/dashboard', { title: 'Dashboard', stats, uploadSize, dbSize, recentAnime, recentUsers, messages: req.flash() });
});

// ===== ANIME LIST =====
router.get('/anime', (req, res) => {
  const db = getDb();
  const q = req.query.q || '';
  let anime;
  if (q) {
    const all = db.prepare('SELECT * FROM anime ORDER BY created_at DESC').all();
    anime = all.filter(a => a.title.toLowerCase().includes(q.toLowerCase()) || (a.title_english||'').toLowerCase().includes(q.toLowerCase()));
  } else {
    anime = db.prepare('SELECT * FROM anime ORDER BY created_at DESC').all();
  }
  res.render('admin/anime/index', { title: 'Manage Anime', anime, q, messages: req.flash() });
});

// ===== CREATE ANIME (TV) =====
router.get('/anime/create', (req, res) => {
  res.render('admin/anime/create', { title: 'Add TV Series', type: 'TV', messages: req.flash() });
});
router.get('/anime/create-movie', (req, res) => {
  res.render('admin/anime/create', { title: 'Add Movie / OVA', type: 'Movie', messages: req.flash() });
});

router.post('/anime/create', upload.fields(uploadFields), (req, res) => {
  const db = getDb();
  const { title, title_japanese, title_english, synopsis, year, season, status, format, studio, genres, tags, trailer_url, is_featured, is_trending, mal_id } = req.body;
  const poster = req.files?.poster ? '/uploads/thumbnails/' + req.files.poster[0].filename : '';
  const banner = req.files?.banner ? '/uploads/thumbnails/' + req.files.banner[0].filename : '';
  const genresArr = Array.isArray(genres) ? JSON.stringify(genres) : JSON.stringify(genres ? [genres] : []);
  const tagsArr = tags ? JSON.stringify(tags.split(',').map(t=>t.trim()).filter(Boolean)) : '[]';
  const noSeasons = ['Movie','OVA','ONA','Special'].includes(format) ? 1 : 0;
  const id = uuidv4();

  const result = db.prepare(`INSERT INTO anime (uuid,title,title_japanese,title_english,synopsis,poster,banner,trailer_url,year,season,status,format,studio,genres,tags,is_featured,is_trending,no_seasons,mal_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, title, title_japanese||'', title_english||title, synopsis||'', poster, banner, trailer_url||'', year||null, season||'', status||'Ongoing', format||'TV', studio||'', genresArr, tagsArr, is_featured?1:0, is_trending?1:0, noSeasons, mal_id||'');

  systemLog(db, 'info', `Anime created: ${title}`, { id: result.lastInsertRowid });

  if (noSeasons) {
    db.prepare('INSERT INTO seasons (anime_id,season_number,title) VALUES (?,1,?)').run(result.lastInsertRowid, format==='Movie'?'Movie':'Episodes');
    req.flash('success', `${format} created! Add episodes below.`);
    const autoSeason = db.prepare('SELECT id FROM seasons WHERE anime_id=? LIMIT 1').get(result.lastInsertRowid);
    return res.redirect(`/admin/seasons/${autoSeason.id}/episodes`);
  }
  req.flash('success', 'Anime created! Now add seasons.');
  res.redirect(`/admin/anime/${result.lastInsertRowid}/seasons`);
});

// ===== EDIT ANIME =====
router.get('/anime/:id/edit', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE id=?').get(req.params.id);
  if (!anime) { req.flash('error','Anime not found'); return res.redirect('/admin/anime'); }
  try { anime.genres = JSON.parse(anime.genres||'[]'); } catch(e) { anime.genres = []; }
  try { anime.tags = JSON.parse(anime.tags||'[]'); } catch(e) { anime.tags = []; }
  res.render('admin/anime/edit', { title: 'Edit: '+anime.title, anime, messages: req.flash() });
});

router.post('/anime/:id/edit', upload.fields(uploadFields), (req, res) => {
  const db = getDb();
  const { title, title_japanese, title_english, synopsis, year, season, status, format, studio, genres, tags, trailer_url, is_featured, is_trending, mal_id } = req.body;
  const poster = req.files?.poster ? '/uploads/thumbnails/'+req.files.poster[0].filename : req.body.existing_poster||'';
  const banner = req.files?.banner ? '/uploads/thumbnails/'+req.files.banner[0].filename : req.body.existing_banner||'';
  const genresArr = Array.isArray(genres) ? JSON.stringify(genres) : JSON.stringify(genres?[genres]:[]);
  const tagsArr = tags ? JSON.stringify(tags.split(',').map(t=>t.trim()).filter(Boolean)) : '[]';
  const noSeasons = ['Movie','OVA','ONA','Special'].includes(format) ? 1 : 0;
  db.prepare(`UPDATE anime SET title=?,title_japanese=?,title_english=?,synopsis=?,poster=?,banner=?,trailer_url=?,year=?,season=?,status=?,format=?,studio=?,genres=?,tags=?,is_featured=?,is_trending=?,no_seasons=?,mal_id=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`)
    .run(title,title_japanese||'',title_english||title,synopsis||'',poster,banner,trailer_url||'',year||null,season||'',status||'Ongoing',format||'TV',studio||'',genresArr,tagsArr,is_featured?1:0,is_trending?1:0,noSeasons,mal_id||'',req.params.id);
  systemLog(db,'info',`Anime updated: ${title}`);
  req.flash('success','Anime updated!');
  res.redirect('/admin/anime');
});

// ===== SET HERO MEDIA =====
router.post('/anime/:id/hero', upload.fields([{name:'hero_file',maxCount:1}]), (req,res) => {
  const db = getDb();
  const { hero_media_type, hero_media_url } = req.body;
  let heroUrl = hero_media_url || '';
  if (req.files?.hero_file) heroUrl = '/uploads/thumbnails/' + req.files.hero_file[0].filename;
  db.prepare('UPDATE anime SET hero_media=?,hero_media_type=? WHERE id=?').run(heroUrl, hero_media_type||'image', req.params.id);
  // Also update site hero if this is the featured anime
  const featured = db.prepare('SELECT uuid FROM anime WHERE id=?').get(req.params.id);
  if (featured && getSetting('hero_anime_uuid') === featured.uuid) {
    setSetting('hero_media_url', heroUrl);
    setSetting('hero_media_type', hero_media_type||'image');
  }
  req.flash('success','Hero media updated!');
  res.redirect(`/admin/anime/${req.params.id}/edit`);
});

router.post('/anime/:id/delete', (req,res) => {
  const db = getDb();
  const a = db.prepare('SELECT title FROM anime WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM anime WHERE id=?').run(req.params.id);
  if (a) systemLog(db,'info',`Anime deleted: ${a.title}`);
  req.flash('success','Anime deleted.');
  res.redirect('/admin/anime');
});

// ===== SEASONS =====
router.get('/anime/:id/seasons', (req,res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE id=?').get(req.params.id);
  if (!anime) return res.redirect('/admin/anime');
  if (anime.no_seasons) {
    const s = db.prepare('SELECT id FROM seasons WHERE anime_id=? LIMIT 1').get(anime.id);
    if (s) return res.redirect(`/admin/seasons/${s.id}/episodes`);
  }
  const seasons = db.prepare('SELECT * FROM seasons WHERE anime_id=? ORDER BY season_number').all(req.params.id);
  seasons.forEach(s => { s.episodeCount = db.prepare('SELECT COUNT(*) as c FROM episodes WHERE season_id=?').get(s.id).c; });
  res.render('admin/anime/seasons', { title: 'Seasons: '+anime.title, anime, seasons, messages: req.flash() });
});
router.post('/anime/:id/seasons/create', (req,res) => {
  const db = getDb();
  const { season_number, title, year } = req.body;
  db.prepare('INSERT INTO seasons (anime_id,season_number,title,year) VALUES (?,?,?,?)').run(req.params.id,season_number,title||'',year||null);
  req.flash('success','Season created!');
  res.redirect(`/admin/anime/${req.params.id}/seasons`);
});
router.post('/seasons/:id/delete', (req,res) => {
  const db = getDb();
  const s = db.prepare('SELECT * FROM seasons WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM seasons WHERE id=?').run(req.params.id);
  req.flash('success','Season deleted.');
  res.redirect(`/admin/anime/${s?.anime_id}/seasons`);
});
router.post('/seasons/:id/parts/create', (req,res) => {
  const db = getDb();
  const { part_number, title } = req.body;
  const s = db.prepare('SELECT * FROM seasons WHERE id=?').get(req.params.id);
  db.prepare('INSERT INTO parts (season_id,part_number,title) VALUES (?,?,?)').run(req.params.id,part_number,title||'');
  req.flash('success','Part created!');
  res.redirect(`/admin/anime/${s?.anime_id}/seasons`);
});

// ===== EPISODES =====
router.get('/seasons/:id/episodes', (req,res) => {
  const db = getDb();
  const season = db.prepare('SELECT s.*,a.title as anime_title,a.id as anime_id,a.format,a.no_seasons FROM seasons s JOIN anime a ON s.anime_id=a.id WHERE s.id=?').get(req.params.id);
  if (!season) return res.redirect('/admin/anime');
  const episodes = db.prepare('SELECT * FROM episodes WHERE season_id=? ORDER BY episode_number').all(req.params.id);
  episodes.forEach(ep => { ep.sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=?').all(ep.id); });
  const parts = db.prepare('SELECT * FROM parts WHERE season_id=?').all(req.params.id);
  res.render('admin/anime/episodes', { title: 'Episodes', season, episodes, parts, VIDEO_LANGS, messages: req.flash() });
});

router.post('/seasons/:id/episodes/create', upload.fields(uploadFields), (req,res) => {
  const db = getDb();
  const { episode_number, title, description, duration, air_date, part_id } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/'+req.files.thumbnail[0].filename : '';
  const result = db.prepare('INSERT INTO episodes (season_id,part_id,episode_number,title,description,thumbnail,duration,air_date) VALUES (?,?,?,?,?,?,?,?)')
    .run(req.params.id,part_id||null,episode_number,title||'',description||'',thumbnail,duration||0,air_date||'');

  for (const lang of VIDEO_LANGS) {
    const key = 'video_'+lang.replace(/\s/g,'_').toLowerCase();
    const urlKey = 'url_'+lang.replace(/\s/g,'_').toLowerCase();
    const embedKey = 'embed_'+lang.replace(/\s/g,'_').toLowerCase();
    let videoUrl='', isEmbed=0, sourceType='direct';
    if (req.files?.[key]?.[0]) { videoUrl='/uploads/videos/'+req.files[key][0].filename; sourceType='upload'; }
    else if (req.body[urlKey]) {
      videoUrl=req.body[urlKey]; isEmbed=req.body[embedKey]?1:0;
      sourceType = videoUrl.includes('youtube')||videoUrl.includes('youtu.be') ? 'youtube' : videoUrl.includes('bilibili') ? 'bilibili' : isEmbed ? 'embed' : 'external';
    }
    if (videoUrl) db.prepare('INSERT INTO episode_sources (episode_id,language,video_url,is_embed,source_type) VALUES (?,?,?,?,?)').run(result.lastInsertRowid,lang,videoUrl,isEmbed,sourceType);
  }

  const season = db.prepare('SELECT * FROM seasons WHERE id=?').get(req.params.id);
  systemLog(db,'info',`Episode ${episode_number} added to anime ${season?.anime_id}`);
  req.flash('success','Episode added!');
  res.redirect(`/admin/seasons/${req.params.id}/episodes`);
});

router.get('/episodes/:id/edit', (req,res) => {
  const db = getDb();
  const episode = db.prepare('SELECT e.*,s.id as season_id_val,s.anime_id FROM episodes e JOIN seasons s ON e.season_id=s.id WHERE e.id=?').get(req.params.id);
  const sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=?').all(req.params.id);
  res.render('admin/anime/edit-episode', { title: 'Edit Episode', episode, sources, VIDEO_LANGS, messages: req.flash() });
});

router.post('/episodes/:id/edit', upload.fields(uploadFields), (req,res) => {
  const db = getDb();
  const { episode_number, title, description, duration, air_date } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/'+req.files.thumbnail[0].filename : req.body.existing_thumbnail||'';
  db.prepare('UPDATE episodes SET episode_number=?,title=?,description=?,thumbnail=?,duration=?,air_date=? WHERE id=?').run(episode_number,title||'',description||'',thumbnail,duration||0,air_date||'',req.params.id);
  db.prepare('DELETE FROM episode_sources WHERE episode_id=?').run(req.params.id);
  for (const lang of VIDEO_LANGS) {
    const key = 'video_'+lang.replace(/\s/g,'_').toLowerCase();
    const urlKey = 'url_'+lang.replace(/\s/g,'_').toLowerCase();
    const embedKey = 'embed_'+lang.replace(/\s/g,'_').toLowerCase();
    const keepKey = 'keep_'+key;
    let videoUrl='', isEmbed=0, sourceType='direct';
    if (req.files?.[key]?.[0]) { videoUrl='/uploads/videos/'+req.files[key][0].filename; sourceType='upload'; }
    else if (req.body[urlKey]) { videoUrl=req.body[urlKey]; isEmbed=req.body[embedKey]?1:0; sourceType=isEmbed?'embed':'external'; }
    else if (req.body[keepKey]) { videoUrl=req.body[keepKey]; isEmbed=req.body['keep_embed_'+lang.replace(/\s/g,'_').toLowerCase()]?1:0; sourceType='kept'; }
    if (videoUrl) db.prepare('INSERT INTO episode_sources (episode_id,language,video_url,is_embed,source_type) VALUES (?,?,?,?,?)').run(req.params.id,lang,videoUrl,isEmbed,sourceType);
  }
  req.flash('success','Episode updated!');
  res.redirect('back');
});

router.post('/episodes/:id/delete', (req,res) => {
  const db = getDb();
  const ep = db.prepare('SELECT * FROM episodes WHERE id=?').get(req.params.id);
  db.prepare('DELETE FROM episodes WHERE id=?').run(req.params.id);
  req.flash('success','Episode deleted.');
  res.redirect('back');
});

// ===== USERS =====
router.get('/users', (req,res) => {
  const db = getDb();
  const users = db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
  users.forEach(u => { if(!u.avatar) u.avatar = gravatar(u.email); });
  res.render('admin/users', { title: 'Users', users, messages: req.flash() });
});

router.post('/users/create', upload.fields([{name:'avatar_file',maxCount:1}]), (req,res) => {
  const db = getDb();
  const { email, username, full_name, password, is_admin } = req.body;
  if (!email||!username||!password) { req.flash('error','Fill all required fields'); return res.redirect('/admin/users'); }
  const avatar = req.files?.avatar_file ? '/uploads/thumbnails/'+req.files.avatar_file[0].filename : '';
  const hash = bcrypt.hashSync(password, 12);
  try {
    db.prepare('INSERT INTO users (uuid,email,username,full_name,password_hash,avatar,is_admin) VALUES (?,?,?,?,?,?,?)').run(uuidv4(),email,username,full_name||username,hash,avatar,is_admin?1:0);
    systemLog(db,'info',`User created: ${username}`);
    req.flash('success','User created!');
  } catch(e) { req.flash('error','Email or username already exists.'); }
  res.redirect('/admin/users');
});

router.get('/users/:id/edit', (req,res) => {
  const db = getDb();
  const editUser = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!editUser) { req.flash('error','User not found'); return res.redirect('/admin/users'); }
  if (!editUser.avatar) editUser.avatar = gravatar(editUser.email);
  res.render('admin/user-edit', { title: 'Edit User', editUser, messages: req.flash() });
});

router.post('/users/:id/edit', upload.fields([{name:'avatar_file',maxCount:1}]), (req,res) => {
  const db = getDb();
  const { email, username, full_name, bio, password } = req.body;
  const avatar = req.files?.avatar_file ? '/uploads/thumbnails/'+req.files.avatar_file[0].filename : req.body.existing_avatar||'';
  if (password && password.length >= 6) {
    const hash = bcrypt.hashSync(password, 12);
    db.prepare('UPDATE users SET email=?,username=?,full_name=?,bio=?,avatar=?,password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(email,username,full_name||username,bio||'',avatar,hash,req.params.id);
  } else {
    db.prepare('UPDATE users SET email=?,username=?,full_name=?,bio=?,avatar=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(email,username,full_name||username,bio||'',avatar,req.params.id);
  }
  req.flash('success','User updated!');
  res.redirect('/admin/users');
});

router.post('/users/:id/toggle-admin', (req,res) => {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (u && u.id !== req.session.userId) db.prepare('UPDATE users SET is_admin=? WHERE id=?').run(u.is_admin?0:1,req.params.id);
  req.flash('success','Role updated.');
  res.redirect('/admin/users');
});
router.post('/users/:id/toggle-active', (req,res) => {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (u && u.id !== req.session.userId) db.prepare('UPDATE users SET is_active=? WHERE id=?').run(u.is_active?0:1,req.params.id);
  req.flash('success','Status updated.');
  res.redirect('/admin/users');
});
router.post('/users/:id/delete', (req,res) => {
  const db = getDb();
  const u = db.prepare('SELECT id FROM users WHERE id=?').get(req.params.id);
  if (u && u.id !== req.session.userId) db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  req.flash('success','User deleted.');
  res.redirect('/admin/users');
});

// ===== NEWS =====
router.get('/news', (req,res) => {
  const db = getDb();
  const news = db.prepare('SELECT * FROM news ORDER BY created_at DESC').all();
  res.render('admin/news', { title: 'News', news, messages: req.flash() });
});
router.post('/news/create', upload.fields([{name:'thumbnail',maxCount:1}]), (req,res) => {
  const db = getDb();
  const { title, content, excerpt, is_featured } = req.body;
  const thumbnail = req.files?.thumbnail ? '/uploads/thumbnails/'+req.files.thumbnail[0].filename : '';
  db.prepare('INSERT INTO news (title,content,excerpt,thumbnail,author_id,is_featured) VALUES (?,?,?,?,?,?)').run(title,content||'',excerpt||'',thumbnail,req.session.userId,is_featured?1:0);
  req.flash('success','News published!');
  res.redirect('/admin/news');
});
router.post('/news/:id/delete', (req,res) => {
  const db = getDb();
  db.prepare('DELETE FROM news WHERE id=?').run(req.params.id);
  req.flash('success','News deleted.');
  res.redirect('/admin/news');
});


// ===== HERO BANNER =====
router.get('/hero', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT id, uuid, title, year, poster FROM anime ORDER BY title ASC').all();
  const currentHeroUuid = getSetting('hero_anime_uuid') || '';
  const currentHeroAnime = currentHeroUuid ? db.prepare('SELECT * FROM anime WHERE uuid=?').get(currentHeroUuid) : null;
  const currentMediaUrl = getSetting('hero_media_url') || '';
  const currentMediaType = getSetting('hero_media_type') || 'image';
  res.render('admin/hero', { title: 'Hero Banner', anime, currentHeroUuid, currentHeroAnime, currentMediaUrl, currentMediaType, messages: req.flash() });
});

router.post('/hero', upload.fields([{name:'hero_file',maxCount:1}]), (req, res) => {
  const { hero_anime_uuid, hero_media_type, hero_media_url } = req.body;
  setSetting('hero_anime_uuid', hero_anime_uuid || '');
  setSetting('hero_media_type', hero_media_type || 'image');
  if (req.files?.hero_file) {
    setSetting('hero_media_url', '/uploads/hero/' + req.files.hero_file[0].filename);
  } else if (hero_media_url !== undefined) {
    // Auto-convert YouTube watch URL to embed
    let url = hero_media_url;
    if (url.includes('youtube.com/watch')) {
      const m = url.match(/[?&]v=([^&]+)/);
      if (m) url = 'https://www.youtube.com/embed/' + m[1] + '?autoplay=1&mute=1&loop=1&controls=0&playlist=' + m[1];
    }
    setSetting('hero_media_url', url);
  }
  systemLog(getDb(), 'info', 'Hero banner updated');
  req.flash('success', 'Hero banner saved!');
  res.redirect('/admin/hero');
});

// ===== SETTINGS =====
router.get('/settings', (req,res) => {
  const db = getDb();
  const settings = {};
  db.prepare('SELECT key,value FROM site_settings').all().forEach(r => settings[r.key] = r.value);
  const heroAnime = settings.hero_anime_uuid ? db.prepare('SELECT * FROM anime WHERE uuid=?').get(settings.hero_anime_uuid) : null;
  const featuredAnime = db.prepare('SELECT id,uuid,title,poster FROM anime ORDER BY title ASC').all();
  res.render('admin/settings', { title: 'Site Settings', settings, heroAnime, featuredAnime, messages: req.flash() });
});
router.post('/settings', upload.fields([{name:'site_logo_file',maxCount:1},{name:'site_favicon_file',maxCount:1},{name:'hero_file',maxCount:1}]), (req,res) => {
  const { site_name, site_tagline, hero_anime_uuid, hero_media_type, hero_media_url, allow_registration } = req.body;
  if (req.files?.site_logo_file) setSetting('site_logo', '/uploads/thumbnails/'+req.files.site_logo_file[0].filename);
  if (req.files?.site_favicon_file) setSetting('site_favicon', '/uploads/thumbnails/'+req.files.site_favicon_file[0].filename);
  if (site_name) setSetting('site_name', site_name);
  if (site_tagline) setSetting('site_tagline', site_tagline);
  if (hero_anime_uuid) setSetting('hero_anime_uuid', hero_anime_uuid);
  if (hero_media_type) setSetting('hero_media_type', hero_media_type);
  if (hero_media_url !== undefined) setSetting('hero_media_url', hero_media_url);
  setSetting('allow_registration', allow_registration ? '1' : '0');
  setSetting('maintenance_mode', req.body.maintenance_mode ? '1' : '0');
  // Social links
  if (req.body.site_name_color) setSetting('site_name_color', req.body.site_name_color);
  setSetting('social_telegram', req.body.social_telegram || '');
  setSetting('social_discord', req.body.social_discord || '');
  setSetting('social_youtube', req.body.social_youtube || '');
  setSetting('social_instagram', req.body.social_instagram || '');
  setSetting('social_telegram_enabled', req.body.social_telegram_enabled ? '1' : '0');
  setSetting('social_discord_enabled', req.body.social_discord_enabled ? '1' : '0');
  setSetting('social_youtube_enabled', req.body.social_youtube_enabled ? '1' : '0');
  setSetting('social_instagram_enabled', req.body.social_instagram_enabled ? '1' : '0');
  // Hero file upload
  if (req.files?.hero_file) setSetting('hero_media_url', '/uploads/hero/' + req.files.hero_file[0].filename);
  req.flash('success','Settings saved!');
  res.redirect('/admin/settings');
});

// ===== DATABASE =====
router.get('/database', (req,res) => {
  const db = getDb();
  // Storage analytics
  const fs = require('fs');
  const path = require('path');
  function dirSize(dir) {
    try {
      let total = 0;
      if (!fs.existsSync(dir)) return 0;
      for (const f of fs.readdirSync(dir, {withFileTypes:true})) {
        const fp = path.join(dir, f.name);
        if (f.isDirectory()) total += dirSize(fp);
        else { try { total += fs.statSync(fp).size; } catch(e){} }
      }
      return total;
    } catch(e) { return 0; }
  }
  const uploadsPath = path.join(__dirname, '../../public/uploads');
  const uploadSize = dirSize(uploadsPath);
  const dbSize = (() => { try { return fs.statSync(path.join(__dirname,'../../data/anisaw.db')).size; } catch(e){return 0;} })();

  const stats = {
    userCount: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    animeCount: db.prepare('SELECT COUNT(*) as c FROM anime').get().c,
    episodeCount: db.prepare('SELECT COUNT(*) as c FROM episodes').get().c,
    sourceCount: db.prepare('SELECT COUNT(*) as c FROM episode_sources').get().c,
  };
  res.render('admin/database', { title: 'Database', stats, messages: req.flash() });
});
router.get('/database/export/users', (req,res) => {
  const db = getDb();
  const data = { exported_at: new Date().toISOString(), version: '3.0', type: 'users',
    users: db.prepare('SELECT id,uuid,email,username,full_name,avatar,banner,bio,is_admin,is_active,following_count,followers_count,created_at FROM users').all(),
    follows: db.prepare('SELECT * FROM follows').all(),
    lists: db.prepare('SELECT * FROM user_anime_list').all(),
    collections: db.prepare('SELECT * FROM collections').all(),
    collectionAnime: db.prepare('SELECT * FROM collection_anime').all(),
  };
  res.setHeader('Content-Disposition',`attachment; filename="anisaw-users-${Date.now()}.json"`);
  res.setHeader('Content-Type','application/json');
  res.send(JSON.stringify(data,null,2));
});
router.get('/database/export/anime', (req,res) => {
  const db = getDb();
  const data = { exported_at: new Date().toISOString(), version: '3.0', type: 'anime',
    anime: db.prepare('SELECT * FROM anime').all(),
    seasons: db.prepare('SELECT * FROM seasons').all(),
    parts: db.prepare('SELECT * FROM parts').all(),
    episodes: db.prepare('SELECT * FROM episodes').all(),
    sources: db.prepare('SELECT * FROM episode_sources').all(),
    news: db.prepare('SELECT * FROM news').all(),
  };
  res.setHeader('Content-Disposition',`attachment; filename="anisaw-anime-${Date.now()}.json"`);
  res.setHeader('Content-Type','application/json');
  res.send(JSON.stringify(data,null,2));
});
router.post('/database/import/users', upload.single('import_file'), (req,res) => {
  try {
    const db = getDb();
    let data;
    if (req.file) { data = JSON.parse(fs.readFileSync(req.file.path,'utf8')); fs.unlinkSync(req.file.path); }
    else if (req.body.import_json) { data = JSON.parse(req.body.import_json); }
    else { req.flash('error','No file provided'); return res.redirect('/admin/database'); }
    if (data.type !== 'users') { req.flash('error','Wrong file type'); return res.redirect('/admin/database'); }
    const mode = req.body.import_mode || 'skip';
    let imp=0, skip=0;
    db.transaction(() => {
      for (const u of (data.users||[])) {
        const ex = db.prepare('SELECT id FROM users WHERE email=? OR uuid=?').get(u.email,u.uuid);
        if (ex) { if (mode==='overwrite') { db.prepare('UPDATE users SET username=?,full_name=?,avatar=?,bio=?,is_admin=?,is_active=? WHERE email=?').run(u.username,u.full_name,u.avatar||'',u.bio||'',u.is_admin||0,u.is_active!==undefined?u.is_active:1,u.email); imp++; } else skip++; }
        else { db.prepare('INSERT OR IGNORE INTO users (uuid,email,username,full_name,password_hash,avatar,bio,is_admin,is_active,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(u.uuid,u.email,u.username,u.full_name||u.username,bcrypt.hashSync('ChangeMe123!',10),u.avatar||'',u.bio||'',u.is_admin||0,u.is_active!==undefined?u.is_active:1,u.created_at||new Date().toISOString()); imp++; }
      }
    })();
    req.flash('success',`Import done: ${imp} imported, ${skip} skipped.`);
  } catch(e) { req.flash('error','Import failed: '+e.message); }
  res.redirect('/admin/database');
});
router.post('/database/import/anime', upload.single('import_file'), (req,res) => {
  try {
    const db = getDb();
    let data;
    if (req.file) { data = JSON.parse(fs.readFileSync(req.file.path,'utf8')); fs.unlinkSync(req.file.path); }
    else if (req.body.import_json) { data = JSON.parse(req.body.import_json); }
    else { req.flash('error','No file provided'); return res.redirect('/admin/database'); }
    if (data.type !== 'anime') { req.flash('error','Wrong file type'); return res.redirect('/admin/database'); }
    const mode = req.body.import_mode || 'skip';
    let imp=0, skip=0;
    const animeMap={}, seasonMap={}, partMap={}, epMap={};
    db.transaction(() => {
      for (const a of (data.anime||[])) {
        const ex = db.prepare('SELECT id FROM anime WHERE uuid=?').get(a.uuid);
        if (ex) { animeMap[a.id]=ex.id; if(mode==='overwrite'){db.prepare('UPDATE anime SET title=?,synopsis=?,poster=?,banner=?,year=?,season=?,status=?,format=?,genres=?,tags=?,is_featured=?,is_trending=? WHERE uuid=?').run(a.title,a.synopsis||'',a.poster||'',a.banner||'',a.year||null,a.season||'',a.status||'Ongoing',a.format||'TV',a.genres||'[]',a.tags||'[]',a.is_featured||0,a.is_trending||0,a.uuid);imp++;}else skip++; }
        else { const r=db.prepare('INSERT INTO anime (uuid,title,title_english,title_japanese,synopsis,poster,banner,year,season,status,format,studio,genres,tags,is_featured,is_trending,no_seasons,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(a.uuid,a.title,a.title_english||a.title,a.title_japanese||'',a.synopsis||'',a.poster||'',a.banner||'',a.year||null,a.season||'',a.status||'Ongoing',a.format||'TV',a.studio||'',a.genres||'[]',a.tags||'[]',a.is_featured||0,a.is_trending||0,a.no_seasons||0,a.created_at||new Date().toISOString()); animeMap[a.id]=r.lastInsertRowid; imp++; }
      }
      for (const s of (data.seasons||[])) { const nid=animeMap[s.anime_id]; if(!nid) continue; const r=db.prepare('INSERT OR IGNORE INTO seasons (anime_id,season_number,title,year) VALUES (?,?,?,?)').run(nid,s.season_number,s.title||'',s.year||null); seasonMap[s.id]=r.lastInsertRowid||db.prepare('SELECT id FROM seasons WHERE anime_id=? AND season_number=?').get(nid,s.season_number)?.id; }
      for (const p of (data.parts||[])) { const nid=seasonMap[p.season_id]; if(!nid) continue; const r=db.prepare('INSERT OR IGNORE INTO parts (season_id,part_number,title) VALUES (?,?,?)').run(nid,p.part_number,p.title||''); if(r.lastInsertRowid) partMap[p.id]=r.lastInsertRowid; }
      for (const ep of (data.episodes||[])) { const nid=seasonMap[ep.season_id]; if(!nid) continue; const r=db.prepare('INSERT OR IGNORE INTO episodes (season_id,part_id,episode_number,title,description,thumbnail,duration,air_date) VALUES (?,?,?,?,?,?,?,?)').run(nid,ep.part_id?partMap[ep.part_id]:null,ep.episode_number,ep.title||'',ep.description||'',ep.thumbnail||'',ep.duration||0,ep.air_date||''); if(r.lastInsertRowid) epMap[ep.id]=r.lastInsertRowid; }
      for (const src of (data.sources||[])) { const nid=epMap[src.episode_id]; if(!nid) continue; db.prepare('INSERT OR IGNORE INTO episode_sources (episode_id,language,video_url,is_embed,source_type) VALUES (?,?,?,?,?)').run(nid,src.language,src.video_url,src.is_embed||0,src.source_type||'external'); }
    })();
    req.flash('success',`Import done: ${imp} imported, ${skip} skipped.`);
  } catch(e) { req.flash('error','Import failed: '+e.message); }
  res.redirect('/admin/database');
});

// ===== SYSTEM LOGS =====
router.get('/logs', (req,res) => {
  const db = getDb();
  const logs = db.prepare('SELECT * FROM system_logs ORDER BY id DESC LIMIT 200').all();
  res.render('admin/logs', { title: 'System Logs', logs, messages: req.flash() });
});
router.post('/logs/clear', (req,res) => {
  const db = getDb();
  db.prepare('DELETE FROM system_logs').run();
  req.flash('success','Logs cleared.');
  res.redirect('/admin/logs');
});

// ===== AI ASSISTANT =====
router.get('/ai', (req,res) => {
  const db = getDb();
  const animeCount = db.prepare('SELECT COUNT(*) as c FROM anime').get().c;
  const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
  const settings = {};
  db.prepare('SELECT key,value FROM site_settings').all().forEach(r => settings[r.key] = r.value);
  res.render('admin/ai', { title: 'AI Assistant', animeCount, userCount, settings, messages: req.flash() });
});

router.post('/ai/settings', (req, res) => {
  const { ai_api_key } = req.body;
  if (ai_api_key && !ai_api_key.startsWith('•')) {
    setSetting('ai_api_key', ai_api_key.trim());
    systemLog(getDb(), 'info', 'AI API key updated');
  }
  req.flash('success', 'AI settings saved!');
  res.redirect('/admin/ai');
});

router.post('/ai/chat', async (req, res) => {
  const { message } = req.body;
  if (!message) return res.json({ reply: 'No message provided.' });

  const apiKey = getSetting('ai_api_key');
  if (!apiKey) {
    return res.json({ reply: '⚠️ No API key configured. Go to AI Settings below and add your Gemini API key (free at aistudio.google.com).' });
  }

  const db = getDb();
  const animeList = db.prepare('SELECT title, format, status, year FROM anime ORDER BY created_at DESC LIMIT 60').all()
    .map(a => `${a.title} (${a.format}, ${a.year||'?'}, ${a.status})`).join('; ');
  const stats = {
    anime: db.prepare('SELECT COUNT(*) as c FROM anime').get().c,
    episodes: db.prepare('SELECT COUNT(*) as c FROM episodes').get().c,
    users: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
  };

  const prompt = `You are an AI assistant for AniSaw, an anime streaming website admin panel.
Site stats: ${stats.anime} anime, ${stats.episodes} episodes, ${stats.users} users.
Current catalog: ${animeList || 'No anime yet'}.
Help the admin: suggest anime to add, find issues, answer questions about anime. Be concise.

Admin question: ${message}`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.7 }
        })
      }
    );

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      const msg = err?.error?.message || `HTTP ${response.status}`;
      return res.json({ reply: `❌ Gemini API error: ${msg}\n\nCheck your API key at aistudio.google.com` });
    }

    const data = await response.json();
    const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || 'No response from Gemini.';
    systemLog(db, 'info', 'AI chat: ' + message.substring(0, 50));
    res.json({ reply });
  } catch(e) {
    res.json({ reply: '❌ Network error: ' + e.message });
  }
});

module.exports = router;

// ===== ANALYTICS =====
router.get('/analytics', (req, res) => {
  const db = getDb();
  const fs = require('fs');
  const path = require('path');
  
  function dirSizeSync(dir) {
    let total = 0;
    try {
      if (!fs.existsSync(dir)) return 0;
      const items = fs.readdirSync(dir, { withFileTypes: true });
      for (const item of items) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) total += dirSizeSync(full);
        else { try { total += fs.statSync(full).size; } catch(e) {} }
      }
    } catch(e) {}
    return total;
  }
  
  const uploadsDir = path.join(__dirname, '../../public/uploads');
  const uploadBytes = dirSizeSync(uploadsDir);
  
  let dbBytes = 0;
  try { dbBytes = fs.statSync(path.join(__dirname, '../../data/anisaw.db')).size; } catch(e) {}
  
  const stats = {
    totalAnime: db.prepare('SELECT COUNT(*) as c FROM anime').get().c,
    totalEpisodes: db.prepare('SELECT COUNT(*) as c FROM episodes').get().c,
    totalSources: db.prepare('SELECT COUNT(*) as c FROM episode_sources').get().c,
    brokenSources: db.prepare('SELECT COUNT(*) as c FROM episode_sources WHERE is_broken=1').get().c,
    totalUsers: db.prepare('SELECT COUNT(*) as c FROM users').get().c,
    verifiedUsers: db.prepare('SELECT COUNT(*) as c FROM users WHERE is_verified=1').get().c,
    activeUsers: db.prepare("SELECT COUNT(*) as c FROM users WHERE last_watch_date >= date('now','-7 days')").get().c,
    totalWatched: db.prepare('SELECT COUNT(*) as c FROM watch_history').get().c,
    totalComments: db.prepare('SELECT COUNT(*) as c FROM comments').get().c,
    totalCollections: db.prepare('SELECT COUNT(*) as c FROM collections').get().c,
    uploadMB: (uploadBytes / 1024 / 1024).toFixed(1),
    dbKB: (dbBytes / 1024).toFixed(0),
    topAnime: db.prepare('SELECT title, view_count, slug, uuid FROM anime ORDER BY view_count DESC LIMIT 10').all(),
    recentUsers: db.prepare('SELECT username, created_at FROM users ORDER BY created_at DESC LIMIT 8').all(),
    formatBreakdown: db.prepare("SELECT format, COUNT(*) as count FROM anime GROUP BY format ORDER BY count DESC").all(),
    genreStats: db.prepare("SELECT genres FROM anime WHERE genres != '[]'").all()
      .flatMap(r => { try { return JSON.parse(r.genres); } catch(e) { return []; } })
      .reduce((acc, g) => { acc[g] = (acc[g]||0)+1; return acc; }, {}),
  };
  
  // Sort genres
  stats.topGenres = Object.entries(stats.genreStats).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([g,c])=>({genre:g,count:c}));
  
  res.render('admin/analytics', { title: 'Analytics', stats, messages: req.flash() });
});

// ===== BULK IMPORT =====
router.get('/bulk-import', (req, res) => {
  res.render('admin/bulk-import', { title: 'Bulk Import', messages: req.flash() });
});

router.post('/bulk-import/fetch', async (req, res) => {
  const { mal_ids } = req.body;
  if (!mal_ids) return res.json({ error: 'No IDs provided' });
  const ids = mal_ids.split(/[\n,\s]+/).map(s=>s.trim()).filter(s=>s && /^\d+$/.test(s));
  if (!ids.length) return res.json({ error: 'No valid IDs found' });
  
  const results = [];
  for (const id of ids.slice(0, 20)) {
    try {
      const r = await fetch(`https://api.jikan.moe/v4/anime/${id}`);
      if (!r.ok) { results.push({ id, error: 'Not found' }); continue; }
      const data = await r.json();
      const anime = data.data;
      results.push({
        id, mal_id: id,
        title: anime.title_english || anime.title,
        title_japanese: anime.title_japanese || '',
        title_english: anime.title_english || anime.title,
        synopsis: (anime.synopsis||'').replace(/\[Written.*?\]/g,'').trim(),
        year: anime.year || (anime.aired?.prop?.from?.year) || null,
        season: anime.season ? (anime.season.charAt(0).toUpperCase() + anime.season.slice(1)) : '',
        format: anime.type === 'TV' ? 'TV' : anime.type === 'Movie' ? 'Movie' : anime.type || 'TV',
        status: anime.status === 'Currently Airing' ? 'Ongoing' : anime.status === 'Finished Airing' ? 'Finished' : 'Upcoming',
        studio: anime.studios?.[0]?.name || '',
        genres: JSON.stringify((anime.genres||[]).map(g=>g.name)),
        poster: anime.images?.jpg?.large_image_url || '',
        banner: anime.images?.jpg?.large_image_url || '',
        rating: anime.score || 0,
        total_episodes: anime.episodes || 0,
      });
    } catch(e) {
      results.push({ id, error: e.message });
    }
    await new Promise(r => setTimeout(r, 400)); // rate limit
  }
  res.json({ results });
});

router.post('/bulk-import/save', (req, res) => {
  const { anime_data } = req.body;
  if (!anime_data) return res.json({ error: 'No data' });
  const db = getDb();
  const { v4: uuidv4 } = require('uuid');
  let imported = 0, skipped = 0;
  
  const items = Array.isArray(anime_data) ? anime_data : JSON.parse(anime_data);
  for (const a of items) {
    if (!a.title) continue;
    const existing = a.mal_id ? db.prepare('SELECT id FROM anime WHERE mal_id=?').get(String(a.mal_id)) : null;
    if (existing) { skipped++; continue; }
    
    const base = makeSlug(a.title_english || a.title);
    let slug = base, si = 2;
    const slugSet = new Set(db.prepare("SELECT slug FROM anime WHERE slug!=''").all().map(r=>r.slug));
    while (slugSet.has(slug)) { slug = base + '-' + si++; }
    
    const noSeasons = ['Movie','OVA','ONA','Special'].includes(a.format) ? 1 : 0;
    try {
      const result = db.prepare(`INSERT INTO anime (uuid,slug,title,title_japanese,title_english,synopsis,poster,banner,year,season,status,format,studio,genres,mal_id,rating,total_episodes,no_seasons)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uuidv4(), slug, a.title, a.title_japanese||'', a.title_english||a.title, a.synopsis||'', a.poster||'', a.banner||'', a.year||null, a.season||'', a.status||'Ongoing', a.format||'TV', a.studio||'', a.genres||'[]', String(a.mal_id||''), a.rating||0, a.total_episodes||0, noSeasons);
      if (noSeasons) {
        db.prepare('INSERT INTO seasons (anime_id,season_number,title) VALUES (?,1,?)').run(result.lastInsertRowid, a.format||'Episodes');
      }
      imported++;
    } catch(e) { skipped++; }
  }
  systemLog(db, 'info', `Bulk import: ${imported} imported, ${skipped} skipped`);
  res.json({ imported, skipped });
});

// ===== BROKEN LINK DETECTOR =====
router.get('/broken-links', (req, res) => {
  const db = getDb();
  const sources = db.prepare(`
    SELECT es.*, e.episode_number, e.title as ep_title, s.season_number, s.anime_id,
           a.title as anime_title, a.uuid as anime_uuid, a.slug as anime_slug
    FROM episode_sources es
    JOIN episodes e ON es.episode_id = e.id
    JOIN seasons s ON e.season_id = s.id
    JOIN anime a ON s.anime_id = a.id
    WHERE es.is_broken = 1
    ORDER BY a.title, s.season_number, e.episode_number
  `).all();
  const total = db.prepare('SELECT COUNT(*) as c FROM episode_sources').get().c;
  res.render('admin/broken-links', { title: 'Broken Links', sources, total, messages: req.flash() });
});

router.post('/broken-links/scan', async (req, res) => {
  const db = getDb();
  const sources = db.prepare("SELECT id, video_url, is_embed FROM episode_sources WHERE is_embed=0 LIMIT 50").all();
  let checked = 0, broken = 0;
  
  for (const src of sources) {
    try {
      const url = src.video_url;
      if (!url || url.startsWith('/uploads/')) {
        // Local file - check if it exists
        const fs = require('fs');
        const filepath = require('path').join(__dirname, '../../public', url);
        const exists = fs.existsSync(filepath);
        db.prepare('UPDATE episode_sources SET is_broken=?,last_checked=CURRENT_TIMESTAMP WHERE id=?').run(exists?0:1, src.id);
        if (!exists) broken++;
      } else {
        const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
        const isBroken = r.status >= 400 ? 1 : 0;
        db.prepare('UPDATE episode_sources SET is_broken=?,last_checked=CURRENT_TIMESTAMP WHERE id=?').run(isBroken, src.id);
        if (isBroken) broken++;
      }
      checked++;
    } catch(e) {
      db.prepare('UPDATE episode_sources SET is_broken=1,last_checked=CURRENT_TIMESTAMP WHERE id=?').run(src.id);
      broken++;
      checked++;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  systemLog(db, 'info', `Link scan: ${checked} checked, ${broken} broken`);
  res.json({ checked, broken });
});

router.post('/broken-links/:id/fix', (req, res) => {
  getDb().prepare('UPDATE episode_sources SET is_broken=0 WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

