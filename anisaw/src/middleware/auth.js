const crypto = require('crypto');

function gravatarUrl(email, size = 80) {
  const hash = email
    ? crypto.createHash('md5').update(email.trim().toLowerCase()).digest('hex')
    : '00000000000000000000000000000000';
  return `https://www.gravatar.com/avatar/${hash}?s=${size}&d=identicon`;
}

function requireAuth(req, res, next) {
  if (req.session && req.session.userId) return next();
  req.session.returnTo = req.originalUrl;
  req.flash('error', 'Please log in to continue.');
  res.redirect('/auth/login');
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.userId && req.session.isAdmin) return next();
  res.status(403).render('pages/error', {
    title: 'Access Denied',
    message: 'You do not have permission to access this page.',
    user: res.locals.user
  });
}

function loadUser(req, res, next) {
  if (req.session && req.session.userId) {
    const { getDb } = require('../models/database');
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (user) {
      // Use Gravatar if no custom avatar uploaded
      // Always compute avatarUrl - use uploaded avatar or Gravatar
      user.avatarUrl = (user.avatar && user.avatar !== '/img/default-avatar.png' && user.avatar.trim())
        ? user.avatar
        : gravatarUrl(user.email, 80);
      req.user = user;
      res.locals.user = user;
      res.locals.isAdmin = user.is_admin === 1;
    }
  } else {
    res.locals.user = null;
    res.locals.isAdmin = false;
  }
  next();
}

module.exports = { requireAuth, requireAdmin, loadUser, gravatarUrl };
