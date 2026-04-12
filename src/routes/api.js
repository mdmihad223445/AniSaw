// Add this to routes/index.js — POST /api/follow
// Already included inline below as a patch route file

const express = require('express');
const router = express.Router();
const { getDb } = require('../models/database');

// Collections API
router.post('/api/collections', (req, res) => {
  if (!req.session.userId) return res.redirect('/auth/login');
  const db = getDb();
  const { title, description, is_personal } = req.body;
  if (!title) { req.flash('error', 'Title required'); return res.redirect('back'); }
  db.prepare('INSERT INTO collections (user_id, title, description, is_public) VALUES (?,?,?,?)').run(req.session.userId, title, description || '', is_personal ? 0 : 1);
  req.flash('success', 'Collection created!');
  res.redirect('/collections');
});

// Follow API
router.post('/api/follow', (req, res) => {
  if (!req.session.userId) return res.json({ ok: false });
  const { targetId } = req.body;
  const db = getDb();
  const existing = db.prepare('SELECT id FROM follows WHERE follower_id = ? AND following_id = ?').get(req.session.userId, targetId);
  if (existing) {
    db.prepare('DELETE FROM follows WHERE id = ?').run(existing.id);
    db.prepare('UPDATE users SET followers_count = MAX(0, followers_count - 1) WHERE id = ?').run(targetId);
    db.prepare('UPDATE users SET following_count = MAX(0, following_count - 1) WHERE id = ?').run(req.session.userId);
    return res.json({ ok: true, following: false });
  }
  db.prepare('INSERT INTO follows (follower_id, following_id) VALUES (?,?)').run(req.session.userId, targetId);
  db.prepare('UPDATE users SET followers_count = followers_count + 1 WHERE id = ?').run(targetId);
  db.prepare('UPDATE users SET following_count = following_count + 1 WHERE id = ?').run(req.session.userId);
  res.json({ ok: true, following: true });
});

module.exports = router;
