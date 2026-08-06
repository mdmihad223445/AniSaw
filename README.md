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
2. Click "Sign up" and create a founder account (the first account auto-becomes founder)
3. Go to **Admin → Ani Ai**
4. Type: `add Tokyo Godfathers` (a quick test — it's a 1-episode movie)
5. You should see progress messages, then a final "Done. Added 1 season(s)..." message
6. Go to the home page — Tokyo Godfathers should be in the catalog
7. Click it → click **Watch** → the MegaPlay player loads in an iframe

Repeat with `add Naruto` to test the multi-season workflow (Naruto → Shippuden → Boruto).
