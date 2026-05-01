const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { getDb, getSetting, systemLog } = require('../models/database');
const { requireAuth } = require('../middleware/auth');

// ===== WATCH PARTY =====
// Create a party room
router.post('/api/party/create', requireAuth, (req, res) => {
  const { animeUuid, episodeId } = req.body;
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });
  const code = crypto.randomBytes(3).toString('hex').toUpperCase();
  db.prepare(`INSERT INTO watch_parties (host_id,anime_id,episode_id,room_code) VALUES (?,?,?,?)`)
    .run(req.session.userId, anime.id, episodeId, code);
  res.json({ ok: true, code });
});

// Join / get party state
router.get('/api/party/:code', requireAuth, (req, res) => {
  const db = getDb();
  const party = db.prepare(`
    SELECT wp.*, a.title as anime_title, a.uuid as anime_uuid, a.slug as anime_slug,
           e.episode_number, e.title as ep_title, u.username as host_name
    FROM watch_parties wp
    JOIN anime a ON wp.anime_id=a.id
    JOIN episodes e ON wp.episode_id=e.id
    JOIN users u ON wp.host_id=u.id
    WHERE wp.room_code=? AND wp.is_active=1
  `).get(req.params.code.toUpperCase());
  if (!party) return res.json({ ok: false, error: 'Room not found or expired' });
  res.json({ ok: true, party });
});

// Sync party state (host only)
router.post('/api/party/:code/sync', requireAuth, (req, res) => {
  const { currentTime, isPlaying } = req.body;
  const db = getDb();
  const party = db.prepare('SELECT * FROM watch_parties WHERE room_code=? AND host_id=?').get(req.params.code.toUpperCase(), req.session.userId);
  if (!party) return res.json({ ok: false });
  db.prepare('UPDATE watch_parties SET current_time=?,is_playing=? WHERE room_code=?').run(Math.floor(currentTime||0), isPlaying?1:0, party.room_code);
  res.json({ ok: true });
});

// Close party
router.post('/api/party/:code/close', requireAuth, (req, res) => {
  getDb().prepare('UPDATE watch_parties SET is_active=0 WHERE room_code=? AND host_id=?').run(req.params.code.toUpperCase(), req.session.userId);
  res.json({ ok: true });
});

// ===== PUBLIC WATCHLISTS (Collections with share link) =====
router.get('/list/:username/:slug', (req, res) => {
  const db = getDb();
  const owner = db.prepare('SELECT * FROM users WHERE username=?').get(req.params.username);
  if (!owner) return res.status(404).render('pages/error', { title: '404', message: 'User not found' });
  const collection = db.prepare('SELECT * FROM collections WHERE user_id=? AND (slug=? OR id=?)').get(owner.id, req.params.slug, parseInt(req.params.slug)||0);
  if (!collection || !collection.is_public) return res.status(404).render('pages/error', { title: '404', message: 'List not found or private' });
  const items = db.prepare(`SELECT ca.*, a.title, a.poster, a.uuid, a.slug as anime_slug, a.year, a.genres, a.format FROM collection_anime ca JOIN anime a ON ca.anime_id=a.id WHERE ca.collection_id=? ORDER BY ca.added_at DESC`).all(collection.id);
  res.render('pages/public-list', { title: `${collection.title} by ${owner.username}`, collection, owner, items, messages: req.flash() });
});

// Create collection API
router.post('/api/collection/create', requireAuth, (req, res) => {
  const { title, description, isPublic } = req.body;
  if (!title?.trim()) return res.json({ ok: false, error: 'Title required' });
  const db = getDb();
  const slug = title.toLowerCase().replace(/[^a-z0-9\s]/g,'').trim().replace(/\s+/g,'-').substring(0,60) || 'list';
  db.prepare('INSERT INTO collections (user_id,title,description,is_public,slug) VALUES (?,?,?,?,?)').run(req.session.userId, title.trim(), description||'', isPublic?1:0, slug);
  res.json({ ok: true });
});

