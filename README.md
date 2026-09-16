# Anisaw + MegaPlay — Merged Edition

This is the **single integrated application** that combines:
- **Anisaw v14** (the anime streaming website — React + Vite + Node + SQLite)
- **MegaPlay scraper** (formerly `tool.zip` — Jikan/AniList + MegaPlay probing)

The scraper is now a **native feature of Ani AI**. There is no second project, no separate scraper bot, no separate database — everything lives in the same `data.db` and is controlled from the admin panel.

---

## Quick start

```bash
npm install
npm run dev      # starts BOTH Vite (5173) AND Node server (8080) together
```

Open **http://127.0.0.1:5173** → log in as founder → **Admin → Ani Ai** → type `add Naruto`.

The first time the server boots, it creates `data.db` automatically with the full schema (see `database.sql`).

---

## What Ani AI can do now

Type these commands in the **Admin → Ani Ai** chat (no OpenRouter API key needed for MegaPlay commands):

| Command | What it does |
|---------|--------------|
| `add Naruto` | Search Jikan/AniList → fetch full metadata, characters, staff, poster, banner → probe MegaPlay for sub + dub episode counts → build the seasons/episodes tree → save to `data.db` |
| `add One Piece` | Same as above; if the anime has sequel seasons (Naruto → Shippuden → Boruto), every season is added in order with its own episode list |
| `update Solo Leveling` | Re-probe MegaPlay for new episodes of an anime already in the library. Imports only new episodes; preserves existing data |
| `sync Demon Slayer` | Alias for `update` |
| `update everything` | Re-probe **every** anime in the library (founder-only). Reports per-anime progress in the chat |
| `update all anime` | Same as `update everything` |
| `add 10 adventure anime` | (Existing AniList path — no MegaPlay episodes) |
| `add anilist 21` | (Existing AniList path — no MegaPlay episodes) |
| `add all anime from AniList and MAL` | (Existing AniList path — no MegaPlay episodes) |

### What gets stored for every anime

When Ani AI adds an anime, the `animes` table receives:

- `id`, `malId`, `anilistId`, `format` (TV/MOVIE/OVA/ONA/SPECIAL)
- `title`, `year`, `season`, `seasonYear`, `studio`
- `genres` (JSON array), `tags`
- `rating`, `status`, `poster`, `banner`, `synopsis`
- `staff` (JSON array — director, original creator, etc.)
- `characters` (JSON array — with voice actors)
- `seasons` (JSON array — the full nested tree with every episode and its MegaPlay sources)

### Episode import

Every episode from MegaPlay is imported — 12, 500, or 1000+. Each episode is stored as:

```json
{
  "id": "megaplay-20-ep-1",
  "title": "Episode 1",
  "number": 1,
  "synopsis": "",
  "sources": [
    { "language": "Japanese", "kind": "external", "url": "https://megaplay.buzz/stream/mal/20/1/sub", "quality": "Auto" },
    { "language": "English",   "kind": "external", "url": "https://megaplay.buzz/stream/mal/20/1/dub", "quality": "Auto" }
  ]
}
```

No manual importing. No missing episodes. No duplicates (UPSERT by id).

---

## Watch page

When you press **Watch** on an anime that was added via MegaPlay:

1. The route is `/watch/{slug}/season-1/episode-1` (or just `/watch/{slug}` — both work).
2. The Watch component detects that the episode source URL is `megaplay.buzz` and treats it as an embed.
3. The MegaPlay player is loaded inside an `<iframe>` with `referrerPolicy="no-referrer-when-downgrade"`. **This is critical** — MegaPlay blocks direct browser access (Error 410) unless the request carries a Referer header. Browsers send a Referer automatically for iframe `src` attributes; we just need to not block it.
4. The iframe supports fullscreen, sub/dub switching, episode switching (next/previous), and auto-next.
5. The episode sidebar shows every episode with its number — click any to switch.

---

## Auto updates

The updater (`POST /api/scraper/update-all`) re-probes every anime in the library:

1. For each anime, fetches fresh AniList metadata (catches poster/banner/synopsis changes).
2. Re-probes MegaPlay for the current sub + dub episode counts (binary search).
3. Computes `newEpisodes = currentMegaPlayCount - existingMaxEpNumber`.
4. If new episodes are found, regenerates the seasons[] tree with the new episodes appended.
5. Returns the updated anime list. The frontend commits it via `POST /api/data`.
6. If a single anime fails (MegaPlay down, anime removed, etc), the error is logged and the next anime is processed — the system never crashes because of one failure.

Updates are batched (3 concurrent anime) to avoid hammering MegaPlay's rate limits.

---

## Architecture (post-merge)

