const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb, systemLog, getSetting, makeSlug } = require('../models/database');
const { requireAuth, gravatarUrl } = require('../middleware/auth');

function parseJSON(str, fallback=[]) {
  try { return JSON.parse(str||''); } catch(e) { return fallback; }
}
function gravatar(email, size=80) {
  const hash = crypto.createHash('md5').update((email||'').trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=${size}`;
}
function siteName() { return getSetting('site_name') || 'AniSaw'; }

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
             e.episode_number, e.title as ep_title, e.duration, s.season_number
      FROM user_anime_list ual
      JOIN anime a ON ual.anime_id=a.id
      LEFT JOIN episodes e ON ual.current_episode_id=e.id
      LEFT JOIN seasons s ON e.season_id=s.id
      WHERE ual.user_id=? AND ual.status='watching' AND (ual.progress_percent IS NULL OR ual.progress_percent < 95)
      ORDER BY ual.updated_at DESC LIMIT 6
    `).all(req.session.userId);
  }

  const special = db.prepare('SELECT * FROM anime ORDER BY RANDOM() LIMIT 6').all();
  const collections = db.prepare(`SELECT c.*,u.username FROM collections c JOIN users u ON c.user_id=u.id WHERE c.is_public=1 ORDER BY c.anime_count DESC LIMIT 3`).all();
  const trending = db.prepare('SELECT * FROM anime WHERE is_trending=1 ORDER BY RANDOM() LIMIT 6').all();
  const popular = db.prepare('SELECT * FROM anime ORDER BY view_count DESC, rating DESC LIMIT 18').all();

  if (heroAnime) heroAnime.genres = parseJSON(heroAnime.genres);

  const ogDesc = getSetting('site_tagline') || 'Watch anime online free';
  const siteNameColor = getSetting('site_name_color') || '#ffffff';
  // AI-based recommendations (genre analysis)
  let aiRecommendations = [];
  if (req.session.userId) {
    try {
      const db2 = getDb();
      const history = db2.prepare('SELECT a.genres, ual.status FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=?').all(req.session.userId);
      const genreScore = {};
      for (const h of history) {
        const genres = parseJSON(h.genres);
        const w = h.status==='watched'?3:h.status==='watching'?2:1;
        for (const g of genres) genreScore[g]=(genreScore[g]||0)+w;
      }
      const topGenre = Object.entries(genreScore).sort((a,b)=>b[1]-a[1])[0]?.[0];
      if (topGenre) {
        const watchedIds = db2.prepare('SELECT anime_id FROM user_anime_list WHERE user_id=?').all(req.session.userId).map(r=>r.anime_id);
        const placeholders = watchedIds.length ? watchedIds.join(',') : '0';
        aiRecommendations = db2.prepare(`SELECT * FROM anime WHERE genres LIKE ? AND id NOT IN (${placeholders}) ORDER BY view_count DESC, rating DESC LIMIT 6`).all(`%${topGenre}%`);
      }
    } catch(e) {}
  }

  res.render('pages/home', {
    title: `${siteName()} - Watch Anime Online`,
    ogDesc, siteNameColor,
    heroAnime, heroMediaUrl, heroMediaType,
    continueWatching, special, collections, trending, popular, aiRecommendations,
    messages: req.flash()
  });
});

// ===== CATALOG =====
router.get('/catalog', (req, res) => {
  const db = getDb();
  const { year, season, genre, studio, format, status, sort='newest', page=1 } = req.query;
  const limit = 20, offset = (parseInt(page)-1)*limit;
  let where=['1=1'], params=[];
  if (year) { where.push('year=?'); params.push(parseInt(year)); }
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
    title: `Catalog - ${siteName()}`,
    anime, years, total, page: parseInt(page), limit,
    filters: { year, season, genre, studio, format, status, sort },
    siteName: siteName(), messages: req.flash()
  });
});

// ===== NEWS =====
router.get('/news', (req, res) => {
  const db = getDb();
  const featured = db.prepare('SELECT * FROM news WHERE is_featured=1 ORDER BY created_at DESC LIMIT 1').get();
  const news = db.prepare('SELECT * FROM news WHERE is_featured=0 ORDER BY created_at DESC LIMIT 20').all();
  res.render('pages/news', { title: `News - ${siteName()}`, featured, news, siteName: siteName(), messages: req.flash() });
});

