const express = require('express');
const session = require('express-session');
const flash = require('express-flash');
const methodOverride = require('method-override');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const { initDb, getSetting } = require('./models/database');
const { loadUser } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Ensure dirs
['data','public/uploads/videos','public/uploads/thumbnails','public/uploads/hero'].forEach(d => {
  const full = path.join(__dirname, '..', d);
  if (!fs.existsSync(full)) fs.mkdirSync(full, { recursive: true });
});

initDb();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));
app.set('trust proxy', 1);

app.use(compression());
app.use(express.static(path.join(__dirname, '../public'), { maxAge: '1d' }));
app.use(express.urlencoded({ extended: true, limit: '200mb' }));
app.use(express.json({ limit: '200mb' }));
app.use(methodOverride('_method'));

const SQLiteStore = require('connect-sqlite3')(session);
app.use(session({
  store: new SQLiteStore({ db: 'sessions.db', dir: path.join(__dirname, '../data') }),
  secret: process.env.SESSION_SECRET || 'anisaw-dev-secret-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 7*24*60*60*1000, httpOnly: true, sameSite: 'lax' }
}));

app.use(flash());
app.use(loadUser);

// Site settings in all views
app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  res.locals.siteName = getSetting('site_name') || 'AniSaw';
  res.locals.siteLogo = getSetting('site_logo') || '';
  next();
});

// Open Graph meta tags
app.use((req, res, next) => {
  res.locals.ogTitle = getSetting('site_name') || 'AniSaw';
  res.locals.ogDesc = getSetting('site_tagline') || 'Watch Anime Online Free';
  res.locals.ogImage = '';
  next();
});

app.use('/', require('./routes/index'));
app.use('/', require('./routes/api'));
app.use('/auth', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).render('pages/error', { title: '404', message: 'Page not found', user: res.locals.user }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).render('pages/error', { title: 'Error', message: err.message || 'Something went wrong', user: res.locals.user });
});

app.listen(PORT, '0.0.0.0', () => console.log(`🎌 AniSaw on :${PORT}`));
