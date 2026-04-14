# 🎌 AniSaw — Anime Streaming Platform

Full-stack anime streaming site — Node.js, EJS, SQLite, Railway-ready.

---

## 🚀 Deploy to Railway

### Step 1 — Push to GitHub
```bash
git init
git add .
git commit -m "AniSaw initial commit"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/anisaw.git
git push -u origin main
```

### Step 2 — Deploy on Railway
1. Go to **[railway.app](https://railway.app)** → login with GitHub
2. Click **New Project** → **Deploy from GitHub repo**
3. Select your `anisaw` repo → Railway deploys automatically

### Step 3 — Set Environment Variables
In Railway dashboard → your service → **Variables** tab:
```
SESSION_SECRET = put-any-long-random-string-here
NODE_ENV = production
```

### Step 4 — Live!
Your site will be at `https://anisaw-production.up.railway.app`

---

## 👑 Default Admin Account
| Field    | Value                   |
|----------|-------------------------|
| Email    | mdmihad929016@gmail.com |
| Password | MDMIHAD22               |

Admin panel: `https://your-app.up.railway.app/admin`

---

## ⚠️ Railway Storage Warning
Railway filesystem resets on each deploy. Use **external video URLs** (YouTube embed, Google Drive, Streamtape) not file uploads. Export your data regularly from `/admin/database`.

---

## 🏠 Run Locally
```bash
npm install
npm start
# Open: http://localhost:3000
```

## 🐳 Docker
```bash
docker-compose up -d
```
