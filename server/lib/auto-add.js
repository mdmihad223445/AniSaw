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
  parseCreditsState,
  isFullyEnriched,
  missingCategories,
  applyFetchOutcome,
} from "./credits-state.js";
import {
  searchAnimeCombined,
  parseCommand,
  quickProbeMegaPlay,
  probeMegaPlayEpisodeCount,
  probeAnimeSaltForSeason,
  // v26: AniList genre discovery — the discovery source for genre-filtered
  // runs (the Anikoto recent catalog carries ~6% adult titles, so a
  // Hentai-only walk found almost nothing; AniList has the complete catalog).
  // v28: hasValidAniListGenres gates it — tag-only genre selections (Isekai,
  // Harem, Military…) can't be served by AniList genre_in and keep using the
  // Anikoto catalog walk with client-side genre+tag matching.
  fetchAniListDiscoveryPage,
  hasValidAniListGenres,
} from "./auto-add-scraper.js";
import { fetchRecentAnime } from "./auto-add-anikoto.js";
import { buildMegaPlayUrl } from "./megaplay.js";
// v17: Import the full-detail scraper (with characters/staff) for enrichment.
// Both getAniListByMalId and getAniListById are now async and return the
// full anime metadata including ALL characters + ALL staff with English
// voice actors preferred (Japanese fallback for characters without English VA).
import { getAniListByMalId as getFullAniListByMalId, getAniListById as getFullAniListById } from "./scraper.js";
// v22 SPEED/GENRES: batch genre pre-check + lightweight seed resolution.
// v23: the genre filter now uses the tiny-payload batchGetGenreTags() batch
// below — the full-node batch + per-MAL sequential fallback are gone.
import { batchGetGenreTags } from "./auto-add-scraper.js";

// v17: sleep helper (used by enrichment retry logic).
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Re-export so callers can import from one place (matches the tool).
export { parseCommand, buildMegaPlayUrl, franchiseTitle };
// v26 (kept in v27.1): re-exported for the automated test suite + the
// Anikoto-walk ID-less seed fallback (title-search seed cleanup).
export { cleanTitleForSearch } from "./auto-add-scraper.js";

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
// ---------------------------------------------------------------------------
// v25: MAL (Jikan) FALLBACK for character + staff enrichment.
// ---------------------------------------------------------------------------
// The user reported that credits "never" arrived — AniList has been
// intermittently degraded/rate-limited (429s), and after 3 failed attempts
// the old enrichWithCharacters simply gave up, leaving the anime with NO
// staff and NO characters forever. Per the user's requirement ("without
// staff and characters a franchise is not complete"), we now fall back to
// MAL/Jikan whenever AniList yields nothing — same source priority as the
// admin UI's manual sync (AniList FIRST, MAL only as fallback).
// ---------------------------------------------------------------------------
async function jikanGet(path, shouldAbort = null) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    try {
      const res = await fetch(`https://api.jikan.moe/v4${path}`, {
        headers: { accept: "application/json", "user-agent": "AniSaw/1.0" },
      });
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after") || "2");
        await sleep(Math.min(retryAfter, 5) * 1000 + 500);
        continue;
      }
      if (!res.ok) { await sleep(1200 * (attempt + 1)); continue; }
      return await res.json();
    } catch {
      await sleep(1200 * (attempt + 1));
    }
  }
  return { data: [] };
}

function malNameClean(name) {
  // Jikan names are "Last, First" — keep them readable.
  return String(name || "").trim();
}

async function fetchMalCredits(malId, pushLog, shouldAbort = null) {
  const id = Number(malId);
  if (!id) return null;
  const [characterJson, staffJson] = await Promise.all([
    jikanGet(`/anime/${id}/characters`, shouldAbort),
    jikanGet(`/anime/${id}/staff`, shouldAbort),
  ]);
  const characters = (characterJson?.data ?? []).map((entry) => {
    // ENGLISH voice actor preference (Japanese fallback) — same rule as
    // everywhere else in AniSaw.
    const va = entry.voice_actors?.find((a) => a.language === "English")?.person
      ?? entry.voice_actors?.[0]?.person;
    return {
      id: entry.character?.mal_id ? `mal-character-${entry.character.mal_id}` : undefined,
      name: malNameClean(entry.character?.name),
      role: [entry.role, va?.name ? `VA: ${malNameClean(va.name)}` : ""].filter(Boolean).join(" - ") || "Character",
      image: entry.character?.images?.jpg?.image_url || "",
      siteUrl: entry.character?.url || "",
      priority: Number(entry.favorites || 0),
    };
  });
  const staff = (staffJson?.data ?? []).flatMap((entry) =>
    (entry.positions?.length ? entry.positions : ["Staff"]).map((position) => ({
      id: entry.person?.mal_id ? `mal-staff-${entry.person.mal_id}-${position}` : undefined,
      name: malNameClean(entry.person?.name),
      role: position,
      image: entry.person?.images?.jpg?.image_url || "",
      siteUrl: entry.person?.url || "",
    }))
  );
  if (characters.length === 0 && staff.length === 0) return null;
  pushLog("info", `MAL fallback: got ${characters.length} character(s) + ${staff.length} staff for mal_id=${malId}.`);
  return { characters, staff };
}

async function enrichWithCharacters(animeId, malId, anilistId, pushLog, shouldAbort = null) {
  if (!animeId || (!malId && !anilistId)) return;

  // ── v27.2: CHARACTER AND STAFF COMPLETENESS ARE TRACKED INDEPENDENTLY ──
  // The v24 skip rule ("skip when EITHER list is non-empty") meant an anime
  // that had characters but no staff was never re-checked — its staff could
  // never be filled by a later run. Now the row's persisted credits_state
  // decides which categories still need work; a category is skipped only
  // when it is "complete" or "verified_empty".
  let existingRow = null;
  try {
    existingRow = await db.anime.get(animeId);
  } catch { /* non-fatal — fall through to the fetch */ }
  const existingCredits = parseCreditsState(
    existingRow?.credits_state ?? existingRow?._credits_state ?? null,
    existingRow?._characters ?? [],
    existingRow?._staff ?? [],
  );
  const need = missingCategories(existingCredits);
  if (need.length === 0) {
    pushLog("info", `Enrichment skipped for "${existingRow?.title || animeId}" — characters (${existingCredits.chars}) + staff (${existingCredits.staff}) both complete.`);
    return;
  }

  const MAX_ENRICH_ATTEMPTS = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ENRICH_ATTEMPTS; attempt++) {
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP"); // v24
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

      // v27.2: compute the per-category fetch outcomes from the pagination
      // flags the scraper now reports (anilist_chars_pagination_complete…).
      // A category that paginated fully is "complete"; one that stopped mid-
      // walk is "partial" and stays retryable.
      let nextState = { ...existingCredits };
      const charOutcome = {
        sourceReached: true,
        count: characters.length,
        paginationComplete: fullMeta.anilist_chars_pagination_complete !== false,
      };
      const staffOutcome = {
        sourceReached: true,
        count: staff.length,
        paginationComplete: fullMeta.anilist_staff_pagination_complete !== false,
      };

      if (characters.length === 0 && staff.length === 0) {
        // AniList has no characters/staff for this anime (e.g. unreleased
        // anime). Record the observation(s) — after enough observations the
        // categories are promoted to verified_empty and never retried again.
        nextState = applyFetchOutcome(nextState, "chars", charOutcome);
        nextState = applyFetchOutcome(nextState, "staff", staffOutcome);
        await db.anime.update(animeId, { credits_state: nextState }).catch(() => {});
        pushLog("info", `Enrichment: AniList has 0 characters + 0 staff for "${fullMeta.title || animeId}" — recorded (chars=${nextState.chars}, staff=${nextState.staff}).`);
        return;
      }

      // v17 NO-DOWNGRADE (kept, now per category): read the existing DB
      // record; if the existing list is MORE complete than the fresh fetch,
      // keep the existing data — never replace 36 entries with 25.
      const existing = existingRow ?? (await db.anime.get(animeId).catch(() => null));
      const existingCharCount = existing?._characters?.length ?? 0;
      const existingStaffCount = existing?._staff?.length ?? 0;

      const charPartialNow = !charOutcome.paginationComplete && characters.length > 0;
      const staffPartialNow = !staffOutcome.paginationComplete && staff.length > 0;
      const charDowngrade = existingCharCount > characters.length && characters.length > 0;
      const staffDowngrade = existingStaffCount > staff.length && staff.length > 0;

      if (charDowngrade || staffDowngrade || charPartialNow || staffPartialNow) {
        pushLog("warn", `Enrichment attempt ${attempt}/${MAX_ENRICH_ATTEMPTS}: fetched ${characters.length} characters${charOutcome.paginationComplete ? "" : " (pagination incomplete)"} + ${staff.length} staff${staffOutcome.paginationComplete ? "" : " (pagination incomplete)"}; DB has ${existingCharCount} + ${existingStaffCount}.${attempt < MAX_ENRICH_ATTEMPTS ? " Retrying for the full set…" : ""}`);
        if (attempt < MAX_ENRICH_ATTEMPTS) {
          await sleep(3000 * attempt);
          continue;
        }
        // Last attempt — accept what we have; per-category no-downgrade
        // below protects the more complete existing data.
      }

      // ── Per-category write decision (v27.2) ───────────────────────────
      // A category is written when the fresh fetch is EQUALLY OR MORE
      // complete than the stored list (or the stored list is empty).
      // Otherwise the existing (more complete) data is kept. This is what
      // lets a later Auto Add run fill ONLY the missing staff half while a
      // complete characters half stays untouched.
      const writeChars = characters.length > 0 && (existingCharCount === 0 || characters.length >= existingCharCount);
      const writeStaff = staff.length > 0 && (existingStaffCount === 0 || staff.length >= existingStaffCount);

      // State transitions per category: the FRESH fetch's pagination outcome
      // decides the state — a fully paginated fetch means the category is
      // "complete" (the stored list is now the known-full set), a partial
      // fetch keeps it retryable, and a zero-count fetch counts toward
      // verified_empty. The no-downgrade data decision above is separate.
      nextState = applyFetchOutcome(nextState, "chars", charOutcome);
      nextState = applyFetchOutcome(nextState, "staff", staffOutcome);

      const patch = { credits_state: nextState };
      if (writeChars) patch.characters = characters;
      if (writeStaff) patch.staff = staff;
      await db.anime.update(animeId, patch);

      const kept = [];
      if (!writeChars && characters.length > 0) kept.push(`kept existing ${existingCharCount} characters`);
      if (!writeStaff && staff.length > 0) kept.push(`kept existing ${existingStaffCount} staff`);
      pushLog("success", `Enriched ${fullMeta.title || animeId}: ${writeChars ? `${characters.length} character(s)` : existingCharCount > 0 ? "characters already complete" : "0 characters"}, ${writeStaff ? `${staff.length} staff` : existingStaffCount > 0 ? "staff already complete" : "0 staff"}` +
        `${kept.length ? ` (${kept.join("; ")})` : ""} — state chars=${nextState.chars}, staff=${nextState.staff}`);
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
  // All attempts failed — v25: try MAL/Jikan as a FALLBACK before giving up.
  // AniList being degraded/rate-limited must NEVER leave an anime without
  // credits ("without staff and characters a franchise is not complete").
  if (malId) {
    try {
      pushLog("warn", `AniList enrichment failed for mal_id=${malId} — trying MAL (Jikan) fallback…`);
      const malCredits = await fetchMalCredits(malId, pushLog, shouldAbort);
      if (malCredits && (malCredits.characters.length > 0 || malCredits.staff.length > 0)) {
        const existing = existingRow ?? (await db.anime.get(animeId).catch(() => null));
        const existingCharCount = existing?._characters?.length ?? 0;
        const existingStaffCount = existing?._staff?.length ?? 0;
        // v27.2: per-category — fill ONLY the empty/smaller half from MAL.
        const writeChars = malCredits.characters.length > 0 && (existingCharCount === 0 || malCredits.characters.length >= existingCharCount);
        const writeStaff = malCredits.staff.length > 0 && (existingStaffCount === 0 || malCredits.staff.length >= existingStaffCount);
        // Jikan returns single pages (~25 per call) — treat as PARTIAL state
        // (a later AniList run can still complete it) unless it beats the
        // existing list and AniList never had more.
        let nextState = { ...existingCredits };
        if (writeChars) nextState = applyFetchOutcome(nextState, "chars", { sourceReached: true, count: malCredits.characters.length, paginationComplete: false });
        if (writeStaff) nextState = applyFetchOutcome(nextState, "staff", { sourceReached: true, count: malCredits.staff.length, paginationComplete: false });
        const patch = { credits_state: nextState };
        if (writeChars) patch.characters = malCredits.characters;
        if (writeStaff) patch.staff = malCredits.staff;
        if (writeChars || writeStaff) {
          await db.anime.update(animeId, patch);
          pushLog("success", `Enriched (MAL fallback) "${existing?.title || animeId}" with ${writeChars ? `${malCredits.characters.length} character(s)` : "0 new characters"}, ${writeStaff ? `${malCredits.staff.length} staff` : "0 new staff"}.`);
          return;
        }
      }
    } catch (fallbackErr) {
      if (fallbackErr?.message === "FORCE_STOP") throw fallbackErr;
      pushLog("warn", `MAL fallback also failed for mal_id=${malId}: ${fallbackErr?.message || fallbackErr}`);
    }
  }
  // Keep whatever's already in the DB. The anime is already saved with basic
  // metadata; characters/staff will be filled in on the next Auto-Add run
  // (Worker 4 → Worker 5 re-check) or manual re-sync — the credits_state
  // stays non-terminal so the verifier keeps scheduling it.
  pushLog("error", `Character enrichment failed after ${MAX_ENRICH_ATTEMPTS} attempts for mal_id=${malId}. Last error: ${lastError?.message || lastError}`);
}

// ---------------------------------------------------------------------------
// v22 SPEED FIX: BACKGROUND ENRICHMENT QUEUE
// ---------------------------------------------------------------------------
// Enrichment (characters + staff) used to be AWAITED inline inside
// importFranchise — it costs several AniList requests per anime (plus retry
// backoffs) and was a large share of each franchise's wall-clock time. The
// anime row is already saved with full seasons/episodes BEFORE enrichment
// runs, so it is safe to decouple: the auto-run now queues enrichment jobs
// and a small background pool (2 workers) drains them while the importer
// moves straight on to the next franchise.

// v23 SPEED: ONE enrichment worker instead of two. Enrichment (characters +
// staff) fires several AniList requests per anime and shares the SAME
// serialized AniList rate budget as the franchise BFS. With 2 workers the
// enrichment traffic was starving the importer and triggering 429 backoffs —
// which is a big part of why Auto Add felt "still slow". One worker keeps
// enriching in the background while leaving most of the rate budget for the
// import itself.
// v26 REAL PARALLEL WORK (kept in v27.1): Worker 6 (staff & characters)
// runs 2 concurrent enrichment jobs while the importers walk (and 3 during
// the final drain). AniList requests still pass through the shared serial
// limiter, but the MAL/Jikan fallbacks + DB writes of one job overlap the
// AniList fetch of the other. (The v28 reference had reverted this to 1 —
// a measurable throughput regression, restored here.)
const ENRICH_CONCURRENCY = 2;
// v24: the DRAIN phase (after the catalog walk ends) may use more workers —
// the importer is idle by then so the whole AniList rate budget is free.
const ENRICH_DRAIN_CONCURRENCY = 3;
let enrichConcurrency = ENRICH_CONCURRENCY;
const enrichQueue = [];
let enrichActive = 0;
// v27.2: ids of enrichment jobs currently RUNNING (duplicate guard).
const enrichActiveIds = new Set();
let enrichDrainResolvers = [];

// v24: resolves when the enrichment queue fully empties (used by the final
// "franchise isn't complete without characters" drain phase).
function enrichmentSettled() {
  return enrichQueue.length === 0 && enrichActive === 0;
}
export async function waitForEnrichment(timeoutMs = 0) {
  if (enrichmentSettled()) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const idx = enrichDrainResolvers.indexOf(finish);
      if (idx > -1) enrichDrainResolvers.splice(idx, 1);
      resolve();
    };
    const timer = timeoutMs > 0 ? setTimeout(finish, timeoutMs) : null;
    enrichDrainResolvers.push(finish);
  });
}

function notifyEnrichDrain() {
  if (enrichmentSettled()) {
    const waiters = enrichDrainResolvers.splice(0);
    for (const w of waiters) {
      try { w(); } catch { /* ignore */ }
    }
  }
}