// ===== COLLECTIONS =====
router.get('/collections', (req, res) => {
  const db = getDb();
  const collections = db.prepare(`
    SELECT c.*,u.username FROM collections c JOIN users u ON c.user_id=u.id
    WHERE c.is_public=1 ORDER BY c.anime_count DESC
  `).all();
  for (const c of collections) {
    c.posters = db.prepare(`SELECT a.poster FROM collection_anime ca JOIN anime a ON ca.anime_id=a.id WHERE ca.collection_id=? LIMIT 4`).all(c.id).map(r=>r.poster);
  }
  res.render('pages/collections', { title: `Collections - ${siteName()}`, collections, siteName: siteName(), messages: req.flash() });
});

// ===== ANIME DETAIL =====
router.get('/anime/:slugOrUuid', (req, res) => {
  const db = getDb();
  const param = req.params.slugOrUuid;
  // Try slug first (e.g. jujutsu-kaisen), then fall back to uuid
  let anime = db.prepare('SELECT * FROM anime WHERE slug=?').get(param);
  if (!anime) anime = db.prepare('SELECT * FROM anime WHERE uuid=?').get(param);
  if (!anime) return res.status(404).render('pages/error', { title:'404', message:'Anime not found', user:res.locals.user, siteName: siteName() });
  
  // Redirect to slug URL if accessed by uuid
  if (param !== anime.slug && anime.slug) {
    return res.redirect(301, '/anime/' + anime.slug);
  }

  // increment view count
  db.prepare('UPDATE anime SET view_count=view_count+1 WHERE id=?').run(anime.id);

  const seasons = db.prepare('SELECT * FROM seasons WHERE anime_id=? ORDER BY season_number').all(anime.id);
  for (const s of seasons) {
    s.parts = db.prepare('SELECT * FROM parts WHERE season_id=? ORDER BY part_number').all(s.id);
    s.episodes = db.prepare('SELECT * FROM episodes WHERE season_id=? ORDER BY episode_number').all(s.id);
    for (const ep of s.episodes) {
      ep.sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=?').all(ep.id);
    }
  }

  let userList = null;
  if (req.session.userId) {
    userList = db.prepare('SELECT * FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
  }

  // AI recommendations based on genres + view history
  const genres = parseJSON(anime.genres);
  const related = db.prepare('SELECT * FROM anime WHERE id!=? AND (genres LIKE ? OR status=?) ORDER BY view_count DESC, RANDOM() LIMIT 6').all(anime.id, `%${genres[0]||''}%`, anime.status);

  // Comments
  const comments = db.prepare(`
    SELECT c.*,u.username,u.avatar,u.email FROM comments c
    JOIN users u ON c.user_id=u.id
    WHERE c.anime_id=? AND c.episode_id IS NULL
    ORDER BY c.created_at DESC LIMIT 20
  `).all(anime.id);

  anime.genres = genres;
  const og = {
    title: anime.title,
    description: (anime.synopsis||'').substring(0,160),
    image: anime.poster || anime.banner || '',
    url: `${req.protocol}://${req.get('host')}/anime/${anime.uuid}`
  };

  res.render('pages/anime', {
    title: `${anime.title} - ${siteName()}`,
    anime, seasons, userList, related, comments, og, siteName: siteName(),
    messages: req.flash()
  });
});

// ===== WATCH =====
router.get('/watch/:animeSlugOrUuid/:episodeId', (req, res) => {
  const db = getDb();
  const param = req.params.animeSlugOrUuid;
  let anime = db.prepare('SELECT * FROM anime WHERE slug=?').get(param);
  if (!anime) anime = db.prepare('SELECT * FROM anime WHERE uuid=?').get(param);
  if (!anime) return res.status(404).render('pages/error', { title:'404', message:'Anime not found', user:res.locals.user, siteName: siteName() });

  const episode = db.prepare(`
    SELECT e.*,s.season_number,s.id as season_id_val,s.anime_id as s_anime_id
    FROM episodes e JOIN seasons s ON e.season_id=s.id WHERE e.id=?
  `).get(req.params.episodeId);
  if (!episode) return res.status(404).render('pages/error', { title:'404', message:'Episode not found', user:res.locals.user, siteName: siteName() });
  if (episode.s_anime_id !== anime.id) return res.status(404).render('pages/error', { title:'404', message:'Not found', user:res.locals.user, siteName: siteName() });

  const rawSources = db.prepare('SELECT * FROM episode_sources WHERE episode_id=? ORDER BY language').all(episode.id);
  // Convert YouTube watch URLs to embed URLs
  const sources = rawSources.map(src => {
    let url = src.video_url;
    // youtube.com/watch?v=ID -> youtube.com/embed/ID
    if (url.includes('youtube.com/watch')) {
      const m = url.match(/[?&]v=([^&]+)/);
      if (m) url = `https://www.youtube.com/embed/${m[1]}?rel=0&modestbranding=1`;
    }
    // youtu.be/ID -> youtube.com/embed/ID
    if (url.match(/youtu\.be\/([^?]+)/)) {
      const m = url.match(/youtu\.be\/([^?]+)/);
      if (m) url = `https://www.youtube.com/embed/${m[1]}?rel=0&modestbranding=1`;
    }
    // bilibili.com/video/BV... -> bilibili embed
    if (url.includes('bilibili.com/video/')) {
      const m = url.match(/video\/(BV[^/?]+)/);
      if (m) url = `https://player.bilibili.com/player.html?bvid=${m[1]}&autoplay=0`;
    }
    return { ...src, video_url: url, is_embed: src.is_embed || url.includes('youtube.com/embed') || url.includes('bilibili.com/player') ? 1 : 0 };
  });
  const allEpisodes = db.prepare(`SELECT e.*,s.season_number FROM episodes e JOIN seasons s ON e.season_id=s.id WHERE s.anime_id=? ORDER BY s.season_number,e.episode_number`).all(anime.id);
  const allSeasons = db.prepare('SELECT * FROM seasons WHERE anime_id=? ORDER BY season_number').all(anime.id);

  const epIdx = allEpisodes.findIndex(e => e.id === episode.id);
  const nextEp = allEpisodes[epIdx+1] || null;
  const prevEp = epIdx > 0 ? allEpisodes[epIdx-1] : null;

  let resumeTime = 0, userList = null;
  if (req.session.userId) {
    userList = db.prepare('SELECT * FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
    const lastWatch = db.prepare('SELECT watch_time FROM watch_history WHERE user_id=? AND episode_id=? ORDER BY watched_at DESC LIMIT 1').get(req.session.userId, episode.id);
    if (lastWatch) resumeTime = lastWatch.watch_time;
    // update view count
    db.prepare('UPDATE anime SET view_count=view_count+1 WHERE id=?').run(anime.id);
  }

  const comments = db.prepare(`
    SELECT c.*,u.username,u.avatar,u.email FROM comments c
    JOIN users u ON c.user_id=u.id
    WHERE c.anime_id=? AND c.episode_id=?
    ORDER BY c.created_at DESC LIMIT 50
  `).all(anime.id, episode.id);

  anime.genres = parseJSON(anime.genres);

  res.render('pages/watch', {
    title: `${episode.title||'Episode '+episode.episode_number} - ${anime.title} - ${siteName()}`,
    anime, episode, sources, allEpisodes, allSeasons, nextEp, prevEp, resumeTime, userList, comments,
    animeSlug: anime.slug || anime.uuid,
    siteName: siteName(), messages: req.flash()
  });
});

// ===== SEARCH =====
router.get('/search', (req, res) => {
  const db = getDb();
  const q = (req.query.q||'').trim();
  let results = [];
  if (q.length >= 1) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const allAnime = db.prepare('SELECT * FROM anime').all();
    results = allAnime.filter(a => {
      const searchStr = [a.title,a.title_english,a.title_japanese,a.synopsis,a.tags,a.genres,a.studio].join(' ').toLowerCase();
      return terms.every(t => searchStr.includes(t));
    });
    results.sort((a,b) => (b.view_count||0)-(a.view_count||0));
  }
  res.render('pages/search', { title: `Search: ${q} - ${siteName()}`, results, q, siteName: siteName(), messages: req.flash() });
});

// ===== INSTANT SEARCH API =====
router.get('/api/search', (req, res) => {
  const db = getDb();
  const q = (req.query.q||'').trim().toLowerCase();
  if (q.length < 1) return res.json([]);
  const allAnime = db.prepare('SELECT id,uuid,title,poster,year,genres,format FROM anime LIMIT 500').all();
  const results = allAnime.filter(a => {
    const s = [a.title,a.title||''].join(' ').toLowerCase();
    return s.includes(q);
  }).slice(0,8);
  res.json(results.map(a => ({
    uuid: a.uuid, title: a.title, poster: a.poster,
    year: a.year, genre: parseJSON(a.genres)[0]||'', format: a.format
  })));
});

// ===== PROFILE =====
router.get('/profile/:username', (req, res) => {
  const db = getDb();
  const profileUser = db.prepare('SELECT * FROM users WHERE username=?').get(req.params.username);
  if (!profileUser) return res.status(404).render('pages/error', { title:'404', message:'User not found', user:res.locals.user, siteName: siteName() });

  if (!profileUser.avatar) profileUser.avatarUrl = gravatar(profileUser.email, 120);
  else profileUser.avatarUrl = profileUser.avatar;

  const watching = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watching" ORDER BY ual.updated_at DESC').all(profileUser.id);
  const toWatch = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="to_watch" ORDER BY ual.updated_at DESC').all(profileUser.id);
  const watched = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watched" ORDER BY ual.updated_at DESC').all(profileUser.id);
  const collections = db.prepare('SELECT * FROM collections WHERE user_id=? AND is_public=1 ORDER BY created_at DESC').all(profileUser.id);

  // Activity heatmap (last 52 weeks)
  const activity = db.prepare(`SELECT watch_date, minutes_watched FROM watch_activity WHERE user_id=? AND watch_date >= date('now','-365 days') ORDER BY watch_date`).all(profileUser.id);

  let isFollowing = false;
  if (req.session.userId) {
    isFollowing = !!db.prepare('SELECT id FROM follows WHERE follower_id=? AND following_id=?').get(req.session.userId, profileUser.id);
  }

  res.render('pages/profile', {
    title: `${profileUser.username} - ${siteName()}`,
    profileUser, watching, toWatch, watched, collections, isFollowing, activity,
    isSelf: req.session.userId === profileUser.id,
    isOwnProfile: req.session.userId === profileUser.id,
    siteName: siteName(), messages: req.flash()
  });
});

// ===== SETTINGS =====
router.get('/settings', requireAuth, (req, res) => {
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  const { gravatarUrl } = require('../middleware/auth');
  user.avatarUrl = (user.avatar && user.avatar.trim()) ? user.avatar : gravatarUrl(user.email, 100);
  res.render('pages/account-settings', {
    title: `Settings - ${siteName()}`, user, profileUser: user, siteName: siteName(), messages: req.flash()
  });
});

router.post('/settings/profile', requireAuth, (req, res) => {
  const db = getDb();
  const { username, full_name, bio } = req.body;
  const existing = db.prepare('SELECT id FROM users WHERE username=? AND id!=?').get(username, req.session.userId);
  if (existing) { req.flash('error', 'Username already taken.'); return res.redirect('/settings'); }
  db.prepare('UPDATE users SET username=?,full_name=?,bio=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(username, full_name||'', bio||'', req.session.userId);
  req.session.username = username;
  req.flash('success', 'Profile updated!');
  res.redirect('/settings');
});

router.post('/settings/password', requireAuth, (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  const db = getDb();
  const bcrypt = require('bcryptjs');
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!bcrypt.compareSync(current_password, user.password_hash)) {
    req.flash('error', 'Current password is wrong.');
    return res.redirect('/settings');
  }
  if (new_password !== confirm_password) {
    req.flash('error', 'New passwords do not match.');
    return res.redirect('/settings');
  }
  if (new_password.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.redirect('/settings');
  }
  const hash = bcrypt.hashSync(new_password, 12);
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(hash, req.session.userId);
  req.flash('success', 'Password changed!');
  res.redirect('/settings');
});

// ===== LIBRARY =====
router.get('/library', requireAuth, (req, res) => {
  const db = getDb();
  const { tab='watching' } = req.query;
  const watching = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres,a.format FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watching" ORDER BY ual.updated_at DESC').all(req.session.userId);
  const toWatch = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres,a.format FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="to_watch" ORDER BY ual.updated_at DESC').all(req.session.userId);
  const watchedList = db.prepare('SELECT ual.*,a.title,a.poster,a.uuid as anime_uuid,a.slug as anime_slug,a.year,a.genres,a.format FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id WHERE ual.user_id=? AND ual.status="watched" ORDER BY ual.updated_at DESC').all(req.session.userId);
  const history = db.prepare(`SELECT wh.*,a.title,a.poster,a.uuid as anime_uuid,e.episode_number,e.title as ep_title,s.season_number FROM watch_history wh JOIN anime a ON wh.anime_id=a.id JOIN episodes e ON wh.episode_id=e.id JOIN seasons s ON e.season_id=s.id WHERE wh.user_id=? ORDER BY wh.watched_at DESC LIMIT 50`).all(req.session.userId);

  // Recommendations based on watch history genres
  const watchedGenres = {};
  for (const item of [...watching, ...watchedList]) {
    parseJSON(item.genres).forEach(g => { watchedGenres[g] = (watchedGenres[g]||0)+1; });
  }
  const topGenre = Object.keys(watchedGenres).sort((a,b)=>watchedGenres[b]-watchedGenres[a])[0];
  const watchedIds = [...watching,...toWatch,...watchedList].map(i=>i.anime_id);
  let recommended = [];
  if (topGenre) {
    recommended = db.prepare(`SELECT * FROM anime WHERE genres LIKE ? AND id NOT IN (${watchedIds.length?watchedIds.join(','):'0'}) ORDER BY view_count DESC LIMIT 6`).all(`%${topGenre}%`);
  }
  if (recommended.length < 6) {
    const more = db.prepare(`SELECT * FROM anime WHERE id NOT IN (${watchedIds.length?watchedIds.join(','):'0'}) ORDER BY view_count DESC LIMIT 6`).all();
    recommended = [...recommended, ...more].slice(0,6);
  }

  res.render('pages/library', {
    title: `My Library - ${siteName()}`,
    watching, toWatch, watchedList, history, recommended, tab, siteName: siteName(), messages: req.flash()
  });
});

// ===== APIS =====
router.post('/api/progress', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const { animeId, episodeId, seasonId, watchTime, duration, language } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeId);
  if (!anime) return res.json({ ok: false });

  const pct = duration > 0 ? Math.min(100, (watchTime / duration) * 100) : 0;
  const ep = db.prepare('SELECT episode_number FROM episodes WHERE id=?').get(episodeId);

  const existing = db.prepare('SELECT id FROM watch_history WHERE user_id=? AND episode_id=?').get(req.session.userId, episodeId);
  if (existing) {
    db.prepare('UPDATE watch_history SET watch_time=?,progress_percent=?,watched_at=CURRENT_TIMESTAMP WHERE id=?').run(watchTime, pct, existing.id);
  } else {
    db.prepare('INSERT INTO watch_history (user_id,anime_id,season_id,episode_id,watch_time,duration,progress_percent,language) VALUES (?,?,?,?,?,?,?,?)').run(req.session.userId, anime.id, seasonId||null, episodeId, watchTime, duration||0, pct, language||'Japanese');
  }

  const listEntry = db.prepare('SELECT id FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
  if (listEntry) {
    db.prepare('UPDATE user_anime_list SET current_episode=?,current_episode_id=?,current_time=?,progress_percent=?,status="watching",updated_at=CURRENT_TIMESTAMP WHERE id=?').run(ep?.episode_number||1, episodeId, watchTime, pct, listEntry.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id,anime_id,status,current_episode,current_episode_id,current_time,progress_percent) VALUES (?,?,?,?,?,?,?)').run(req.session.userId, anime.id, 'watching', ep?.episode_number||1, episodeId, watchTime, pct);
  }

  // Update watch streak
  const today = new Date().toISOString().split('T')[0];
  const minutesWatched = Math.floor((duration||0) / 60);
  db.prepare('INSERT INTO watch_activity (user_id,watch_date,minutes_watched) VALUES (?,?,?) ON CONFLICT(user_id,watch_date) DO UPDATE SET minutes_watched=minutes_watched+?').run(req.session.userId, today, minutesWatched, minutesWatched);
  db.prepare('UPDATE users SET total_watch_time=total_watch_time+? WHERE id=?').run(Math.floor(watchTime), req.session.userId);
  // Update watch streak
  try {
    const userStreak = db.prepare('SELECT watch_streak, longest_streak, last_watch_date FROM users WHERE id=?').get(req.session.userId);
    if (userStreak) {
      const todayDate = new Date().toISOString().split('T')[0];
      const yesterday = new Date(Date.now()-86400000).toISOString().split('T')[0];
      let newStreak = userStreak.watch_streak || 0;
      if (userStreak.last_watch_date === todayDate) { /* same day, no change */ }
      else if (userStreak.last_watch_date === yesterday) { newStreak += 1; }
      else { newStreak = 1; } // streak broken
      const longest = Math.max(newStreak, userStreak.longest_streak || 0);
      db.prepare('UPDATE users SET watch_streak=?,longest_streak=?,last_watch_date=? WHERE id=?').run(newStreak, longest, todayDate, req.session.userId);
    }
  } catch(e) {}

  res.json({ ok: true });
});

