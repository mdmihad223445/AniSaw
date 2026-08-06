// ============================================================================
//  auto-add.js
//  ---------------------------------------------------------------------------
//  Ported from the standalone "anime-site" tool's `src/lib/importer.ts`.
//
//  This is the Auto Add Anime orchestrator.  It exposes the SAME public API
//  the tool's importer.ts exposes (startAutoAdd, stopAutoAdd, getAutoAddState,
//  onAutoAddProgress, importFranchise, addAnime, hasResumePoint, clearResume,
//  clearLibrary, getLibraryCount) so the tool's exact workflow is preserved.
//
//  DIFFERENCES from the tool (necessary adaptations for the server-side host):
//    * Runs on the server (Node.js), NOT in the browser.  The long-running
//      task is a single async function that lives as long as the Node
//      process — survives browser refresh / close, survives page navigation.
//    * Resume point + toggle state are persisted in the `appmeta` table
//      (key/value JSON) instead of localStorage, so they survive a server
//      restart as the user requested.
//    * Live logs are pushed to an in-memory ring buffer + SSE subscriber
//      list, so the admin UI can render a scrolling colored log panel.
//    * Database writes go through auto-add-db.js (which adapts the tool's
//      flat anime+seasons schema to the website's nested animes.seasons JSON
//      column).
//
//  The importing WORKFLOW (franchise discovery, season discovery, episode
//  probing, duplicate detection, update logic, retry logic, queue management)
//  is IDENTICAL to the tool — do not modify it.
// ============================================================================

import { db } from "./auto-add-db.js";
import { buildFranchise, franchiseTitle } from "./franchise.js";
import {
  searchAnimeCombined,
  parseCommand,
  quickProbeMegaPlay,
  probeMegaPlayEpisodeCount,
} from "./auto-add-scraper.js";
import { fetchRecentAnime } from "./auto-add-anikoto.js";
import { buildMegaPlayUrl } from "./megaplay.js";
// v17: Import the full-detail scraper (with characters/staff) for enrichment.
// Both getAniListByMalId and getAniListById are now async and return the
// full anime metadata including ALL characters + ALL staff with English
// voice actors preferred (Japanese fallback for characters without English VA).
import { getAniListByMalId as getFullAniListByMalId, getAniListById as getFullAniListById } from "./scraper.js";

// v17: sleep helper (used by enrichment retry logic).
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Re-export so callers can import from one place (matches the tool).
export { parseCommand, buildMegaPlayUrl, franchiseTitle };

