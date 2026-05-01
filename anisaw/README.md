# 🎌 AniSaw — Anime Streaming Platform

Full-stack anime streaming website. Node.js + Express + EJS + SQLite.

---

## 🚀 Deploy FREE on Render.com (Recommended)

### Step 1 — Push to GitHub
```bash
cd kurosaw
git init
git add .
git commit -m "AniSaw - initial"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/anisaw.git
git push -u origin main
```

### Step 2 — Create Web Service on Render
1. Go to **[render.com](https://render.com)** → Sign in with GitHub
2. Click **New** → **Web Service**
3. Connect your `anisaw` GitHub repo
4. Fill in:
   - **Name**: anisaw (or anything you like)
   - **Runtime**: Node
   - **Build Command**: `npm install`
   - **Start Command**: `node src/app.js`
   - **Instance Type**: Free

5. Click **Create Web Service**

### Step 3 — Add Environment Variables
In Render → your service → **Environment** tab, add:
```
SESSION_SECRET = any-long-random-string-here-change-this
NODE_ENV       = production
```

### Step 4 — Add Persistent Disk (IMPORTANT — keeps your data!)
In Render → your service → **Disks** tab:
- Click **Add Disk**
- **Name**: anisaw-data
- **Mount Path**: /data
- **Size**: 1 GB (free tier includes it)

> ⚠️ Without the disk, your database and uploaded images reset every deploy.

### Step 5 — Deploy!
Render auto-deploys. Your site will be live at:
`https://anisaw.onrender.com` (or your custom name)

---

## 👑 Default Admin Login
| Field    | Value                   |
|----------|-------------------------|
| Email    | mdmihad929016@gmail.com |
| Password | MDMIHAD22               |
| URL      | /admin                  |

**Change the password immediately after first login!**

---

## 📧 Email Alerts (Optional)
To enable real email verification and login alerts, add to Render environment:
```
SMTP_HOST = smtp.gmail.com
SMTP_PORT = 587
SMTP_USER = your@gmail.com
SMTP_PASS = your-app-password
SMTP_FROM = your@gmail.com
```
Without these, emails are logged to console only (still works, just no actual emails).

---

## 🤖 AI Assistant (Optional)
1. Go to [aistudio.google.com](https://aistudio.google.com/app/apikey)
2. Create a free API key (format: `AIzaSy...`)
3. In admin panel → AI Assistant → paste your key

---

## 📺 How to Add Anime
1. Login to `/admin`
2. Anime → **+ Add TV Series** or **+ Add Movie**
3. Fill details → Add seasons → Add episodes
4. In each episode, paste a **YouTube URL** (auto-converts to embed) or any direct video URL

---

## 🔗 Free Alternatives to Railway

| Platform | Free Tier | Persistent DB |
|----------|-----------|---------------|
| **Render** ✅ | 750 hrs/mo | Yes (1GB disk) |
| Fly.io | 3 shared VMs | Yes (volumes) |
| Koyeb | 2 services | Yes |
| Cyclic | Unlimited | No (use external) |

---

## 🏠 Run Locally
```bash
npm install
npm start
# Open: http://localhost:3000
```
