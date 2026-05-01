const crypto = require('crypto');
const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getDb, systemLog } = require('../models/database');
const { verifyTOTP, sendLoginAlert, sendEmail } = require('./security');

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
  // Smart email vs username detection
  const loginInput = username.trim();
  let user;
  if (loginInput.includes('@')) {
    user = db.prepare('SELECT * FROM users WHERE email = ?').get(loginInput.toLowerCase());
    if (!user) {
      req.flash('error', 'No account found with that email address.');
      return res.redirect('/auth/login');
    }
  } else {
    user = db.prepare('SELECT * FROM users WHERE username = ?').get(loginInput);
    if (!user) {
      req.flash('error', 'No account found with that username.');
      return res.redirect('/auth/login');
    }
  }
  if (!bcrypt.compareSync(password, user.password_hash)) {
    req.flash('error', 'Wrong password. Please try again.');
    return res.redirect('/auth/login');
  }
  if (!user.is_active) {
    req.flash('error', 'Your account has been disabled. Contact support.');
    return res.redirect('/auth/login');
  }
  // 2FA check
  if (user.two_fa_enabled && user.two_fa_secret) {
    req.session.pending2faUserId = user.id;
    return res.redirect('/auth/2fa');
  }
  req.session.userId = user.id;
  req.session.username = user.username;
  req.session.isAdmin = user.is_admin === 1;
  systemLog(db, 'info', `User logged in: ${user.username}`);
  // Track session device
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || 'Unknown';
  const ua = req.headers['user-agent'] || '';
  try {
    db.prepare('INSERT INTO user_sessions (user_id,session_token,ip_address,user_agent,device_info) VALUES (?,?,?,?,?)').run(
      user.id, req.sessionID || crypto.randomUUID(),
      ip, ua.substring(0,250),
      (ua.includes('Mobile')?'Mobile':'Desktop') + ' · ' + (ua.includes('Chrome')?'Chrome':ua.includes('Firefox')?'Firefox':ua.includes('Safari')?'Safari':'Browser')
    );
    // Cleanup old sessions (keep 10 most recent)
    db.prepare('DELETE FROM user_sessions WHERE user_id=? AND id NOT IN (SELECT id FROM user_sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 10)').run(user.id, user.id);
  } catch(e) {}
  // Send login alert (async, don't block)
  sendLoginAlert(user, req).catch(()=>{});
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

  // Send verification email
  try {
    const token = require('crypto').randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 24*60*60*1000).toISOString();
    db.prepare('UPDATE users SET email_verify_token=?,email_verify_expires=? WHERE id=?').run(token, expires, result.lastInsertRowid);
    const link = `${req.protocol}://${req.get('host')}/auth/verify-email?token=${token}`;
    sendEmail(email.trim().toLowerCase(), 'Verify your AniSaw account',
      `<h2>Welcome to AniSaw!</h2><p>Click below to verify your email:</p><a href="${link}" style="background:#3b82f6;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;display:inline-block">Verify Email</a><p>Or: ${link}</p>`
    ).catch(()=>{});
  } catch(e) {}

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