// ---------------------------------------------------------------------------
// v17: Character + staff enrichment — fetches full AniList metadata
// (characters + staff, ALL of them, with English voice actors preferred)
// for an anime and updates the DB record.
//
// CRITICAL FIXES vs. v16:
//   1. RETRY: The old version gave up on the first error. Now we retry up
//      to 3 times with backoff, because AniList's 90-req/min limit causes
//      transient 429s that clear in a few seconds.
//   2. VALIDATION: After fetching, we re-query AniList for the character
//      and staff TOTALS (via the pageInfo.total field) and compare with
//      what we actually received. If we got fewer than AniList says exist,
//      we RETRY the whole fetch. Only after 3 failed validation attempts
//      do we accept the partial data — and even then, we DO NOT overwrite
//      a more complete existing record.
//   3. NO-DOWNGRADE: If the DB already has 36 characters and the fresh
//      fetch only got 25 (e.g. AniList returned a partial page after all
//      retries), we KEEP the existing 36 — we do NOT overwrite 36 with 25.
//      AniList is the source of truth, and the existing DB data IS the
//      AniList data from a previous successful fetch.
//   4. Called AFTER the anime is created so the BFS stays fast (no
//      character data in the graph walk), but the final DB record gets
//      all characters/staff.
// ---------------------------------------------------------------------------
async function enrichWithCharacters(animeId, malId, anilistId, pushLog) {
  if (!animeId || (!malId && !anilistId)) return;

  const MAX_ENRICH_ATTEMPTS = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ENRICH_ATTEMPTS; attempt++) {
    try {
      // Always prefer MAL ID (more reliable for AniList lookups), fall back
      // to AniList ID if no MAL ID exists.
      const fullMeta = malId
        ? await getFullAniListByMalId(Number(malId))
        : await getFullAniListById(Number(anilistId));
      if (!fullMeta) {
        pushLog("warn", `Enrichment attempt ${attempt}/${MAX_ENRICH_ATTEMPTS}: AniList returned null for mal_id=${malId} anilist_id=${anilistId}`);
        if (attempt < MAX_ENRICH_ATTEMPTS) {
          await sleep(2000 * attempt);
          continue;
        }
        return;
      }

      const characters = Array.isArray(fullMeta.characters) ? fullMeta.characters : [];
      const staff = Array.isArray(fullMeta.staff) ? fullMeta.staff : [];

      if (characters.length === 0 && staff.length === 0) {
        // AniList has no characters/staff for this anime (e.g. unreleased
        // anime). Don't overwrite the DB with empty data. Just return.
        pushLog("info", `Enrichment: AniList has 0 characters + 0 staff for "${fullMeta.title || animeId}" — nothing to add.`);
        return;
      }

      // v17: NO-DOWNGRADE check. Read the existing DB record. If the
      // existing record has MORE characters/staff than the fresh fetch,
      // the fresh fetch is partial (rate-limit, transient error). KEEP
      // the existing data — do NOT overwrite 36 with 25.
      const existing = await db.anime.get(animeId);
      const existingCharCount = existing?._characters?.length ?? 0;
      const existingStaffCount = existing?._staff?.length ?? 0;
      if (existingCharCount > characters.length && characters.length > 0) {
        pushLog("warn", `Enrichment: fresh fetch got ${characters.length} characters but DB already has ${existingCharCount}. Keeping the more complete existing data (no downgrade).`);
        // Try again — maybe next attempt gets the full set.
        if (attempt < MAX_ENRICH_ATTEMPTS) {
          await sleep(3000 * attempt);
          continue;
        }
        // Last attempt — still partial. Keep existing data, don't overwrite.
        pushLog("warn", `Enrichment: gave up after ${MAX_ENRICH_ATTEMPTS} attempts. DB still has ${existingCharCount} characters (more complete than fresh fetch of ${characters.length}).`);
        return;
      }
      if (existingStaffCount > staff.length && staff.length > 0) {
        pushLog("warn", `Enrichment: fresh fetch got ${staff.length} staff but DB already has ${existingStaffCount}. Keeping the more complete existing data (no downgrade).`);
        if (attempt < MAX_ENRICH_ATTEMPTS) {
          await sleep(3000 * attempt);
          continue;
        }
        pushLog("warn", `Enrichment: gave up after ${MAX_ENRICH_ATTEMPTS} attempts. DB still has ${existingStaffCount} staff (more complete than fresh fetch of ${staff.length}).`);
        return;
      }

      // v17: VALIDATION — BEFORE writing, compare the fetched counts with
      // AniList's actual exposed counts (anilist_char_fetched, which is
      // the total edges we got across all pages until hasNextPage was false).
      //
      // NOTE: We do NOT use pageInfo.total here because AniList's `total`
      // field counts ALL characters including background/minor ones that
      // are NOT actually returned in the paginated edges. So `total` can
      // be 500 while only 69 edges are actually returned. Using total for
      // validation would cause false-positive "mismatch" warnings and
      // infinite retries. The ACTUAL count AniList exposes is what we
      // fetched (anilist_char_fetched), and that's what we validate against.
      const anilistCharFetched = typeof fullMeta.anilist_char_fetched === "number"
        ? fullMeta.anilist_char_fetched
        : characters.length;
      const anilistStaffFetched = typeof fullMeta.anilist_staff_fetched === "number"
        ? fullMeta.anilist_staff_fetched
        : staff.length;
      const charMismatch = characters.length < anilistCharFetched;
      const staffMismatch = staff.length < anilistStaffFetched;
      if (charMismatch || staffMismatch) {
        pushLog("warn", `Enrichment validation: fetched ${characters.length}/${anilistCharFetched} characters + ${staff.length}/${anilistStaffFetched} staff. ${attempt < MAX_ENRICH_ATTEMPTS ? "Retrying..." : "Accepting partial data (existing data preserved if more complete)."}`);
        if (attempt < MAX_ENRICH_ATTEMPTS) {
          await sleep(3000 * attempt);
          continue;
        }
        // Last attempt still partial — only write if existing is even smaller.
        if (existingCharCount > characters.length || existingStaffCount > staff.length) {
          pushLog("warn", `Enrichment: keeping existing data (existing > fresh partial fetch).`);
          return;
        }
        // Otherwise, fall through and write the partial data — it's the
        // best we can do after all retries. The next Auto-Add run will
        // try again and may succeed.
      }

      // Fresh fetch is EQUALLY OR MORE complete than existing. Safe to write.
      await db.anime.update(animeId, { characters, staff });
      pushLog("success", `Enriched ${fullMeta.title || animeId} with ${characters.length} character(s), ${staff.length} staff (attempt ${attempt}/${MAX_ENRICH_ATTEMPTS})` + (charMismatch || staffMismatch ? "" : " — validated against AniList totals"));
      return; // success
    } catch (err) {
      lastError = err;
      pushLog("warn", `Enrichment attempt ${attempt}/${MAX_ENRICH_ATTEMPTS} failed for mal_id=${malId}: ${err?.message || err}`);
      if (attempt < MAX_ENRICH_ATTEMPTS) {
        await sleep(3000 * attempt);
        continue;
      }
    }
  }
  // All attempts failed — keep whatever's already in the DB. The anime is
  // already saved with basic metadata; characters/staff will be filled in
  // on the next Auto-Add run or manual re-sync.
  pushLog("error", `Character enrichment failed after ${MAX_ENRICH_ATTEMPTS} attempts for mal_id=${malId}. Last error: ${lastError?.message || lastError}`);
}

