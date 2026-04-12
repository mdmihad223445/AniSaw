const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('../models/database');

// GET /auth/login
router.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect('/');
  res.render('auth/login', { title: 'Log In - AniSaw', messages: req.flash() });
});

// POST /auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    req.flash('error', 'Please fill in all fields.');
    return res.redirect('/auth/login');
  }
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE email = ? OR username = ?').get(username, username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    req.flash('error', 'Invalid credentials.');
    return res.redirect('/auth/login');
  }
  if (!user.is_active) {
    req.flash('error', 'Your account has been disabled.');
    return res.redirect('/auth/login');
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.isAdmin = user.is_admin === 1;
  const returnTo = req.session.returnTo || '/';
  delete req.session.returnTo;
  res.redirect(returnTo);
});

// GET /auth/register
router.get('/register', (req, res) => {
  if (req.session.userId) return res.redirect('/');
  res.render('auth/register', { title: 'Join AniSaw', messages: req.flash() });
});

// POST /auth/register
router.post('/register', async (req, res) => {
  const { email, username, password } = req.body;
  if (!email || !username || !password) {
    req.flash('error', 'Please fill in all fields.');
    return res.redirect('/auth/register');
  }
  if (password.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.redirect('/auth/register');
  }
  const db = getDb();
  const existing = db.prepare('SELECT id FROM users WHERE email = ? OR username = ?').get(email, username);
  if (existing) {
    req.flash('error', 'Email or username already taken.');
    return res.redirect('/auth/register');
  }
  const hash = bcrypt.hashSync(password, 12);
  const result = db.prepare(`
    INSERT INTO users (uuid, email, username, full_name, password_hash)
    VALUES (?, ?, ?, ?, ?)
  `).run(uuidv4(), email, username, username, hash);
  req.session.userId = result.lastInsertRowid;
  req.session.username = username;
  req.session.isAdmin = false;
  res.redirect('/');
});

// POST /auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
