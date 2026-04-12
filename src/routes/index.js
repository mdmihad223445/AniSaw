const express = require('express');
const router = express.Router();
const { getDb } = require('../models/database');

// Home page
router.get('/', (req, res) => {
  const db = getDb();
  const featured = db.prepare('SELECT * FROM anime WHERE is_featured = 1 ORDER BY RANDOM() LIMIT 1').get();
  const special = db.prepare('SELECT * FROM anime ORDER BY RANDOM() LIMIT 6').all();
  const collections = db.prepare('SELECT c.*, u.username FROM collections c JOIN users u ON c.user_id = u.id WHERE c.is_public = 1 ORDER BY c.anime_count DESC LIMIT 3').all();
  const trending = db.prepare('SELECT * FROM anime WHERE is_trending = 1 ORDER BY RANDOM() LIMIT 6').all();
  const popular = db.prepare('SELECT * FROM anime ORDER BY rating DESC, id DESC LIMIT 18').all();

  res.render('pages/home', {
    title: 'AniSaw - Watch Anime Online',
    featured, special, collections, trending, popular,
    messages: req.flash()
  });
});

// Catalog
router.get('/catalog', (req, res) => {
  const db = getDb();
  const { year, season, genre, studio, format, status, sort = 'title', page = 1 } = req.query;
  const limit = 15;
  const offset = (parseInt(page) - 1) * limit;

  let where = ['1=1'];
  let params = [];
  if (year) { where.push('year = ?'); params.push(year); }
  if (season) { where.push('season = ?'); params.push(season); }
  if (genre) { where.push('genres LIKE ?'); params.push(`%${genre}%`); }
  if (studio) { where.push('studio LIKE ?'); params.push(`%${studio}%`); }
  if (format) { where.push('format = ?'); params.push(format); }
  if (status) { where.push('status = ?'); params.push(status); }

  const sortMap = { title: 'title ASC', year: 'year DESC', rating: 'rating DESC', newest: 'id DESC' };
  const orderBy = sortMap[sort] || 'title ASC';

  const anime = db.prepare(`SELECT * FROM anime WHERE ${where.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) as c FROM anime WHERE ${where.join(' AND ')}`).get(...params);

  const years = db.prepare('SELECT DISTINCT year FROM anime WHERE year IS NOT NULL ORDER BY year DESC').all().map(r => r.year);

  res.render('pages/catalog', {
    title: 'Catalog - AniSaw',
    anime, years, total: total.c, page: parseInt(page), limit,
    filters: { year, season, genre, studio, format, status, sort },
    messages: req.flash()
  });
});

// News
router.get('/news', (req, res) => {
  const db = getDb();
  const featured = db.prepare('SELECT * FROM news WHERE is_featured = 1 ORDER BY created_at DESC LIMIT 1').get();
  const news = db.prepare('SELECT * FROM news WHERE is_featured = 0 ORDER BY created_at DESC LIMIT 20').all();
  res.render('pages/news', { title: 'News - AniSaw', featured, news, messages: req.flash() });
});

// Collections
router.get('/collections', (req, res) => {
  const db = getDb();
  const collections = db.prepare(`
    SELECT c.*, u.username,
    (SELECT GROUP_CONCAT(a.poster, '|||') FROM collection_anime ca 
     JOIN anime a ON ca.anime_id = a.id WHERE ca.collection_id = c.id LIMIT 4) as cover_posters
    FROM collections c JOIN users u ON c.user_id = u.id 
    WHERE c.is_public = 1 ORDER BY c.anime_count DESC
  `).all();
  res.render('pages/collections', { title: 'Collections - AniSaw', collections, messages: req.flash() });
});

// Anime detail page
router.get('/anime/:uuid', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE uuid = ?').get(req.params.uuid);
  if (!anime) return res.status(404).render('pages/error', { title: '404', message: 'Anime not found', user: res.locals.user });

  const seasons = db.prepare('SELECT * FROM seasons WHERE anime_id = ? ORDER BY season_number').all(anime.id);
  for (const s of seasons) {
    s.parts = db.prepare('SELECT * FROM parts WHERE season_id = ? ORDER BY part_number').all(s.id);
    s.episodes = db.prepare('SELECT * FROM episodes WHERE season_id = ? ORDER BY episode_number').all(s.id);
    for (const ep of s.episodes) {
      ep.sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id = ?').all(ep.id);
    }
  }

  let userList = null;
  if (req.session.userId) {
    userList = db.prepare('SELECT * FROM user_anime_list WHERE user_id = ? AND anime_id = ?').get(req.session.userId, anime.id);
  }

  const related = db.prepare('SELECT * FROM anime WHERE id != ? ORDER BY RANDOM() LIMIT 6').all(anime.id);
  anime.genres = JSON.parse(anime.genres || '[]');

  res.render('pages/anime', {
    title: `${anime.title} - AniSaw`,
    anime, seasons, userList, related,
    messages: req.flash()
  });
});