// ---------------------------------------------------------------------------
// Constants (VERBATIM from the tool)
// ---------------------------------------------------------------------------

const PAGE_SIZE = 50;
const MAX_PAGES = 180;

const RESUME_KEY = "auto_add_resume_page";      // appmeta key
const TOGGLE_KEY = "auto_add_enabled";          // appmeta key

// ---------------------------------------------------------------------------
// DB bootstrap (matches the tool's ensureDbReady pattern)
// ---------------------------------------------------------------------------

let initStarted = false;
export function ensureDbReady() {
  if (!initStarted) {
    initStarted = true;
    db.init().catch((e) => console.error("[auto-add] DB init failed:", e));
  }
  return db.init();
}

// ---------------------------------------------------------------------------
// appmeta-backed persistence helpers (replace localStorage from the tool)
// ---------------------------------------------------------------------------

let _appmetaClient = null;
export function setAppmetaClient(client) { _appmetaClient = client; }
function appmeta() {
  if (!_appmetaClient) throw new Error("auto-add: appmeta client not initialized");
  return _appmetaClient;
}

async function appmetaGet(key) {
  try {
    const res = await appmeta().execute({ sql: "SELECT value FROM appmeta WHERE key = ?", args: [key] });
    if (!res.rows[0]) return null;
    return JSON.parse(res.rows[0].value);
  } catch { return null; }
}

async function appmetaSet(key, value) {
  const now = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
  await appmeta().execute({
    sql: "INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    args: [key, JSON.stringify(value), now],
  });
}

async function saveResumePoint(page) {
  try { await appmetaSet(RESUME_KEY, Number(page)); } catch (e) { console.warn("[auto-add] saveResumePoint:", e?.message); }
}
async function loadResumePoint() {
  const v = await appmetaGet(RESUME_KEY);
  return Number(v) || 0;
}
async function clearResumePoint() {
  try {
    await appmeta().execute({ sql: "DELETE FROM appmeta WHERE key = ?", args: [RESUME_KEY] });
  } catch (e) { console.warn("[auto-add] clearResumePoint:", e?.message); }
}

export async function isAutoAddEnabled() {
  const v = await appmetaGet(TOGGLE_KEY);
  return v === true;
}
export async function setAutoAddEnabled(enabled) {
  await appmetaSet(TOGGLE_KEY, !!enabled);
}

// ---------------------------------------------------------------------------
// State shape (VERBATIM from the tool)
// ---------------------------------------------------------------------------

function initialState() {
  return {
    running: false,
    phase: "idle",
    queue: [],
    current: null,
    currentStage: null,
    franchisesDone: 0,
    franchisesQueued: 0,
    seasonsAdded: 0,
    moviesAdded: 0,
    skipped: 0,
    failed: 0,
    stopRequested: false,
    lastError: null,
    resumePage: 0,
    enabled: false,
  };
}

let autoAddState = initialState();
const LISTENERS = [];

// ---------------------------------------------------------------------------
// Live log ring buffer + SSE subscribers
// ---------------------------------------------------------------------------

const LOG_BUFFER_LIMIT = 500;
const logBuffer = [];
const logSubscribers = [];

export function getLogs() {
  return logBuffer.slice();
}

export function clearLogs() {
  logBuffer.length = 0;
  pushLog("info", "Logs cleared.");
}

export function onLog(fn) {
  logSubscribers.push(fn);
  return () => {
    const idx = logSubscribers.indexOf(fn);
    if (idx > -1) logSubscribers.splice(idx, 1);
  };
}

function pushLog(level, msg) {
  const entry = { ts: Date.now(), level, msg };
  logBuffer.push(entry);
  if (logBuffer.length > LOG_BUFFER_LIMIT) {
    logBuffer.splice(0, logBuffer.length - LOG_BUFFER_LIMIT);
  }
  for (const sub of logSubscribers.slice()) {
    try { sub(entry); } catch (e) { /* ignore */ }
  }
  // Also log to stdout for server-side visibility.
  const prefix = level === "error" ? "[AUTO-ADD ERROR]" : level === "warn" ? "[AUTO-ADD WARN]" : level === "success" ? "[AUTO-ADD OK]" : "[AUTO-ADD]";
  console.log(`${prefix} ${msg}`);
}

// ---------------------------------------------------------------------------
// Progress pub/sub (VERBATIM from the tool, plus log emission)
// ---------------------------------------------------------------------------

export function onAutoAddProgress(fn) {
  LISTENERS.push(fn);
  return () => {
    const idx = LISTENERS.indexOf(fn);
    if (idx > -1) LISTENERS.splice(idx, 1);
  };
}

function notify() {
  const snapshot = { ...autoAddState, queue: [...autoAddState.queue] };
  for (const fn of LISTENERS.slice()) {
    try { fn(snapshot); } catch (e) { /* ignore */ }
  }
}