// Add anime to collection
router.post('/api/collection/:id/add', requireAuth, (req, res) => {
  const { animeUuid } = req.body;
  const db = getDb();
  const col = db.prepare('SELECT * FROM collections WHERE id=? AND user_id=?').get(req.params.id, req.session.userId);
  if (!col) return res.json({ ok: false });
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=?').get(animeUuid);
  if (!anime) return res.json({ ok: false });
  try {
    db.prepare('INSERT INTO collection_anime (collection_id,anime_id) VALUES (?,?)').run(col.id, anime.id);
    db.prepare('UPDATE collections SET anime_count=anime_count+1 WHERE id=?').run(col.id);
    res.json({ ok: true });
  } catch(e) { res.json({ ok: false, error: 'Already in list' }); }
});

// ===== AI RECOMMENDATIONS (pure SQLite, no external API needed) =====
router.get('/api/recommendations', requireAuth, (req, res) => {
  const db = getDb();
  const userId = req.session.userId;
  
  // Get user's watched genres (weighted by watch time)
  const history = db.prepare(`
    SELECT a.genres, ual.status, COUNT(*) as cnt
    FROM user_anime_list ual JOIN anime a ON ual.anime_id=a.id
    WHERE ual.user_id=?
    GROUP BY a.id
  `).all(userId);

  const genreScore = {};
  for (const h of history) {
    const genres = JSON.parse(h.genres || '[]');
    const weight = h.status === 'watched' ? 3 : h.status === 'watching' ? 2 : 1;
    for (const g of genres) genreScore[g] = (genreScore[g] || 0) + weight;
  }

  const topGenres = Object.entries(genreScore).sort((a,b)=>b[1]-a[1]).slice(0,3).map(([g])=>g);
  const watchedIds = db.prepare('SELECT anime_id FROM user_anime_list WHERE user_id=?').all(userId).map(r=>r.anime_id);

  let recs = [];
  if (topGenres.length > 0) {
    const placeholders = watchedIds.length ? watchedIds.join(',') : '0';
    for (const genre of topGenres) {
      const matches = db.prepare(`SELECT * FROM anime WHERE genres LIKE ? AND id NOT IN (${placeholders}) ORDER BY view_count DESC, rating DESC LIMIT 4`).all(`%${genre}%`);
      recs = recs.concat(matches);
    }
  }

  // Deduplicate
  const seen = new Set();
  recs = recs.filter(a => { if (seen.has(a.id)) return false; seen.add(a.id); return true; }).slice(0, 12);

  // If not enough, add trending
  if (recs.length < 6) {
    const placeholders = [...watchedIds, ...recs.map(r=>r.id)].join(',') || '0';
    const trending = db.prepare(`SELECT * FROM anime WHERE id NOT IN (${placeholders}) ORDER BY view_count DESC LIMIT ${6 - recs.length}`).all();
    recs = [...recs, ...trending];
  }

  res.json({ recs: recs.map(a => ({ uuid:a.uuid, slug:a.slug, title:a.title, poster:a.poster, year:a.year, genres: JSON.parse(a.genres||'[]') })), topGenres });
});

// ===== SESSIONS / DEVICE MANAGER =====
router.get('/settings/sessions', requireAuth, (req, res) => {
  const db = getDb();
  const sessions = db.prepare('SELECT * FROM user_sessions WHERE user_id=? ORDER BY last_active DESC').all(req.session.userId);
  res.render('pages/sessions', { title: 'Active Sessions', sessions, messages: req.flash() });
});

router.post('/settings/sessions/:id/revoke', requireAuth, (req, res) => {
  getDb().prepare('DELETE FROM user_sessions WHERE id=? AND user_id=?').run(req.params.id, req.session.userId);
  req.flash('success', 'Session revoked.');
  res.redirect('/settings/sessions');
});

router.post('/settings/sessions/revoke-all', requireAuth, (req, res) => {
  getDb().prepare('DELETE FROM user_sessions WHERE user_id=? AND session_token!=?').run(req.session.userId, req.sessionID || '');
  req.flash('success', 'All other sessions revoked.');
  res.redirect('/settings/sessions');
});

