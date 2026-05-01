const express = require('express');
const session = require('express-session');
const flash = require('express-flash');
const methodOverride = require('method-override');
const path = require('path');
const fs = require('fs');
const { initDb, getSetting } = require('./models/database');
const { loadUser } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Ensure required directories exist
// On Render, store uploads in /data (persistent disk) not public/ (ephemeral)
const isRender = !!process.env.RENDER;
const uploadsBase = isRender ? '/data/uploads' : path.join(__dirname, '../public/uploads');

['', '/videos', '/thumbnails', '/hero'].forEach(sub => {
  const full = uploadsBase + sub;
  if (!fs.existsSync(full)) fs.mkdirSync(full, { recursive: true });
});
// Also ensure local data dir exists
if (!fs.existsSync(path.join(__dirname, '../data'))) {
  fs.mkdirSync(path.join(__dirname, '../data'), { recursive: true });
}

// Init database (creates tables + seed admin)
initDb();

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '../views'));
app.set('trust proxy', 1);

// Static files
app.use(express.static(path.join(__dirname, '../public')));
// On Render, also serve uploads from /data/uploads
if (process.env.RENDER) {
  app.use('/uploads', express.static('/data/uploads'));
}

// Body parsing
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.json({ limit: '100mb' }));
app.use(methodOverride('_method'));

// Sessions
const SQLiteStore = require('connect-sqlite3')(session);
app.use(session({
  store: new SQLiteStore({
    db: 'sessions.db',
    dir: (() => {
      const renderData = '/data';
      try {
        const fs = require('fs');
        if (fs.existsSync(renderData) || process.env.RENDER) return renderData;
      } catch(e) {}
      return require('path').join(__dirname, '../data');
    })()
  }),
  secret: process.env.SESSION_SECRET || 'anisaw-dev-secret-change-in-production',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: process.env.NODE_ENV === 'production' ? false : false, maxAge: 30 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax' }
}));

app.use(flash());
app.use(loadUser);

// Gravatar helper available in all views
const crypto = require('crypto');
function gravatarUrl(email, size=80) {
  const hash = crypto.createHash('md5').update((email||'').trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?s=${size}&d=identicon`;
}

// Globals for all views
app.use((req, res, next) => {
  res.locals.gravatarUrl = gravatarUrl;
  res.locals.currentPath = req.path;
  res.locals.siteName = getSetting('site_name') || 'AniSaw';
  res.locals.siteLogo = getSetting('site_logo') || '';
  // Social links for footer
  res.locals.socialLinks = {
    telegram: getSetting('social_telegram') || '',
    discord: getSetting('social_discord') || '',
    youtube: getSetting('social_youtube') || '',
    instagram: getSetting('social_instagram') || '',
    telegram_enabled: getSetting('social_telegram_enabled') !== '0',
    discord_enabled: getSetting('social_discord_enabled') !== '0',
    youtube_enabled: getSetting('social_youtube_enabled') !== '0',
    instagram_enabled: getSetting('social_instagram_enabled') !== '0',
  };
  res.locals.ogDesc = getSetting('site_tagline') || 'Watch Anime Online Free';
  res.locals.siteNameColor = getSetting('site_name_color') || '#ffffff';
  res.locals.smtpConfigured = !!process.env.SMTP_HOST;
  res.locals.isSelf = false;
  res.locals.isOwnProfile = false;
  res.locals.q = req.query.q || '';
  next();
});

// Service Worker route
app.get('/sw.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(require('path').join(__dirname, '../public/sw.js'));
});

// SEO files
app.get('/robots.txt', (req, res) => {
  res.setHeader('Content-Type', 'text/plain');
  res.send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api\nSitemap: ${req.protocol}://${req.get('host')}/sitemap.xml`);
});

// Routes
app.use('/', require('./routes/index'));
app.use('/', require('./routes/api'));
app.use('/', require('./routes/features'));
app.use('/', require('./routes/security').router);
app.use('/auth', require('./routes/auth'));
app.use('/admin', require('./routes/admin'));

// 404
app.use((req, res) => {
  res.status(404).render('pages/error', { title: '404 - Not Found', message: 'Page not found' });
});

// Error handler
app.use((err, req, res, next) => {
  console.error('ERROR:', err.message);
  console.error(err.stack);
  res.status(500).render('pages/error', { title: 'Server Error', message: 'Something went wrong. Please try again.' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🎌 AniSaw running on port ${PORT}`);
  console.log(`   Admin: http://localhost:${PORT}/admin`);
});