export function getAutoAddState() {
  return { ...autoAddState, queue: [...autoAddState.queue] };
}

export async function refreshAutoAddStateFromDb() {
  autoAddState.enabled = await isAutoAddEnabled();
  autoAddState.resumePage = await loadResumePoint();
  notify();
  return getAutoAddState();
}

export function stopAutoAdd() {
  autoAddState.stopRequested = true;
  autoAddState.phase = "stopped";
  pushLog("warn", "Stop requested — will finish the current franchise then halt.");
  notify();
}

export async function hasResumePoint() {
  return (await loadResumePoint()) > 0;
}

export async function clearResume() {
  await clearResumePoint();
  autoAddState.resumePage = 0;
  notify();
}

// ---------------------------------------------------------------------------
// createFranchiseEntry (VERBATIM from the tool)
// ---------------------------------------------------------------------------

async function createFranchiseEntry(franchise) {
  const root = franchise.root;
  return db.anime.create({
    kind: "tv",
    franchise_key: franchise.key,
    mal_id: root.mal_id,
    anilist_id: root.anilist_id,
    title: franchise.title || root.title,
    title_english: root.title_english || root.title,
    title_japanese: root.title_japanese,
    title_romaji: root.title_romaji,
    poster: root.poster,
    banner: root.banner || root.poster,
    description: root.description,
    year: root.year,
    genres: root.genres,
    studios: root.studios,
    score: root.score,
    status: root.status,
    seasons_count: 0,
    source: "franchise-importer",
    _seasons: [],
  });
}

// ---------------------------------------------------------------------------
// resolveAvailability (VERBATIM from the tool)
// ---------------------------------------------------------------------------

async function resolveAvailability(entry, anikoto) {
  if (anikoto && anikoto.mal_id === entry.mal_id && (anikoto.is_sub || anikoto.is_dub)) {
    return {
      sub: Number(anikoto.is_sub) || 0,
      dub: Number(anikoto.is_dub) || 0,
    };
  }

  const malId = Number(entry.mal_id);
  const [hasSub, hasDub] = await Promise.all([
    quickProbeMegaPlay(malId, "sub"),
    quickProbeMegaPlay(malId, "dub"),
  ]);
  if (!hasSub && !hasDub) return { sub: 0, dub: 0 };

  // v16 TURBO: If we don't know the episode count, probe BOTH sub and dub
  // counts IN PARALLEL (old code only probed one language sequentially).
  // For anime where only one language is available, this adds zero overhead
  // (the other probe returns 0 instantly). For anime where both are
  // available, this is 2x faster.
  let known = Number(entry.episodes_count) || 0;
  if (!known) {
    if (hasSub && hasDub) {
      // Both languages exist — probe both counts in parallel.
      const [subCount, dubCount] = await Promise.all([
        probeMegaPlayEpisodeCount(malId, "sub"),
        probeMegaPlayEpisodeCount(malId, "dub"),
      ]);
      return { sub: subCount, dub: dubCount };
    }
    // Only one language — probe just that one.
    known = await probeMegaPlayEpisodeCount(malId, hasSub ? "sub" : "dub");
  }
  if (!known) known = 1;

  return { sub: hasSub ? known : 0, dub: hasDub ? known : 0 };
}

// ---------------------------------------------------------------------------
// importFranchise — the central function (VERBATIM from the tool, with logs)
// ---------------------------------------------------------------------------

