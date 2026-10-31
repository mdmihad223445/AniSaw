# AniSaw v27 — Wave 2 Bug-Fix Report

**Scope:** Auto Add (Hentai filter, staff/characters, six real parallel workers + logs), Ani AI (commands, queue, Stop button, response speed), theme customization, hero banner accuracy & image quality, browser navigation & open-in-new-tab.
**Method:** reproduce → root-cause fix in source → `npm test` (23/23 PASS) → `tsc && vite build` (PASS) → live browser verification on a **disposable copy of the database** (production `data.db` untouched).
**Wave 1 report:** see `BUGFIX-REPORT.md` (database integrity, data loss, auth, performance — 21/21 tests).

---

## 1. Auto Add — Hentai-only imports were importing nothing

**Root cause (three stacked defects):**
1. Adult catalog titles are rated **Rx** but carry ordinary genre terms — only 1 of 9 probed titles had the literal "Hentai" genre, so genre matching rejected them all.
2. AniList flags those titles with **`isAdult`** instead of a Hentai genre — the scraper never fetched that field.
3. 3 of 9 titles had **no MAL/AniList IDs** and were dropped silently at the queue pre-filter.

**Fixes (`server/lib/auto-add-scraper.js`, `auto-add.js`, `franchise.js`):**
- `anikotoMatchesGenres()` now matches **Rx-rated titles when Hentai is selected** (rating OR genre match).
- `batchGetGenreTags()` also fetches `isAdult`; `isAdult === true` counts as a Hentai match.
- The queue pre-filter **keeps ID-less entries when they match the active genre filter** (they resolve by title later).
- `resolveSeed()` gained a **title-search fallback**; `cleanTitleForSearch()` strips "(Uncensored)", "(TV)"-style decorations before searching.

**Verified live:** six-worker run with the Hentai filter imported 7 franchises in 45s; W4 completed the Rx-rated title end-to-end.

## 2. Six workers — were six display slots, not six workers

**Fixes (`server/lib/auto-add.js`):**
- **Real parallelism:** `SHARD_CONCURRENCY = 2` (6 franchises in flight across the 3 importers — MegaPlay probing overlaps AniList BFS), `ENRICH_CONCURRENCY` 1 → 2 (drain 3). One shared HTTP agent with connection reuse; batching and caching of genre-tag lookups.
- **Per-worker accounting:** every worker card shows `current` task, `done`, `failed`, `retries`, `startedAt`, `lastError` — live.
- **Worker-tagged logs:** every log line carries a `worker` field; the log panel has per-worker tabs (**All, W1–W6**) so each worker's stream is independently readable.
- **Honest lifecycle:** `startAutoAdd()` tracks **all** worker promises and awaits them in `finally` — `running` flips to `false` only after every worker settles (30s safety valve). A crash reports phase **"stopped"**, never "done". Repeated Stop clicks are deduplicated (exactly one stop log — regression-tested).
- Stop/Start UI only shows "Start Auto Add" again **after the backend confirms** all workers stopped.

**Staff & characters:** imported by the credits/enrichment workers and persisted with each anime (drain 3, enrichment concurrency 2); worker cards show the counts.

## 3. Ani AI — commands, queue, Stop

- **Intent parsing:** `Jujutsu Kaisen` / `add Jujutsu Kaisen` / `add 10 anime` / `add 10 hentai anime` / `add all X anime` all resolve to the same intent + filters server-side (new `POST /api/ani-ai/add-batch { count, genres }`). No dependence on exact wording.
- **Queue:** one server-side queue, strict order, count limits respected, existing titles skipped (logged), per-title timing, partial results reported with the failure reason.
- **Removed** the old browser-side `limitedImport`/`addAllMatch` blocks that froze the Ani AI tab for minutes while paging AniList/MAL.
- **Stop button:** appears the moment an import starts (optimistic), flips to **Force Stop** on first click, and the button returns to **Start Auto Add** only after the backend confirms all workers stopped. Repeated clicks produce **exactly one** force-stop request (regression-tested ×2: `stopAutoAdd` and `stopAniAi`).
- **Speed:** instant "On it" acknowledgement — **9ms measured** ack; work continues server-side with live progress.

## 4. Theme customization

- New settings: `buttonColor`, `textColor`, `navActiveColor`, `navBgColor`, `navOpacity` (0 = fully transparent, 100 = solid; default 62 = the pre-v26 glass look). Site-name default colour confirmed **#FFFFFF**.
- One shared `applyThemeVars()` runs on settings load **and** on every draft change in admin (true live preview, restored on unmount), so the admin preview is the published site.
- Button text colour auto-picks black/white by luminance for readable contrast; hex validation + opacity clamping on save; desktop and mobile read the same CSS variables.

## 5. Hero banner accuracy & blur

- **Blur root cause:** manual hero slots without a wide image fell back to the portrait **poster** (~230px) stretched across a 1280px+ hero. Manual slots without a wide image now **sit out the rotation**; the no-slides fallback prefers an anime **with a banner**.
- `heroOverlayStyle` body classes (solid/vignette/none) now have real CSS — the setting was dead before.
- The admin **HeroPreview probes real image dimensions** and warns inline: `LOW RESOLUTION` (<1100px) or `POSTER FALLBACK`, so blurry sources are caught before publishing.

## 6. Browser navigation & open-in-new-tab

- **Back/Forward bug root cause:** the SPA pushed history entries but never listened to `popstate`. Now a `popstate` listener restores **both URL and page content**, including the `/watch` resume-cookie chain and admin tab re-sync (via an `anisaw:popstate` event). No full page reload needed.
- **Semantic links:** the brand is a real `<a href="/">`; every `AnimeCard` is a real `<a href="/anime/<slug>">`; nav links and the PWA title bar are links too. **Middle-click, Ctrl/Cmd+click and "Open link in new tab" all work natively** (verified in a real browser). Plain left-clicks keep the SPA transition; the nested-button anti-pattern is gone.
- `go()` and watch-episode navigation use `replaceState` when the path is unchanged — no duplicate history spam.
- Direct links, refresh, forward/back, and opening an anime page in a new tab all resolve correctly.

## 7. Boot bugs found & fixed along the way (`server/index.js`)

- `initSchema()` was called **without its client argument** — every `CREATE TABLE` was silently skipped and boot died with "schema is missing".
- `pingDb()` referenced `lastPingResult`/`PING_CACHE_MS` after they moved to `schema.js` — `ReferenceError` on first health check.
- The sponsor-purge `setInterval` kept the process alive after tests passed (150s hang) — now `unref()`'d.

## 8. Verification summary

| Check | Result |
|---|---|
| `npm test` | **23/23 PASS** (7 hermetic v27 regression + 16 endpoint/persistence tests) |
| `tsc --noEmit && vite build` | PASS — dist rebuilt, hashes stable (`index-B58YwF1n.js` / `index-vUfCA5oZ.css`) |
| Hentai-only import (live, 6 workers) | 7 franchises / 45s; Rx title imported by W4; credits by W5; enrichment by W6 |
| Force stop mid-import → restart | All 6 workers stop, `running=false` confirmed by backend, restart works |
| Theme live preview + persistence | Applied instantly, survives full reload, defaults restore |
| Back/Forward (catalog ↔ detail) | URL **and** content both restore |
| Brand / card middle-click, Ctrl+click | Native new-tab behaviour confirmed in-browser |
| Production `data.db` | **Byte-untouched** — all live verification ran on a disposable copy |