router.post('/api/list', (req, res) => {
  if (!req.session.userId) {
    if (req.headers['x-requested-with'] === 'fetch' || req.headers['content-type']?.includes('json')) {
      return res.json({ ok: false, error: 'Not logged in' });
    }
    return res.redirect('/auth/login');
  }
  const { animeUuid, status } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) {
    if (req.headers['content-type']?.includes('json')) return res.json({ ok: false });
    return res.redirect('back');
  }
  const existing = db.prepare('SELECT id FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
  if (existing) {
    db.prepare('UPDATE user_anime_list SET status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(status, existing.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id,anime_id,status) VALUES (?,?,?)').run(req.session.userId, anime.id, status);
  }
  // JSON fetch gets JSON, form POST gets redirect back
  if (req.headers['content-type']?.includes('json')) return res.json({ ok: true });
  res.redirect('back');
});

router.post('/api/comment', requireAuth, (req, res) => {
  const { animeUuid, episodeId, timestampSec, content } = req.body;
  if (!content?.trim()) return res.json({ ok: false });
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });
  db.prepare('INSERT INTO comments (user_id,anime_id,episode_id,timestamp_sec,content) VALUES (?,?,?,?,?)').run(req.session.userId, anime.id, episodeId||null, timestampSec||null, content.trim().substring(0,500));
  systemLog(db, 'info', `Comment by user ${req.session.userId}`);
  res.json({ ok: true });
});