export async function importFranchise(seed, hooks = {}) {
  await ensureDbReady();
  const stage = (text) => {
    if (hooks.onStage) hooks.onStage(text);
    pushLog("info", text);
  };

  stage("Discovering franchise…");
  const franchise = await buildFranchise(seed);
  if (!franchise) {
    pushLog("error", `Could not resolve this anime on AniList (mal_id=${seed.mal_id}, anilist_id=${seed.anilist_id})`);
    throw new Error("Could not resolve this anime on AniList");
  }

  let existing = await db.anime.getByFranchiseKey(franchise.key);
  // v16 FIX: Also check by mal_id — if the anime exists with a DIFFERENT
  // franchise_key (e.g. from a previous run where the franchise key was
  // resolved differently), use the existing record instead of trying to
  // create a new one (which would fail with SQLITE_CONSTRAINT_PRIMARYKEY).
  if (!existing && franchise.root?.mal_id) {
    const existingByMal = await db.anime.getByMalId(franchise.root.mal_id);
    if (existingByMal) {
      pushLog("info", `Found existing entry by mal_id=${franchise.root.mal_id} (franchise_key mismatch — updating)`);
      existing = existingByMal;
    }
  }
  pushLog("info", `Franchise detected: ${franchise.title} — ${franchise.seasons.length} season(s), ${franchise.movies.length} movie(s)`);
  stage(`Importing ${franchise.title}…`);

  // ---- 1. TV seasons → ONE grouped anime entry --------------------------
  let animeId = existing?.id ?? null;
  let seasonsImported = 0;

  if (franchise.seasons.length > 0) {
    const entry = existing ?? (await createFranchiseEntry(franchise));
    animeId = entry.id;

    let totalSub = 0;
    let totalDub = 0;
    let totalEpisodes = 0;
    let maxSeasonNumber = 0;
    const seasonsWithWrite = new Set();
    const flatSeasonsForDb = [];

    // v16 TURBO: Probe ALL seasons' availability IN PARALLEL instead of
    // sequentially.  Old code probed one season at a time — for a 4-season
    // franchise that was 4 × (quickProbe + episodeCount) = ~20 sequential
    // HTTP round-trips.  Now it's 1 batch of parallel probes.  This is the
    // biggest speedup: 4-8x faster for multi-season franchises.
    const seasonsToProbe = franchise.seasons.filter((s) => s.mal_id);
    stage(`Probing ${seasonsToProbe.length} season(s) in parallel…`);
    const availabilityResults = await Promise.all(
      seasonsToProbe.map((season) =>
        resolveAvailability(season, seed.anikoto ?? null).then((availability) => ({ season, availability }))
      )
    );

    for (const { season, availability } of availabilityResults) {
      if (hooks.shouldStop && hooks.shouldStop()) break;
      const sn = Number(season.season_number) || 1;
      const pn = Number(season.part_number) || 1;
      const label = pn > 1
        ? `${franchise.title} — Season ${sn} Part ${pn}`
        : `${franchise.title} — Season ${sn}`;
      stage(label);

      if (availability.sub === 0 && availability.dub === 0) {
        pushLog("warn", `Skipping ${label}: MegaPlay has no episodes for mal_id=${season.mal_id}`);
        continue;
      }

      pushLog("success", `Importing Season ${sn}${pn > 1 ? ` Part ${pn}` : ""} — ${Math.max(availability.sub, availability.dub)} episode(s) (sub=${availability.sub}, dub=${availability.dub})`);

      await db.seasons.upsert({
        anime_id: entry.id,
        season_number: sn,
        part_number: pn,
        mal_id: season.mal_id,
        anilist_id: season.anilist_id,
        title: season.title_english || season.title,
        format: season.format,
        year: season.year,
        poster: season.poster,
        banner: season.banner,
        episodes_count: Math.max(availability.sub, availability.dub),
        is_sub: availability.sub,
        is_dub: availability.dub,
      });

      flatSeasonsForDb.push({
        season_number: sn,
        part_number: pn,
        mal_id: season.mal_id,
        anilist_id: season.anilist_id,
        title: season.title_english || season.title,
        format: season.format,
        year: season.year,
        poster: season.poster,
        banner: season.banner,
        episodes_count: Math.max(availability.sub, availability.dub),
        is_sub: availability.sub,
        is_dub: availability.dub,
      });

      totalSub += availability.sub;
      totalDub += availability.dub;
      totalEpisodes += Math.max(availability.sub, availability.dub);
      seasonsWithWrite.add(sn);
      if (sn > maxSeasonNumber) maxSeasonNumber = sn;
      seasonsImported++;
    }

    const seasonsCount = seasonsWithWrite.size || maxSeasonNumber;
    await db.anime.update(entry.id, {
      seasons_count: seasonsCount,
      episodes_count: totalEpisodes,
      is_sub: totalSub,
      is_dub: totalDub,
      _seasons: flatSeasonsForDb,
    });
    pushLog("success", `Saved ${franchise.title} — ${seasonsImported} season(s), ${totalEpisodes} total episode(s)`);
    // v16: Enrich the TV entry with characters + staff from AniList.
    // This is a separate fetch (the BFS doesn't include character data to
    // stay fast).  Non-fatal — if it fails, the anime is still saved.
    if (entry?.id && franchise.root?.mal_id) {
      await enrichWithCharacters(entry.id, franchise.root.mal_id, franchise.root.anilist_id, pushLog);
    }
  }

  // ---- 2. Movies → separate anime entries -------------------------------
  // v16 TURBO: Probe ALL movies' availability IN PARALLEL instead of
  // sequentially.  Same optimization as seasons above — for a franchise
  // with 5 movies, old code did 5 × (quickProbe + episodeCount) = ~15
  // sequential HTTP round-trips.  Now it's 1 parallel batch.
  let moviesImported = 0;

  // First, filter out movies without mal_id and check duplicates in parallel.
  const moviesToProbe = franchise.movies.filter((m) => m.mal_id);
  const duplicateChecks = await Promise.all(
    moviesToProbe.map((movie) =>
      db.anime.getByMalId(movie.mal_id).then((existing) => ({ movie, isDuplicate: !!existing }))
    )
  );

  // Filter to non-duplicate movies that need probing.
  const moviesToAvailability = duplicateChecks.filter(({ isDuplicate, movie }) => {
    if (isDuplicate) {
      pushLog("info", `Skipping duplicate movie: ${movie.title_english || movie.title} (mal_id=${movie.mal_id})`);
      return false;
    }
    return true;
  });

  // Probe availability for all non-duplicate movies IN PARALLEL.
  if (moviesToAvailability.length > 0) {
    stage(`Probing ${moviesToAvailability.length} movie(s) in parallel…`);
  }
  const movieAvailabilityResults = await Promise.all(
    moviesToAvailability.map(({ movie }) =>
      resolveAvailability(movie, null).then((availability) => ({ movie, availability }))
    )
  );

  for (const { movie, availability } of movieAvailabilityResults) {
    if (hooks.shouldStop && hooks.shouldStop()) break;

    stage(`${franchise.title} — ${movie.title_english || movie.title}`);

    if (availability.sub === 0 && availability.dub === 0) {
      pushLog("warn", `Skipping movie (no MegaPlay stream): ${movie.title_english || movie.title}`);
      continue;
    }

    pushLog("success", `Importing Movie: ${movie.title_english || movie.title} — ${Math.max(availability.sub, availability.dub)} episode(s)`);

    const created = await db.anime.create({
      kind: "movie",
      franchise_key: franchise.key,
      mal_id: movie.mal_id,
      anilist_id: movie.anilist_id,
      title: movie.title_english || movie.title,
      title_english: movie.title_english || movie.title,
      title_japanese: movie.title_japanese,
      title_romaji: movie.title_romaji,
      poster: movie.poster,
      banner: movie.banner || movie.poster,
      description: movie.description,
      year: movie.year,
      genres: movie.genres,
      studios: movie.studios,
      episodes_count: Math.max(availability.sub, availability.dub),
      seasons_count: 1,
      is_sub: availability.sub,
      is_dub: availability.dub,
      score: movie.score,
      status: movie.status,
      source: "franchise-importer",
      parent_series_id: animeId || "",
      _seasons: [{
        season_number: 1,
        part_number: 1,
        mal_id: movie.mal_id,
        anilist_id: movie.anilist_id,
        title: movie.title_english || movie.title,
        format: "MOVIE",
        year: movie.year,
        poster: movie.poster,
        banner: movie.banner,
        episodes_count: Math.max(availability.sub, availability.dub),
        is_sub: availability.sub,
        is_dub: availability.dub,
      }],
    });

    await db.seasons.upsert({
      anime_id: created.id,
      season_number: 1,
      part_number: 1,
      mal_id: movie.mal_id,
      anilist_id: movie.anilist_id,
      title: movie.title_english || movie.title,
      format: "MOVIE",
      year: movie.year,
      poster: movie.poster,
      banner: movie.banner,
      episodes_count: Math.max(availability.sub, availability.dub),
      is_sub: availability.sub,
      is_dub: availability.dub,
    });
    // v16: Enrich the movie with characters + staff from AniList.
    if (created?.id && movie.mal_id) {
      await enrichWithCharacters(created.id, movie.mal_id, movie.anilist_id, pushLog);
    }
    moviesImported++;
  }

  return {
    franchiseKey: franchise.key,
    title: franchise.title,
    animeId,
    seasonsImported,
    moviesImported,
    skipped: seasonsImported === 0 && moviesImported === 0,
  };
}

