const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb, systemLog, getSetting } = require('../models/database');
const { requireAuth } = require('../middleware/auth');

function gravatar(email, size=80) {
  const hash = crypto.createHash('md5').update((email||'').trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=${size}`;
}

// ===== HOME =====
router.get('/', (req, res) => {
  const db = getDb();
  const heroAnimeUuid = getSetting('hero_anime_uuid');
  let heroAnime = null;
  if (heroAnimeUuid) heroAnime = db.prepare('SELECT * FROM anime WHERE uuid=?').get(heroAnimeUuid);
  if (!heroAnime) heroAnime = db.prepare('SELECT * FROM anime WHERE is_featured=1 ORDER BY RANDOM() LIMIT 1').get();

  const heroMediaUrl = getSetting('hero_media_url') || (heroAnime?.banner || heroAnime?.poster || '');
  const heroMediaType = getSetting('hero_media_type') || 'image';

  let continueWatching = [];
  if (req.session.userId) {
    continueWatching = db.prepare(`
      SELECT ual.*, a.title, a.poster, a.uuid as anime_uuid, a.genres,
             e.episode_number, e.title as ep_title, e.duration,
             s.season_number
      FROM user_anime_list ual
      JOIN anime a ON ual.anime_id = a.id
      LEFT JOIN episodes e ON ual.current_episode_id = e.id
      LEFT JOIN seasons s ON e.season_id = s.id
      WHERE ual.user_id=? AND ual.status='watching' AND ual.progress_percent < 95
      ORDER BY ual.updated_at DESC LIMIT 6
    `).all(req.session.userId);
  }

  const special = db.prepare('SELECT * FROM anime ORDER BY RANDOM() LIMIT 6').all();
  const collections = db.prepare(`
    SELECT c.*,u.username FROM collections c JOIN users u ON c.user_id=u.id
    WHERE c.is_public=1 ORDER BY c.anime_count DESC LIMIT 3
  `).all();
  const trending = db.prepare('SELECT * FROM anime WHERE is_trending=1 ORDER BY RANDOM() LIMIT 6').all();
  const popular = db.prepare('SELECT * FROM anime ORDER BY view_count DESC, rating DESC LIMIT 18').all();

  if (heroAnime) heroAnime.genres = parseJSON(heroAnime.genres, []);

  res.render('pages/home', {
    title: `${getSetting('site_name')||'AniSaw'} - Watch Anime Online`,
    heroAnime, heroMediaUrl, heroMediaType,
    continueWatching, special, collections, trending, popular,
    messages: req.flash()
  });
});

// ===== CATALOG =====
router.get('/catalog', (req, res) => {
  const db = getDb();
  const { year, season, genre, studio, format, status, sort='newest', page=1 } = req.query;
  const limit = 20, offset = (parseInt(page)-1)*limit;
  let where=['1=1'], params=[];
  if (year) { where.push('year=?'); params.push(year); }
  if (season) { where.push('season=?'); params.push(season); }
  if (genre) { where.push('genres LIKE ?'); params.push(`%${genre}%`); }
  if (studio) { where.push('studio LIKE ?'); params.push(`%${studio}%`); }
  if (format) { where.push('format=?'); params.push(format); }
  if (status) { where.push('status=?'); params.push(status); }
  const sortMap = { title:'title ASC', year:'year DESC', rating:'rating DESC', newest:'id DESC', popular:'view_count DESC' };
  const orderBy = sortMap[sort]||'id DESC';
  const anime = db.prepare(`SELECT * FROM anime WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) as c FROM anime WHERE ${where.join(' AND ')}`).get(...params).c;
  const years = db.prepare('SELECT DISTINCT year FROM anime WHERE year IS NOT NULL ORDER BY year DESC').all().map(r=>r.year);
  res.render('pages/catalog', {
    title: `Catalog - ${getSetting('site_name')||'AniSaw'}`,
    anime, years, total, page: parseInt(page), limit,
    filters: { year, season, genre, studio, format, status, sort },
    messages: req.flash()
  });
});

// ===== NEWS =====
router.get('/news', (req, res) => {
  const db = getDb();
  const featured = db.prepare('SELECT * FROM news WHERE is_featured=1 ORDER BY created_at DESC LIMIT 1').get();
  const news = db.prepare('SELECT * FROM news WHERE is_featured=0 ORDER BY created_at DESC LIMIT 20').all();
  res.render('pages/news', { title: `News - ${getSetting('site_name')||'AniSaw'}`, featured, news, messages: req.flash() });
});

// ===== COLLECTIONS =====
router.get('/collections', (req, res) => {
  const db = getDb();
  const collections = db.prepare(`
    SELECT c.*,u.username FROM collections c JOIN users u ON c.user_id=u.id
    WHERE c.is_public=1 ORDER BY c.anime_count DESC
  `).all();
  res.render('pages/collections', { title: 'Collections', collections, messages: req.flash() });
});

// ===== ANIME DETAIL =====
router.get('/anime/:uuid', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE uuid=?').get(req.params.uuid);
  if (!anime) return res.status(404).render('pages/error', { title:'404', message:'Anime not found', user: res.locals.user });

  // Increment view count
  db.prepare('UPDATE anime SET view_count=view_count+1 WHERE id=?').run(anime.id);

  const seasons = db.prepare('SELECT * FROM seasons WHERE anime_id=? ORDER BY season_number').all(anime.id);
  for (const s of seasons) {
    s.parts = db.prepare('SELECT * FROM parts WHERE season_id=? ORDER BY part_number').all(s.id);
    s.episodes = db.prepare('SELECT * FROM episodes WHERE season_id=? ORDER BY episode_number').all(s.id);
    for (const ep of s.episodes) {
      ep.sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=?').all(ep.id);
    }
  }

  let userList = null, watchProgress = {};
  if (req.session.userId) {
    userList = db.prepare('SELECT * FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
    // Get progress per episode
    const history = db.prepare('SELECT episode_id, watch_time, duration FROM watch_history WHERE user_id=? AND anime_id=? ORDER BY watched_at DESC').all(req.session.userId, anime.id);
    history.forEach(h => { if (!watchProgress[h.episode_id]) watchProgress[h.episode_id] = h.watch_time; });
  }

  const related = db.prepare('SELECT * FROM anime WHERE id!=? AND (genres LIKE ? OR status=?) ORDER BY RANDOM() LIMIT 6').all(anime.id, `%${(parseJSON(anime.genres,[])[0]||'')}%`, anime.status);
  const comments = db.prepare('SELECT c.*,u.username,u.avatar,u.email FROM comments c JOIN users u ON c.user_id=u.id WHERE c.anime_id=? ORDER BY c.created_at DESC LIMIT 20').all(anime.id);
  comments.forEach(c => { if (!c.avatar) c.avatar = gravatar(c.email); });

  anime.genres = parseJSON(anime.genres, []);

  res.render('pages/anime', {
    title: `${anime.title} - ${getSetting('site_name')||'AniSaw'}`,
    anime, seasons, userList, watchProgress, related, comments,
    messages: req.flash()
  });
});

// ===== WATCH =====
router.get('/watch/:animeUuid/:episodeId', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE uuid=?').get(req.params.animeUuid);
  if (!anime) return res.status(404).render('pages/error', { title:'404', message:'Anime not found', user:res.locals.user });

  const episode = db.prepare(`
    SELECT e.*,s.season_number,s.id as season_id_val,s.anime_id as s_anime_id
    FROM episodes e JOIN seasons s ON e.season_id=s.id WHERE e.id=?
  `).get(req.params.episodeId);
  if (!episode) return res.status(404).render('pages/error', { title:'404', message:'Episode not found', user:res.locals.user });
  
  // Verify episode belongs to this anime
  if (episode.s_anime_id !== anime.id) return res.status(404).render('pages/error', { title:'404', message:'Not found', user:res.locals.user });

  const sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=?').all(episode.id);
  const allEpisodes = db.prepare(`
    SELECT e.*,s.season_number FROM episodes e JOIN seasons s ON e.season_id=s.id
    WHERE s.anime_id=? ORDER BY s.season_number,e.episode_number
  `).all(anime.id);
  const allSeasons = db.prepare('SELECT * FROM seasons WHERE anime_id=? ORDER BY season_number').all(anime.id);

  const epIdx = allEpisodes.findIndex(e => e.id === episode.id);
  const nextEp = allEpisodes[epIdx+1] || null;
  const prevEp = allEpisodes[epIdx-1] || null;

  let watchData = null, resumeTime = 0;
  if (req.session.userId) {
    watchData = db.prepare('SELECT * FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
    const lastWatch = db.prepare('SELECT watch_time FROM watch_history WHERE user_id=? AND episode_id=? ORDER BY watched_at DESC LIMIT 1').get(req.session.userId, episode.id);
    if (lastWatch) resumeTime = lastWatch.watch_time;
  }

  anime.genres = parseJSON(anime.genres, []);

  // AI recommendations
  const watched = req.session.userId ? db.prepare('SELECT anime_id FROM user_anime_list WHERE user_id=? AND status IN ("watching","watched")').all(req.session.userId).map(r=>r.anime_id) : [];
  const recommended = db.prepare(`SELECT * FROM anime WHERE id NOT IN (${watched.length?watched.join(','):'0'}) AND id!=? AND (genres LIKE ? OR format=?) ORDER BY view_count DESC LIMIT 4`).all(anime.id, `%${anime.genres[0]||''}%`, anime.format);

  res.render('pages/watch', {
    title: `${episode.title||'Episode '+episode.episode_number} - ${anime.title}`,
    anime, episode, sources, allEpisodes, allSeasons, nextEp, prevEp,
    watchData, resumeTime, recommended,
    messages: req.flash()
  });
});

// ===== SEARCH =====
router.get('/search', (req, res) => {
  const db = getDb();
  const q = req.query.q || '';
  let results = [];
  if (q.trim()) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const all = db.prepare('SELECT * FROM anime').all();
    results = all.filter(a => {
      const searchStr = [a.title, a.title_english, a.title_japanese, a.synopsis, a.tags, a.genres, a.studio].join(' ').toLowerCase();
      return terms.every(t => searchStr.includes(t));
    });
    results.sort((a,b) => {
      const aTitle = a.title.toLowerCase().includes(q.toLowerCase()) ? 1 : 0;
      const bTitle = b.title.toLowerCase().includes(q.toLowerCase()) ? 1 : 0;
      return bTitle - aTitle;
    });
  }
  // Ajax/JSON response for instant search
  if (req.query.format === 'json') {
    return res.json(results.slice(0,8).map(a => ({
      uuid: a.uuid, title: a.title, poster: a.poster, year: a.year,
      genres: parseJSON(a.genres,[]).slice(0,1)
    })));
  }
  res.render('pages/search', {
    title: `Search: ${q}`,
    results, q, messages: req.flash()
  });
});

// ===== PROFILE =====
router.get('/profile/:username', (req, res) => {
  const db = getDb();
  const profileUser = db.prepare('SELECT * FROM users WHERE username=?').get(req.params.username);
  if (!profileUser) return res.status(404).render('pages/error', { title:'404', message:'User not found', user:res.locals.user });
  if (!profileUser.avatar) profileUser.avatar = gravatar(profileUser.email);

  const watching = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watching"').all(profileUser.id);
  const toWatch = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="to_watch"').all(profileUser.id);
  const watched = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watched"').all(profileUser.id);
  const collections = db.prepare('SELECT * FROM collections WHERE user_id=? AND is_public=1').all(profileUser.id);
  const activity = db.prepare('SELECT * FROM watch_activity WHERE user_id=? ORDER BY watch_date DESC LIMIT 365').all(profileUser.id);

  let isFollowing = false, isSelf = false;
  if (req.session.userId) {
    isSelf = req.session.userId === profileUser.id;
    if (!isSelf) {
      const f = db.prepare('SELECT id FROM follows WHERE follower_id=? AND following_id=?').get(req.session.userId, profileUser.id);
      isFollowing = !!f;
    }
  }

  res.render('pages/profile', {
    title: `${profileUser.username} - Profile`,
    profileUser, watching, toWatch, watched, collections,
    activity, isFollowing, isSelf,
    messages: req.flash()
  });
});

// ===== SETTINGS PAGE =====
router.get('/settings', requireAuth, (req, res) => {
  const db = getDb();
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!u) return res.redirect('/');
  if (!u.avatar) u.avatar = gravatar(u.email);
  res.render('pages/account-settings', { title: 'Account Settings', profileUser: u, messages: req.flash() });
});

router.post('/settings/profile', requireAuth, (req, res) => {
  const db = getDb();
  const { full_name, bio } = req.body;
  db.prepare('UPDATE users SET full_name=?,bio=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(full_name||'', bio||'', req.session.userId);
  req.flash('success', 'Profile updated!');
  res.redirect('/settings');
});

router.post('/settings/password', requireAuth, (req, res) => {
  const db = getDb();
  const { current_password, new_password, confirm_password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!bcryptCompare(current_password, user.password_hash)) {
    req.flash('error', 'Current password is incorrect.');
    return res.redirect('/settings');
  }
  if (new_password !== confirm_password) {
    req.flash('error', 'Passwords do not match.');
    return res.redirect('/settings');
  }
  if (new_password.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.redirect('/settings');
  }
  const bcrypt = require('bcryptjs');
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(new_password, 12), req.session.userId);
  req.flash('success', 'Password changed!');
  res.redirect('/settings');
});

function bcryptCompare(plain, hash) {
  const bcrypt = require('bcryptjs');
  try { return bcrypt.compareSync(plain, hash); } catch(e) { return false; }
}

// ===== LIBRARY =====
router.get('/library', requireAuth, (req, res) => {
  const db = getDb();
  const watching = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watching" ORDER BY ual.updated_at DESC').all(req.session.userId);
  const toWatch = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="to_watch" ORDER BY ual.updated_at DESC').all(req.session.userId);
  const watched = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watched" ORDER BY ual.updated_at DESC').all(req.session.userId);
  res.render('pages/library', { title: 'My Library', watching, toWatch, watched, messages: req.flash() });
});

// ===== API: PROGRESS =====
router.post('/api/progress', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const { animeUuid, episodeId, seasonId, watchTime, duration, language } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });

  const progress = duration > 0 ? Math.min(100, (watchTime / duration) * 100) : 0;

  // Upsert watch history
  const existing = db.prepare('SELECT id FROM watch_history WHERE user_id=? AND episode_id=?').get(req.session.userId, episodeId);
  if (existing) {
    db.prepare('UPDATE watch_history SET watch_time=?,progress_percent=?,watched_at=CURRENT_TIMESTAMP WHERE id=?').run(watchTime, progress, existing.id);
  } else {
    db.prepare('INSERT INTO watch_history (user_id,anime_id,season_id,episode_id,watch_time,duration,progress_percent,language) VALUES (?,?,?,?,?,?,?,?)').run(req.session.userId,anime.id,seasonId,episodeId,watchTime,duration,progress,language||'Japanese');
  }

  // Upsert anime list
  const epInfo = db.prepare('SELECT e.episode_number,s.season_number FROM episodes e JOIN seasons s ON e.season_id=s.id WHERE e.id=?').get(episodeId);
  const listEntry = db.prepare('SELECT id FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
  if (listEntry) {
    db.prepare('UPDATE user_anime_list SET current_episode=?,current_episode_id=?,current_time=?,progress_percent=?,status="watching",updated_at=CURRENT_TIMESTAMP WHERE id=?').run(epInfo?.episode_number||1, episodeId, watchTime, progress, listEntry.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id,anime_id,status,current_episode,current_episode_id,current_time,progress_percent) VALUES (?,?,"watching",?,?,?,?)').run(req.session.userId,anime.id,epInfo?.episode_number||1,episodeId,watchTime,progress);
  }

  // Watch activity (streak)
  const today = new Date().toISOString().split('T')[0];
  const mins = Math.floor((watchTime||0)/60);
  db.prepare('INSERT INTO watch_activity (user_id,watch_date,minutes_watched) VALUES (?,?,?) ON CONFLICT(user_id,watch_date) DO UPDATE SET minutes_watched=minutes_watched+?').run(req.session.userId, today, mins, mins);

  res.json({ ok: true, progress });
});

// ===== API: LIST =====
router.post('/api/list', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, redirect: '/auth/login' });
  const { animeUuid, status } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });
  const existing = db.prepare('SELECT id FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
  if (existing) {
    db.prepare('UPDATE user_anime_list SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, existing.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id,anime_id,status) VALUES (?,?,?)').run(req.session.userId, anime.id, status);
  }
  res.json({ ok: true });
});

// ===== API: COMMENT =====
router.post('/api/comment', requireAuth, (req, res) => {
  const { animeUuid, content, episodeId, timestampSec } = req.body;
  if (!content?.trim()) return res.json({ ok: false });
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });
  db.prepare('INSERT INTO comments (user_id,anime_id,episode_id,timestamp_sec,content) VALUES (?,?,?,?,?)').run(req.session.userId, anime.id, episodeId||null, timestampSec||null, content.trim().substring(0,500));
  res.json({ ok: true });
});

function parseJSON(str, fallback) {
  try { return JSON.parse(str||''); } catch(e) { return fallback; }
}

module.exports = router;

// Season first episode API
router.get('/api/season-first-ep/:seasonId', (req, res) => {
  const db = getDb();
  const ep = db.prepare('SELECT id FROM episodes WHERE season_id=? ORDER BY episode_number LIMIT 1').get(req.params.seasonId);
  res.json({ episodeId: ep?.id || null });
});
