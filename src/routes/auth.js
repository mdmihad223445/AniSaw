const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getDb, systemLog } = require('../models/database');

// GET /auth/login
router.get('/login', (req, res) => {
  if (req.session.userId) return res.redirect('/');
  res.render('auth/login', { title: 'Log In', messages: req.flash() });
});

// POST /auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    req.flash('error', 'Please fill in all fields.');
    return res.redirect('/auth/login');
  }
  const db = getDb();
  // Accept email OR username
  const user = db.prepare('SELECT * FROM users WHERE email = ? OR username = ?').get(username.trim(), username.trim());
  if (!user) {
    req.flash('error', 'No account found with that email or username.');
    return res.redirect('/auth/login');
  }
  if (!bcrypt.compareSync(password, user.password_hash)) {
    req.flash('error', 'Wrong password. Please try again.');
    return res.redirect('/auth/login');
  }
  if (!user.is_active) {
    req.flash('error', 'Your account has been disabled. Contact support.');
    return res.redirect('/auth/login');
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.isAdmin = user.is_admin === 1;
  systemLog(db, 'info', `User logged in: ${user.username}`);
  const returnTo = req.session.returnTo || '/';
  delete req.session.returnTo;
  res.redirect(returnTo);
});

// GET /auth/register
router.get('/register', (req, res) => {
  if (req.session.userId) return res.redirect('/');
  res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData: {} });
});

// POST /auth/register
router.post('/register', async (req, res) => {
  const { email, username, password, full_name } = req.body;
  const formData = { email: email?.trim(), username: username?.trim(), full_name: full_name?.trim() };

  if (!email || !username || !password) {
    req.flash('error', 'Email, username and password are required.');
    return res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData });
  }
  if (password.length < 6) {
    req.flash('error', 'Password must be at least 6 characters.');
    return res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData });
  }
  if (username.trim().length < 3) {
    req.flash('error', 'Username must be at least 3 characters.');
    return res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData });
  }

  const db = getDb();

  // Check email exists
  const emailExists = db.prepare('SELECT id FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (emailExists) {
    req.flash('error', 'An account with this email already exists. Try logging in instead.');
    return res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData });
  }

  // Check username exists
  const usernameExists = db.prepare('SELECT id FROM users WHERE username = ?').get(username.trim());
  if (usernameExists) {
    req.flash('error', 'That username is already taken. Please choose another.');
    return res.render('auth/register', { title: 'Create Account', messages: req.flash(), formData });
  }

  const hash = bcrypt.hashSync(password, 12);
  const result = db.prepare(`
    INSERT INTO users (uuid, email, username, full_name, password_hash)
    VALUES (?, ?, ?, ?, ?)
  `).run(uuidv4(), email.trim().toLowerCase(), username.trim(), full_name?.trim() || username.trim(), hash);

  systemLog(db, 'info', `New user registered: ${username}`);

  req.session.userId = result.lastInsertRowid;
  req.session.username = username.trim();
  req.session.isAdmin = false;
  res.redirect('/');
});

// POST /auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