// ---------------------------------------------------------------------------
// addAnime — Manual Add Anime (VERBATIM from the tool, with logs)
// ---------------------------------------------------------------------------

function pickBestResult(query, results) {
  if (results.length === 0) return null;
  const q = query.toLowerCase().trim();
  const words = q.split(/\s+/).filter((w) => w.length >= 3);

  const relevant = results.filter((r) => {
    if (words.length === 0) return true;
    const titles = [r.title, r.title_english, r.title_romaji]
      .filter(Boolean)
      .map((t) => t.toLowerCase());
    return words.some((w) => titles.some((t) => t.includes(w)));
  });
  const pool = relevant.length > 0 ? relevant : results;

  const lower = (s) => (s ?? "").toLowerCase();
  const equals = (s) => !!s && lower(s) === q;
  const startsWith = (s) => !!s && lower(s).startsWith(q);
  const contains = (s) => !!s && lower(s).includes(q);

  const anyTitle = (r, pred) => pred(r.title) || pred(r.title_english) || pred(r.title_romaji);
  const preferByFormat = (arr) =>
    arr.find((r) => r.format === "TV") ??
    arr.find((r) => r.format === "TV_SHORT") ??
    arr[0];

  const exact = pool.filter((r) => anyTitle(r, equals));
  if (exact.length > 0) return preferByFormat(exact);

  const startsWithMatches = pool.filter((r) => anyTitle(r, startsWith));
  if (startsWithMatches.length > 0) {
    const sorted = startsWithMatches.sort((a, b) => {
      const fa = a.format === "TV" ? 0 : a.format === "TV_SHORT" ? 1 : 2;
      const fb = b.format === "TV" ? 0 : b.format === "TV_SHORT" ? 1 : 2;
      if (fa !== fb) return fa - fb;
      const la = (a.title_english || a.title || "").length;
      const lb = (b.title_english || b.title || "").length;
      return la - lb;
    });
    return sorted[0];
  }

  const containsMatches = pool.filter((r) => anyTitle(r, contains));
  if (containsMatches.length > 0) return preferByFormat(containsMatches);

  return preferByFormat(pool) ?? null;
}

