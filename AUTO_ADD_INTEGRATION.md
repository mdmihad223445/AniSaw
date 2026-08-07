# Auto Add Anime — Integration Notes

This document summarizes the integration of the **Auto Add Anime** system
(ported from the standalone `anime-site-fixed` tool) into the AniSaw
v15 website.

## What was integrated

The complete Auto Add Anime workflow from the tool was ported VERBATIM:

| Tool file (TypeScript)                       | Website file (ESM JavaScript)            |
| -------------------------------------------- | ---------------------------------------- |
| `src/lib/net.ts`                             | `server/lib/auto-add-net.js`             |
| `src/lib/scraper.ts` (franchise parts)       | `server/lib/auto-add-scraper.js`         |
| `src/lib/anikoto.ts`                         | `server/lib/auto-add-anikoto.js`         |
| `src/lib/franchise.ts`                       | `server/lib/franchise.js`                |
| `src/lib/db.ts` (adapted to website schema)  | `server/lib/auto-add-db.js`              |
| `src/lib/importer.ts`                        | `server/lib/auto-add.js`                 |
| `src/components/ImporterPanel.tsx`           | `src/pages/admin/AutoAddAnime.tsx`       |

The franchise detection (`buildFranchise`, `discoverFranchiseGraph`,
`recoverMissingNodes`, `organizeFranchise`, `assignSeasonAndPartNumbers`,
`analyzeSeasonTitle`), season discovery (split-cour / Part / Cour handling,
TV vs ONA fallback, OVA/SPECIAL graph bridges, MOVIE separation),
duplicate prevention (`franchise_key` lookup + `mal_id` UNIQUE-style
upsert), update logic (`resolveAvailability` with MegaPlay probing and
optimistic fallback), and retry logic (AniList 429 backoff + batch
recursive halving + MegaPlay `penalize(5000)`) are all IDENTICAL to the
tool. Only the database write layer was adapted to fit the website's
existing `animes` table (nested `seasons` JSON column + new
`franchise_key` TEXT column).

## New admin page

Open the Admin Panel and click the new **"Auto Add Anime"** sidebar button
(between "Ani Ai" and "Site Settings"). The page contains:

1. **Persistent ON/OFF toggle** — stored in the `appmeta` table
   (`auto_add_enabled` key). Persists across page refresh AND server
   restart. When OFF, the Start button is disabled and any in-flight
   background importer is halted.
2. **Large "Auto Add Anime" button** — turns into a red "Stop" button while
   the importer is running.
3. **Progress card** — current label, current stage, progress bar, and the
   same stat line the tool shows: `{seasons} seasons · {movies} movies ·
   {skipped} skipped · {failed} failed`.
4. **Live logs panel** — scrolling, color-coded (success=green,
   warn=yellow, error=red, info=grey), auto-scrolls unless the user scrolls
   up to inspect something. Backed by a Server-Sent Events stream.
5. **Manual Add Anime form** — uses the SAME `importFranchise` pipeline as
   the auto run, so a single-title add behaves identically.
6. **Danger zone** — Restart (clear resume point) and Clear library
   (deletes all imported anime).

## New API endpoints

All under `/api/auto-add/*`:

| Method | Path                | Purpose                                            |
| ------ | ------------------- | -------------------------------------------------- |
| POST   | `/start`            | Kick off the background importer (refuses if OFF)  |
| POST   | `/stop`             | Request a graceful stop                            |
| GET    | `/status`           | Current state + toggle + resume point + lib count  |
| GET    | `/toggle`           | Read the persisted ON/OFF toggle                   |
| POST   | `/toggle`           | Set the toggle (persists in `appmeta`)             |
| GET    | `/logs`             | Return the in-memory log buffer                    |
| POST   | `/logs/clear`       | Wipe the in-memory log buffer                      |
| POST   | `/clear-resume`     | Forget the resume point                            |
| POST   | `/clear-library`    | Delete ALL imported anime (danger)                 |
| POST   | `/manual`           | Manual add a single title via the same pipeline    |
| GET    | `/events`           | SSE stream of `{type:"state"}` + `{type:"log"}`    |

## Database changes

- New column `franchise_key TEXT` on the `animes` table (groups all
  entries — TV + movies — of one franchise by the AniList root ID).
- New index `idx_animes_franchise` on `animes(franchise_key)`.
- `initSchema()` in `server/index.js` runs an `ALTER TABLE` migration on
  existing installs (idempotent — checks `PRAGMA table_info(animes)`
  first).
- New `appmeta` keys: `auto_add_enabled` (boolean), `auto_add_resume_page`
  (integer).

## How to run

```bash
npm install
npm run dev      # dev mode: Vite at :5173 + Node API at :8080
# OR
npm run build && npm run node   # production mode: Node serves dist/ + API at :8080
```

Open the admin panel, click **Auto Add Anime**, flip the toggle ON, and
press the big button. The live log panel will start streaming entries
within a second or two.

## Auto-resume on server restart

On boot, the server checks `appmeta`:
- If `auto_add_enabled = true` AND `auto_add_resume_page > 0` → resumes
  from that page after a 3-second delay.
- If `auto_add_enabled = true` AND no resume point → waits for a manual
  Start (the toggle is ON, so the user knows the feature is active).
- If `auto_add_enabled = false` → does nothing (the user explicitly turned
  it OFF).
