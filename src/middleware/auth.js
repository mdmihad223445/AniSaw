function requireAuth(req, res, next) {
  if (req.session && req.session.userId) {
    return next();
  }
  req.session.returnTo = req.originalUrl;
  req.flash('error', 'Please log in to continue.');
  res.redirect('/auth/login');
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.userId && req.session.isAdmin) {
    return next();
  }
  res.status(403).render('pages/error', { 
    title: 'Access Denied', 
    message: 'You do not have permission to access this page.',
    user: req.session.user || null
  });
}

function loadUser(req, res, next) {
  if (req.session && req.session.userId) {
    const { getDb } = require('../models/database');
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (user) {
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

module.exports = { requireAuth, requireAdmin, loadUser };