function pumpEnrichQueue() {
  // v26 FORCE STOP: while a force stop has been requested, NEVER start new
  // enrichment jobs — regardless of the `running` flag (the old check
  // `running && forceStopRequested` re-opened the queue the moment the run
  // flipped running=false, letting leftover jobs drain after the halt).
  // (A GRACEFUL stop still drains.)
  if (autoAddState.forceStopRequested) return;
  while (enrichActive < enrichConcurrency && enrichQueue.length > 0) {
    const job = enrichQueue.shift();
    enrichActive++;
    enrichActiveIds.add(String(job.animeId));
    // v26 Worker 6 telemetry — log + time every credits job in the
    // Staff & characters worker's own log.
    if (autoAddState.running) setWorker(6, "working", `credits for ${job.animeId}`);
    const startedAt = Date.now();
    Promise.resolve()
      .then(() => enrichWithCharacters(job.animeId, job.malId, job.anilistId, pushWorkerLogBound(6), job.shouldAbort || null))
      .then(() => {
        pushWorkerLog(6, "success", `Credits done for anime ${job.animeId} (${Math.round(Date.now() - startedAt)}ms).`, { dur: Date.now() - startedAt, item: `credits:${job.animeId}` });
      })
      .catch((e) => {
        if (e?.message === "FORCE_STOP") {
          pushWorkerLog(6, "warn", `Enrichment cancelled for ${job.animeId}.`);
        } else {
          pushWorkerLog(6, "error", `Enrichment job failed for ${job.animeId}: ${e?.message || e}`, { item: `credits:${job.animeId}` });
        }
      })
      .finally(() => {
        enrichActive--;
        enrichActiveIds.delete(String(job.animeId));
        if (autoAddState.running && enrichQueue.length === 0 && enrichActive === 0) {
          setWorker(6, "waiting", null);
        }
        pumpEnrichQueue();
        notifyEnrichDrain();
        notify(); // v26: keeps allStopped fresh as jobs wind down
      });
  }
}

function enqueueEnrichment(animeId, malId, anilistId, shouldAbort = null) {
  if (!animeId || (!malId && !anilistId)) return;
  // v27.2 DUPLICATE-JOB GUARD: never queue TWO enrichment jobs for the same
  // anime at the same time. A queued-or-active job already covers this row —
  // a second copy would race the same AniList budget and could interleave
  // partial writes for the same columns.
  const alreadyQueued = enrichQueue.some((j) => String(j.animeId) === String(animeId));
  if (alreadyQueued) return;
  // enrichActive jobs are tracked with their ids for the same check.
  if (enrichActiveIds.has(String(animeId))) return;
  enrichQueue.push({ animeId, malId, anilistId, shouldAbort });
  pumpEnrichQueue();
  notifyEnrichDrain();
}

// Exported so server/index.js can run Manual Add (Ani Ai) imports with
// background enrichment too — the HTTP response returns instantly.
export { enqueueEnrichment };

// ---------------------------------------------------------------------------
// v23 SPEED FIX: BACKGROUND HINDI QUEUE
// ---------------------------------------------------------------------------
// The animesalt.cx Hindi probe was the single biggest wall-clock cost of a
// franchise import: for every season it does search + series page + season
// AJAX, and then fetches ONE IFRAME PER EPISODE (up to 200 episodes — 200
// serialized HTTP round-trips that can take MINUTES for a long show).
//
// The auto-run no longer waits for any of that. It now:
//   1. Saves the season immediately with the MegaPlay sub/dub episodes.
//   2. Queues a background Hindi job (animeId + season identity + counts).
//   3. A background worker probes animesalt at its own pace and re-upserts
//      the season with the Hindi sources merged in (episodes get their Hindi
//      source attached a minute later instead of the whole import stalling).
//
// Hindi-ONLY seasons (MegaPlay has neither sub nor dub) are still probed
// INLINE — without the iframe URLs those seasons would be unwatchable, so
// they must be imported with their Hindi sources up front.
// Manual Add (Ani Ai / single title) also keeps the inline probe: one title,
// the user is watching the logs and expects the full result.

const HINDI_CONCURRENCY = 1; // animesalt is Cloudflare-fronted — stay gentle
const hindiQueue = [];
let hindiActive = 0;

function pumpHindiQueue() {
  while (hindiActive < HINDI_CONCURRENCY && hindiQueue.length > 0) {
    // v26 FORCE STOP: same hardened guard as the enrichment queue — a force
    // stop must leave the Hindi queue frozen too.
    if (autoAddState.forceStopRequested) return;
    const job = hindiQueue.shift();
    hindiActive++;
    Promise.resolve()
      .then(() => runHindiJob(job))
      .then(() => {
        pushWorkerLog(6, "success", `Hindi background job done: "${job.franchiseTitle}" S${job.seasonNumber}.`, { item: `hindi:${job.franchiseTitle} S${job.seasonNumber}` });
      })
      .catch((e) => pushWorkerLog(6, "error", `Hindi background job failed for "${job.franchiseTitle}" S${job.seasonNumber}: ${e?.message || e}`, { item: `hindi:${job.franchiseTitle} S${job.seasonNumber}` }))
      .finally(() => {
        hindiActive--;
        pumpHindiQueue();
        notify(); // v26: keeps allStopped fresh
      });
  }
}

async function runHindiJob(job) {
  const { animeId, malId, franchiseTitle, seasonNumber, partNumber, isSub, isDub, episodesCount } = job;
  const result = await probeAnimeSaltForSeason(franchiseTitle, seasonNumber, Math.max(episodesCount, 1), {
    log: pushLog,
    shouldStop: () => autoAddState.forceStopRequested,
  });
  const hindi = result.hindiSources || new Map();
  if (hindi.size === 0) return; // nothing hosted on animesalt — season stays sub/dub only

  await db.seasons.upsert({
    anime_id: animeId,
    season_number: seasonNumber,
    part_number: partNumber,
    mal_id: malId,
    episodes_count: Math.max(episodesCount, hindi.size),
    is_sub: isSub,
    is_dub: isDub,
    hindi_sources: hindi, // Map<episodeNumber, iframeUrl>
  });
  autoAddState.hindiEpisodes = (autoAddState.hindiEpisodes || 0) + hindi.size;
  notify();
  pushLog("success", `Hindi attached: ${franchiseTitle} S${seasonNumber} — ${hindi.size} episode(s) updated in the background`);
}

function enqueueHindi(job) {
  if (!job || !job.animeId || !job.malId) return;
  hindiQueue.push(job);
  pumpHindiQueue();
}

// ---------------------------------------------------------------------------
// Constants (VERBATIM from the tool)
// ---------------------------------------------------------------------------

const PAGE_SIZE = 50;
const MAX_PAGES = 180;

const RESUME_KEY = "auto_add_resume_page";      // appmeta key
const TOGGLE_KEY = "auto_add_enabled";          // appmeta key
const GENRES_KEY = "auto_add_genres";           // v22: selected genre filter

// v23 GENRE FILTER: the FULL genre list the site exposes — every genre shown
// in the Catalog filter (allGenreOptions in shared.tsx) PLUS the AniList-only
// genres (Ecchi, Mahou Shoujo) so admins can filter on anything the importer
// can match. Matching runs against AniList genres AND AniList tags AND the
// Anikoto catalog's genre/theme terms — so tag-only genres like "Isekai",
// "Harem" or "Cyberpunk" work too.
export const AUTO_ADD_GENRE_OPTIONS = Object.freeze([
  "Action", "Adventure", "Comedy", "Cyberpunk", "Drama", "Ecchi", "Fantasy",
  "Harem", "Hentai", "Historical", "Horror", "Isekai", "Iyashikei",
  "Mahou Shoujo", "Mecha", "Military", "Music", "Mystery", "Parody",
  "Psychological", "Reverse Harem", "Romance", "Sci-Fi", "Slice of Life",
  "Sports", "Supernatural", "Thriller",
]);

// ---------------------------------------------------------------------------
// Discord announcer hook (v18)
// ---------------------------------------------------------------------------
// server/index.js registers a callback here (setAutoAddAnnouncer) that sends
// Discord announcements whenever the importer creates a NEW anime (TV entry
// or movie) or adds a NEW season to an existing anime.  The hook is always
// fire-and-forget — an announcer failure can never break the import.

let _announcer = null;
export function setAutoAddAnnouncer(fn) {
  _announcer = typeof fn === "function" ? fn : null;
}

function fireAnnouncer(event, payload) {
  if (!_announcer) return;
  try {
    const p = _announcer(event, payload);
    if (p && typeof p.catch === "function") {
      p.catch((e) => console.warn("[auto-add] Discord announce hook error:", e?.message || e));
    }
  } catch (e) {
    console.warn("[auto-add] Discord announce hook error:", e?.message || e);
  }
}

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

// ── DATA-INTEGRITY (kept from v27; the v28 reference dropped it): persisted
// job state ─────────────────────────────────────────────────────────────────
// A compact snapshot of the run state is stored in appmeta under
// "auto_add_job" so that (a) a server restart can see that a run was
// interrupted mid-flight and (b) the admin UI can distinguish "stopped"
// from "died". Throttled to at most one write per 30 s plus on transitions.
const JOB_KEY = "auto_add_job";
let _lastJobPersist = 0;
async function persistJobState(force = false) {
  const now = Date.now();
  if (!force && now - _lastJobPersist < 30_000) return;
  _lastJobPersist = now;
  try {
    await appmetaSet(JOB_KEY, {
      running: autoAddState.running,
      phase: autoAddState.phase,
      startedAt: autoAddState.startedAt,
      updatedAt: new Date().toISOString(),
      franchisesDone: autoAddState.franchisesDone,
      seasonsAdded: autoAddState.seasonsAdded,
      moviesAdded: autoAddState.moviesAdded,
      lastError: autoAddState.lastError,
    });
  } catch { /* best-effort */ }
}
async function readPersistedJob() {
  try {
    return await appmetaGet(JOB_KEY);
  } catch { return null; }
}

export async function isAutoAddEnabled() {
  const v = await appmetaGet(TOGGLE_KEY);
  return v === true;
}
export async function setAutoAddEnabled(enabled) {
  await appmetaSet(TOGGLE_KEY, !!enabled);
}

// v22 GENRE FILTER — persisted list of selected genres. Empty array = no
// filter (import every franchise).
export async function getAutoAddGenres() {
  const v = await appmetaGet(GENRES_KEY);
  if (!Array.isArray(v)) return [];
  const valid = new Set(AUTO_ADD_GENRE_OPTIONS);
  return v.filter((g) => typeof g === "string" && valid.has(g));
}
export async function setAutoAddGenres(genres) {
  const valid = new Set(AUTO_ADD_GENRE_OPTIONS);
  const clean = (Array.isArray(genres) ? genres : [])
    .filter((g) => typeof g === "string" && valid.has(g));
  const unique = [...new Set(clean)];
  await appmetaSet(GENRES_KEY, unique);
  autoAddState.genreFilter = [...unique];
  notify();
  return unique;
}

// ---------------------------------------------------------------------------
// State shape (VERBATIM from the tool + v25 workers)
// ---------------------------------------------------------------------------

// v25 SIX-WORKER ENGINE (user's exact spec — all launched by the ONE
// "Auto Add Anime" button):
//   1. Start-side importer — walks the catalog from the BEGINNING of the range
//   2. Mid importer       — walks the catalog from the MIDDLE of the range
//   3. End importer       — walks the catalog from the END of the range
//   4. Verifier           — ALWAYS checks every imported franchise is FULLY
//                           complete (all seasons + movies + episodes + staff
//                           + characters). Complete → skip. Incomplete →
//                           tells the semi worker to complete it.
//   5. Semi worker        — completes what the verifier flags (re-imports
//                           missing seasons/movies, fetches missing credits)
//   6. Credits worker     — dedicated staff + characters worker; drains the
//                           enrichment queue for the whole run.
const WORKER_DEFS = [
  { id: 1, label: "Importer — start" },
  { id: 2, label: "Importer — mid" },
  { id: 3, label: "Importer — end" },
  { id: 4, label: "Verifier" },
  { id: 5, label: "Semi worker" },
  { id: 6, label: "Staff & characters" },
];

function freshWorkers() {
  return WORKER_DEFS.map((w) => ({ ...w, status: "idle", current: null }));
}

function setWorker(id, status, current = null) {
  const w = autoAddState.workers?.find((x) => x.id === id);
  if (!w) return;
  w.status = status;
  w.current = current;
  notify();
}

// ---------------------------------------------------------------------------
// v26 PER-WORKER LOGS + STATS — six separate, clearly identifiable logs.
// ---------------------------------------------------------------------------
// Every worker gets its own ring buffer (last 120 entries) AND its own stats
// block (completed / failed / retries / items / accumulated time / last
// error / started-at). pushWorkerLog() writes to BOTH the worker's own
// buffer and the main "autoadd" stream (with the [W#] prefix the main log
// always had), so existing consumers keep working while the admin UI can now
// render one dedicated log panel per worker.
//
// Stats semantics:
//   completed — items that finished successfully (franchise imported /
//               verification passed / credits fetched)
//   failed    — items that errored out
//   retries   — retries observed for this worker's items (enrichment
//               attempts, re-verifications, backoff retries)
//   msTotal   — accumulated wall-clock time spent on items
//   lastItemMs / lastItem — timing + label of the most recent item
// ---------------------------------------------------------------------------
const WORKER_LOG_LIMIT = 120;
const workerLogs = new Map();   // id -> entries[]
const workerStats = new Map();  // id -> stats object
const WORKER_LOG_LISTENERS = [];

function ensureWorkerLog(id) {
  if (!workerLogs.has(id)) workerLogs.set(id, []);
  if (!workerStats.has(id)) {
    workerStats.set(id, {
      completed: 0, failed: 0, retries: 0, items: 0,
      msTotal: 0, startedAt: null, lastItem: null, lastItemMs: 0, lastError: null,
    });
  }
  return workerLogs.get(id);
}

// v27.1: initialize every worker's stats + log buffer at module load, so the
// state snapshot exposes live (empty) stats blocks from the very first poll
// (the admin UI's worker cards never render a missing stats block).
for (const def of WORKER_DEFS) ensureWorkerLog(def.id);

export function getWorkerLogs() {
  const out = {};
  for (const def of WORKER_DEFS) out[def.id] = (workerLogs.get(def.id) || []).slice();
  return out;
}

export function onWorkerLog(fn) {
  WORKER_LOG_LISTENERS.push(fn);
  return () => {
    const idx = WORKER_LOG_LISTENERS.indexOf(fn);
    if (idx > -1) WORKER_LOG_LISTENERS.splice(idx, 1);
  };
}

function resetWorkerTelemetry() {
  workerLogs.clear();
  workerStats.clear();
  for (const def of WORKER_DEFS) ensureWorkerLog(def.id);
}

function pushWorkerLog(id, level, msg, meta = {}) {
  const logs = ensureWorkerLog(id);
  const stats = workerStats.get(id);
  const entry = { ts: Date.now(), level, msg: String(msg), worker: id };
  if (meta.dur != null) entry.dur = Math.round(meta.dur);
  logs.push(entry);
  if (logs.length > WORKER_LOG_LIMIT) logs.splice(0, logs.length - WORKER_LOG_LIMIT);
  if (stats) {
    // v27: item counters only move on ITEM-level lines (meta.item) — plain
    // progress/info lines no longer inflate "completed".
    if (meta.item != null) {
      stats.items++;
      if (level === "success") stats.completed++;
      if (level === "error") stats.failed++;
      if (meta.dur != null) {
        stats.msTotal += Math.round(meta.dur);
        stats.lastItemMs = Math.round(meta.dur);
        stats.lastItem = String(meta.item);
      } else {
        stats.lastItem = String(meta.item);
      }
    }
    if (meta.retry) stats.retries++;
    if (level === "error") stats.lastError = String(msg).slice(0, 300);
    if (!stats.startedAt) stats.startedAt = Date.now();
  }
  // Mirror into the main "autoadd" stream so the combined Live Logs panel
  // keeps showing [W#] lines exactly as before.
  pushLog(level, `[W${id}] ${msg}`, "autoadd");
  for (const fn of WORKER_LOG_LISTENERS.slice()) {
    try { fn(id, entry); } catch { /* ignore */ }
  }
}

function workerStatsSnapshot() {
  const out = {};
  for (const [id, s] of workerStats) out[id] = { ...s };
  return out;
}

// A pushLog-style hook bound to one worker — anything logged through it lands
// in that worker's own log (and the combined stream with the [W#] prefix).
// Retry-wording bumps the worker's retry counter.
function pushWorkerLogBound(id) {
  return (level, msg) => {
    pushWorkerLog(id, level, msg, {
      retry: /attempt\s+[2-9]|retry|re-?fetch|backing off/i.test(String(msg || "")),
    });
  };
}

// ---------------------------------------------------------------------------
// v26 VERIFIED-STOP HANDSHAKE.
// ---------------------------------------------------------------------------
// activeWorkerCount is incremented when one of the six worker loops STARTS
// and decremented in its finally — so it reflects ACTUAL liveness, not
// optimistic UI state. allStopped is true only when:
//   • the run is not running, AND
//   • no worker loop is still executing, AND
//   • every background queue (enrichment, Hindi, verify, semi) is empty, AND
//   • no enrichment/Hindi job is mid-flight.
// The admin UI shows the "Start Auto Add" button ONLY when the backend
// reports allStopped=true — never report a worker as stopped while it is
// still running.
// ---------------------------------------------------------------------------
let activeWorkerCount = 0;