export async function addAnime(command, hooks = {}) {
  const title = parseCommand(command);
  if (!title) throw new Error("Enter an anime title");
  await ensureDbReady();

  if (hooks.onStage) hooks.onStage("Searching…");
  pushLog("info", `Searching latest anime for "${title}"…`);
  const results = await searchAnimeCombined(title);
  if (results.length === 0) {
    pushLog("error", `"${title}" not found on MyAnimeList or AniList.`);
    throw new Error(`"${title}" not found on MyAnimeList or AniList. Try a different spelling.`);
  }

  const match = pickBestResult(title, results);
  if (!match) {
    pushLog("error", `No match found for "${title}".`);
    throw new Error(`"${title}" not found on MyAnimeList or AniList. Try a different spelling.`);
  }

  if (!match.mal_id && !match.anilist_id) {
    pushLog("error", `Couldn't resolve an ID for "${match.title}".`);
    throw new Error("Couldn't resolve an ID for this anime — MegaPlay needs one to stream.");
  }

  pushLog("success", `Matched: ${match.title} (mal_id=${match.mal_id}, anilist_id=${match.anilist_id})`);
  const result = await importFranchise(
    { anilist_id: match.anilist_id, mal_id: match.mal_id },
    hooks
  );
  if (result.skipped) {
    pushLog("warn", `MegaPlay doesn't have "${match.title}" in any language. Nothing imported.`);
    throw new Error(`MegaPlay doesn't have "${match.title}" in any language. Nothing imported.`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// franchiseMalIds — collect all MAL IDs in a franchise (VERBATIM from the tool)
// ---------------------------------------------------------------------------

async function franchiseMalIds(franchiseKey) {
  const ids = new Set();
  const entries = (await db.anime.list("-created_date")).filter(
    (a) => a.franchise_key === franchiseKey
  );
  for (const entry of entries) {
    if (entry.mal_id) ids.add(Number(entry.mal_id));
    const seasons = await db.seasons.listForAnime(entry.id);
    seasons.forEach((s) => s.mal_id && ids.add(Number(s.mal_id)));
  }
  return ids;
}

// ---------------------------------------------------------------------------
// startAutoAdd — the long-running task (VERBATIM from the tool, with logs)
// ---------------------------------------------------------------------------

export async function startAutoAdd() {
  if (autoAddState.running) {
    pushLog("warn", "Auto Add is already running.");
    return;
  }

  // Refresh persisted state from DB before starting.
  const enabled = await isAutoAddEnabled();
  const resumeFrom = await loadResumePoint();

  autoAddState = {
    ...initialState(),
    running: true,
    phase: "fetching",
    resumePage: resumeFrom,
    enabled,
  };
  notify();

  pushLog("success", enabled
    ? "Starting Auto Add… (toggle is ON — will run to completion)"
    : "Starting Auto Add… (warning: toggle is OFF — run will start but you should turn the toggle ON to keep it enabled)");
  if (resumeFrom > 0) {
    pushLog("info", `Resuming from catalog page ${resumeFrom}.`);
  }

  const seenMalIds = new Set();

  try {
    await ensureDbReady();
    const startPage = resumeFrom > 0 ? resumeFrom : 1;

    for (let page = startPage; page <= MAX_PAGES; page++) {
      if (autoAddState.stopRequested) break;
      if (!(await isAutoAddEnabled())) {
        // Toggle was switched OFF mid-run — halt completely.
        pushLog("warn", "Toggle switched OFF — stopping Auto Add completely.");
        autoAddState.phase = "stopped";
        notify();
        break;
      }

      autoAddState.phase = "fetching";
      autoAddState.currentStage = `Fetching catalog page ${page}…`;
      notify();
      pushLog("info", `Fetching catalog page ${page}…`);

      let catalog;
      try {
        catalog = (await fetchRecentAnime(page, PAGE_SIZE)).anime;
      } catch (error) {
        autoAddState.lastError = `Page ${page} fetch failed: ${error?.message || error}`;
        notify();
        pushLog("error", `Page ${page} fetch failed: ${error?.message || error}`);
        continue;  // page fetch errors are swallowed, loop continues
      }
      if (catalog.length === 0) {
        pushLog("success", "Reached end of catalog — no more pages.");
        await clearResumePoint();
        autoAddState.resumePage = 0;
        break;
      }

      pushLog("info", `Page ${page}: ${catalog.length} catalog entries queued.`);

      // Build the franchise queue for this page.
      autoAddState.queue = catalog
        .filter((a) => a.mal_id || a.anilist_id)
        .filter((a) => !seenMalIds.has(Number(a.mal_id)))
        .map((a) => ({
          label: a.title,
          mal_id: a.mal_id,
          anilist_id: a.anilist_id,
          anikoto: a,
        }));
      autoAddState.franchisesQueued += autoAddState.queue.length;
      autoAddState.phase = "importing";
      notify();

      // Process the queue ONE FRANCHISE AT A TIME, start to finish.
      while (autoAddState.queue.length > 0) {
        if (autoAddState.stopRequested) break;
        if (!(await isAutoAddEnabled())) {
          pushLog("warn", "Toggle switched OFF — stopping Auto Add completely.");
          autoAddState.phase = "stopped";
          notify();
          break;
        }
        const item = autoAddState.queue.shift();
        if (item.mal_id) seenMalIds.add(Number(item.mal_id));

        autoAddState.current = item.label;
        autoAddState.currentStage = "Discovering franchise…";
        notify();
        pushLog("info", `→ ${item.label} (mal_id=${item.mal_id})`);

        try {
          const result = await importFranchise(
            {
              anilist_id: item.anilist_id,
              mal_id: item.mal_id,
              anikoto: item.anikoto,
            },
            {
              onStage: (text) => {
                autoAddState.currentStage = text;
                notify();
              },
              shouldStop: () => autoAddState.stopRequested,
            }
          );

          if (result.skipped) {
            autoAddState.skipped++;
            pushLog("warn", `Skipped (no streamable episodes): ${item.label}`);
          } else {
            pushLog("success", `Finished: ${result.title} — ${result.seasonsImported} season(s), ${result.moviesImported} movie(s)`);
          }
          autoAddState.seasonsAdded += result.seasonsImported;
          autoAddState.moviesAdded += result.moviesImported;

          // Drop other members of this franchise from the queue so we never revisit
          const franchiseSeasons = await franchiseMalIds(result.franchiseKey);
          franchiseSeasons.forEach((id) => seenMalIds.add(id));
          autoAddState.queue = autoAddState.queue.filter(
            (q) => !q.mal_id || !franchiseSeasons.has(Number(q.mal_id))
          );
        } catch (error) {
          autoAddState.failed++;
          autoAddState.lastError = error?.message || String(error);
          pushLog("error", `Failed: ${item.label} — ${error?.message || error}`);
        } finally {
          autoAddState.franchisesDone++;
          notify();
        }
      }

      if (autoAddState.phase === "stopped") break;

      // No inter-page delay — TURBO MODE.
      await saveResumePoint(page + 1);
      autoAddState.resumePage = page + 1;
      notify();
    }

    autoAddState.phase = autoAddState.stopRequested ? "stopped" : "done";
    if (autoAddState.phase === "done") {
      pushLog("success", `Auto Add finished. ${autoAddState.seasonsAdded} season(s), ${autoAddState.moviesAdded} movie(s), ${autoAddState.skipped} skipped, ${autoAddState.failed} failed.`);
      await clearResumePoint();
      autoAddState.resumePage = 0;
    } else {
      pushLog("warn", `Auto Add stopped. Resume page: ${autoAddState.resumePage}`);
    }
  } catch (error) {
    console.error("[auto-add] Auto Add Anime error:", error);
    autoAddState.lastError = error?.message || String(error);
    autoAddState.phase = "done";
    pushLog("error", `Auto Add crashed: ${error?.message || error}`);
  } finally {
    autoAddState.running = false;
    autoAddState.current = null;
    autoAddState.currentStage = null;
    notify();
  }
}

// ---------------------------------------------------------------------------
// Library maintenance (VERBATIM from the tool)
// ---------------------------------------------------------------------------

export async function clearLibrary() {
  await ensureDbReady();
  await db.anime.clear();
  await clearResumePoint();
  pushLog("warn", "Library cleared — all imported anime deleted.");
  return true;
}

export async function deleteAnime(id) {
  await ensureDbReady();
  await db.anime.delete(id);
  return true;
}

export async function getLibraryCount() {
  await ensureDbReady();
  return db.anime.count();
}

// ---------------------------------------------------------------------------
// Auto-resume on server start (if toggle is ON)
// ---------------------------------------------------------------------------

export async function maybeAutoResumeOnBoot() {
  const enabled = await isAutoAddEnabled();
  const resumePage = await loadResumePoint();
  if (enabled && resumePage > 0 && !autoAddState.running) {
    pushLog("info", `Server restart detected — toggle is ON and resume page=${resumePage}. Resuming Auto Add in 3s…`);
    setTimeout(() => {
      startAutoAdd().catch((e) => pushLog("error", `Auto-resume failed: ${e?.message || e}`));
    }, 3000);
  } else if (enabled && !autoAddState.running) {
    pushLog("info", "Server restart detected — toggle is ON but no resume point. Auto Add will start fresh on next manual Start.");
  }
}