```
anisaw-megaplay/
├── server/
│   ├── index.js              # Anisaw HTTP server + new MegaPlay endpoints
│   └── lib/
│       ├── megaplay.js       # URL builder (new — ported from tool.zip)
│       ├── anikoto.js        # Anikoto API client (new — ported from tool.zip)
│       ├── scraper.js        # Jikan/AniList + MegaPlay probe (new — ported from tool.zip)
│       └── importer.js       # High-level add/update operations (new)
├── src/
│   ├── App.tsx               # Anisaw frontend + updated Watch + AniAiAdmin
│   ├── types.ts              # Anisaw types (Anime, Episode, etc.)
│   ├── storage.ts            # Anisaw auth + data layer
│   └── styles.css            # Anisaw styles (incl. embed-frame for MegaPlay iframe)
├── database.sql              # Anisaw schema (animes, users, etc.)
├── package.json              # Single package.json — no separate scraper deps
└── data.db                   # Created on first boot (single source of truth)
```

### New API endpoints

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/megaplay/url?malId=20&ep=1&lang=sub` | Build a MegaPlay embed URL |
| GET  | `/api/megaplay/probe?malId=20&ep=1&lang=sub` | Check if a single episode exists |
| GET  | `/api/megaplay/count?malId=20&lang=sub` | Binary-search the real episode count |
| GET  | `/api/anikoto/recent?page=1&perPage=50` | Anikoto catalog (paginated) |
| GET  | `/api/anikoto/by-mal/:malId` | Find Anikoto anime by MAL ID |
| GET  | `/api/scraper/search?q=naruto` | Combined Jikan + AniList search |
| POST | `/api/scraper/add` | `{ title, includeSeasons }` → one or more Anime objects |
| POST | `/api/scraper/update` | `{ title? \| animeId? \| anime }` → updated Anime |
| POST | `/api/scraper/update-all` | `{ animes: Anime[] }` → batch-updated list |

All existing Anisaw endpoints (`/api/data`, `/api/auth/*`, `/api/anilist`, `/api/jikan`, `/api/db/*`, `/api/discord/*`, `/api/email/*`, `/api/2fa/*`) are unchanged.

---

## How MegaPlay probing works

MegaPlay doesn't expose "how many episodes of X do you have?" as an API. Instead, we probe episode URLs and read the response:

1. Build `https://megaplay.buzz/stream/mal/{malId}/{epNum}/{lang}`
2. Fetch it with a `Referer: https://anime-stream-hub.local/` header (without the Referer, MegaPlay returns Error 410).
3. If the response HTML contains `<title>Error` or `Error Code:`, the episode doesn't exist.
4. If it contains `File N - MegaPlay` (or `data-id`/`player` indicators), the episode exists.

To find the total episode count without probing every single episode, we use **exponential + binary search**:

- Probe common episode counts first (12, 24, 25, 26, 50, 100, 150, 200, 300, 500, 750, 1000, 1500).
- Find the first checkpoint that doesn't exist.
- Binary search between the last-existing and first-missing to find the exact count.

Total probes for a 1000-episode anime: ~20 (vs 1000 for linear search).

---

## Production mode

```bash
npm install
npm run build     # build the frontend into dist/
npm run node      # serve dist/ + API + data.db on http://127.0.0.1:8080
```

Open **http://127.0.0.1:8080** — same app, no hot reload, but a single port.

---

## Docker

```bash
docker compose up --build
```

The `data.db` file is mounted as a named volume (`anisaw-data`) so it survives container restarts. See `docker-compose.yml`.

---

## Error handling

- Every MegaPlay/Jikan/AniList call goes through `fetchWithTimeout` (default 10s, 5s for probes) so a stuck request can never hang the import queue.
- If Jikan is down, the scraper falls back to AniList (and vice versa).
- If a single anime fails during `update-all`, the error is logged and the next anime is processed.
- If MegaPlay doesn't have an anime at all, the anime is skipped (not added) but the import continues.
- If the database save fails, the chat reports the error verbatim — no silent data loss.

---

## File paths

- **Project root**: `/home/z/my-project/anisaw-megaplay/`
- **Database**: `data.db` (created on first boot)
- **Schema**: `database.sql` (executed automatically)
- **Server logs**: stdout (visible in the terminal running `npm run dev`)

---

## What was kept from the original tool.zip

- The MegaPlay URL pattern (`https://megaplay.buzz/stream/mal/{malId}/{epNum}/{lang}`)
- The Jikan + AniList search strategy (Jikan first for English title matching, AniList fallback)
- The AniList batch-relations / batch-metadata GraphQL aliases (1 request per 50 anime)
- The MegaPlay probe (exponential + binary search)
- The franchise expansion (Naruto → Shippuden → Boruto via AniList's SEQUEL edges)
- The resume-point logic for auto-update (omitted in this merge because Anisaw's library is smaller and batch updates are interactive via the chat)

## What was removed

- `tool.zip`'s frontend (React 18 UI with sidebar, anime cards, video player) — replaced by Anisaw's existing UI
- `tool.zip`'s `sql.js` + IndexedDB storage layer — replaced by Anisaw's server-side `data.db`
- `tool.zip`'s Vite proxy (`/api/megaplay`, `/api/anikoto`, `/api/jikan`) — replaced by direct server-side fetches (no CORS issues)
- The separate `db.js`, `animeApi.js`, `query-client.js`, `AuthContext.jsx` from `tool.zip` — their responsibilities were folded into `server/lib/importer.js` and the existing Anisaw `src/App.tsx`

---

## Testing the merge

After `npm run dev`:

1. Open http://127.0.0.1:5173
2. Click "Sign up" and create the first account — the first **2** sign-ups auto-become founders. There are **no hardcoded founder credentials anymore** — you set the founder password yourself when you sign up.
3. Go to **Admin → Ani Ai**
4. Type: `add Tokyo Godfathers` (a quick test — it's a 1-episode movie)
5. You should see progress messages, then a final "Done. Added 1 season(s)..." message
6. Go to the home page — Tokyo Godfathers should be in the catalog
7. Click it → click **Watch** → the MegaPlay player loads in an iframe

Repeat with `add Naruto` to test the multi-season workflow (Naruto → Shippuden → Boruto).

---

## v15 Security & Session Features (NEW)

This version adds the security and session/cookie features you asked for:

### 1. No more hardcoded founder accounts

The old `FOUNDER_ACCOUNTS` constant with plaintext emails + passwords has been REMOVED from both `server/index.js` and `src/storage.ts`. On a fresh `data.db`:

- The first user to sign up → role `founder`
- The second user to sign up → role `founder`
- Everyone else → role `free user`

This is enforced in `src/App.tsx → signup()` via `const isAutoFounder = data.users.length < 2;`. No plaintext founder credentials anywhere in the codebase.

### 2. Real session IDs (random, not deterministic)

The old login minted a deterministic token `sha256(userId | fingerprint | "anisaw-v14")` — anyone who knew the user id and the fingerprint could mint a valid session token without the password. The new login uses `crypto.randomBytes(32).toString("hex")` (256 bits of entropy, unpredictable).

### 3. Session cookie (`anisaw_session`)

- Set on login as `HttpOnly; SameSite=Lax; Path=/; Max-Age=<ttl>; Secure (if HTTPS)`
- `Max-Age=2592000` (30 days) when **Remember me for 30 days** is checked
- `Max-Age=604800` (7 days) when unchecked
- Both options persist across browser restarts — **the session always keeps the user logged in**; "Remember me" just makes it last longer
- The browser sends this cookie automatically on every same-origin request — no client-side glue needed. **The session is accepted automatically.**
- `/api/auth/verify` reads the token from EITHER the request body OR the cookie, so any client (browser, curl, etc.) can use whichever path is convenient

### 4. "Remember me for 30 days" checkbox

Added to the login modal (`src/shared.tsx → AuthModal`). When checked, the server stores `expires_at = NOW + 30d` in the `user_sessions` table and sets the cookie with `Max-Age=2592000`. The checkbox state is persisted in the 30-min auth-draft cache so a misclick doesn't lose it.

### 5. Resume-watch cookie (`anisaw_resume_<animeId>`)

Per-anime cookies that remember the user's **season + episode + playback time**. The cookie value is `<seasonId>|<episodeId>|<time>` (pipe-delimited, URI-encoded) and lives for **1 year**.

- Set every 5 seconds while the user is on the Watch page (`src/pages/Watch.tsx`)
- Set on tab close (`beforeunload`) and tab switch (`visibilitychange`)
- When the user clicks **Watch** on an anime they've previously started, `src/App.tsx` reads this cookie and jumps to the saved season + episode + time instead of starting from episode 1
- The Watch page then `postMessage`-seeks the iframe to the saved time on mount (works for YouTube + HTML5 video; best-effort for MegaPlay which doesn't expose a postMessage API — the user still resumes to the correct EPISODE)
- New endpoints: `POST /api/watch/progress`, `GET /api/watch/progress?animeId=...`, `POST /api/watch/progress/clear`

### 6. Logout actually invalidates the session

`POST /api/auth/logout` deletes the session row from the `user_sessions` table AND clears the `anisaw_session` cookie (`Max-Age=0`). After logout, the old token is rejected by `/api/auth/verify` with `Session not found.`

---

### New API endpoints (v15)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/watch/progress` | Body `{ animeId, seasonId, episodeId, time }` → sets `anisaw_resume_<animeId>` cookie (1 year) |
| GET  | `/api/watch/progress?animeId=...` | Reads the resume cookie and returns `{ ok, seasonId, episodeId, time }` |
| POST | `/api/watch/progress/clear` | Body `{ animeId }` → expires the resume cookie |

The existing `/api/auth/login`, `/api/auth/verify`, `/api/auth/logout` endpoints are unchanged in path but now also read/write the `anisaw_session` cookie.

---

## v15.1 Bug Fixes (NEW)

Three bugs from v15 are fixed:

### 1. Real Gravatar profile pictures now show up

The old `gravatar()` function in `src/storage.ts` used a non-cryptographic JS number hash (`fallbackHash`) instead of a real SHA-256 hash. Gravatar expects either MD5 (legacy) or SHA-256 (modern) of the lowercase trimmed email — without a real hash, the URL never matched the user's actual Gravatar account, so users always saw the auto-generated identicon instead of their uploaded picture.

**Fix**: Replaced `fallbackHash` with a synchronous pure-JS SHA-256 implementation (`sha256Sync()`). This is necessary because `gravatar()` is called synchronously from many JSX expressions (`<img src={user.avatarUrl || gravatar(user.email)} />`) where we can't `await crypto.subtle.digest(...)`. The implementation is verified against NIST FIPS 180-4 test vectors (`""`, `"abc"`, `"hello"`, `"The quick brown fox jumps over the lazy dog"`) AND against Python's `hashlib.sha256()` for real-world emails — both produce identical hashes.

The client `gravatar()` now produces URLs that match the server's `gravatarUrl()` exactly. Verified for case variations (`Test.User@Example.COM`), whitespace padding (`"  spaced@email.com  "`), and the previously-hardcoded founder emails.

Also: `signup()` in `src/App.tsx` now pre-computes `avatarUrl: gravatar(email)` at signup time so the URL is stored on the user record. Previously it was `""` — the client computed the URL on every render, which is wasteful and broke the cache.

### 2. "Remind me for next 30 days" toggle button

The previous "Remember me for 30 days" UI was a full-width checkbox label inside a `<label className="field">` — it took up too much vertical space and looked like a regular form field. An earlier fix then made it a pill-shaped toggle button, but the user feedback was that a normal checkbox control is preferred over a pill where the entire text is clickable, and the secondary "ON — session lasts 30 days" / "OFF — session lasts 7 days" hint text was unwanted noise.

**Fix**: Replaced with a clean, accessible checkbox control — a real `<input type="checkbox">` visually hidden but fully keyboard / screen-reader accessible, paired with a custom 18×18 square `.remember-me-box` that renders the `✓` glyph inside it when checked:

```jsx
<div className="remember-me-row">
  <label className="remember-me-label">
    <input type="checkbox" className="remember-me-checkbox"
           checked={rememberMe}
           onChange={(e) => setRememberMe(e.target.checked)} />
    <span className="remember-me-box" aria-hidden="true" />
    <span className="remember-me-text">Remind me for next 30 days</span>
  </label>
</div>
```

The checkbox is a small square (no pill), the checkmark appears **inside** the square when checked, and there is **no** secondary hint text underneath. Because the `<input>` is wrapped by the `<label>`, clicking either the box or the label text toggles `rememberMe`. Hover swaps the box border to `--accent`; `:focus-visible` adds a 2px outline for keyboard users; the checked state fills the box with `--accent` and shows the `✓` in `#000` (the established text color on `--accent` backgrounds in this codebase). The underlying `rememberMe` state, the `login(email, password, rememberMe)` call, and the 7-day / 30-day session logic on the server are unchanged.

### 3. Watch history iframe now auto-plays the resumed episode

Previously, when the user clicked **Watch** on an anime they'd previously started, the app navigated them to the correct saved episode (e.g. episode 10 at 5:45), but the iframe inside the player container didn't actually load the new video — it kept showing the previously-loaded video. The user had to click the episode again in the sidebar to make it play.

**Cause**: When `episodeId` changes from `episode-1` to `episode-10`, React updates the `<iframe>`'s `src` attribute, but browsers often DON'T reload the iframe when only `src` changes on an existing element — they keep the old video. This is a well-known React + iframe gotcha.

**Fix**: Added a `key` prop to the iframe that includes both the episode id AND the source URL:

```jsx
<iframe
  key={`ep:${episode?.id || ""}|src:${embedUrl}`}
  ref={iframeRef}
  src={embedUrl}
  ...
/>
```

When `key` changes, React UNMOUNTS the old iframe element and MOUNTS a fresh one, which forces the browser to load the new URL immediately. This is the standard React pattern for "reset state when an id changes". Now clicking **Watch** on a half-finished anime jumps straight to the saved episode AND it plays automatically — no need to click the episode in the sidebar.