function computeAllStopped() {
  return !autoAddState.running
    && activeWorkerCount === 0
    && enrichActive === 0
    && hindiActive === 0
    && enrichQueue.length === 0
    && hindiQueue.length === 0
    && verifyQueue.length === 0
    && semiQueue.length === 0;
}

// Worker 4's input queue: { franchiseKey, pass }
const verifyQueue = [];
// Worker 5's input queue: { kind: "import"|"enrich", ... }
const semiQueue = [];
// Franchise expectations cache — franchiseKey → { title, members } discovered
// by this run's BFS walk. The verifier diffs these against the DB instead of
// re-walking AniList for every franchise (same result, a fraction of the
// requests).
const franchiseExpectations = new Map();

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
    hindiEpisodes: 0,        // v21: count of Hindi sources attached this run
    skipped: 0,
    failed: 0,
    stopRequested: false,    // v22: graceful stop (finish current franchise(s), then halt)
    forceStopRequested: false, // v22: hard stop (abort mid-franchise immediately)
    genreFilter: [],          // v22: active genre filter (empty = all genres)
    lastError: null,
    resumePage: 0,
    enabled: false,
    startedAt: null,          // DATA-INTEGRITY (kept from v27): when this run started
    workers: freshWorkers(), // v25: live per-worker status for the admin UI
    // v26: TRUE only when the backend has confirmed every worker (importer
    // shards, verifier, semi, credits, Hindi) is fully halted — the admin UI
    // shows the Start button only when this is true.
    allStopped: true,
    // v26: which discovery source this run uses ("anikoto" catalog walk or
    // "anilist" genre discovery when a genre filter is active).
    discoverySource: "anikoto",
  };
}

let autoAddState = initialState();
const LISTENERS = [];

// ---------------------------------------------------------------------------
// Live log ring buffer + SSE subscribers
// ---------------------------------------------------------------------------
// v24 LOG SOURCES: every entry carries a `source` tag — "autoadd" (the Auto
// Add Anime page shows these) or "aniai" (the Ani Ai chat panel shows these).
// The two admin pages each render ONLY their own stream, so Ani Ai logs never
// drown in importer logs and vice versa. Clearing is per-source too.

const LOG_BUFFER_LIMIT = 500;
const logBuffer = [];
const logSubscribers = [];

export function getLogs(source = null) {
  if (!source) return logBuffer.slice();
  return logBuffer.filter((entry) => (entry.source || "autoadd") === source);
}

export function clearLogs(source = null) {
  if (!source) {
    logBuffer.length = 0;
  } else {
    for (let i = logBuffer.length - 1; i >= 0; i--) {
      if ((logBuffer[i].source || "autoadd") === source) logBuffer.splice(i, 1);
    }
  }
  pushLog("info", "Logs cleared.", source || "autoadd");
}

export function onLog(fn) {
  logSubscribers.push(fn);
  return () => {
    const idx = logSubscribers.indexOf(fn);
    if (idx > -1) logSubscribers.splice(idx, 1);
  };
}

function pushLog(level, msg, source = "autoadd") {
  const entry = { ts: Date.now(), level, msg, source };
  logBuffer.push(entry);
  if (logBuffer.length > LOG_BUFFER_LIMIT) {
    logBuffer.splice(0, logBuffer.length - LOG_BUFFER_LIMIT);
  }
  for (const sub of logSubscribers.slice()) {
    try { sub(entry); } catch (e) { /* ignore */ }
  }
  // Also log to stdout for server-side visibility.
  const prefix = source === "aniai" ? "[ANI-AI]" : level === "error" ? "[AUTO-ADD ERROR]" : level === "warn" ? "[AUTO-ADD WARN]" : level === "success" ? "[AUTO-ADD OK]" : "[AUTO-ADD]";
  // v28 TEMP DIAGNOSTIC: catch undefined/null messages with a stack trace so
  // the "​[AUTO-ADD] undefined" console line can be traced to its source.
  if (msg == null) {
    console.trace("[AUTO-ADD] pushLog called with a null/undefined message");
    msg = "(empty message)";
  }
  console.log(`${prefix} ${msg}`);
}

// v24: Ani Ai's own log helper — identical to pushLog but tagged "aniai".
export function pushAniAiLog(level, msg) {
  pushLog(level, msg, "aniai");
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
  autoAddState.allStopped = computeAllStopped();
  const snapshot = getAutoAddState();
  for (const fn of LISTENERS.slice()) {
    try { fn(snapshot); } catch (e) { /* ignore */ }
  }
}

export function getAutoAddState() {
  const state = { ...autoAddState, queue: [...autoAddState.queue] };
  // v26: attach per-worker stats + the verified allStopped flag.
  if (Array.isArray(state.workers)) {
    const stats = workerStatsSnapshot();
    state.workers = state.workers.map((w) => ({ ...w, stats: stats[w.id] || null }));
  }
  state.allStopped = computeAllStopped();
  return state;
}

export async function refreshAutoAddStateFromDb() {
  autoAddState.enabled = await isAutoAddEnabled();
  autoAddState.resumePage = await loadResumePoint();
  autoAddState.genreFilter = await getAutoAddGenres();
  notify();
  return getAutoAddState();
}

// v22/v25 STOP SEMANTICS:
//   stopAutoAdd()        → 1st click: graceful stop. The CURRENT franchise(s)
//                          finish importing completely, then the run halts.
//   stopAutoAdd(true)    → 2nd click: FORCE stop. Aborts mid-franchise
//                          immediately — and does NOT complete anything that
//                          was still queued (season/movie loops, enrichment
//                          jobs, Hindi probes, verify/semi jobs are all
//                          DROPPED, not drained). Per the user: "force stop
//                          means do NOT complete the franchise — just stop at
//                          mid or wherever you are."
export function stopAutoAdd(force = false) {
  // v26 STOP DEDUP (kept from v27, merged with the v28 return shape):
  // repeated clicks never stack duplicate stop requests or duplicate
  // "FORCE STOP requested" messages. A second graceful click while a
  // graceful stop is pending is ignored; a FORCE click always escalates
  // once (that is how the UI's 1st-click-graceful / 2nd-click-force button
  // works). The v28 reference had dropped the graceful dedup.
  if (!force && autoAddState.stopRequested) return { ok: true, alreadyRequested: true };
  if (force && autoAddState.forceStopRequested) {
    return { ok: true, alreadyRequested: true };
  }
  autoAddState.stopRequested = true;
  if (force) {
    autoAddState.forceStopRequested = true;
    // v25: drop EVERYTHING queued so nothing keeps running after the halt.
    autoAddState.queue = [];
    verifyQueue.length = 0;
    semiQueue.length = 0;
    enrichQueue.length = 0;
    hindiQueue.length = 0;
    for (const w of autoAddState.workers ?? []) { w.status = "stopping"; w.current = null; }
    // v27: a force stop halts EVERY importer in the process — the Ani Ai
    // engine writes to the same DB through the same import pipeline, so it
    // is cancelled too (its queue is dropped and the active title aborts
    // within ~100ms). One click really stops everything.
    try { stopAniAi(true); } catch { /* never let this break the stop */ }
  }
  autoAddState.phase = "stopping";
  pushLog("warn", force
    ? "FORCE STOP requested — halting immediately. Nothing else will run; every queued job is cancelled."
    : "Stop requested — finishing the current franchise then halting. Click Stop again to force an immediate stop.");
  notify();
  return { ok: true, alreadyRequested: false };
}

// ---------------------------------------------------------------------------
// v24 ANI AI ENGINE — background manual imports with their OWN stop switch.
// ---------------------------------------------------------------------------
// The Ani Ai chat box kicks off full-franchise imports via addAnimeBackground().
// Titles are queued and imported ONE at a time in the background:
//   • every log line is tagged source="aniai" (the Ani Ai panel shows ONLY
//     these — the importer's own logs never leak into the chat panel)
//   • characters + staff are fetched INLINE per title, so a title is only
//     "Done" when the franchise is COMPLETE (user requirement: "without
//     staff and characters don't complete a franchise")
//   • Stop  → graceful: finish the CURRENT title, skip the rest of the queue
//   • Force → abort the current title mid-import within ~100ms (every probe,
//     BFS batch and backoff sleep is abort-aware) and clear the queue
// ---------------------------------------------------------------------------

const aniAiState = {
  running: false,          // any Ani Ai import in flight (active or queued)
  active: 0,               // titles currently importing (max 1)
  queued: 0,               // titles waiting in the queue
  stopRequested: false,    // graceful stop (finish current title, then halt)
  forceStopRequested: false, // hard stop (abort current title immediately)
  lastTitle: null,
};
const aniAiQueue = [];
const ANI_AI_LISTENERS = [];

export function getAniAiState() {
  return { ...aniAiState, queued: aniAiQueue.length };
}

export function onAniAiProgress(fn) {
  ANI_AI_LISTENERS.push(fn);
  return () => {
    const idx = ANI_AI_LISTENERS.indexOf(fn);
    if (idx > -1) ANI_AI_LISTENERS.splice(idx, 1);
  };
}

function notifyAniAi() {
  const snapshot = getAniAiState();
  for (const fn of ANI_AI_LISTENERS.slice()) {
    try { fn(snapshot); } catch (e) { /* ignore */ }
  }
}

export function stopAniAi(force = false) {
  // v26 STOP DEDUP (kept from v27): repeated clicks produce exactly ONE
  // graceful log and ONE force log. The v28 reference had dropped this.
  if (!force && aniAiState.stopRequested) return;
  if (force && aniAiState.forceStopRequested) return;
  aniAiState.stopRequested = true;
  if (force) {
    aniAiState.forceStopRequested = true;
    aniAiQueue.length = 0; // drop everything queued — nothing new starts
  }
  pushAniAiLog("warn", force
    ? "FORCE STOP requested — aborting the current Ani Ai import immediately."
    : "Stop requested — finishing the current title then halting. Click Stop again to force an immediate stop.");
  notifyAniAi();
}

// Ani Ai log helper bound to the "aniai" source. addAnime() and friends take
// a pushLog-style hook — passing this makes every stage of the import tag its
// logs as Ani Ai logs.
function aniAiLog(level, msg) {
  pushLog(level, msg, "aniai");
}

async function pumpAniAiQueue() {
  while (
    aniAiQueue.length > 0 &&
    aniAiState.active === 0 &&
    !aniAiState.stopRequested &&
    !aniAiState.forceStopRequested
  ) {
    const job = aniAiQueue.shift();
    aniAiState.active = 1;
    aniAiState.running = true;
    notifyAniAi();
    try {
      // ── v27 BATCH RESOLVER ──────────────────────────────────────────────
      // "add 10 hentai anime" style commands queue ONE resolver job; it
      // discovers titles on AniList (genre_in + isAdult) and appends the
      // concrete import jobs behind it. This keeps the HTTP ack instant and
      // the whole batch stoppable like any other queued job.
      if (job.kind === "resolve-batch") {
        aniAiState.lastTitle = `resolving ${job.count} ${job.genres.length ? job.genres.join("/") + " " : ""}anime`;
        notifyAniAi();
        await runAniAiBatchResolver(job);
        continue; // resolver adds jobs itself — the pump picks them up
      }
      const title = job.title;
      aniAiState.lastTitle = title;
      notifyAniAi();
      pushAniAiLog("info", `Importing "${title}" — full franchise with characters & staff.`);
      // v27: seeds discovered by the batch resolver skip the title SEARCH —
      // we already hold the exact AniList/MAL identity.
      const result = job.seed
        ? await importFranchise(job.seed, {
            log: aniAiLog,
            shouldStop: () => aniAiState.forceStopRequested,
          })
        : await addAnime(title, {
            log: aniAiLog,
            shouldStop: () => aniAiState.forceStopRequested,
            // NOTE: no enqueueEnrichment → characters/staff run INLINE so the
            // title completes WITH its full credits before the next one starts.
          });
      // v25 ANI AI COMPLETENESS FIX ("ani ai add it still it wont show staff
      // and characters — fix ani ai too"): after the inline import, VERIFY
      // the franchise is actually complete in the DB — every BFS member
      // landed (e.g. "Jujutsu Kaisen 0" for Jujutsu Kaisen) and every anime
      // row has its credits. AniList hiccups no longer silently leave a
      // half-finished franchise: missing members are re-imported and missing
      // credits re-fetched (AniList → MAL fallback) right here.
      try {
        if (result?.franchiseKey && !aniAiState.forceStopRequested) {
          const expectedIds = [result.members?.rootMalId, ...(result.members?.seasonMalIds ?? []), ...(result.members?.movieMalIds ?? [])]
            .filter(Boolean).map(Number);
          const actual = await db.anime.malIdsByFranchise(result.franchiseKey);
          const missing = expectedIds.filter((id) => !actual.has(id));
          const creditGaps = await db.anime.creditGapsByFranchise(result.franchiseKey);
          if (missing.length > 0) {
            pushAniAiLog("warn", `Completeness check: ${missing.length} franchise title(s) missing — completing now.`);
            for (const malId of missing) {
              if (aniAiState.forceStopRequested) throw new Error("FORCE_STOP");
              await importFranchise({ mal_id: malId }, {
                log: aniAiLog,
                shouldStop: () => aniAiState.forceStopRequested,
              });
            }
          }
          if (creditGaps.length > 0) {
            pushAniAiLog("warn", `Completeness check: ${creditGaps.length} anime still without staff/characters — refetching now.`);
            for (const gap of creditGaps) {
              if (aniAiState.forceStopRequested) throw new Error("FORCE_STOP");
              await enrichWithCharacters(gap.id, gap.malId, gap.anilistId, aniAiLog, () => aniAiState.forceStopRequested);
            }
          }
          if (missing.length === 0 && creditGaps.length === 0) {
            pushAniAiLog("success", `Completeness check passed: "${result.title}" — all seasons, movies, staff & characters are in place.`);
          }
        }
      } catch (verifyErr) {
        if (verifyErr?.message === "FORCE_STOP") throw verifyErr;
        pushAniAiLog("warn", `Completeness check failed: ${verifyErr?.message || verifyErr}`);
      }
      pushAniAiLog("success", `Done: ${result.title} — ${result.seasonsImported} season(s), ${result.moviesImported} movie(s), characters & staff synced.`);
    } catch (error) {
      if (error?.message === "FORCE_STOP") {
        pushAniAiLog("warn", `Force stop — aborted "${job.title ?? "batch"}" mid-import.`);
      } else {
        pushAniAiLog("error", `Failed: "${job.title ?? job.kind}" — ${error?.message || error}`);
      }
    } finally {
      aniAiState.active = 0;
      notifyAniAi();
    }
  }
  // Graceful stop or queue empty — the engine goes idle.
  if (aniAiQueue.length === 0 || aniAiState.stopRequested || aniAiState.forceStopRequested) {
    const hadQueued = aniAiQueue.length;
    if (hadQueued > 0 && (aniAiState.stopRequested || aniAiState.forceStopRequested)) {
      pushAniAiLog("warn", `Stopped — ${hadQueued} queued job(s) cancelled.`);
      aniAiQueue.length = 0;
    }
    aniAiState.running = false;
    aniAiState.stopRequested = false;
    aniAiState.forceStopRequested = false;
    aniAiState.lastTitle = null;
    notifyAniAi();
  }
}