// Watch episode
router.get('/watch/:animeUuid/:episodeId', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT * FROM anime WHERE uuid = ?').get(req.params.animeUuid);
  if (!anime) return res.status(404).render('pages/error', { title: '404', message: 'Not found', user: res.locals.user });

  const episode = db.prepare('SELECT e.*, s.season_number, s.anime_id as s_anime_id FROM episodes e JOIN seasons s ON e.season_id = s.id WHERE e.id = ?').get(req.params.episodeId);
  if (!episode) return res.status(404).render('pages/error', { title: '404', message: 'Episode not found', user: res.locals.user });

  const sources = db.prepare('SELECT * FROM episode_sources WHERE episode_id = ?').all(episode.id);
  const allEpisodes = db.prepare(`
    SELECT e.*, s.season_number FROM episodes e 
    JOIN seasons s ON e.season_id = s.id 
    WHERE s.anime_id = ? ORDER BY s.season_number, e.episode_number
  `).all(anime.id);

  const nextEp = allEpisodes.find(e => e.id > episode.id);
  const prevEp = [...allEpisodes].reverse().find(e => e.id < episode.id);

  let watchData = null;
  if (req.session.userId) {
    watchData = db.prepare('SELECT * FROM user_anime_list WHERE user_id = ? AND anime_id = ?').get(req.session.userId, anime.id);
  }

  anime.genres = JSON.parse(anime.genres || '[]');

  res.render('pages/watch', {
    title: `${episode.title || 'Episode ' + episode.episode_number} - ${anime.title} - AniSaw`,
    anime, episode, sources, allEpisodes, nextEp, prevEp, watchData,
    messages: req.flash()
  });
});

// Search
router.get('/search', (req, res) => {
  const db = getDb();
  const q = req.query.q || '';
  let results = [];
  if (q.trim()) {
    const terms = q.toLowerCase().split(' ').filter(Boolean);
    const allAnime = db.prepare('SELECT * FROM anime').all();
    results = allAnime.filter(a => {
      const searchStr = [a.title, a.title_english, a.title_japanese, a.synopsis, a.tags, a.genres].join(' ').toLowerCase();
      return terms.every(t => searchStr.includes(t));
    });
  }
  res.render('pages/search', { title: `Search: ${q} - AniSaw`, results, q, messages: req.flash() });
});

// Profile
router.get('/profile/:username', (req, res) => {
  const db = getDb();
  const profileUser = db.prepare('SELECT * FROM users WHERE username = ?').get(req.params.username);
  if (!profileUser) return res.status(404).render('pages/error', { title: '404', message: 'User not found', user: res.locals.user });

  const watching = db.prepare('SELECT ual.*, a.title, a.poster, a.year, a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id = a.id WHERE ual.user_id = ? AND ual.status = "watching"').all(profileUser.id);
  const toWatch = db.prepare('SELECT ual.*, a.title, a.poster, a.year, a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id = a.id WHERE ual.user_id = ? AND ual.status = "to_watch"').all(profileUser.id);
  const watched = db.prepare('SELECT ual.*, a.title, a.poster, a.year, a.genres FROM user_anime_list ual JOIN anime a ON ual.anime_id = a.id WHERE ual.user_id = ? AND ual.status = "watched"').all(profileUser.id);
  const collections = db.prepare('SELECT * FROM collections WHERE user_id = ? AND is_public = 1').all(profileUser.id);

  let isFollowing = false;
  if (req.session.userId) {
    const f = db.prepare('SELECT id FROM follows WHERE follower_id = ? AND following_id = ?').get(req.session.userId, profileUser.id);
    isFollowing = !!f;
  }

  res.render('pages/profile', {
    title: `${profileUser.username} - AniSaw`,
    profileUser, watching, toWatch, watched, collections, isFollowing,
    messages: req.flash()
  });
});

// API: Update watch progress
router.post('/api/progress', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const { animeId, episodeId, seasonId, watchTime, duration, language } = req.body;
  const db = getDb();

  const anime = db.prepare('SELECT id FROM anime WHERE uuid = ?').get(animeId);
  if (!anime) return res.json({ ok: false });

  // Update watch history
  const existing = db.prepare('SELECT id FROM watch_history WHERE user_id = ? AND episode_id = ?').get(req.session.userId, episodeId);
  if (existing) {
    db.prepare('UPDATE watch_history SET watch_time = ?, watched_at = CURRENT_TIMESTAMP WHERE id = ?').run(watchTime, existing.id);
  } else {
    db.prepare('INSERT INTO watch_history (user_id, anime_id, season_id, episode_id, watch_time, duration, language) VALUES (?,?,?,?,?,?,?)').run(req.session.userId, anime.id, seasonId, episodeId, watchTime, duration, language || 'Japanese');
  }

  // Update anime list
  const epInfo = db.prepare('SELECT e.episode_number, s.season_number FROM episodes e JOIN seasons s ON e.season_id = s.id WHERE e.id = ?').get(episodeId);
  const listEntry = db.prepare('SELECT id FROM user_anime_list WHERE user_id = ? AND anime_id = ?').get(req.session.userId, anime.id);
  if (listEntry) {
    db.prepare('UPDATE user_anime_list SET current_episode = ?, current_time = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(epInfo?.episode_number || 1, watchTime, listEntry.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id, anime_id, status, current_episode, current_time) VALUES (?,?,?,?,?)').run(req.session.userId, anime.id, 'watching', epInfo?.episode_number || 1, watchTime);
  }

  res.json({ ok: true });
});

// API: Add to list
router.post('/api/list', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false, error: 'Not logged in' });
  const { animeUuid, status } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid = ?').get(animeUuid);
  if (!anime) return res.json({ ok: false });

  const existing = db.prepare('SELECT id FROM user_anime_list WHERE user_id = ? AND anime_id = ?').get(req.session.userId, anime.id);
  if (existing) {
    db.prepare('UPDATE user_anime_list SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, existing.id);
  } else {
    db.prepare('INSERT INTO user_anime_list (user_id, anime_id, status) VALUES (?,?,?)').run(req.session.userId, anime.id, status);
  }
  res.json({ ok: true });
});

module.exports = router;