router.get('/api/season-first-ep/:seasonId', (req, res) => {
  const db = getDb();
  const ep = db.prepare('SELECT id FROM episodes WHERE season_id=? ORDER BY episode_number LIMIT 1').get(req.params.seasonId);
  res.json({ episodeId: ep?.id || null });
});

// ===== EXTRA SETTINGS ROUTES =====
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const settingsUpload = multer({
  dest: path.join(__dirname, '../../public/uploads/thumbnails/'),
  limits: { fileSize: 10 * 1024 * 1024 }
});

router.post('/settings/profile', requireAuth, settingsUpload.fields([{name:'avatar_file',maxCount:1},{name:'banner_file',maxCount:1}]), (req, res) => {
  const db = getDb();
  const { full_name, bio, action } = req.body;
  const updates = {};
  
  if (action === 'avatar' && req.files?.avatar_file) {
    updates.avatar = '/uploads/thumbnails/' + req.files.avatar_file[0].filename;
  } else if (action === 'banner' && req.files?.banner_file) {
    updates.banner = '/uploads/thumbnails/' + req.files.banner_file[0].filename;
  } else if (action === 'profile') {
    updates.full_name = full_name?.trim() || '';
    updates.bio = bio?.trim() || '';
  } else {
    // Handle all fields at once if no specific action
    if (full_name !== undefined) updates.full_name = full_name?.trim() || '';
    if (bio !== undefined) updates.bio = bio?.trim() || '';
    if (req.files?.avatar_file) updates.avatar = '/uploads/thumbnails/' + req.files.avatar_file[0].filename;
    if (req.files?.banner_file) updates.banner = '/uploads/thumbnails/' + req.files.banner_file[0].filename;
  }
  
  for (const [key, val] of Object.entries(updates)) {
    db.prepare(`UPDATE users SET ${key}=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(val, req.session.userId);
  }
  
  req.flash('success', 'Profile updated!');
  res.redirect('/settings');
});

router.post('/settings/password', requireAuth, (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  const bcrypt = require('bcryptjs');
  if (!bcrypt.compareSync(current_password, user.password_hash)) {
    req.flash('error', 'Current password is wrong.');
    return res.redirect('/settings');
  }
  if (new_password !== confirm_password) {
    req.flash('error', 'New passwords do not match.');
    return res.redirect('/settings');
  }
  if (new_password.length < 6) {
    req.flash('error', 'New password must be at least 6 characters.');
    return res.redirect('/settings');
  }
  const hash = bcrypt.hashSync(new_password, 12);
  db.prepare('UPDATE users SET password_hash=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(hash, req.session.userId);
  req.flash('success', 'Password changed successfully!');
  res.redirect('/settings');
});

router.post('/settings/import-mal', requireAuth, async (req, res) => {
  const { mal_username } = req.body;
  if (!mal_username?.trim()) { req.flash('error', 'Enter your MAL username.'); return res.redirect('/settings'); }
  try {
    const r = await fetch(`https://api.jikan.moe/v4/users/${mal_username.trim()}/animelist?status=1&limit=25`);
    if (!r.ok) { req.flash('error', 'MAL user not found or API error.'); return res.redirect('/settings'); }
    const data = await r.json();
    const db = getDb();
    let added = 0;
    for (const item of (data.data || [])) {
      const malId = String(item.mal_id || item.node?.id || '');
      if (!malId) continue;
      const anime = db.prepare('SELECT id FROM anime WHERE mal_id=?').get(malId);
      if (anime) {
        const existing = db.prepare('SELECT id FROM user_anime_list WHERE user_id=? AND anime_id=?').get(req.session.userId, anime.id);
        if (!existing) {
          db.prepare('INSERT INTO user_anime_list (user_id,anime_id,status) VALUES (?,?,?)').run(req.session.userId, anime.id, 'watching');
          added++;
        }
      }
    }
    req.flash('success', `Imported ${added} anime from your MAL list.`);
  } catch(e) {
    req.flash('error', 'Could not connect to MyAnimeList API.');
  }
  res.redirect('/settings');
});

router.post('/settings/delete-account', requireAuth, (req, res) => {
  const { password } = req.body;
  const db = getDb();
  const bcrypt = require('bcryptjs');
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!bcrypt.compareSync(password, user.password_hash)) {
    req.flash('error', 'Wrong password. Account not deleted.');
    return res.redirect('/settings');
  }
  // Delete everything
  db.prepare('DELETE FROM user_anime_list WHERE user_id=?').run(req.session.userId);
  db.prepare('DELETE FROM watch_history WHERE user_id=?').run(req.session.userId);
  db.prepare('DELETE FROM collections WHERE user_id=?').run(req.session.userId);
  db.prepare('DELETE FROM comments WHERE user_id=?').run(req.session.userId);
  db.prepare('DELETE FROM user_sessions WHERE user_id=?').run(req.session.userId);
  db.prepare('DELETE FROM users WHERE id=?').run(req.session.userId);
  req.session.destroy(() => res.redirect('/'));
});


module.exports = router;