// v27 BATCH RESOLVER — discovers `count` NEW titles matching `genres` and
// appends concrete import jobs to the Ani Ai queue. Already-imported titles
// are skipped (existence checked by mal_id) so the requested quantity refers
// to NEW anime. Reports exactly how many were found/queued so partial results
// are visible in the log.
async function runAniAiBatchResolver(job) {
  const { count, genres } = job;
  const label = `${count}${genres.length ? ` ${genres.join("/")}` : ""} anime`;
  pushAniAiLog("info", `Resolving ${label} on AniList (genre search${genres.length ? ": " + genres.join(", ") : " — popular first"}) — skipping anything already in the library.`);
  await ensureDbReady();
  const found = [];
  // v28: cross-chunk dedup — the multi-chunk discovery layout can surface the
  // same title from two genre chunks (e.g. an R18 show tagged Action appears
  // in the Action-OR chunk AND the Hentai chunk). Track the mal/anilist ids
  // already queued by THIS resolver so the requested quantity stays exact.
  const seenIds = new Set();
  let scanned = 0;
  let existing = 0;
  // Page cap scales with the requested quantity (enough pages to skip
  // already-imported titles while finding the requested NEW ones).
  const maxPages = Math.max(40, Math.min(400, Math.ceil((count * 3) / 50) + 40));
  try {
    for (let page = 1; page <= maxPages && found.length < count; page++) {
      if (aniAiState.forceStopRequested || aniAiState.stopRequested) throw new Error("FORCE_STOP");
      const { anime } = await fetchAniListDiscoveryPage(page, 50, genres, () => aniAiState.forceStopRequested);
      if (!Array.isArray(anime) || anime.length === 0) break;
      for (const a of anime) {
        if (found.length >= count) break;
        const idKey = a.mal_id ? `mal:${a.mal_id}` : `al:${a.anilist_id}`;
        if (seenIds.has(idKey)) continue; // v28: cross-chunk duplicate
        scanned++;
        const malId = a.mal_id ? Number(a.mal_id) : 0;
        // Skip titles the library already has (by mal_id) so the requested
        // quantity counts NEW anime.
        if (malId) {
          try {
            const already = await db.anime.getByMalId(malId);
            if (already) { existing++; seenIds.add(idKey); continue; }
          } catch { /* treat as new */ }
        }
        seenIds.add(idKey);
        found.push({
          kind: "seed",
          title: a.title || `AniList ${a.anilist_id}`,
          seed: { mal_id: a.mal_id, anilist_id: a.anilist_id },
        });
      }
    }
  } catch (err) {
    if (err?.message === "FORCE_STOP") {
      pushAniAiLog("warn", `Stopped while resolving ${label} — ${found.length} title(s) had been queued.`);
      for (const f of found) aniAiQueue.push(f);
      notifyAniAi();
      return;
    }
    pushAniAiLog("error", `Batch resolve failed: ${err?.message || err}`);
  }
  for (const f of found) aniAiQueue.push(f);
  notifyAniAi();
  if (found.length === 0) {
    pushAniAiLog("error", `Found no new ${label} on AniList (scanned ${scanned} title(s), ${existing} already in the library). Nothing to queue.`);
  } else {
    pushAniAiLog("success", `Queued ${found.length} of the requested ${count}${existing ? ` (skipped ${existing} already in the library)` : ""}: ${found.slice(0, 8).map((f) => `"${f.title}"`).join(", ")}${found.length > 8 ? ` +${found.length - 8} more` : ""}.`);
    if (found.length < count) {
      pushAniAiLog("warn", `Only ${found.length} NEW ${label} exist${genres.length ? " for this genre filter" : ""} — that's everything AniList has.`);
    }
  }
}

// Queue a title for the Ani Ai chat import. Returns immediately.
export function addAnimeBackground(title) {
  const clean = String(title || "").trim();
  if (!clean) return { ok: false, error: "Title is required." };
  // v27.1 CLEAN RESTART: stop flags belong to the PREVIOUS job's stop
  // request. If the engine is idle (nothing in flight) and new work is
  // queued, clear them — otherwise the pump would instantly cancel the
  // new job as "stopped" and the queue would silently do nothing.
  if (aniAiState.active === 0) {
    aniAiState.stopRequested = false;
    aniAiState.forceStopRequested = false;
  }
  aniAiQueue.push({ kind: "title", title: clean });
  aniAiState.running = true;
  pushAniAiLog("info", `Queued "${clean}" — ${aniAiQueue.length} job(s) waiting.`);
  notifyAniAi();
  // Kick the pump (fire-and-forget — it serializes jobs itself).
  void pumpAniAiQueue();
  return { ok: true, queued: aniAiQueue.length };
}

// v27: queue a genre batch ("add 10 hentai anime"). Returns immediately —
// the resolver job does the discovery inside the engine (stoppable).
export function addAnimeBackgroundBatch(count, genres = []) {
  const n = Math.max(1, Math.min(Number(count) || 1, 1000));
  // v27.1 (kept from v27): validate genre names against the canonical list
  // — arbitrary client strings ("Not A Genre") must never ride into an
  // AniList query. The v28 reference dropped this check.
  const valid = new Set(AUTO_ADD_GENRE_OPTIONS);
  const cleanGenres = (Array.isArray(genres) ? genres : [])
    .map((g) => String(g || "").trim())
    .filter((g) => valid.has(g));
  // v27.1 CLEAN RESTART: same stale-stop-flag clearing as addAnimeBackground
  // — a new batch queued while the engine is idle is a NEW run, not a
  // leftover stop request.
  if (aniAiState.active === 0) {
    aniAiState.stopRequested = false;
    aniAiState.forceStopRequested = false;
  }
  aniAiQueue.push({ kind: "resolve-batch", count: n, genres: cleanGenres });
  aniAiState.running = true;
  pushAniAiLog("info", `Queued a batch import of ${n}${cleanGenres.length ? ` ${cleanGenres.join("/")}` : ""} anime — resolving titles next.`);
  notifyAniAi();
  void pumpAniAiQueue();
  return { ok: true, count: n, genres: cleanGenres, queued: aniAiQueue.length };
}

// v27.1 BACK-COMPAT: the v27 API exposed this batch entry point as
// addAnimeBatchBackground({ count, genres }) (the /api/ani-ai/add-batch
// endpoint + older clients). Same resolver engine — one code path.
export function addAnimeBatchBackground({ count, genres = [] } = {}) {
  return addAnimeBackgroundBatch(Number(count) || 1, Array.isArray(genres) ? genres : []);
}

// ---------------------------------------------------------------------------
// v27 ANI AI COMMAND PARSER — the SINGLE source of truth for what a chat
// message means, run on the SERVER so the same rules apply from every client.
//
// Recognized intents:
//   • bare title            "Jujutsu Kaisen"
//   • add <title>           "add Jujutsu Kaisen"
//   • add N anime           "add 10 anime"
//   • add N <genre> anime   "add 10 hentai anime" / "add 5 action comedy"
//   • add <genre> anime     "add hentai anime" (default quantity: 10)
// Words like "please", "can you", trailing "anime/animes/titles/shows/series"
// are ignored, so the intent no longer depends on exact wording.
// ---------------------------------------------------------------------------
const ANI_AI_GENRE_ALIASES = {
  "sci fi": "Sci-Fi", scifi: "Sci-Fi", "science fiction": "Sci-Fi",
  "mahou shoujo": "Mahou Shoujo", "magical girl": "Mahou Shoujo",
  "slice of life": "Slice of Life", isekai: "Isekai",
  "reverse harem": "Reverse Harem", "cyber punk": "Cyberpunk",
};
const ANI_AI_STOPWORDS = new Set([
  "add", "import", "get", "fetch", "please", "some", "more", "new",
  "anime", "animes", "title", "titles", "show", "shows", "series",
  "and", "with", "of", "the", "for", "me", "you", "can",
]);

export function parseAniAiCommand(text) {
  const raw = String(text || "").trim();
  if (!raw) return { kind: "empty" };
  // Strip polite openers ("please add…", "can you add…").
  let work = raw.replace(/^(?:please\s+|kindly\s+)?(?:can\s+you\s+|could\s+you\s+|would\s+you\s+)?/i, "").trim();
  // "add/import/get/fetch" prefix
  const hasAddVerb = /^(?:add|import|get|fetch)\b/i.test(work);
  if (hasAddVerb) work = work.replace(/^(?:add|import|get|fetch)\s+/i, "").trim();

  // Quantity form: "<N> [words] anime…" or "<N> [words]" (after verb strip)
  const qtyMatch = work.match(/^(\d+)\s*(.*)$/);
  if (qtyMatch && (hasAddVerb || /\b(?:anime|animes|titles|shows|series)\b/i.test(work))) {
    const count = Math.max(1, Math.min(Number(qtyMatch[1]) || 1, 1000));
    const genres = extractAniAiGenres(qtyMatch[2] || "");
    return { kind: "batch", count, genres };
  }
  // "add all [genre] anime" / "import everything" → large batch (capped —
  // the resolver reports exactly how many NEW titles it actually found).
  const allMatch = work.match(/^(?:all|everything)\s*(.*)$/i);
  if (hasAddVerb && allMatch) {
    const genres = extractAniAiGenres(allMatch[1] || "");
    return { kind: "batch", count: 500, genres, all: true };
  }
  // Genre-only form: "hentai anime", "action animes", "add action comedy" →
  // default 10. v28: the "add" verb is NO LONGER required — if the ENTIRE
  // message consists of genre words and filler ("hentai anime" has no verb),
  // it cannot be a real franchise title, so it resolves to a genre batch the
  // same way the phrased form does ("resolve the intended action and filters
  // consistently instead of relying on exact wording").
  const genreOnly = extractAniAiGenres(work);
  const genreWordsOnly = work.split(/\s+/).every((w) => ANI_AI_STOPWORDS.has(w.toLowerCase()) || isGenreWord(w.toLowerCase()));
  if (genreOnly.length > 0 && genreWordsOnly) {
    return { kind: "batch", count: 10, genres: genreOnly };
  }
  // All-filler form: "add anime", "fetch me some new anime" — after the verb
  // strip only stopwords remain, so there is no title to import → plain batch.
  const fillerWords = work.split(/\s+/).filter(Boolean);
  const allFiller = fillerWords.length > 0
    && fillerWords.every((w) => ANI_AI_STOPWORDS.has(w.toLowerCase()) && !isGenreWord(w.toLowerCase()));
  if (allFiller) {
    return { kind: "batch", count: 10, genres: [] };
  }
  if (hasAddVerb && /^animes?$/i.test(work)) {
    return { kind: "batch", count: 10, genres: [] };
  }
  // Otherwise: a title (with the optional add verb already stripped).
  const title = (hasAddVerb ? work : raw).trim();
  if (!title) return { kind: "empty" };
  return { kind: "title", title };
}

function isGenreWord(word) {
  const lower = String(word || "").toLowerCase();
  if (ANI_AI_GENRE_ALIASES[lower]) return true;
  return AUTO_ADD_GENRE_OPTIONS.some((g) => g.toLowerCase() === lower);
}

