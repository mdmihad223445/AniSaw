# 🎌 AniSaw — Anime Streaming Platform

Full-stack anime streaming website — Node.js, EJS, SQLite, Railway-ready.

---

## 🚀 Deploy to Railway in 4 steps

### 1. Extract & push to GitHub
```bash
# Extract the zip, rename folder
mv kurosaw anisaw
cd anisaw

git init
git add .
git commit -m "AniSaw v3 - initial"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/anisaw.git
git push -u origin main
```

### 2. Deploy on Railway
1. Go to **[railway.app](https://railway.app)** → login with GitHub
2. **New Project** → **Deploy from GitHub repo** → select `anisaw`
3. Railway auto-detects Node.js via `nixpacks.toml` and deploys

### 3. Add environment variables
In Railway → your service → **Variables** tab:
```
SESSION_SECRET = any-long-random-secret-here
NODE_ENV      = production
```

### 4. Open your site
Railway provides a URL like: `https://anisaw-production.up.railway.app`

---

## 👑 Default Admin
| Field    | Value                   |
|----------|-------------------------|
| Email    | mdmihad929016@gmail.com |
| Password | MDMIHAD22               |
| Admin URL| /admin                  |

---

## 📋 How to add anime

1. Login to `/admin`
2. Click **+ Add TV Series** (has seasons) or **+ Add Movie** (no seasons)
3. Fill in title, synopsis, genres, upload poster/banner
4. For TV Series: Add Seasons → Add Episodes
5. For Movie: Goes straight to Episodes
6. In each episode, add video URL per language (Hindi, Bangla, English, Japanese, Hindi Fan Dub, Bangla Fan Dub)
   - Paste YouTube link → auto-converts to embed
   - Paste any direct video URL
   - Or upload a video file (up to 10GB)

---

## ⚙️ Admin Panel sections

| Page | What it does |
|------|-------------|
| Dashboard | Overview stats + quick actions |
| Anime | Add/edit/delete anime, seasons, episodes |
| Hero Banner | Set homepage hero anime + background media |
| News | Publish news articles |
| Users | Create/edit/delete users, toggle admin |
| Site Settings | Site name, logo, favicon, social links |
| Database | Export/import anime & users as JSON backup |
| AI Assistant | AI chat that knows your anime catalog |
| System Logs | See recent activity & errors |

---

## 🔗 Social links in footer

Go to **Admin → Site Settings** → Social Links section.
Add URLs for Telegram, Discord, YouTube, Instagram.
Each can be individually enabled/disabled.

---

## ⚠️ Railway storage note

Railway filesystem resets on each deploy. For videos use **external URLs**:
- YouTube: paste any YouTube link, auto-converts to embed
- Google Drive, Mega, Streamtape, etc.

Always export your data from **Admin → Database** before redeploying.

---

## 🏠 Run locally
```bash
npm install
npm start
# Open: http://localhost:3000
```

## 🐳 Docker
```bash
docker-compose up -d
```
