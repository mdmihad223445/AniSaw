const express = require('express');
const session = require('express-session');
const flash = require('express-flash');
const methodOverride = require('method-override');
const path = require('path');
const fs = require('fs');
const { initDb } = require('./models/database');
const { loadUser } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Ensure data & uploads dirs exist (Railway ephemeral filesystem)
const dirs = [
  path.join(__dirname, '../data'),
  path.join(__dirname, '../public/uploads/videos'),
  path.join(__dirname, '../public/uploads/thumbnails'),
];
dirs.forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

// Init DB
initDb();

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));

// Trust Railway proxy (needed for secure cookies)
app.set('trust proxy', 1);

// Static files
app.use(express.static(path.join(__dirname, '../public')));

// Body parsing — larger limit for JSON import/export
app.use(express.urlencoded({ extended: true, limit: '200mb' }));
app.use(express.json({ limit: '200mb' }));
app.use(methodOverride('_method'));

// Session
const SQLiteStore = require('connect-sqlite3')(session);
const isProduction = process.env.NODE_ENV === 'production';
app.use(session({
  store: new SQLiteStore({
    db: 'sessions.db',
    dir: path.join(__dirname, '../data')
  }),
  secret: process.env.SESSION_SECRET || 'anisaw-dev-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: false, // Railway uses HTTP internally; set true only if you add custom domain with SSL
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax'
  }
}));

app.use(flash());
app.use(loadUser);

// Global template locals
app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

// Routes
app.use('/', require('./routes/index'));
app.use('/', require('./routes/api'));
app.use('/auth', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));

// 404
app.use((req, res) => {
  res.status(404).render('pages/error', {
    title: '404 - Not Found',
    message: 'Page not found',
    user: res.locals.user
  });
});

// Error handler
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).render('pages/error', {
    title: 'Error',
    message: err.message || 'Something went wrong',
    user: res.locals.user
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎌 AniSaw running on port ${PORT}`);
  console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
});