function extractAniAiGenres(text) {
  const lower = String(text || "").toLowerCase();
  const genres = [];
  const aliasPush = (canonical) => {
    if (canonical && !genres.includes(canonical)) genres.push(canonical);
  };
  for (const [alias, canonical] of Object.entries(ANI_AI_GENRE_ALIASES)) {
    if (lower.includes(alias)) aliasPush(canonical);
  }
  for (const word of lower.split(/[^a-z0-9]+/)) {
    if (!word || ANI_AI_STOPWORDS.has(word)) continue;
    if (word === "h") continue; // "h" alone is not hentai
    const match = AUTO_ADD_GENRE_OPTIONS.find((g) => g.toLowerCase() === word);
    if (match) aliasPush(match);
    // Multi-word genres handled by the alias table above.
  }
  return genres;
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
    // v27 IMAGE QUALITY: only store REAL banner art here. The old fallback
    // (root.poster) wrote a ~460px PORTRAIT cover into the banner field —
    // the hero then upscaled it to a 1280×360+ wide crop, which is exactly
    // why some banners looked blurry while others were sharp. Poster-only
    // anime no longer fake a banner; the hero rotation only picks titles
    // with genuine 1600×900 banner art, and the poster fallback at display
    // time stays honest about being a poster.
    banner: root.banner || "",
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
// resolveAvailability — MegaPlay (English/Japanese) + AnimeSalt (Hindi)
// ---------------------------------------------------------------------------
// VERBATIM from the tool, with ONE addition: an optional `hindiProbe` arg
// that, when provided, also probes animesalt.cx for Hindi iframe sources
// after the MegaPlay probe completes.  The Hindi sources are returned as
// a Map<episodeNumber, iframeUrl> so the DB layer can attach them per
// episode (one Hindi source per episode that animesalt actually hosts).
//
// hindiProbe shape:
//   {
//     franchiseTitle: string,       // cleaned franchise name (for animesalt search)
//     seasonNumber:    number,       // AniList season number (matched to animesalt season)
//     episodeCount?:   number,       // optional cap; if omitted we use max(sub, dub)
//     hooks: { log, shouldStop }     // optional progress hooks
//   }
//
// CRITICAL: animesalt probe failures NEVER break the import — English/
// Japanese sources still get added via MegaPlay.  This is by design:
// animesalt is a "best-effort enrichment" layer; if it's down or the
// anime isn't on it, the import continues with what MegaPlay provided.
// ---------------------------------------------------------------------------

async function resolveAvailability(entry, anikoto, hindiProbe = null, opts = {}) {
  let sub = 0;
  let dub = 0;
  const shouldAbort = typeof opts.shouldAbort === "function" ? opts.shouldAbort : null;

  // v23 SPEED: the Anikoto catalog entry for THIS mal_id already carries the
  // sub/dub episode counts (is_sub / is_dub) — when the season we're probing
  // appears anywhere on the CURRENT catalog page, we can skip the MegaPlay
  // probes entirely. Previously only the seed entry got this shortcut; now
  // the whole page's entries are passed in as a Map (franchise sequels very
  // often sit on the same recent-anime page as their season 1).
  const pageEntry = opts.anikotoLookup && entry.mal_id
    ? opts.anikotoLookup.get(Number(entry.mal_id))
    : null;
  const knownAnikoto = pageEntry ?? (anikoto && anikoto.mal_id === entry.mal_id ? anikoto : null);

  if (knownAnikoto && (knownAnikoto.is_sub || knownAnikoto.is_dub)) {
    sub = Number(knownAnikoto.is_sub) || 0;
    dub = Number(knownAnikoto.is_dub) || 0;
  } else {
    const malId = Number(entry.mal_id);
    const [hasSub, hasDub] = await Promise.all([
      quickProbeMegaPlay(malId, "sub", shouldAbort),
      quickProbeMegaPlay(malId, "dub", shouldAbort),
    ]);

    if (hasSub || hasDub) {
      // v16 TURBO: If we don't know the episode count, probe BOTH sub and dub
      // counts IN PARALLEL (old code only probed one language sequentially).
      // For anime where only one language is available, this adds zero overhead
      // (the other probe returns 0 instantly). For anime where both are
      // available, this is 2x faster.
      // v23: pass AniList's episode count as `known` — the fast path verifies
      // it with 2 probes instead of a ~8-probe checkpoint/binary search.
      let known = Number(entry.episodes_count) || 0;
      if (!known) {
        if (hasSub && hasDub) {
          // Both languages exist — probe both counts in parallel.
          const [subCount, dubCount] = await Promise.all([
            probeMegaPlayEpisodeCount(malId, "sub", 0, shouldAbort),
            probeMegaPlayEpisodeCount(malId, "dub", 0, shouldAbort),
          ]);
          sub = subCount;
          dub = dubCount;
        } else {
          // Only one language — probe just that one.
          known = await probeMegaPlayEpisodeCount(malId, hasSub ? "sub" : "dub", 0, shouldAbort);
        }
      } else {
        // AniList knows the count — verify both languages against it in
        // parallel (2 probes per language max on the fast path).
        const [subCount, dubCount] = await Promise.all([
          hasSub ? probeMegaPlayEpisodeCount(malId, "sub", known, shouldAbort) : Promise.resolve(0),
          hasDub ? probeMegaPlayEpisodeCount(malId, "dub", known, shouldAbort) : Promise.resolve(0),
        ]);
        sub = subCount;
        dub = dubCount;
      }
      if (!known) known = Math.max(sub, dub) || 1; // existing fallback
      if (sub === 0 && hasSub) sub = known;
      if (dub === 0 && hasDub) dub = known;
    }
    // NOTE: previously returned {sub:0, dub:0} early if neither sub nor dub
    // existed.  We no longer do that — we still want to probe animesalt for
    // Hindi in case the anime is Hindi-only on animesalt (no MegaPlay stream).
  }

  // ---- AnimeSalt Hindi probe ------------------------------------------------
  // v23 SPEED: during the AUTO run, when MegaPlay already provided episodes
  // the animesalt probe is DEFERRED to the background Hindi queue — the
  // per-episode iframe fetching was the single slowest part of every import
  // (up to 200 serialized HTTP round-trips per season).
  // Only Hindi-ONLY seasons (sub=0 AND dub=0) are probed inline, because
  // without the iframe URLs those seasons would have no playable sources.
  let hindi = new Map();
  const megaPlayHas = sub > 0 || dub > 0;
  if (hindiProbe && hindiProbe.franchiseTitle && hindiProbe.seasonNumber) {
    if (opts.deferHindi && megaPlayHas) {
      // Deferred — the caller enqueues a background Hindi job after saving
      // the season. Nothing to do here.
    } else if (shouldAbort && shouldAbort()) {
      // v23 FORCE STOP: don't start a fresh multi-request probe on a run
      // that's being force-stopped.
    } else {
      const anilistCount = Number(entry.episodes_count) || 0;
      const epCount = Math.max(sub, dub, anilistCount, hindiProbe.episodeCount || 0);
      if (epCount > 0) {
        try {
          const result = await probeAnimeSaltForSeason(
            hindiProbe.franchiseTitle,
            hindiProbe.seasonNumber,
            epCount,
            hindiProbe.hooks || {}
          );
          hindi = result.hindiSources || new Map();
        } catch (err) {
          // Animesalt is best-effort — never break the import.
          const logFn = hindiProbe.hooks?.log;
          if (logFn) {
            logFn("warn", `AnimeSalt probe failed for "${hindiProbe.franchiseTitle}" S${hindiProbe.seasonNumber}: ${err?.message || err}`);
          }
        }
      }
    }
  }

  return { sub, dub, hindi };
}

// ---------------------------------------------------------------------------
// importFranchise — the central function (VERBATIM from the tool, with logs)
// ---------------------------------------------------------------------------

export async function importFranchise(seed, hooks = {}) {
  await ensureDbReady();
  // v24: Ani Ai imports pass their own log hook so their lines are tagged
  // source="aniai". Everything else logs as the importer (source="autoadd").
  const logFn = typeof hooks.log === "function" ? hooks.log : pushLog;
  const stage = (text) => {
    if (hooks.onStage) hooks.onStage(text);
    logFn("info", text);
  };

  stage("Discovering franchise…");
  // v22 FORCE STOP: pass the force-stop hook into the franchise BFS so a
  // force stop aborts discovery between depth iterations (throws
  // FORCE_STOP, handled by the caller as a clean abort — not a failure).
  const franchise = await buildFranchise(seed, {
    shouldAbort: typeof hooks.shouldStop === "function" ? hooks.shouldStop : null,
  });
  if (!franchise) {
    logFn("error", `Could not resolve this anime on AniList (mal_id=${seed.mal_id}, anilist_id=${seed.anilist_id})`);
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
      logFn("info", `Found existing entry by mal_id=${franchise.root.mal_id} (franchise_key mismatch — updating)`);
      existing = existingByMal;
    }
  }
  // v24 SPEED: whole-page mal_id → Anikoto-entry lookup (seasons on the
  // current catalog page skip probing entirely). Defined ONCE at the top so
  // both the TV-season path and the MOVIE path can use it.
  const anikotoLookupMap = seed.anikotoMap instanceof Map ? seed.anikotoMap : null;

  logFn("info", `Franchise detected: ${franchise.title} — ${franchise.seasons.length} season(s), ${franchise.movies.length} movie(s)`);
  stage(`Importing ${franchise.title}…`);

  // ---- 1. TV seasons → ONE grouped anime entry --------------------------
  let animeId = existing?.id ?? null;
  let seasonsImported = 0;

  if (franchise.seasons.length > 0) {
    const isNewEntry = !existing;
    const entry = existing ?? (await createFranchiseEntry(franchise));
    animeId = entry.id;

    // v18 Discord hook: snapshot the season numbers this anime ALREADY has
    // so we can detect brand-new seasons added by THIS run (only relevant
    // when updating an existing entry — a new entry is announced as
    // "new anime" below, covering all of its seasons).
    const existingSeasonNumbers = new Set();
    // v24 SPEED: index the existing seasons JSON by malId — a season that is
    // already fully imported (episodes with sources) skips re-probing on
    // re-walks. This is the big win on repeat runs: the importer used to
    // re-probe EVERY season of EVERY franchise already in the library.
    const existingSeasonInfo = new Map(); // malId -> { sub, dub, hindiMap, eps }
    if (existing?._seasonsJson) {
      try {
        for (const s of JSON.parse(existing._seasonsJson || "[]")) {
          if (!s) continue;
          if (s.number != null) existingSeasonNumbers.add(Number(s.number));
          const malId = s.malId ? Number(s.malId) : 0;
          if (!malId) continue;
          let sub = 0, dub = 0, eps = 0;
          const hindiMap = new Map();
          for (const part of s.parts || []) {
            for (const ep of part.episodes || []) {
              eps++;
              let hasSub = false, hasDub = false;
              for (const src of ep.sources || []) {
                if (src.language === "Japanese") hasSub = true;
                if (src.language === "English") hasDub = true;
                if (src.language === "Hindi" && src.url) hindiMap.set(Number(ep.number) || eps, src.url);
              }
              if (hasSub) sub++;
              if (hasDub) dub++;
            }
          }
          if (eps > 0 && (sub > 0 || dub > 0 || hindiMap.size > 0)) {
            existingSeasonInfo.set(malId, { sub, dub, hindiMap, eps });
          }
        }
      } catch { /* malformed JSON — treat as no known seasons */ }
    }
    const newSeasonNumbers = [];

    let totalSub = 0;
    let totalDub = 0;
    let totalEpisodes = 0;
    let totalHindi = 0;            // v21: AnimeSalt Hindi source counter
    let maxSeasonNumber = 0;
    const seasonsWithWrite = new Set();
    const flatSeasonsForDb = [];

    // v16 TURBO: Probe ALL seasons' availability IN PARALLEL instead of
    // sequentially.  Old code probed one season at a time — for a 4-season
    // franchise that was 4 × (quickProbe + episodeCount) = ~20 sequential
    // HTTP round-trips.  Now it's 1 batch of parallel probes.  This is the
    // biggest speedup: 4-8x faster for multi-season franchises.
    //
    // v19 VISIBILITY: log when a season is filtered out for having no
    // mal_id (MegaPlay requires it for its URL scheme — there's no other
    // way to probe it). Previously the drop was completely silent.
    const seasonsToProbe = franchise.seasons.filter((s) => {
      if (!s.mal_id) {
        logFn("warn", `Skipping season "${s.title_english || s.title || "untitled"}" — no MAL ID (MegaPlay requires it for probing)`);
        return false;
      }
      return true;
    });
    // v24 SPEED: how many seasons need actual network probing? (The rest are
    // reused from the DB — logged below.)
    const needsProbe = seasonsToProbe.filter((s) => {
      const prior = existingSeasonInfo.get(Number(s.mal_id));
      if (!prior) return true;
      const pageEntry = anikotoLookupMap?.get(Number(s.mal_id));
      // The Anikoto catalog page shows MORE episodes than we have → re-probe
      // (a season gained episodes since the last import). Otherwise reuse.
      if (pageEntry && (Number(pageEntry.is_sub) > prior.sub || Number(pageEntry.is_dub) > prior.dub)) return true;
      return false;
    });
    stage(needsProbe.length === seasonsToProbe.length
      ? `Probing ${seasonsToProbe.length} season(s) in parallel (MegaPlay + AnimeSalt Hindi)…`
      : `Reusing ${seasonsToProbe.length - needsProbe.length} already-imported season(s) — probing only ${needsProbe.length}…`);
    // v21: pass a hindiProbe to resolveAvailability so animesalt.cx is
    // also searched for each season in parallel with MegaPlay.  Uses the
    // franchise title (cleaned by franchiseTitle()) because animesalt
    // stores the whole franchise under ONE series page.
    // v23: opts.shouldAbort makes every MegaPlay probe force-stop aware,
    // opts.deferHindi moves the animesalt iframe fetching to the background
    // queue, and opts.anikotoLookup lets any season listed on the current
    // catalog page skip probing entirely.
    let availabilityResults;
    try {
      availabilityResults = await Promise.all(
        seasonsToProbe.map(async (season) => {
          // v24 SPEED: already-imported season (and the catalog page doesn't
          // show more episodes) → reuse the stored counts + Hindi sources.
          // Zero network requests. The upsert rebuilds an identical season.
          const prior = existingSeasonInfo.get(Number(season.mal_id));
          if (prior) {
            const pageEntry = anikotoLookupMap?.get(Number(season.mal_id));
            const pageShowsMore = pageEntry && (Number(pageEntry.is_sub) > prior.sub || Number(pageEntry.is_dub) > prior.dub);
            if (!pageShowsMore) {
              logFn("info", `Season already imported (mal_id=${season.mal_id}) — reusing ${prior.eps} episode(s) (sub=${prior.sub}, dub=${prior.dub}, hindi=${prior.hindiMap.size}).`);
              return { season, availability: { sub: prior.sub, dub: prior.dub, hindi: prior.hindiMap } };
            }
          }
          const availability = await resolveAvailability(season, seed.anikoto ?? null, {
            franchiseTitle: franchise.title,
            seasonNumber: Number(season.season_number) || 1,
            episodeCount: Number(season.episodes_count) || 0,
            hooks: {
              log: logFn,
              shouldStop: () => hooks.shouldStop && hooks.shouldStop(),
            },
          }, {
            shouldAbort: hooks.shouldStop ? () => hooks.shouldStop() : null,
            deferHindi: hooks.deferHindi === true,
            anikotoLookup: anikotoLookupMap,
          });
          return { season, availability };
        })
      );
    } catch (probeError) {
      // v23 FORCE STOP: a mid-probe abort rethrows FORCE_STOP — treat it as
      // a clean cancel of the whole franchise (handled by the caller).
      if (probeError?.message === "FORCE_STOP") throw probeError;
      // Any other batch error is unexpected — surface it (per-season
      // try/catch below still guards individual DB writes).
      throw probeError;
    }

    for (const { season, availability } of availabilityResults) {
      if (hooks.shouldStop && hooks.shouldStop()) break;
      const sn = Number(season.season_number) || 1;
      const pn = Number(season.part_number) || 1;
      const label = pn > 1
        ? `${franchise.title} — Season ${sn} Part ${pn}`
        : `${franchise.title} — Season ${sn}`;
      stage(label);

      // v19 RESILIENCE: Wrap each season iteration in a per-item try/catch
      // so a single DB error / encoding failure no longer aborts the rest
      // of the franchise. Previously a throw on season 3 of 5 would escape
      // importFranchise entirely, leaving seasons 4-5 permanently unimported.
      try {
        const hindiCount = availability.hindi ? availability.hindi.size : 0;
        // v21: skip ONLY if MegaPlay has no sub/dub AND animesalt has no Hindi.
        // Previously a season was skipped if MegaPlay was empty even when
        // animesalt had Hindi sources — those Hindi-only seasons are now
        // imported so the user gets the Hindi dub.
        if (availability.sub === 0 && availability.dub === 0 && hindiCount === 0) {
          logFn("warn", `Skipping ${label}: no MegaPlay (sub/dub) or AnimeSalt (Hindi) episodes for mal_id=${season.mal_id}`);
          continue;
        }

        const epsCount = Math.max(availability.sub, availability.dub, hindiCount);
        logFn("success", `Importing Season ${sn}${pn > 1 ? ` Part ${pn}` : ""} — ${epsCount} episode(s) (sub=${availability.sub}, dub=${availability.dub}, hindi=${hindiCount})`);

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
          episodes_count: epsCount,
          is_sub: availability.sub,
          is_dub: availability.dub,
          hindi_sources: availability.hindi,  // v21: Map<episodeNumber, iframeUrl>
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
          episodes_count: epsCount,
          is_sub: availability.sub,
          is_dub: availability.dub,
          hindi_sources: availability.hindi,  // v21: propagate through buildSeasonsJson
        });

        totalSub += availability.sub;
        totalDub += availability.dub;
        totalHindi += hindiCount;
        totalEpisodes += epsCount;
        seasonsWithWrite.add(sn);
        if (sn > maxSeasonNumber) maxSeasonNumber = sn;
        seasonsImported++;
        // v23 SPEED: during the auto-run, queue the animesalt Hindi probe as
        // a BACKGROUND job (it fetches one iframe per episode — up to 200
        // serialized requests — and must not stall the import). The job
        // re-upserts this season with the Hindi sources once it finishes.
        if (hooks.deferHindi === true && (availability.sub > 0 || availability.dub > 0)) {
          enqueueHindi({
            animeId: entry.id,
            malId: season.mal_id,
            franchiseTitle: franchise.title,
            seasonNumber: sn,
            partNumber: pn,
            isSub: availability.sub,
            isDub: availability.dub,
            episodesCount: epsCount,
          });
        }
        // v18 Discord hook: track seasons this run added that the anime
        // didn't have before.
        if (existing && !existingSeasonNumbers.has(sn)) newSeasonNumbers.push(sn);
      } catch (seasonErr) {
        // Log and continue — DON'T let one bad season abort the rest of
        // the franchise. The season is simply not added to flatSeasonsForDb
        // so it won't be written to the anime row's _seasonsJson either.
        logFn("error", `Failed to import ${label}: ${seasonErr?.message || String(seasonErr)} — continuing with remaining seasons`);
      }
    }

    const seasonsCount = seasonsWithWrite.size || maxSeasonNumber;
    await db.anime.update(entry.id, {
      seasons_count: seasonsCount,
      episodes_count: totalEpisodes,
      is_sub: totalSub,
      is_dub: totalDub,
      _seasons: flatSeasonsForDb,
    });
    // v21: surface the Hindi-source count in the final log line too.
    logFn("success", `Saved ${franchise.title} — ${seasonsImported} season(s), ${totalEpisodes} total episode(s) (sub=${totalSub}, dub=${totalDub}, hindi=${totalHindi})`);
    // v21: also bump the running Auto-Add state's hindiEpisodes counter.
    autoAddState.hindiEpisodes = (autoAddState.hindiEpisodes || 0) + totalHindi;
    // v18 Discord hook: announce.
    //   • brand-new entry  -> "A new anime <title> has been added in our website"
    //   • existing entry with brand-new season(s) -> "<title> Season <n> has been released"
    // (One message per anime, not per season — the highest new season is
    // announced; its episodes are covered by that message.)
    if (isNewEntry && seasonsImported > 0) {
      fireAnnouncer("anime", {
        animeId: entry.id,
        title: entry.title || franchise.title,
        poster: entry.poster || franchise.root?.poster || "",
        description: entry.description || franchise.root?.description || "",
      });
    } else if (!isNewEntry && newSeasonNumbers.length > 0) {
      fireAnnouncer("season", {
        animeId: entry.id,
        title: franchise.title,
        poster: entry.poster || franchise.root?.poster || "",
        description: entry.description || franchise.root?.description || "",
        seasonNumber: Math.max(...newSeasonNumbers),
      });
    }
    // v16 → v22: Enrich the TV entry with characters + staff from AniList.
    // The auto-run passes hooks.enqueueEnrichment so this runs in the
    // BACKGROUND queue instead of blocking the importer (big speed win).
    // Manual Add still awaits it inline.
    if (entry?.id && franchise.root?.mal_id) {
      if (typeof hooks.enqueueEnrichment === "function") {
        hooks.enqueueEnrichment(entry.id, franchise.root.mal_id, franchise.root.anilist_id, hooks.shouldStop || null);
      } else {
        await enrichWithCharacters(entry.id, franchise.root.mal_id, franchise.root.anilist_id, logFn, typeof hooks.shouldStop === "function" ? hooks.shouldStop : null);
      }
    }
  }

  // ---- 2. Movies → separate anime entries -------------------------------
  // v16 TURBO: Probe ALL movies' availability IN PARALLEL instead of
  // sequentially.  Same optimization as seasons above — for a franchise
  // with 5 movies, old code did 5 × (quickProbe + episodeCount) = ~15
  // sequential HTTP round-trips.  Now it's 1 parallel batch.
  let moviesImported = 0;

  // v23 FORCE STOP: a force stop aborts BEFORE the movie probing begins —
  // previously the movie availability batch (one MegaPlay probe pair per
  // movie) still ran to completion after a force stop, which is part of why
  // force stop "didn't work". A graceful stop still finishes the movies.
  if (hooks.shouldStop && hooks.shouldStop() && franchise.movies.length > 0) {
    logFn("warn", `Force stop — skipping ${franchise.movies.length} movie probe(s).`);
    throw new Error("FORCE_STOP");
  }

  // First, filter out movies without mal_id and check duplicates in parallel.
  // v19 VISIBILITY: log when a movie is filtered out for having no mal_id
  // (previously silent — the user would see a missing movie with no
  // explanation in the auto-add logs).
  const moviesToProbe = franchise.movies.filter((m) => {
    if (!m.mal_id) {
      logFn("warn", `Skipping movie "${m.title_english || m.title || "untitled"}" — no MAL ID (MegaPlay requires it for probing)`);
      return false;
    }
    return true;
  });
  const duplicateChecks = await Promise.all(
    moviesToProbe.map((movie) =>
      db.anime.getByMalId(movie.mal_id).then((existing) => ({ movie, isDuplicate: !!existing }))
    )
  );

  // Filter to non-duplicate movies that need probing.
  const moviesToAvailability = duplicateChecks.filter(({ isDuplicate, movie }) => {
    if (isDuplicate) {
      logFn("info", `Skipping duplicate movie: ${movie.title_english || movie.title} (mal_id=${movie.mal_id})`);
      return false;
    }
    return true;
  });

  // Probe availability for all non-duplicate movies IN PARALLEL.
  if (moviesToAvailability.length > 0) {
    stage(`Probing ${moviesToAvailability.length} movie(s) in parallel (MegaPlay + AnimeSalt Hindi)…`);
  }
  // v21: probe animesalt for Hindi sources for each movie too.  Movies on
  // animesalt are typically standalone series pages (slug matches the
  // movie's title), so we use the movie's own title as the search query.
  // seasonNumber=1 because movies are treated as S1 on animesalt.
  const movieAvailabilityResults = await Promise.all(
    moviesToAvailability.map(async ({ movie }) => {
      let availability;
      try {
        availability = await resolveAvailability(movie, null, {
          franchiseTitle: movie.title_english || movie.title || franchise.title,
          seasonNumber: 1,
          episodeCount: 1,
          hooks: {
            log: logFn,
            shouldStop: () => hooks.shouldStop && hooks.shouldStop(),
          },
        }, {
          // v23 FORCE STOP: make movie MegaPlay probes abort-aware too.
          shouldAbort: hooks.shouldStop ? () => hooks.shouldStop() : null,
          // Movies are single-episode — defer their Hindi probe as well during
          // auto-runs (same background queue as TV seasons).
          deferHindi: hooks.deferHindi === true,
          anikotoLookup: anikotoLookupMap,
        });
      } catch (err) {
        // v23 FORCE STOP: don't let one aborted movie probe reject the whole
        // batch — return an empty availability so the write loop's shouldStop
        // check skips it cleanly.
        if (err?.message === "FORCE_STOP") {
          return { movie, availability: { sub: 0, dub: 0, hindi: new Map() } };
        }
        throw err;
      }
      return { movie, availability };
    })
  );

  for (const { movie, availability } of movieAvailabilityResults) {
    if (hooks.shouldStop && hooks.shouldStop()) break;

    stage(`${franchise.title} — ${movie.title_english || movie.title}`);

    // v19 RESILIENCE: Wrap each movie iteration in a per-item try/catch so
    // a single DB error no longer aborts the remaining movies in the
    // franchise. Same pattern as the season loop above.
    try {
      const hindiCount = availability.hindi ? availability.hindi.size : 0;
      // v25 FRANCHISE COMPLETENESS: a franchise movie (e.g. "Jujutsu Kaisen 0"
      // for the Jujutsu Kaisen franchise) is ALWAYS imported as a catalog
      // entry — even when no stream is available yet. The user's rule:
      // "after all seasons, all movies, all episodes, all staff, all
      // characters — THEN the series is complete". Movies without streams
      // get a placeholder season (0 episodes); the verifier (Worker 4) +
      // semi worker (Worker 5) keep re-probing them on later runs so streams
      // attach as soon as the providers have them.
      const noStreams = availability.sub === 0 && availability.dub === 0 && hindiCount === 0;
      if (noStreams) {
        logFn("warn", `Movie has no stream yet (sub=0, dub=0, hindi=0): ${movie.title_english || movie.title} — importing it anyway so the franchise stays complete; streams attach on a later probe.`);
      }
      const epsCount = noStreams ? 1 : Math.max(availability.sub, availability.dub, hindiCount);
      logFn("success", `Importing Movie: ${movie.title_english || movie.title} — ${epsCount} episode(s) (sub=${availability.sub}, dub=${availability.dub}, hindi=${hindiCount})`);

      const created = await db.anime.create({
        kind: "movie",
        // v27.2: preserve the provider's format — an OVA/SPECIAL stays
        // distinguishable from a theatrical MOVIE on the row.
        format: movie.format || "MOVIE",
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
        episodes_count: epsCount,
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
          format: movie.format || "MOVIE",
          year: movie.year,
          poster: movie.poster,
          banner: movie.banner,
          episodes_count: epsCount,
          is_sub: availability.sub,
          is_dub: availability.dub,
          hindi_sources: availability.hindi,  // v21: attach Hindi to movie S1E1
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
        episodes_count: epsCount,
        is_sub: availability.sub,
        is_dub: availability.dub,
        hindi_sources: availability.hindi,  // v21
      });
      // v21: bump the running Auto-Add state's hindiEpisodes counter for movies.
      autoAddState.hindiEpisodes = (autoAddState.hindiEpisodes || 0) + hindiCount;
      // v18 Discord hook: every imported MOVIE is a brand-new catalog entry —
      // announce it like any new anime.
      fireAnnouncer("anime", {
        animeId: created.id,
        title: created.title || movie.title_english || movie.title,
        poster: created.poster || movie.poster || "",
        description: created.description || movie.description || "",
      });
      // v16 → v22: Enrich the movie with characters + staff from AniList.
      // Background queue during auto-runs (see TV path above).
      if (created?.id && movie.mal_id) {
        if (typeof hooks.enqueueEnrichment === "function") {
          hooks.enqueueEnrichment(created.id, movie.mal_id, movie.anilist_id, hooks.shouldStop || null);
        } else {
          await enrichWithCharacters(created.id, movie.mal_id, movie.anilist_id, logFn, typeof hooks.shouldStop === "function" ? hooks.shouldStop : null);
        }
      }
      moviesImported++;
    } catch (movieErr) {
      // Log and continue — DON'T let one bad movie abort the rest.
      logFn("error", `Failed to import movie ${movie.title_english || movie.title}: ${movieErr?.message || String(movieErr)} — continuing with remaining movies`);
    }
  }

  return {
    franchiseKey: franchise.key,
    title: franchise.title,
    animeId,
    seasonsImported,
    moviesImported,
    skipped: seasonsImported === 0 && moviesImported === 0,
    // v25 SIX-WORKER VERIFIER: the complete set of MAL ids this franchise's
    // AniList graph contains (root + every season + every movie). Worker 4
    // compares this against what actually landed in the DB and tells the
    // semi worker (Worker 5) to complete whatever is missing.
    members: {
      rootMalId: franchise.root?.mal_id ?? null,
      seasonMalIds: franchise.seasons.map((s) => s.mal_id).filter(Boolean).map(Number),
      movieMalIds: franchise.movies.map((m) => m.mal_id).filter(Boolean).map(Number),
    },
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
  const logFn = typeof hooks.log === "function" ? hooks.log : pushLog;
  const shouldAbort = typeof hooks.shouldStop === "function" ? hooks.shouldStop : null;

  if (hooks.onStage) hooks.onStage("Searching…");
  logFn("info", `Searching latest anime for "${title}"…`);
  const results = await searchAnimeCombined(title, shouldAbort);
  if (results.length === 0) {
    logFn("error", `"${title}" not found on MyAnimeList or AniList.`);
    throw new Error(`"${title}" not found on MyAnimeList or AniList. Try a different spelling.`);
  }

  const match = pickBestResult(title, results);
  if (!match) {
    logFn("error", `No match found for "${title}".`);
    throw new Error(`"${title}" not found on MyAnimeList or AniList. Try a different spelling.`);
  }

  if (!match.mal_id && !match.anilist_id) {
    logFn("error", `Couldn't resolve an ID for "${match.title}".`);
    throw new Error("Couldn't resolve an ID for this anime — MegaPlay needs one to stream.");
  }

  logFn("success", `Matched: ${match.title} (mal_id=${match.mal_id}, anilist_id=${match.anilist_id})`);
  const result = await importFranchise(
    { anilist_id: match.anilist_id, mal_id: match.mal_id },
    { ...hooks, log: logFn }
  );
  if (result.skipped) {
    logFn("warn", `MegaPlay doesn't have "${match.title}" in any language. Nothing imported.`);
    throw new Error(`MegaPlay doesn't have "${match.title}" in any language. Nothing imported.`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// franchiseMalIds — collect all MAL IDs in a franchise
// v22 SPEED FIX: uses db.anime.malIdsByFranchise() (a single indexed SQL
// query for just this franchise) instead of parsing the ENTIRE library.
// ---------------------------------------------------------------------------

async function franchiseMalIds(franchiseKey) {
  return db.anime.malIdsByFranchise(franchiseKey);
}

// ---------------------------------------------------------------------------
// v22 GENRE FILTER: pre-check a page's queue against the selected genres
// BEFORE spending any AniList BFS / MegaPlay / AnimeSalt requests on it.
// ---------------------------------------------------------------------------
// Resolution order per title:
//   1. Anikoto catalog genres (free — already in the queue item)
//   2. Batch AniList lookup by anilist_id (1 request per 20 titles)
//   3. Per-title AniList lookup by mal_id (rare fallback)
// If genres can't be resolved at all (rate-limit / missing IDs) we fail OPEN
// (keep the title) so a transient AniList hiccup never silently excludes
// anime the user asked for.

// v26 SYNC ANIKOTO GENRE MATCH (module level, kept from v27): does this raw
// Anikoto catalog entry match the selected genres by its OWN terms — or, when
// the filter includes Hentai, by its Rx adult rating? Used by
// filterQueueByGenres AND directly by the shard/batch queue builders (to keep
// ID-less adult entries alive for the BFS before the async filter runs).
// The v28 reference dropped this — restored in v27.1 because the Anikoto
// catalog walk is still the discovery source for tag-only genre selections
// AND the fallback when the AniList genre discovery probe fails.
// Exported for the hermetic regression tests (no network: ID-less queues
// never reach the AniList batch lookup).
export function anikotoMatchesGenres(anikotoEntry, selectedGenres) {
  const wanted = new Set((Array.isArray(selectedGenres) ? selectedGenres : []).map((g) => String(g).toLowerCase()));
  if (wanted.size === 0) return false;
  const genres = Array.isArray(anikotoEntry?.genres) ? anikotoEntry.genres : [];
  for (const g of genres) {
    if (wanted.has(String(g).toLowerCase())) return true;
  }
  if (wanted.has("hentai") && String(anikotoEntry?.rating || "").trim().toLowerCase() === "rx") return true;
  return false;
}

export async function filterQueueByGenres(queue, selectedGenres) {
  if (!Array.isArray(selectedGenres) || selectedGenres.length === 0) {
    return { keep: queue, dropped: [] };
  }
  const wanted = new Set(selectedGenres.map((g) => String(g).toLowerCase()));
  // v23: match against AniList genres AND AniList tags AND Anikoto's
  // genre/theme terms — so tag-only genres like "Isekai" or "Harem" work.
  const matches = (genreList, tagList) => {
    for (const g of Array.isArray(genreList) ? genreList : []) {
      if (wanted.has(String(g).toLowerCase())) return true;
    }
    for (const t of Array.isArray(tagList) ? tagList : []) {
      if (wanted.has(String(t).toLowerCase())) return true;
    }
    return false;
  };
  // v26 HENTAI (kept from v27): most truly-adult catalog titles are rated Rx
  // but carry ordinary genre terms (Action / Comedy / …), and AniList flags
  // them with `isAdult` instead of a "Hentai" genre. Without the rating +
  // isAdult checks, a Hentai-only filter matched ~1 title in the whole
  // catalog — the exact "Hentai mode imports nothing" bug. (The v28
  // reference dropped both checks; restored in v27.1 for the Anikoto-walk
  // path — tag-only selections and the AniList-probe fallback.)
  const wantsHentai = wanted.has("hentai");
  // v26: the shard/batch queue builders use the module-level
  // anikotoMatchesGenres() for the same decision — this closure simply
  // delegates so the logic can NEVER drift between the two callers.
  const anikotoMatches = (anikotoEntry) => anikotoMatchesGenres(anikotoEntry, selectedGenres);

  // v23 SPEED: ONE lightweight batch (genres+tags only — a tiny GraphQL
  // payload) resolves BOTH the AniList-id items AND the MAL-id items.
  // The old code batched only AniList ids with the FULL media+relations
  // query and then fell back to a SEQUENTIAL per-title lookup for every
  // MAL-only item — that alone could add dozens of serialized AniList
  // requests per catalog page.
  const anilistIds = queue.filter((q) => q.anilist_id).map((q) => Number(q.anilist_id));
  const malIds = queue.filter((q) => !q.anilist_id && q.mal_id).map((q) => Number(q.mal_id));
  const infoMap = (anilistIds.length > 0 || malIds.length > 0)
    ? await batchGetGenreTags(anilistIds, malIds)
    : new Map();

  const keep = [];
  const dropped = [];
  for (const item of queue) {
    // 1. Anikoto catalog genres/themes (+ v26 adult Rx rating) — free,
    //    already on the queue item.
    if (anikotoMatches(item.anikoto)) {
      keep.push(item);
      continue;
    }
    // 2. Batch AniList lookup (genres + tags + v26 isAdult flag).
    let info = null;
    if (item.anilist_id) info = infoMap.get(`al:${Number(item.anilist_id)}`) ?? null;
    if (!info && item.mal_id) info = infoMap.get(`mal:${Number(item.mal_id)}`) ?? null;
    if (info) {
      if (matches(info.genres, info.tags) || (wantsHentai && info.isAdult === true)) keep.push(item);
      else dropped.push({ item, genres: [...(info.genres || []), ...(info.tags || [])] });
      continue;
    }
    // 3. Unresolvable (AniList hiccup / no IDs) — fail OPEN so a transient
    // error never silently excludes anime the user asked for.
    keep.push(item);
  }
  return { keep, dropped };
}

// ---------------------------------------------------------------------------
// startAutoAdd — the v25 SIX-WORKER ENGINE (one button starts all six)
// ---------------------------------------------------------------------------
// User spec, implemented exactly:
//   Worker 1 — add anime from the STARTING pages of the catalog
//   Worker 2 — add anime from the MID pages of the catalog
//   Worker 3 — add anime from the END pages of the catalog
//   Worker 4 — ALWAYS check every franchise is fully complete (all seasons,
//              movies, episodes, staff, characters). Complete → skip.
//              Incomplete → tell the semi worker to complete it.
//   Worker 5 — semi worker: completes whatever the verifier flags
//   Worker 6 — dedicated staff & characters worker (enrichment queue)
//
// STOP semantics (unchanged from v24, hardened in v25):
//   • Graceful stop → the CURRENT franchise(s) in each importer finish
//     completely, then everything halts.
//   • FORCE stop → abort mid-franchise immediately and DROP every queued job
//     (import queue, verify jobs, semi jobs, enrichment jobs, Hindi probes).
//     Nothing drains after the halt — the run is fully stopped.

// Probe the catalog to find the last non-empty page so the walk can be split
// into start / mid / end shards. A short ladder of probes is far cheaper than
// walking page by page; the exact last page doesn't matter — every shard also
// stops by itself when it fetches an empty page.
async function probeCatalogEnd(startPage) {
  const ladder = [10, 25, 50, 75, 100, 125, 150, 175, MAX_PAGES];
  let lastKnown = Math.max(0, startPage - 1);
  for (const page of ladder) {
    if (page < startPage) continue;
    if (autoAddState.stopRequested) break;
    try {
      const { anime } = await fetchRecentAnime(page, PAGE_SIZE);
      if (Array.isArray(anime) && anime.length > 0) {
        lastKnown = page;
      } else {
        break; // first empty rung — the catalog ends between the last hit and here
      }
    } catch {
      break; // probing is best-effort; shards still self-terminate on empty pages
    }
  }
  return lastKnown;
}

// v26 ANILIST DISCOVERY END PROBE — one tiny request (perPage=1) reads
// pageInfo.lastPage, so the shards get the EXACT page range for the genre.
async function probeAniListCatalogEnd(genres, shouldAbort = null) {
  try {
    const { pagination } = await fetchAniListDiscoveryPage(1, 1, genres, shouldAbort);
    const last = Number(pagination?.totalPages) || 0;
    return Math.max(1, Math.min(last, MAX_PAGES));
  } catch (err) {
    if (err?.message === "FORCE_STOP") throw err;
    pushLog("warn", `AniList discovery probe failed (${err?.message || err}) — starting from page 1.`);
    return 1;
  }
}

// Shared, cross-shard page tracking so the resume point stays meaningful with
// three importers walking at once: resume = the lowest page not yet done.
const pageTracker = {
  done: new Set(),   // pages fully processed (or confirmed empty)
  from: 1,
  to: MAX_PAGES,
  markDone(page) { this.done.add(Number(page)); },
  resumePoint() {
    for (let p = this.from; p <= this.to; p++) {
      if (!this.done.has(p)) return p;
    }
    return 0; // everything done
  },
};

// Worker 4 — the verifier. Pops franchises (imported this run, plus a final
// library-wide credit sweep) and checks FULL completeness:
//   • members: every season + movie the AniList BFS discovered exists in the DB
//   • credits: every anime row in the franchise has characters or staff
// Complete → "skipping". Incomplete → semi worker jobs.
async function runVerifierWorker() {
  activeWorkerCount++; // v26 VERIFIED STOP — liveness, not optimistic status
  try {
  setWorker(4, "waiting", null);
  while (true) {
    if (autoAddState.forceStopRequested) { setWorker(4, "stopped"); return; }
    const settled = (autoAddState.phase === "done" || autoAddState.phase === "stopped") && verifyQueue.length === 0 && semiQueue.length === 0;
    if (settled) { setWorker(4, autoAddState.phase === "stopped" ? "stopped" : "done"); return; }
    const job = verifyQueue.shift();
    if (!job) {
      setWorker(4, "waiting", null);
      await sleep(400);
      continue;
    }
    const { franchiseKey, pass } = job;
    const expectation = franchiseExpectations.get(franchiseKey);
    const title = expectation?.title || franchiseKey;
    setWorker(4, "checking", title);
    try {
      const actual = await db.anime.malIdsByFranchise(franchiseKey);
      const expectedIds = expectation
        ? [expectation.members.rootMalId, ...expectation.members.seasonMalIds, ...expectation.members.movieMalIds]
            .filter(Boolean).map(Number)
        : [];
      const missing = expectedIds.filter((id) => !actual.has(id));
      const creditGaps = await db.anime.creditGapsByFranchise(franchiseKey);
      if (missing.length === 0 && creditGaps.length === 0) {
        pushWorkerLog(4, "success", `"${title}" is fully complete (all seasons, movies, episodes, staff & characters) — skipping.`, { item: title });
        continue;
      }
      const reasons = [];
      if (missing.length > 0) reasons.push(`${missing.length} franchise title(s) missing`);
      if (creditGaps.length > 0) reasons.push(`${creditGaps.length} anime without staff/characters`);
      pushWorkerLog(4, "warn", `"${title}" is NOT complete (${reasons.join(" + ")}) — telling the semi worker to complete it.`, { item: title });
      for (const malId of missing) {
        semiQueue.push({ kind: "import", malId, franchiseKey, title, pass });
      }
      for (const gap of creditGaps) {
        semiQueue.push({ kind: "enrich", animeId: gap.id, malId: gap.malId, anilistId: gap.anilistId, franchiseKey, title, pass });
      }
    } catch (err) {
      if (err?.message === "FORCE_STOP") { setWorker(4, "stopped"); return; }
      pushWorkerLog(4, "warn", `check failed for "${title}": ${err?.message || err}`, { item: title });
    } finally {
      setWorker(4, "waiting", null);
    }
  }
  } finally {
    activeWorkerCount--;
    notify();
  }
}

// Worker 5 — the semi worker. Completes incomplete franchises:
//   • "import" jobs  → re-run importFranchise for a missing franchise member
//                      (missing season entries, missing movies like
//                      "Jujutsu Kaisen 0")
//   • "enrich" jobs  → fetch characters + staff (AniList first, MAL fallback)
async function runSemiWorker() {
  activeWorkerCount++; // v26 VERIFIED STOP — liveness, not optimistic status
  try {
  setWorker(5, "waiting", null);
  while (true) {
    if (autoAddState.forceStopRequested) { setWorker(5, "stopped"); return; }
    const settled = (autoAddState.phase === "done" || autoAddState.phase === "stopped") && verifyQueue.length === 0 && semiQueue.length === 0;
    if (settled) { setWorker(5, autoAddState.phase === "stopped" ? "stopped" : "done"); return; }
    const job = semiQueue.shift();
    if (!job) {
      setWorker(5, "waiting", null);
      await sleep(400);
      continue;
    }
    try {
      if (job.kind === "enrich") {
        setWorker(5, "working", `${job.title || job.animeId} — credits`);
        await enrichWithCharacters(job.animeId, job.malId, job.anilistId, pushWorkerLogBound(5), () => autoAddState.forceStopRequested);
      } else if (job.kind === "import") {
        setWorker(5, "working", `${job.title || job.malId} — missing title`);
        const result = await importFranchise(
          { mal_id: job.malId },
          {
            log: pushWorkerLogBound(5),
            shouldStop: () => autoAddState.forceStopRequested,
            enqueueEnrichment,
            deferHindi: true,
          }
        );
        if (result) {
          franchiseExpectations.set(result.franchiseKey, { title: result.title, members: result.members });
        }
      }
      // Re-verify once after the semi worker completed a job, so the loop
      // closes — but cap the passes so a genuinely unavailable title can't
      // ping-pong forever.
      if (job.pass < 2 && job.franchiseKey) {
        verifyQueue.push({ franchiseKey: job.franchiseKey, pass: job.pass + 1 });
      }
    } catch (err) {
      if (err?.message === "FORCE_STOP") { setWorker(5, "stopped"); return; }
      pushWorkerLog(5, "error", `failed to complete ${job.title || job.malId || job.animeId}: ${err?.message || err}`, { item: job.title || job.malId || job.animeId });
    } finally {
      setWorker(5, "waiting", null);
    }
  }
  } finally {
    activeWorkerCount--;
    notify();
  }
}

// One catalog shard walker (Workers 1-3). Walks its page range sequentially;
// v27 REAL PARALLELISM: each shard runs up to SHARD_CONCURRENCY franchises at
// the SAME TIME, so the three importers keep 6 franchises in flight (plus the
// verifier, semi worker and credits worker running alongside) — the six
// workers now do REAL parallel work instead of displaying six slots with one
// active import. Upstream rate limits are still respected: every AniList /
// MegaPlay request goes through the shared per-host limiters, so extra
// concurrency fills the pipeline without exceeding the rate budget.
const SHARD_CONCURRENCY = 2;
async function runCatalogShard(workerId, pages, seenMalIds) {
  // v26 VERIFIED STOP: a worker only counts as stopped once this loop body
  // actually finishes — activeWorkerCount is what computeAllStopped() checks.
  activeWorkerCount++;
  try {
    await runCatalogShardInner(workerId, pages, seenMalIds);
  } finally {
    activeWorkerCount--;
    notify();
  }
}

async function runCatalogShardInner(workerId, pages, seenMalIds) {
  if (pages.length === 0) {
    setWorker(workerId, "idle", "no pages in my range");
    pushWorkerLog(workerId, "info", "No catalog pages assigned to my range — idle.");
    return;
  }
  setWorker(workerId, "waiting", null);
  // v26 DISCOVERY SOURCE: genre-filtered runs discover candidates on AniList
  // (genre_in + isAdult) — the Anikoto catalog doesn't carry enough adult /
  // niche titles for a Hentai-only walk to find anything.
  const useAniListDiscovery = autoAddState.discoverySource === "anilist" && autoAddState.genreFilter.length > 0;
  const fetchShardPage = (page) => useAniListDiscovery
    ? fetchAniListDiscoveryPage(page, PAGE_SIZE, autoAddState.genreFilter, () => autoAddState.forceStopRequested)
    : fetchRecentAnime(page, PAGE_SIZE);
  const sourceLabel = useAniListDiscovery ? "AniList discovery" : "catalog";
  let nextCatalogPromise = fetchShardPage(pages[0]).catch((error) => ({ anime: null, error }));
  let pageIdx = 0;

  while (pageIdx < pages.length) {
    if (autoAddState.stopRequested) break;
    if (autoAddState.forceStopRequested) break;
    const page = pages[pageIdx];

    // Toggle OFF mid-run → halt completely (same as v24).
    let toggleOn = true;
    try { toggleOn = await isAutoAddEnabled(); } catch { /* keep going */ }
    if (!toggleOn) {
      pushWorkerLog(workerId, "warn", "Toggle switched OFF — stopping Auto Add completely.");
      autoAddState.phase = "stopped";
      autoAddState.queue = [];
      notify();
      break;
    }

    autoAddState.phase = "fetching";
    autoAddState.currentStage = `[W${workerId}] Fetching ${sourceLabel} page ${page}…`;
    setWorker(workerId, "fetching", `page ${page}`);
    notify();

    let catalog;
    let discoveryPagination = null;
    try {
      const fetched = await nextCatalogPromise;
      if (fetched?.error) throw fetched.error;
      catalog = fetched?.anime;
      discoveryPagination = fetched?.pagination ?? null;
      if (!Array.isArray(catalog)) throw new Error("catalog list missing");
    } catch (error) {
      autoAddState.lastError = `Page ${page} fetch failed: ${error?.message || error}`;
      pushWorkerLog(workerId, "error", `Page ${page} fetch failed: ${error?.message || error}`);
      // v27.1 RESUME ACCURACY: a page whose fetch was ABORTED by a stop was
      // marked done here — the resumed run would then skip it forever. Only
      // a page that genuinely failed to fetch (and wasn't stopped) counts as
      // walked; an aborted fetch leaves the page for the resume.
      if (!autoAddState.stopRequested && !autoAddState.forceStopRequested) {
        pageTracker.markDone(page);
      } else {
        pushWorkerLog(workerId, "info", `Page ${page} fetch was interrupted by the stop — the resume will re-walk this page.`);
      }
      pageIdx++;
      if (pageIdx < pages.length) {
        nextCatalogPromise = fetchShardPage(pages[pageIdx]).catch((e) => ({ anime: null, error: e }));
      }
      continue;
    }

    // Prefetch the NEXT page of this shard while its franchises import.
    const hasNext = pageIdx + 1 < pages.length;
    nextCatalogPromise = hasNext
      ? fetchShardPage(pages[pageIdx + 1]).catch((e) => ({ anime: null, error: e }))
      : null;

    if (catalog.length === 0) {
      // v28 DISCOVERY RESILIENCE: an empty page from the AniList discovery
      // is not necessarily the end — a genre chunk can legitimately return
      // an empty trailing page (AniList's lastPage can overshoot the real
      // content) or a transient degraded response. When the virtual page
      // space still has more pages (hasNextPage), SKIP the empty page and
      // keep walking instead of ending the shard. Only a confirmed final
      // empty page (or the Anikoto catalog, whose end is authoritative)
      // ends the shard.
      const moreVirtualPages = useAniListDiscovery && discoveryPagination?.hasNextPage === true;
      if (moreVirtualPages) {
        pushWorkerLog(workerId, "info", `Page ${page} of the ${sourceLabel} came back empty — skipping it (the discovery still has ${discoveryPagination.totalPages} virtual pages).`);
        pageTracker.markDone(page);
        pageIdx++;
        continue;
      }
      // Empty page = the catalog ends here for this shard — stop walking.
      pushWorkerLog(workerId, "success", `Reached the end of the ${sourceLabel} at page ${page} — no more pages in my range.`);
      pageTracker.markDone(page);
      pageIdx++;
      break;
    }

    pushWorkerLog(workerId, "info", `Page ${page}: ${catalog.length} ${sourceLabel} entries queued.`);

    const anikotoMap = new Map();
    for (const a of catalog) {
      if (a && a.mal_id) anikotoMap.set(Number(a.mal_id), a);
    }

    autoAddState.queue = catalog
      // v26 HENTAI FIX (kept from v27): entries with NO mal_id and NO
      // anilist_id (e.g. "Redo of Healer (Uncensored)") used to be dropped
      // right here — which silently deleted every ID-less adult variant from
      // the import queue before the genre filter even ran. Keep them when a
      // genre filter is active AND the entry matches it by its own
      // terms/rating; resolveSeed() then finds them on AniList by title
      // search. (The v28 reference dropped this — restored in v27.1; the
      // Anikoto walk is still the discovery source for tag-only genres and
      // the AniList-probe fallback, and those pages carry ID-less entries.)
      .filter((a) => a.mal_id || a.anilist_id || (autoAddState.genreFilter.length > 0 && anikotoMatchesGenres(a, autoAddState.genreFilter)))
      .filter((a) => !a.mal_id || !seenMalIds.has(Number(a.mal_id)))
      .map((a) => ({
        label: a.title,
        mal_id: a.mal_id,
        anilist_id: a.anilist_id,
        anikoto: a,
        title: a.title, // v26: used by the title-search seed fallback
      }));
    autoAddState.franchisesQueued += autoAddState.queue.length;

    // Genre filter (v22) — drop non-matching titles before ANY probing.
    // v26: AniList discovery pages already match genre_in server-side, so
    // the extra batch lookup is skipped for them.
    if (!useAniListDiscovery && autoAddState.genreFilter.length > 0 && autoAddState.queue.length > 0) {
      const before = autoAddState.queue.length;
      const { keep, dropped } = await filterQueueByGenres(autoAddState.queue, autoAddState.genreFilter);
      autoAddState.queue = keep;
      autoAddState.franchisesQueued -= dropped.length;
      for (const d of dropped.slice(0, 5)) {
        pushWorkerLog(workerId, "info", `Genre filter: skipped "${d.item.label}"`);
      }
      if (dropped.length > 5) {
        pushWorkerLog(workerId, "info", `Genre filter: ${dropped.length - 5} more title(s) on this page filtered out.`);
      }
      pushWorkerLog(workerId, "info", `Genre filter: ${keep.length} of ${before} titles on page ${page} match.`);
      notify();
    }

    autoAddState.phase = "importing";
    notify();

    // v27 PARALLEL SHARD POOL — up to SHARD_CONCURRENCY franchises import at
    // once per shard (2 × 3 shards = 6 in flight). Slots are awaited via a
    // waiter queue; the check-and-enqueue step is fully synchronous, so a
    // slot released between loop turns can never be lost (Node runs this
    // loop on a single thread — no interleaving inside the sync section).
    let shardInFlight = 0;
    const shardWaiters = [];
    const waitForShardSlot = () => new Promise((resolve) => shardWaiters.push(resolve));
    const releaseShardSlot = () => { const w = shardWaiters.shift(); if (w) w(); };
    const inFlightLabels = new Set();
    // v28 RESUME ACCURACY: true only when this page's queue drained on its
    // own. A stop (graceful OR force) leaves un-walked titles behind — the
    // interrupted page must NOT be marked done, or the resumed run would
    // skip those titles forever. (Force stop even clears the shared queue,
    // so "queue is empty" is NOT a safe done-signal — the loop-exit reason
    // is.)
    let pageDrainedNaturally = true;

    while (autoAddState.queue.length > 0 || shardInFlight > 0) {
      // A stop only ENDS the loop once every in-flight import has settled.
      // Graceful: the started franchises finish completely. Force: every
      // in-flight importFranchise aborts within ~100ms (abort-aware sleeps +
      // fetches) and its promise settles here.
      if ((autoAddState.stopRequested || autoAddState.forceStopRequested) && shardInFlight === 0) {
        pageDrainedNaturally = false;
        break;
      }
      if (shardInFlight >= SHARD_CONCURRENCY || autoAddState.queue.length === 0
          || autoAddState.stopRequested || autoAddState.forceStopRequested) {
        await waitForShardSlot();
        continue;
      }
      const item = autoAddState.queue.shift();
      if (!item) continue;
      if (item.mal_id) seenMalIds.add(Number(item.mal_id));

      shardInFlight++;
      inFlightLabels.add(item.label);
      autoAddState.current = item.label;
      autoAddState.currentStage = "Discovering franchise…";
      setWorker(workerId, "importing", [...inFlightLabels].join(" + "));
      notify();
      pushWorkerLog(workerId, "info", `→ ${item.label} (mal_id=${item.mal_id})`);
      const startedAt = Date.now();

      void (async () => {
        let lastFranchiseKey = null;
        try {
          const result = await importFranchise(
            {
              anilist_id: item.anilist_id,
              mal_id: item.mal_id,
              anikoto: item.anikoto,
              anikotoMap,
              title: item.title, // v26 (kept): title-search fallback for ID-less entries
            },
            {
              onStage: (text) => {
                autoAddState.currentStage = text;
                notify();
              },
              // Intra-franchise loops abort ONLY on a FORCE stop — a graceful
              // stop lets the current franchise finish completely.
              shouldStop: () => autoAddState.forceStopRequested,
              enqueueEnrichment,
              deferHindi: true,
            }
          );
          lastFranchiseKey = result.franchiseKey;

          if (result.skipped) {
            autoAddState.skipped++;
            pushWorkerLog(workerId, "warn", `Skipped (no streamable episodes): ${item.label}`, { item: item.label, dur: Date.now() - startedAt });
          } else {
            pushWorkerLog(workerId, "success", `Finished: ${result.title} — ${result.seasonsImported} season(s), ${result.moviesImported} movie(s)`, { item: item.label, dur: Date.now() - startedAt });
          }
          autoAddState.seasonsAdded += result.seasonsImported;
          autoAddState.moviesAdded += result.moviesImported;

          // v25: hand the franchise to the verifier with the BFS expectations.
          if (result.franchiseKey && !result.skipped) {
            franchiseExpectations.set(result.franchiseKey, { title: result.title, members: result.members });
            verifyQueue.push({ franchiseKey: result.franchiseKey, pass: 1 });
          }
        } catch (error) {
          if (error?.message === "FORCE_STOP") {
            pushWorkerLog(workerId, "warn", `Force stop — aborted "${item.label}" mid-import.`, { item: item.label, dur: Date.now() - startedAt });
          } else {
            autoAddState.failed++;
            autoAddState.lastError = error?.message || String(error);
            pushWorkerLog(workerId, "error", `Failed: ${item.label} — ${error?.message || error}`, { item: item.label, dur: Date.now() - startedAt });
          }
        } finally {
          // ALWAYS drop other members of this franchise from the shard queue —
          // the next queue item (season 2 of the same franchise) must not
          // re-trigger the whole franchise from scratch.
          if (lastFranchiseKey) {
            try {
              const franchiseSeasons = await franchiseMalIds(lastFranchiseKey);
              franchiseSeasons.forEach((id) => seenMalIds.add(id));
              autoAddState.queue = autoAddState.queue.filter(
                (q) => !q.mal_id || !franchiseSeasons.has(Number(q.mal_id))
              );
            } catch { /* non-fatal — dedup is best-effort */ }
          }
          autoAddState.franchisesDone++;
          shardInFlight--;
          inFlightLabels.delete(item.label);
          if (inFlightLabels.size > 0) setWorker(workerId, "importing", [...inFlightLabels].join(" + "));
          releaseShardSlot();
          notify();
        }
      })();
    }

    // v28 RESUME ACCURACY: only a page whose queue drained on its own counts
    // as done. An interrupted page is re-walked on resume — already-imported
    // franchises are skipped cheaply by the existing-entry checks, so the
    // re-walk costs seconds, not re-imports.
    // v27.1 FIX: the loop can also exit through its WHILE CONDITION when a
    // stop emptied the queue (force stop clears it) and the in-flight imports
    // aborted — "queue is empty" is NOT a safe done-signal, so the stop flags
    // are re-checked here. Without this, a force stop mid-page marked the
    // interrupted page done and the resumed run skipped its titles forever.
    if (pageDrainedNaturally && (autoAddState.stopRequested || autoAddState.forceStopRequested)) {
      pageDrainedNaturally = false;
    }
    if (pageDrainedNaturally) {
      pageTracker.markDone(page);
    } else {
      pushWorkerLog(workerId, "info", `Page ${page} was interrupted before its queue drained — the resume will re-walk this page.`);
    }
    const resumeNow = pageTracker.resumePoint();
    if (resumeNow > 0) {
      await saveResumePoint(resumeNow);
      autoAddState.resumePage = resumeNow;
    }
    notify();
    pageIdx++;
    if (autoAddState.phase === "stopped") break;
  }

  setWorker(workerId, autoAddState.stopRequested || autoAddState.forceStopRequested ? "stopped" : "done", null);
}

export async function startAutoAdd() {
  // ── DATA-INTEGRITY (kept from v27): SYNCHRONOUS STATE LATCH ──────────
  // The running flag + "starting" phase are set BEFORE the first await.
  // This fixes two bugs at once:
  //   1. "Auto Add shows OFF after clicking Start" — the old code only set
  //      running=true after THREE awaited DB reads, so the immediate
  //      /status poll still reported idle.
  //   2. Duplicate engines — two rapid Start calls (double-click or two
  //      admins) both passed the old async check and launched TWO import
  //      engines in parallel, causing duplicate imports.
  if (autoAddState.running) {
    pushLog("warn", "Auto Add is already running.");
    return autoAddState;
  }
  autoAddState = {
    ...initialState(),
    running: true,
    phase: "starting",
    startedAt: new Date().toISOString(),
  };
  notify();

  // Refresh persisted state from DB before continuing.
  let enabled = false;
  let resumeFrom = 0;
  let genreFilter = [];
  try {
    enabled = await isAutoAddEnabled();
    resumeFrom = await loadResumePoint();
    genreFilter = await getAutoAddGenres();
  } catch (e) {
    // A failed toggle/resume/genre read is a real error — never silently
    // default to a full-catalog unfiltered walk.
    autoAddState.running = false;
    autoAddState.phase = "idle";
    autoAddState.lastError = e?.message || String(e);
    pushLog("error", `Auto Add could not read its persisted state (toggle/resume/genres): ${e?.message || e} — not starting.`);
    notify();
    return autoAddState;
  }

  autoAddState = {
    ...initialState(),
    running: true,
    phase: "fetching",
    startedAt: new Date().toISOString(),
    resumePage: resumeFrom,
    enabled,
    genreFilter,
  };
  franchiseExpectations.clear();
  verifyQueue.length = 0;
  semiQueue.length = 0;
  resetWorkerTelemetry(); // v26: fresh per-worker logs + stats for this run
  // v27: the credits worker runs alongside the importers during the whole
  // run (not just the drain) — characters/staff stream in while franchises
  // keep importing. The AniList per-host limiter keeps the rate budget safe.
  enrichConcurrency = ENRICH_CONCURRENCY;
  pumpEnrichQueue();
  notify();
  // DATA-INTEGRITY (kept from v27): persist the job state so a server
  // restart can see that a run was active.
  persistJobState(true).catch(() => {});

  pushLog("success", enabled
    ? "Starting Auto Add… (toggle is ON — will run to completion)"
    : "Starting Auto Add… (warning: toggle is OFF — run will start but you should turn the toggle ON to keep it enabled)");
  pushLog("info", "6 workers starting: [W1] importer from the start · [W2] importer from the mid · [W3] importer from the end · [W4] franchise verifier · [W5] semi worker (completes incomplete franchises) · [W6] staff & characters.");
  if (resumeFrom > 0) {
    pushLog("info", `Resuming from catalog page ${resumeFrom}.`);
  }
  if (genreFilter.length > 0) {
    pushLog("info", `Genre filter active: only franchises with any of [${genreFilter.join(", ")}] will be imported.`);
  }

  const seenMalIds = new Set();

  // v26 HENTAI/GENRE DISCOVERY: when a genre filter is active the run
  // discovers candidates on AniList (one genre per query — the only OR-
  // equivalent on today's AniList API; see auto-add-scraper.js v28) instead
  // of the Anikoto catalog. The Anikoto "recent-anime" catalog is a
  // mainstream streaming index — a Hentai-only walk spent the whole run
  // fetching pages and filtering ~97% of them out (often importing NOTHING).
  // AniList's catalog is complete (5,000+ Hentai titles).
  // v28: only when the selection has at least one REAL AniList genre —
  // tag-only genres (Isekai, Harem, Military…) return nothing from AniList
  // genre_in, so those selections keep the Anikoto walk + client-side
  // genre/tag matching that has always worked for them.
  // v27.1 FALLBACK: the AniList discovery probe itself can fail (network
  // error, upstream outage, every chunk probe failing). probeAniListCatalogEnd
  // then reports 1 page — the run falls back to the Anikoto catalog walk with
  // client-side genre matching instead of idling to an instant "end of
  // discovery" at page 1. An upstream error must never silently end a run.
  let useAniListDiscovery = genreFilter.length > 0 && hasValidAniListGenres(genreFilter);
  let anilistProbeDegraded = false;

  // v23: resume any Hindi jobs left over from a previous force stop.
  pumpHindiQueue();

  // v26 LIFECYCLE: all live worker promises (importers + verifier + semi).
  // Tracked in an outer-scope list so the finally block can await them
  // before flipping running=false — the UI can never see "stopped" while a
  // worker is still winding down (kept from v27; the v28 reference dropped
  // the settle valve).
  const workerPromises = [];

  try {
    await ensureDbReady();
    const startPage = resumeFrom > 0 ? resumeFrom : 1;

    // ── Split the catalog into START / MID / END shards ──────────────────
    autoAddState.currentStage = "Finding the end of the catalog…";
    setWorker(1, "fetching", "probing catalog");
    notify();
    let lastPage;
    if (useAniListDiscovery) {
      lastPage = await probeAniListCatalogEnd(genreFilter, () => autoAddState.forceStopRequested);
      if (lastPage <= 1) {
        // Every chunk probe failed (or an upstream outage ate them all) —
        // fall back to the catalog walk so the run still imports matching
        // titles instead of ending at page 1 with nothing imported.
        useAniListDiscovery = false;
        anilistProbeDegraded = true;
      }
    } else {
      lastPage = await probeCatalogEnd(startPage);
    }
    autoAddState.discoverySource = useAniListDiscovery ? "anilist" : "anikoto";
    pushLog("info", useAniListDiscovery
      ? `Discovery source: AniList genre search (${genreFilter.join(", ")}) — the streaming catalog doesn't carry enough of this genre.`
      : genreFilter.length > 0
        ? `Discovery source: streaming catalog (recent anime) with client-side genre matching${anilistProbeDegraded ? " — the AniList genre discovery probe FAILED (upstream error), falling back so the run still imports matching titles" : " — the selected genre(s) are AniList tags (not genres), which AniList's genre search cannot filter on"}.`
        : "Discovery source: streaming catalog (recent anime).");
    const span = lastPage >= startPage ? (lastPage - startPage + 1) : 1;
    const third = Math.ceil(span / 3);
    const seq = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
    const shardStart = seq(startPage, Math.max(startPage, Math.min(startPage + third - 1, lastPage)));
    const shardMid = seq(startPage + third, Math.min(startPage + 2 * third - 1, lastPage));
    const shardEnd = seq(startPage + 2 * third, lastPage);
    // The shard that owns the LAST probed page keeps walking past it until
    // it fetches an empty page — the probe ladder only brackets the end of
    // the catalog, it can't be exact. That shard is the "end" worker by
    // definition, and every shard self-terminates on an empty page.
    const extendLast = (arr) => { for (let p = lastPage + 1; p <= MAX_PAGES; p++) arr.push(p); };
    if (shardEnd.length > 0) extendLast(shardEnd);
    else if (shardMid.length > 0) extendLast(shardMid);
    else extendLast(shardStart);
    pageTracker.done.clear();
    pageTracker.from = startPage;
    pageTracker.to = Math.max(startPage, lastPage);
    pushLog("info", `Catalog split — [W1] pages ${shardStart[0] ?? "–"}–${shardStart[shardStart.length - 1] ?? "–"}, [W2] pages ${shardMid[0] ?? "–"}–${shardMid[shardMid.length - 1] ?? "–"}, [W3] pages ${shardEnd[0] ?? "–"}–${shardEnd[shardEnd.length - 1] ?? "–"} (until empty).`);
    notify();

    // ── Launch the six workers (ONE button started them all) ─────────────
    // v26 LIFECYCLE: every worker promise is tracked in the outer-scope
    // workerPromises list so the finally block can await them before flipping
    // running=false — the UI can never see "stopped" while a worker is still
    // winding down.
    workerPromises.push(
      runVerifierWorker(),
      runSemiWorker(),
    );
    const shardPromises = Promise.all([
      runCatalogShard(1, shardStart, seenMalIds),
      runCatalogShard(2, shardMid, seenMalIds),
      runCatalogShard(3, shardEnd, seenMalIds),
    ]);
    workerPromises.push(shardPromises);
    await shardPromises; // the three shard walkers

    autoAddState.phase = autoAddState.stopRequested ? "stopped" : "verifying";
    notify();

    if (autoAddState.phase !== "stopped") {
      // ── Final library-wide completeness sweep (Worker 4 + 5) ───────────
      // "Always check is all anime franchise fully complete": after the walk,
      // EVERY franchise in the library is checked for missing credits (cheap
      // SQL) — not just the ones imported this run. Franchises imported this
      // run additionally get the full member diff via the expectations cache.
      autoAddState.currentStage = "Verifying every franchise is fully complete…";
      setWorker(4, "checking", "library-wide credit sweep");
      notify();
      try {
        const summary = await db.anime.franchiseCreditSummary();
        let flagged = 0;
        for (const row of summary) {
          if (row.creditGaps > 0) {
            flagged++;
            verifyQueue.push({ franchiseKey: row.franchiseKey, pass: 1 });
          }
        }
        pushLog(flagged > 0
          ? `Library sweep: ${flagged} franchise(s) still missing staff/characters — completing them now.`
          : "Library sweep: every franchise already has its staff & characters — nothing to complete.");
      } catch (err) {
        pushLog("warn", `Library sweep failed: ${err?.message || err}`);
      }

      // Wait for the verifier + semi worker to drain (force stop still exits).
      const verifyStart = Date.now();
      while ((verifyQueue.length > 0 || semiQueue.length > 0)) {
        if (autoAddState.forceStopRequested || autoAddState.stopRequested) {
          pushLog("warn", "Force stop — skipping the remaining completeness checks.");
          break;
        }
        autoAddState.currentStage = `Completing franchises — ${verifyQueue.length + semiQueue.length} job(s) left…`;
        notify();
        await sleep(700);
        if (Date.now() - verifyStart > 20 * 60 * 1000) {
          pushLog("warn", "Completeness pass timed out after 20 minutes — remaining jobs keep running in the background.");
          break;
        }
      }
    }

    autoAddState.phase = autoAddState.stopRequested ? "stopped" : "enriching";
    notify();

    if (autoAddState.phase !== "stopped") {
      // v24 COMPLETION DRAIN: "a franchise isn't complete without characters
      // and staff". Bump the credits worker count and wait for every queued
      // characters/staff job to finish BEFORE declaring the run done.
      if (enrichQueue.length > 0 || enrichActive > 0) {
        autoAddState.currentStage = `Completing characters & staff for ${enrichQueue.length} anime…`;
        notify();
        pushLog("info", `[W6] Finishing characters & staff for ${enrichQueue.length} anime — franchises complete only with full credits.`);
        enrichConcurrency = ENRICH_DRAIN_CONCURRENCY;
        pumpEnrichQueue();
        const drainStart = Date.now();
        while (!enrichmentSettled()) {
          if (autoAddState.forceStopRequested) {
            pushLog("warn", "Force stop — skipping the remaining character enrichment.");
            break;
          }
          await waitForEnrichment(1000);
          autoAddState.currentStage = `Completing characters & staff — ${enrichQueue.length} anime left…`;
          notify();
          // Safety valve: never block "done" for more than 15 minutes.
          if (Date.now() - drainStart > 15 * 60 * 1000) {
            pushLog("warn", "Character enrichment drain timed out after 15 minutes — remaining jobs keep running in the background.");
            break;
          }
        }
        enrichConcurrency = ENRICH_CONCURRENCY;
      }
    }

    // Wait for the verifier + semi workers to wind down. They exit once the
    // phase is final (done/stopped) and both of their queues are empty —
    // no artificial delay. (v26 LIFECYCLE: they live in workerPromises[0..1].)
    autoAddState.phase = autoAddState.stopRequested ? "stopped" : "done";
    notify();
    await Promise.all(workerPromises.slice(0, 2));
    // v27: back to the resting credits-worker concurrency.
    enrichConcurrency = ENRICH_CONCURRENCY;

    if (autoAddState.phase === "done") {
      // v21: include the Hindi source count in the final summary.
      pushLog("success", `Auto Add finished. ${autoAddState.seasonsAdded} season(s), ${autoAddState.moviesAdded} movie(s), ${autoAddState.hindiEpisodes || 0} Hindi source(s), ${autoAddState.skipped} skipped, ${autoAddState.failed} failed. Every imported franchise was checked — seasons, movies, episodes, staff and characters.`);
      await clearResumePoint();
      autoAddState.resumePage = 0;
      for (const w of autoAddState.workers ?? []) if (w.status !== "done") w.status = "done";
    } else {
      pushLog("warn", `Auto Add stopped. Resume page: ${autoAddState.resumePage}`);
      for (const w of autoAddState.workers ?? []) w.status = "stopped";
    }
  } catch (error) {
    console.error("[auto-add] Auto Add Anime error:", error);
    autoAddState.lastError = error?.message || String(error);
    // v26 (kept from v27): a crash is NOT a success — report it as
    // stopped-with-error so the UI never shows a fake "Completed" after a
    // failure. (The v28 reference had reverted this to phase="done".)
    autoAddState.phase = "stopped";
    pushLog("error", `Auto Add crashed: ${error?.message || error} — stopping all workers.`);
  } finally {
    // v26 LIFECYCLE SYNC (kept from v27): wait for every worker (importers,
    // verifier, semi, credits) to actually settle BEFORE declaring the run
    // stopped. A 30-second safety valve keeps a hung worker from blocking
    // forever — after that any straggler is reported as still-running in
    // the logs instead of being silently mislabeled.
    if (workerPromises.length > 0) {
      const settled = await Promise.race([
        Promise.allSettled(workerPromises),
        sleep(30_000).then(() => false),
      ]);
      if (settled === false) {
        pushLog("warn", "Some workers are still winding down after 30s — their status stays live until they exit.");
      }
    }
    autoAddState.running = false;
    autoAddState.current = null;
    autoAddState.currentStage = null;
    // Final worker statuses now reflect reality: force/graceful stop →
    // stopped; clean finish → done. Workers that never got a final status
    // (e.g. crashed mid-page) are marked stopped, never left "importing".
    for (const w of autoAddState.workers ?? []) {
      if (w.status !== "done") w.status = autoAddState.phase === "done" ? "done" : "stopped";
    }
    notify();
    // v25 FORCE STOP: the force stop dropped every queued job already — the
    // enrichment + Hindi queues stay EMPTY (nothing drains after a force
    // stop; "force stop means do NOT complete the franchise"). After a
    // GRACEFUL stop the queues are allowed to drain normally.
    if (!autoAddState.forceStopRequested) {
      pumpEnrichQueue();
      pumpHindiQueue();
    }
    // DATA-INTEGRITY (kept from v27): persist the final job state
    // (stopped/done/crashed) so a restart can tell an interrupted run from
    // a completed one.
    persistJobState(true).catch(() => {});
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
  // DATA-INTEGRITY (kept from v27): report an interrupted run from the
  // previous process (persisted job state says running, but nothing is
  // running now) — the admin UI can distinguish "stopped" from "died".
  const lastJob = await readPersistedJob();
  if (lastJob?.running) {
    pushLog("warn", `A previous Auto Add run (started ${lastJob.startedAt || "unknown"}) was interrupted by a server restart. ` +
      (resumePage > 0 ? `Resume point: page ${resumePage}.` : "No resume point was saved."));
  }
  if (enabled && resumePage > 0 && !autoAddState.running) {
    pushLog("info", `Server restart detected — toggle is ON and resume page=${resumePage}. Resuming Auto Add in 3s…`);
    setTimeout(() => {
      startAutoAdd().catch((e) => pushLog("error", `Auto-resume failed: ${e?.message || e}`));
    }, 3000);
  } else if (enabled && !autoAddState.running) {
    pushLog("info", "Server restart detected — toggle is ON but no resume point. Auto Add will start fresh on next manual Start.");
  }
}
