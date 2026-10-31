// =============================================================================
//  AniSaw metadata backfill — server/lib/backfill.js
// -----------------------------------------------------------------------------
//  v27.2 — SAFE FILTER-METADATA BACKFILL.
//
//  The library filters (Genres / Studio / Year / Season / Language) are
//  populated from the anime rows' own metadata. Franchise imports store
//  season as "" (the tool does not provide it) and some rows lack studio or
//  genres — so those anime were invisible to the Season/Studio filters.
//
//  This module fills ONLY the missing fields from AniList (by mal_id /
//  anilist_id) in a bounded background pass:
//    • NEVER overwrites a non-empty stored value — a failed or partial fetch
//      can never blank out valid saved metadata.
//    • Respects the shared AniList rate limiter (the same one the importer
//      uses) — one request per title, capped per pass.
//    • Runs at boot (never blocking the listen() call) and then hourly until
//      no rows are missing metadata.
// =============================================================================

import { getAniListByMalId, getAniListById } from "./scraper.js";

const BACKFILL_BATCH_SIZE = 120; // titles per pass (AniList budget per hour)
const BACKFILL_INTERVAL_MS = 60 * 60 * 1000; // hourly

let running = false;
let timer = null;

function isEmpty(v) {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

/** Rows missing filter metadata (season / season_year / studio / genres). */
async function findRowsMissingMetadata(client, limit) {
  const res = await client.execute({
    sql: `SELECT id, mal_id, anilist_id, title, season, season_year, studio, genres
          FROM animes
          WHERE (season IS NULL OR TRIM(season) = '')
             OR (season_year IS NULL)
             OR (studio IS NULL OR TRIM(studio) = '')
             OR (genres IS NULL OR genres = '' OR genres = '[]')
          ORDER BY updated_at DESC
          LIMIT ?`,
    args: [limit],
  }).catch(() => null);
  if (!res) return [];
  return res.rows.map((r) => ({
    id: String(r.id || ""),
    malId: r.mal_id ? Number(r.mal_id) : null,
    anilistId: r.anilist_id ? Number(r.anilist_id) : null,
    title: String(r.title || ""),
    season: r.season ? String(r.season) : "",
    seasonYear: r.season_year != null ? Number(r.season_year) : null,
    studio: r.studio ? String(r.studio) : "",
    genres: (() => { try { return JSON.parse(r.genres || "[]"); } catch { return []; } })(),
  })).filter((r) => r.malId || r.anilistId);
}

/** One bounded backfill pass. Returns { checked, updated, failed }. */
export async function runMetadataBackfillPass(client) {
  if (!client) return { checked: 0, updated: 0, failed: 0 };
  const rows = await findRowsMissingMetadata(client, BACKFILL_BATCH_SIZE);
  if (rows.length === 0) return { checked: 0, updated: 0, failed: 0 };
  let updated = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const meta = row.malId
        ? await getAniListByMalId(row.malId)
        : await getAniListById(row.anilistId);
      if (!meta) { failed++; continue; }
      // ── SAFE-FILL: only fields that are EMPTY get the provider value. ──
      const sets = [];
      const args = [];
      const season = String(meta.season || "").toUpperCase();
      if (isEmpty(row.season) && season) { sets.push("season = ?"); args.push(season); }
      const metaYear = Number(meta.year) || 0;
      if (row.seasonYear == null && metaYear) { sets.push("season_year = ?"); args.push(metaYear); }
      const studio = (meta.studios || [])[0] || "";
      if (isEmpty(row.studio) && studio) { sets.push("studio = ?"); args.push(studio); }
      const genres = Array.isArray(meta.genres) ? meta.genres.filter(Boolean) : [];
      if (isEmpty(row.genres) && genres.length > 0) { sets.push("genres = ?"); args.push(JSON.stringify(genres)); }
      if (sets.length === 0) continue; // nothing NEW to fill from this fetch
      sets.push("updated_at = ?");
      args.push(new Date().toISOString());
      args.push(row.id);
      await client.execute({ sql: `UPDATE animes SET ${sets.join(", ")} WHERE id = ?`, args });
      updated++;
    } catch {
      failed++; // transient upstream failure — next pass retries
    }
  }
  if (updated > 0 || failed > 0) {
    console.log(`[AniSaw backfill] filter metadata pass: ${updated} row(s) filled, ${failed} fetch failure(s), ${rows.length} checked.`);
  }
  return { checked: rows.length, updated, failed };
}

/** Start the bounded background backfill (boot + hourly). Never throws. */
export function startMetadataBackfill(client) {
  if (!client || timer) return;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      await runMetadataBackfillPass(client);
    } catch (err) {
      console.warn("[AniSaw backfill] pass failed:", err?.message || err);
    } finally {
      running = false;
    }
  };
  // First pass shortly after boot (give startup + auto-resume a head start).
  const kickoff = setTimeout(() => { void pass(); }, 20_000);
  kickoff.unref?.();
  timer = setInterval(() => { void pass(); }, BACKFILL_INTERVAL_MS);
  timer.unref?.();
}

export function stopMetadataBackfill() {
  if (timer) { clearInterval(timer); timer = null; }
}

export function isBackfillRunning() {
  return running;
}