// ===== CUSTOM PLAYLISTS =====
router.get('/playlists', requireAuth, (req, res) => {
  const db = getDb();
  const playlists = db.prepare(`
    SELECT c.*, COUNT(ca.id) as real_count
    FROM collections c
    LEFT JOIN collection_anime ca ON c.id=ca.collection_id
    WHERE c.user_id=?
    GROUP BY c.id ORDER BY c.created_at DESC
  `).all(req.session.userId);
  res.render('pages/playlists', { title: 'My Playlists', playlists, messages: req.flash() });
});

router.get('/playlists/:id', requireAuth, (req, res) => {
  const db = getDb();
  const playlist = db.prepare('SELECT * FROM collections WHERE id=? AND user_id=?').get(req.params.id, req.session.userId);
  if (!playlist) return res.status(404).render('pages/error', { title:'404', message:'Playlist not found' });
  const items = db.prepare(`SELECT ca.*, a.title, a.poster, a.uuid, a.slug as anime_slug, a.year, a.genres, a.format FROM collection_anime ca JOIN anime a ON ca.anime_id=a.id WHERE ca.collection_id=? ORDER BY ca.added_at DESC`).all(req.params.id);
  res.render('pages/playlist-detail', { title: playlist.title, playlist, items, messages: req.flash() });
});

router.post('/playlists/:id/delete', requireAuth, (req, res) => {
  getDb().prepare('DELETE FROM collections WHERE id=? AND user_id=?').run(req.params.id, req.session.userId);
  req.flash('success', 'Playlist deleted.');
  res.redirect('/playlists');
});

router.post('/playlists/:id/remove/:animeId', requireAuth, (req, res) => {
  const db = getDb();
  db.prepare('DELETE FROM collection_anime WHERE collection_id=? AND anime_id=?').run(req.params.id, req.params.animeId);
  db.prepare('UPDATE collections SET anime_count=MAX(0,anime_count-1) WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// ===== SEO / SITEMAP =====
router.get('/sitemap.xml', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT slug, uuid, updated_at FROM anime').all();
  const host = `${req.protocol}://${req.get('host')}`;
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n`;
  xml += `<url><loc>${host}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>\n`;
  xml += `<url><loc>${host}/catalog</loc><changefreq>daily</changefreq><priority>0.9</priority></url>\n`;
  xml += `<url><loc>${host}/news</loc><changefreq>daily</changefreq><priority>0.8</priority></url>\n`;
  for (const a of anime) {
    xml += `<url><loc>${host}/anime/${a.slug||a.uuid}</loc><lastmod>${(a.updated_at||'').split('T')[0]||new Date().toISOString().split('T')[0]}</lastmod><changefreq>weekly</changefreq><priority>0.7</priority></url>\n`;
  }
  xml += `</urlset>`;
  res.setHeader('Content-Type', 'application/xml');
  res.send(xml);
});

// ===== TIMESTAMP COMMENTS (GET) =====
router.get('/api/comments/:animeUuid/:episodeId', (req, res) => {
  const db = getDb();
  const anime = db.prepare('SELECT id FROM anime WHERE uuid=? OR slug=?').get(req.params.animeUuid, req.params.animeUuid);
  if (!anime) return res.json([]);
  const comments = db.prepare(`
    SELECT c.*, u.username, u.avatar, u.email
    FROM comments c JOIN users u ON c.user_id=u.id
    WHERE c.anime_id=? AND c.episode_id=?
    ORDER BY c.created_at DESC LIMIT 100
  `).all(anime.id, req.params.episodeId);
  res.json(comments);
});

// Get current user's playlists
router.get('/api/my-playlists', requireAuth, (req, res) => {
  const db = getDb();
  const playlists = db.prepare('SELECT id, title, is_public, anime_count, slug FROM collections WHERE user_id=? ORDER BY created_at DESC').all(req.session.userId);
  res.json({ playlists });
});

// Watch party page
router.get('/watch-party', (req, res) => {
  const code = req.query.code;
  if (code && req.session.userId) {
    // Has code - will be handled by JS on page load
    return res.render('pages/watch-party', { title: 'Watch Party', joinCode: code, messages: req.flash() });
  }
  res.render('pages/watch-party', { title: 'Watch Party', joinCode: null, messages: req.flash() });
});

module.exports = router;
