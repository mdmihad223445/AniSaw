# Auto Add Anime — Integration Notes

This document summarizes the integration of the **Auto Add Anime** system
(ported from the standalone `anime-site-fixed` tool) into the AniSaw
v15 website, plus the v21 **AnimeSalt Hindi** addition.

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

## v21 — AnimeSalt Hindi integration

A third audio track (Hindi) was added alongside the existing English
(MegaPlay dub) and Japanese (MegaPlay sub) tracks. Hindi sources come
from a NEW module:

| Website file (ESM JavaScript)                | Purpose                                          |
| -------------------------------------------- | ------------------------------------------------ |
| `server/lib/animesalt.js`                    | Scraper for https://animesalt.cx/ — searches by  |
|                                              | franchise title, fetches the series page, walks  |
|                                              | each animesalt season's AJAX endpoint, and       |
|                                              | extracts the `as-cdn26.top/video/<hash>` iframe  |
|                                              | URL for each episode.                             |

### Pipeline (per season)

1. `resolveAvailability(entry, anikoto, hindiProbe)` — same MegaPlay
   probe as before, with an additional `probeAnimeSaltForSeason()`
   call appended. Returns `{ sub, dub, hindi: Map<episodeNumber, iframeUrl> }`.
2. AnimeSalt's `probeAnimeSaltForSeason(franchiseTitle, seasonNumber,
   episodeCount, hooks)` searches animesalt.cx for the franchise title,
   picks the best-matching series (excludes live-action), fetches the
   series page to get the WP `post_id` + list of animesalt season numbers,
   then probes the season's episodes via the AJAX endpoint
   `?action=action_select_season&season=N&post=<id>`.
3. **Numbering scheme detection**: animesalt uses one of two schemes:
   - *Per-season numbering* (Demon Slayer style): each season's
     episode 1 is `SxEE1`. AniList S2 → animesalt S2 episodes 1..N.
   - *Cumulative numbering* (One Piece style): animesalt S2 starts at
     `2x62` (the 62nd episode overall). AniList S1 with N episodes →
     aggregate across all animesalt seasons until N episodes are covered.
   The probe detects the scheme from season 2's first episode number.
4. Each episode's iframe URL (`as-cdn26.top/video/<hash>`) is fetched
   in parallel batches of 5, capped at 200 per season so a 1000-episode
   show doesn't burn 1000 HTTP round-trips.
5. The Hindi iframe URL Map is threaded through `db.seasons.upsert` →
   `rebuildSeasonObject` → `buildEpisodesForPart`, where each episode
   that has a matching iframe URL gets a new source:
   ```json
   {
     "language": "Hindi",
     "kind": "external",
     "url": "https://as-cdn26.top/video/<hash>",
     "quality": "Auto"
   }
   ```
6. Episodes with NEITHER MegaPlay NOR AnimeSalt sources are skipped
   (no phantom empty episodes in the catalog).
7. The Auto-Add state object has a new `hindiEpisodes` counter that
   sums across all seasons/movies in a run, surfaced in the admin
   progress-card stats line:
   ```
   N seasons · N movies · N Hindi · N skipped · N failed
   ```

### Why best-effort, never blocking

AnimeSalt is a "best-effort enrichment" layer:

- AnimeSalt probe failures NEVER break the import — the season still
  imports with whatever MegaPlay provided (English/Japanese).
- If MegaPlay has 0 episodes but animesalt has Hindi, the season
  imports as Hindi-only (NEW behavior — previously such seasons were
  silently skipped).
- Animesalt uses a per-host rate limiter (same `createLimiter` from
  `auto-add-net.js`) and penalizes on 429, exactly like MegaPlay and
  AniList. Series-page + season-episode-list results are cached
  per-franchise so multiple seasons of the same franchise (e.g.
  Demon Slayer S1, S2, S3, S4) don't re-search/re-fetch the same
  series page.

### Where the data lives

- The Hindi iframe URLs are NOT stored as a separate column. They are
  embedded in the existing `seasons` JSON column on the `animes` table,
  as additional entries in each episode's `sources[]` array.
- `recomputeAnimeAggregates` (in `auto-add-db.js`) now also sums
  Hindi sources per anime and stashes the count on `row._is_hindi`
  so the catalog card can display it without re-walking the seasons JSON.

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
   same stat line the tool shows plus the new Hindi counter:
   `{seasons} seasons · {movies} movies · {hindiEpisodes} Hindi ·
    {skipped} skipped · {failed} failed`.
4. **Live logs panel** — scrolling, color-coded (success=green,
   warn=yellow, error=red, info=grey), auto-scrolls unless the user scrolls
   up to inspect something. Backed by a Server-Sent Events stream.
5. **Manual Add Anime form** — uses the SAME `importFranchise` pipeline as
   the auto run, so a single-title add behaves identically (and also
   probes animesalt for Hindi).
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
| POST   | `/logs/clear`        | Wipe the in-memory log buffer                      |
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
- v21: NO new columns for Hindi — the iframe URLs are embedded inside
  the existing `seasons` JSON column as additional entries in each
  episode's `sources[]` array. This keeps the schema backwards-compatible
  with existing anime rows.

## How to run

```bash
npm install
npm run dev      # dev mode: Vite at :5173 + Node API at :8080
# OR
npm run build && npm run node   # production mode: Node serves dist/ + API at :8080
```

Open the admin panel, click **Auto Add Anime**, flip the toggle ON, and
press the big button. The live log panel will start streaming entries
within a second or two — including the new "AnimeSalt: N Hindi source(s)
attached" success lines.

## Auto-resume on server restart

On boot, the server checks `appmeta`:
- If `auto_add_enabled = true` AND `auto_add_resume_page > 0` → resumes
  from that page after a 3-second delay.
- If `auto_add_enabled = true` AND no resume point → waits for a manual
  Start (the toggle is ON, so the user knows the feature is active).
- If `auto_add_enabled = false` → does nothing (the user explicitly turned
  it OFF).

## Animesalt-specific notes

- **Search URL**: `https://animesalt.cx/?s=<query>` (e.g.
  `https://animesalt.cx/?s=one+piece`).
- **Series page URL**: `https://animesalt.cx/series/<slug>/` (e.g.
  `https://animesalt.cx/series/one-piece/`).
- **Season episode-list AJAX endpoint**:
  `https://animesalt.cx/wp-admin/admin-ajax.php?action=action_select_season&season=<N>&post=<post_id>`
  returns HTML with `<a href="https://animesalt.cx/episode/<slug>-<S>x<E>/">`
  links for every episode in that season.
- **Episode page URL**: `https://animesalt.cx/episode/<slug>-<S>x<E>/`
  contains an `<iframe src="https://as-cdn26.top/video/<hash>">` which is
  the URL we store as the Hindi source.
- The watch-page `<iframe>` in `src/pages/Watch.tsx` embeds the
  `as-cdn26.top/video/<hash>` URL directly — no extra wrapper needed.
  Browsers send a Referer for embedded cross-origin content, so
  Animesalt's referer-check (if any) passes naturally.

