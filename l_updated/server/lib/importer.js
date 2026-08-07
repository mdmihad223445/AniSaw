// =============================================================================
//  MegaPlay importer service
// -----------------------------------------------------------------------------
//  High-level operations that the Ani AI chat commands trigger:
//
//    addAnimeByTitle(title)         → search → fetch metadata → probe → build
//    updateAnimeByTitle(title)      → find existing → re-probe → update episodes
//    updateAnimeById(animeId)       → re-probe one anime
//    updateAllAnime()               → batch update every anime in the DB
//
//  The result of every add/update is an Anisaw-shaped Anime object (with
//  nested seasons[parts[episodes[sources]]]) that the server can UPSERT into
//  the `animes` table and return to the frontend for commit.
//
//  The functions in this module never throw on a single anime failure —
//  they catch, log, and continue, returning an object with the errors so
//  the caller (Ani AI) can report them to the user.
// =============================================================================


import { searchAnimeCombined, getAniListByMalId, getSeasonsByMalId, getFranchiseEntriesByMalId, probeMegaPlayEpisodeCount, quickProbeMegaPlay, sleep, stripHtml, anilistToAnime } from "./scraper.js";
import { buildMegaPlayUrl, buildMegaPlayUrlAniList } from "./megaplay.js";
import { findAnikotoByMalId } from "./anikoto.js";

;
;
;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Build the nested seasons/parts/episodes tree for an anime given its MAL ID
 * and the available sub/dub episode counts.
 *
 * Anisaw's data model: seasons[] → parts[] → episodes[] → sources[]
 * For MegaPlay we only ever have one season + one part ("Episodes"), and
 * each episode has 1-2 sources (sub and/or dub), each pointing at the
 * MegaPlay embed URL.
 */
function buildSeasonsTree(anime) {
  const malId = anime.mal_id;
  const anilistId = anime.anilist_id;
  const subCount = Number(anime.is_sub) || 0;
  const dubCount = Number(anime.is_dub) || 0;
  if (subCount === 0 && dubCount === 0) return [];

  const idForUrl = malId || anilistId;
  if (!idForUrl) return [];

  const episodes = [];
  const maxEp = Math.max(subCount, dubCount);
  for (let n = 1; n <= maxEp; n++) {
    const sources = [];
    if (subCount > 0 && n <= subCount) {
      sources.push({
        language: "Japanese",
        kind: "external",
        url: malId
          ? buildMegaPlayUrl(malId, n, "sub")
          : buildMegaPlayUrlAniList(anilistId, n, "sub"),
        quality: "Auto",
      });
    }
    if (dubCount > 0 && n <= dubCount) {
      sources.push({
        language: "English",
        kind: "external",
        url: malId
          ? buildMegaPlayUrl(malId, n, "dub")
          : buildMegaPlayUrlAniList(anilistId, n, "dub"),
        quality: "Auto",
      });
    }
    episodes.push({
      id: `megaplay-${idForUrl}-ep-${n}`,
      title: `Episode ${n}`,
      number: n,
      synopsis: "",
      sources,
    });
  }

  return [
    {
      id: `megaplay-${idForUrl}-season-1`,
      title: "Season 1",
      number: 1,
      // Per-season IDs so the frontend merge logic can detect this season by
      // malId on re-import (matches the multi-season tree's behavior).
      malId: malId ? String(malId) : undefined,
      anilistId: anilistId ? String(anilistId) : undefined,
      parts: [
        {
          id: `megaplay-${idForUrl}-part-1`,
          title: "Episodes",
          episodes,
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// Part / Cour detection helpers
// ---------------------------------------------------------------------------
//
//  These functions detect when an anime's TV seasons are officially split
//  into multiple Parts or Cours (e.g. "Attack on Titan: Final Season Part 2",
//  "Dr. Stone: New World Part 2", "Spy × Family Part 2", "Mushoku Tensei
//  Season 2 Part 2"). When such a split is detected, the split entries are
//  grouped into ONE Season object with multiple Part children — matching the
//  Watch page's sidebar layout (Part 1 = no label, Part 2+ = "Part N" label).
//
//  The algorithm is ported from server/lib/franchise.js's
//  `analyzeSeasonTitle` + `assignSeasonAndPartNumbers`, adapted for the
//  importer's sequential season numbering (no gaps when MegaPlay is missing
//  a middle season).
//
//  CRITICAL: The website treats "Part N" and "Cour N" as the SAME concept.
//  Whether the metadata says "Part 2" or "Cour 2", the website renders
//  "Part 2". This is enforced here — both markers produce the same grouping.
//
//  NEVER split based on episode count. NEVER assume every 12 episodes = a new
//  Part. Only official metadata ("Part N" / "Cour N" in the AniList title)
//  triggers a split.
// ---------------------------------------------------------------------------

/**
 * Parse a TV entry's title for explicit Season / Part / Cour markers.
 *
 * Returns:
 *   explicitSeason  — Number when "Season N" / "Nth Season" is present, else null.
 *   explicitPart    — Number when "Part N" / "Cour N" / "Nth Cour" is present, else null.
 *   isSplitCour     — true when explicitPart >= 2 (this entry is a continuation
 *                     of a split-cour season, not a standalone new season).
 *
 * Ported from server/lib/franchise.js — kept in sync so both import paths
 * (Auto Add Anime via franchise.js, and Ani AI via importer.js) use the
 * EXACT same detection logic.
 */
function analyzeSeasonTitle(title) {
  const t = title || "";

  const seasonMatch = t.match(/\bseason\s+(\d+)\b/i);
  const ordinalSeasonMatch = t.match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i);
  const explicitSeason = seasonMatch
    ? Number(seasonMatch[1])
    : ordinalSeasonMatch
      ? Number(ordinalSeasonMatch[1])
      : null;

  const partMatch = t.match(/\bpart\s+(\d+)\b/i);
  const courMatch =
    t.match(/\bcour\s+(\d+)\b/i) ?? t.match(/\b(\d+)(?:st|nd|rd|th)\s+cour\b/i);
  const explicitPart = partMatch
    ? Number(partMatch[1])
    : courMatch
      ? Number(courMatch[1])
      : null;

  const isSplitCour = explicitPart !== null && explicitPart >= 2;

  return { explicitSeason, explicitPart, isSplitCour };
}

/**
 * Walk a chronologically-sorted list of TV entries and assign each one a
 * (season_number, part_number) pair.
 *
 * GROUPING RULES (identical to franchise.js's assignSeasonAndPartNumbers,
 * except season numbers are sequential — no gaps — so a missing middle
 * season on MegaPlay doesn't leave a hole in the selector):
 *
 *   • An entry is a CONTINUATION (same season, next part) when:
 *       - it has "Part N" / "Cour N" with N >= 2 (isSplitCour), OR
 *       - it has an explicit "Season N" that matches the current season
 *         number (handles "Mushoku Tensei Season 2 Part 1" → "Part 2"
 *         when there's no explicit Part marker but the season number
 *         matches — though in practice isSplitCour covers this).
 *
 *   • Otherwise it's a NEW season (increment season number, part = 1).
 *
 * Examples (chronological order):
 *   "Attack on Titan"                          → S1 P1
 *   "Attack on Titan Season 2"                 → S2 P1
 *   "Attack on Titan Season 3"                 → S3 P1
 *   "Attack on Titan: Final Season"            → S4 P1
 *   "Attack on Titan: Final Season Part 2"     → S4 P2
 *   "Attack on Titan: Final Season Part 3"     → S4 P3
 *
 *   "Dr. Stone"                                → S1 P1
 *   "Dr. Stone: Stone Wars"                    → S2 P1
 *   "Dr. Stone: New World"                     → S3 P1
 *   "Dr. Stone: New World Part 2"              → S3 P2
 *   "Dr. Stone: Science Future"                → S4 P1
 *   "Dr. Stone: Science Future Part 2"         → S4 P2
 *
 *   "Mushoku Tensei: Jobless Reincarnation"        → S1 P1
 *   "Mushoku Tensei: Jobless Reincarnation Part 2" → S1 P2
 *   "Mushoku Tensei ... Season 2 Part 1"           → S2 P1
 *   "Mushoku Tensei ... Season 2 Part 2"           → S2 P2
 *
 *   "Spy × Family"          → S1 P1
 *   "Spy × Family Part 2"   → S1 P2
 *   "Spy × Family Season 2" → S2 P1
 *
 * @param {Array<{title?, title_english?}>} nodes  Chronologically sorted TV entries
 * @returns {Array<typeof nodes[0] & {season_number, part_number}>}
 */
function assignSeasonAndPartNumbersForImporter(nodes) {
  const out = [];
  let currentSeason = 0;
  let currentPart = 0;

  for (const node of nodes) {
    const title = node.title_english || node.title || "";
    const info = analyzeSeasonTitle(title);

    const isContinuation =
      currentSeason > 0 &&
      (info.isSplitCour ||
        (info.explicitSeason !== null &&
          info.explicitSeason === currentSeason));

    if (isContinuation) {
      currentPart++;
    } else {
      // Sequential numbering — never jump to explicitSeason (avoids gaps
      // when MegaPlay is missing a middle season). This matches the
      // importer's existing behaviour where skipped seasons don't leave
      // holes in the selector.
      currentSeason++;
      currentPart = 1;
    }

    out.push({ ...node, season_number: currentSeason, part_number: currentPart });
  }

  return out;
}

/**
 * Extract a meaningful arc/subtitle name for a MULTI-PART season.
 *
 * For a multi-part season, the arcName is the common portion of the title
 * shared by all parts (with the franchise base stripped and "Part N" stripped).
 * Examples:
 *   "Attack on Titan: Final Season" (base "Attack on Titan") → "Final Season"
 *   "Dr. Stone: New World" (base "Dr. Stone")                → "New World"
 *   "Mushoku Tensei: ... Season 2 Part 1" (base "Mushoku...") → undefined (just "Season 2")
 *
 * For single-part seasons, use the existing extractArcName() instead.
 *
 * @param {string} firstEntryTitle  The full AniList title of the first part
 * @param {string} baseFranchiseTitle  The franchise's base title (S1's title)
 * @returns {string|undefined}  The arc name, or undefined if none.
 */
function extractMultiPartArcName(firstEntryTitle, baseFranchiseTitle) {
  let s = String(firstEntryTitle || "").trim();
  const base = String(baseFranchiseTitle || "").trim();

  // Step 1: Strip the franchise base title (case-insensitive prefix match).
  if (base && s.toLowerCase().startsWith(base.toLowerCase())) {
    s = s.slice(base.length);
  }

  // Step 2: Strip leading + trailing separator chars.
  s = s.replace(/^[\s:|\-—·•.]+/, "").trim();

  // Step 3: Strip trailing "Part N" / "Cour N" (the part marker is shown
  // separately by the sidebar — it's not part of the arc name). Use \s*
  // (not \s+) so we also match when "Part N" is the entire remaining string
  // (e.g. "Spy × Family Part 2" → base stripped → "Part 2" → stripped to "").
  s = s.replace(/\s*(?:part|cour)\s+\d+\s*$/i, "").trim();

  // Step 4: Strip trailing separators again.
  s = s.replace(/[\s:|\-—·•.]+$/, "").trim();

  // Step 5: If what's left is just "Season N" (redundant — the selector
  // already shows "Season N"), there's no arc name.
  if (!s || /^season\s+\d+$/i.test(s)) return undefined;

  return s;
}

/**
 * Extract the part number from a part ID string.
 * Part IDs have the format `megaplay-{malId}-part-{N}` (e.g.
 * `megaplay-40028-part-2`). Returns N, or 1 as fallback.
 */
function extractPartNumberFromId(partId) {
  const m = String(partId || "").match(/part-(\d+)/i);
  return m ? Number(m[1]) : 1;
}

/**
 * Find an existing season in the anime's seasons[] that contains a part with
 * the given malId. Checks both per-part malIds (new multi-part format) and
 * the season's own malId (legacy single-part format) for backwards compat.
 */
function findExistingSeasonByMalId(existingAnime, malId) {
  if (!existingAnime?.seasons || !malId) return undefined;
  const key = String(malId);
  return existingAnime.seasons.find(
    (s) => s && (
      // New format: part has its own malId
      (s.parts || []).some((p) => p.malId && String(p.malId) === key) ||
      // Legacy format: only the season has a malId
      (s.malId && String(s.malId) === key)
    )
  );
}



/**
 * Extract a meaningful arc/subtitle name from a season's full AniList title.
 *
 * Examples:
 *   ("Demon Slayer: Kimetsu no Yaiba Mugen Train Arc",
 *    "Demon Slayer: Kimetsu no Yaiba")                  → "Mugen Train Arc"
 *   ("My Hero Academia Season 2",
 *    "My Hero Academia")                                → ""  (Season N is redundant)
 *   ("Attack on Titan Final Season Part 2",
 *    "Attack on Titan")                                 → "Final Season Part 2"
 *   ("Solo Leveling Season 2 -Arise from the Shadow-",
 *    "Solo Leveling")                                   → "Arise from the Shadow"
 *   ("Demon Slayer: Kimetsu no Yaiba",
 *    "Demon Slayer: Kimetsu no Yaiba")                  → ""  (it's the base)
 *
 * @param {string} seasonTitle   Full AniList title of this season
 * @param {string} baseTitle     The franchise's base title (S1's title)
 * @param {number} seasonNumber  This season's number (1-indexed)
 * @returns {string}  The extracted arc name, or "" if none.
 */
function extractArcName(seasonTitle, baseTitle, seasonNumber) {
  if (!seasonTitle) return "";
  let s = String(seasonTitle).trim();
  const base = String(baseTitle || "").trim();

  // Step 1: Strip the base franchise title (case-insensitive, prefix match).
  if (base && s.toLowerCase().startsWith(base.toLowerCase())) {
    s = s.slice(base.length);
  }

  // Step 2: Strip any leading separator chars (:, -, —, |, ·, spaces).
  s = s.replace(/^[\s:|\-—·•·.]+/, "").trim();

  // Step 3: Strip leading "Season N" pattern ONLY. "Final Season",
  // "Part M", and other meaningful subtitles are kept — they're real arc
  // names that the user wants to see in the selector.
  s = s.replace(/^Season\s+\d+\s*[:\-—|]?\s*/i, "");

  // Step 4: Strip leading + trailing separator chars again (after the
  // Season N strip). Cleans up the dash in "-Arise from the Shadow-".
  s = s.replace(/^[\s:|\-—·•·.]+/, "").trim();
  s = s.replace(/[\s:|\-—·•·.]+$/, "").trim();

  // Step 5: If the season number is 1 and the remaining string equals the
  // base title (or is empty), there's no arc name — return "".
  if (seasonNumber === 1 && (!s || s.toLowerCase() === base.toLowerCase())) {
    return "";
  }

  return s;
}

/**
 * Build the episodes array for ONE part, given the part's MAL ID and the
 * sub/dub episode counts probed from MegaPlay.
 *
 * Each episode has 1-2 sources (Japanese sub + English dub), each pointing
 * at the MegaPlay embed URL for this part's MAL ID + episode number.
 *
 * Episode numbers RESET per part (Part 1: 1..N, Part 2: 1..M, ...) — this
 * matches the Watch page sidebar design where each Part's grid starts at 1.
 *
 * @param {number|string} malId       This part's MAL ID
 * @param {number|string} anilistId   This part's AniList ID (fallback for URL)
 * @param {number} subCount           Number of sub episodes MegaPlay has
 * @param {number} dubCount           Number of dub episodes MegaPlay has
 * @returns {Array<{id, title, number, synopsis, sources}>}
 */
function buildEpisodesForPart(malId, anilistId, subCount, dubCount) {
  const maxEp = Math.max(Number(subCount) || 0, Number(dubCount) || 0);
  const idForUrl = malId || anilistId;
  if (!idForUrl || maxEp === 0) return [];

  const episodes = [];
  for (let n = 1; n <= maxEp; n++) {
    const sources = [];
    if (subCount > 0 && n <= subCount) {
      sources.push({
        language: "Japanese",
        kind: "external",
        url: malId
          ? buildMegaPlayUrl(malId, n, "sub")
          : buildMegaPlayUrlAniList(anilistId, n, "sub"),
        quality: "Auto",
      });
    }
    if (dubCount > 0 && n <= dubCount) {
      sources.push({
        language: "English",
        kind: "external",
        url: malId
          ? buildMegaPlayUrl(malId, n, "dub")
          : buildMegaPlayUrlAniList(anilistId, n, "dub"),
        quality: "Auto",
      });
    }
    episodes.push({
      id: `megaplay-${idForUrl}-ep-${n}`,
      title: `Episode ${n}`,
      number: n,
      synopsis: "",
      sources,
    });
  }
  return episodes;
}

/**
 * Build a MULTI-season tree for a TV series, with automatic Part / Cour
 * detection.
 *
 * Each entry in `seasonsData` is a TV season discovered via AniList's
 * PREQUEL/SEQUEL chain (getSeasonsByMalId). This function:
 *
 *   1. Runs `assignSeasonAndPartNumbersForImporter` on the chronologically-
 *      sorted entries to detect official Part/Cour splits.
 *   2. Groups entries by their assigned `season_number` — split-cour entries
 *      (e.g. "Final Season" + "Final Season Part 2" + "Final Season Part 3")
 *      become ONE Season object with multiple Part children.
 *   3. Each Part carries its own `malId` / `anilistId` so updateAnime() can
 *      re-probe each part independently.
 *
 * This is what powers:
 *   • "add Solo Leveling" → one catalog entry, two TV seasons (S1, S2)
 *   • "add Attack on Titan" → S1, S2, S3, S4(Final Season) with Parts 1-3
 *   • "add Dr. Stone" → S1, S2(Stone Wars), S3(New World P1+P2), S4(Science Future P1+P2)
 *
 * SEASON TITLES: Each season's `title` is always `"Season N"` (clean). The
 * optional `arcName` field carries any meaningful subtitle extracted from
 * the original AniList title. For multi-part seasons, the arcName is the
 * common portion shared by all parts (e.g. "Final Season", "New World").
 * For single-part seasons, the arcName is extracted from the single entry's
 * title (e.g. "Mugen Train Arc").
 *
 * PART TITLES: Part 1's title is "Episodes" (hidden in the sidebar — the
 * first part never shows a label). Part 2+ titles are "Part 2", "Part 3", etc.
 * This matches the Watch page sidebar design exactly.
 *
 * @param {Array<{mal_id, anilist_id, title, is_sub, is_dub, season_number?}>} seasonsData
 * @param {object} [opts]
 * @param {string} [opts.baseFranchiseTitle]  The TV series' base title (S1's title). Used to extract arc names.
 * @returns {Array<Season>}  one Season per group, each with 1+ Parts
 */
function buildMultiSeasonTree(seasonsData, opts = {}) {
  const baseFranchiseTitle = opts.baseFranchiseTitle || "";

  // Step 1: Filter out entries with no playable episodes, then run
  // Part/Cour detection on the survivors.
  const playable = seasonsData.filter(
    (s) => (Number(s.is_sub) || 0) > 0 || (Number(s.is_dub) || 0) > 0
  );
  if (playable.length === 0) return [];

  // assignSeasonAndPartNumbersForImporter reads `title_english || title` from
  // each node and assigns (season_number, part_number). The season_number
  // from seasonsData (assigned by addAnimeWithSeasons) is IGNORED — the
  // detection algorithm recomputes it so split-cour entries are grouped
  // correctly.
  const assigned = assignSeasonAndPartNumbersForImporter(playable);

  // Step 2: Group entries by season_number. Preserve chronological order
  // within each group (entries are already sorted by year from
  // getSeasonsByMalId).
  const bySeason = new Map();
  for (const entry of assigned) {
    const sn = Number(entry.season_number) || 1;
    if (!bySeason.has(sn)) bySeason.set(sn, []);
    bySeason.get(sn).push(entry);
  }

  // Step 3: Build one Season per group, with 1+ Parts.
  const seasons = [];
  for (const [sn, entries] of bySeason) {
    // Sort parts by part_number (they should already be in order, but
    // be defensive).
    entries.sort((a, b) => (Number(a.part_number) || 1) - (Number(b.part_number) || 1));

    const isMultiPart = entries.length > 1;
    const firstEntry = entries[0];
    const firstMalId = firstEntry.mal_id;
    const firstAnilistId = firstEntry.anilist_id;

    // Build each Part. Each part has its own malId/anilistId and its own
    // episode list (episode numbers reset per part: 1..N).
    const parts = entries.map((entry) => {
      const malId = entry.mal_id;
      const anilistId = entry.anilist_id;
      const subCount = Number(entry.is_sub) || 0;
      const dubCount = Number(entry.is_dub) || 0;
      const pn = Number(entry.part_number) || 1;
      const idForUrl = malId || anilistId;

      const episodes = buildEpisodesForPart(malId, anilistId, subCount, dubCount);

      return {
        id: `megaplay-${idForUrl}-part-${pn}`,
        // Part 1's title is "Episodes" (the sidebar hides the label for the
        // first part). Part 2+ titles are "Part 2", "Part 3", etc.
        title: pn > 1 ? `Part ${pn}` : "Episodes",
        // Per-part MAL/AniList IDs so updateAnime() can re-probe each part
        // independently. This is ESSENTIAL for multi-part seasons — without
        // it, re-probing would only check Part 1's MAL ID.
        malId: malId ? String(malId) : undefined,
        anilistId: anilistId ? String(anilistId) : undefined,
        episodes,
      };
    });

    // Extract the arc name.
    // For multi-part seasons: use extractMultiPartArcName (strips "Part N",
    // keeps "Final Season" / "New World").
    // For single-part seasons: use extractArcName (preserves existing
    // behaviour — e.g. "Mugen Train Arc" from Demon Slayer S2).
    const arcName = isMultiPart
      ? extractMultiPartArcName(firstEntry.title || firstEntry.title_english, baseFranchiseTitle)
      : (extractArcName(firstEntry.title, baseFranchiseTitle, sn) || undefined);

    seasons.push({
      id: `megaplay-${firstMalId || firstAnilistId}-season-${sn}`,
      // CLEAN title — always "Season N". No anime title prefix, no arc name.
      // The Watch page renders arcName on a separate line below.
      title: `Season ${sn}`,
      number: sn,
      // Optional arc name (e.g. "Final Season", "Mugen Train Arc").
      // undefined → no second line in the selector.
      arcName,
      // The Season's malId is the FIRST part's malId. This is used by the
      // frontend's mergeSeasons() to match seasons by malId on re-import,
      // and by updateAnime() to detect multi-season anime. Each individual
      // Part also carries its own malId for independent re-probing.
      malId: firstMalId ? String(firstMalId) : undefined,
      anilistId: firstAnilistId ? String(firstAnilistId) : undefined,
      parts,
    });
  }

  // Sort seasons by number so the selector shows them in order.
  seasons.sort((a, b) => a.number - b.number);
  return seasons;
}


/**
 * Convert a MegaPlay/AniList anime object (snake_case fields from our scraper)
 * into the Anisaw Anime shape (camelCase, nested seasons[]).
 *
 * `existingAnime` (optional) is the previously-stored Anisaw Anime — we
 * preserve its id so the UPSERT updates the same row instead of creating
 * a duplicate.
 */
function toAnisawAnime(scraperAnime, existingAnime = null) {
  const id =
    existingAnime?.id ||
    (scraperAnime.mal_id ? `megaplay-mal-${scraperAnime.mal_id}` : `megaplay-ani-${scraperAnime.anilist_id}`);

  // Determine season number — for MegaPlay we always use 1 since MegaPlay
  // keys episodes linearly by MAL ID + episode number, not by season.
  const seasonYear = Number(scraperAnime.year) || undefined;

  return {
    id,
    anilistId: scraperAnime.anilist_id ? String(scraperAnime.anilist_id) : (existingAnime?.anilistId || undefined),
    malId: scraperAnime.mal_id ? String(scraperAnime.mal_id) : (existingAnime?.malId || undefined),
    format: scraperAnime.format || existingAnime?.format || "TV",
    season: scraperAnime.season || existingAnime?.season || "",
    seasonYear: seasonYear || existingAnime?.seasonYear,
    parentSeriesId: existingAnime?.parentSeriesId,
    title: scraperAnime.title_english || scraperAnime.title || existingAnime?.title || "Unknown",
    year: Number(scraperAnime.year) || existingAnime?.year || new Date().getFullYear(),
    studio: (scraperAnime.studios && scraperAnime.studios[0]) || existingAnime?.studio || "",
    genre: (scraperAnime.genres && scraperAnime.genres[0]) || existingAnime?.genre || "Action",
    genres: scraperAnime.genres?.length ? scraperAnime.genres : (existingAnime?.genres || ["Action"]),
    tags: existingAnime?.tags || [],
    rating: Number(scraperAnime.score) || existingAnime?.rating || 0,
    status: scraperAnime.status || existingAnime?.status || "",
    poster: scraperAnime.poster || existingAnime?.poster || "",
    banner: scraperAnime.banner || existingAnime?.banner || "",
    synopsis: scraperAnime.description || existingAnime?.synopsis || "",
    // v17: No-downgrade rule — never overwrite complete data with partial.
    staff: (scraperAnime.staff?.length ?? 0) >= (existingAnime?.staff?.length ?? 0)
      ? (scraperAnime.staff?.length ? scraperAnime.staff : (existingAnime?.staff || []))
      : (existingAnime?.staff || []),
    characters: (scraperAnime.characters?.length ?? 0) >= (existingAnime?.characters?.length ?? 0)
      ? (scraperAnime.characters?.length ? scraperAnime.characters : (existingAnime?.characters || []))
      : (existingAnime?.characters || []),
    seasons: buildSeasonsTree(scraperAnime),
  };
}

// ---------------------------------------------------------------------------
// addAnimeByTitle — the main "Add <title>" workflow
// ---------------------------------------------------------------------------

/**
 * Add an anime by title. Workflow:
 *   1. Search Jikan/AniList → resolve MAL ID
 *   2. Get full AniList metadata (incl. characters + staff)
 *   3. Probe MegaPlay for the real sub + dub episode counts
//    4. Build the nested seasons[] tree with MegaPlay sources
 *   5. Return the Anisaw-shaped Anime object
 *
 * @param {string} title  Anime title to search for
 * @param {object} options
 * @param {Function} options.onProgress  optional progress callback
 * @returns {Promise<{ ok, anime?, seasonsAdded?, error? }>}
 */
async function addAnimeByTitle(title, options = {}) {
  const onProgress = options.onProgress || (() => {});
  const started = Date.now();

  onProgress(`Searching for "${title}" on Jikan/AniList…`);
  const results = await searchAnimeCombined(title);
  if (results.length === 0) {
    return { ok: false, error: `"${title}" not found on MyAnimeList or AniList.` };
  }

  // Pick the best match — exact title > exact english > exact romaji > first
  const titleLower = title.toLowerCase();
  const match =
    results.find((r) => (r.title || "").toLowerCase() === titleLower) ||
    results.find((r) => (r.title_english || "").toLowerCase() === titleLower) ||
    results.find((r) => (r.title_romaji || "").toLowerCase() === titleLower) ||
    results[0];

  if (!match?.mal_id) {
    return { ok: false, error: `Couldn't resolve a MAL ID for "${title}" — MegaPlay needs one to stream.` };
  }

  onProgress(`Fetching full AniList metadata for "${match.title}" (mal:${match.mal_id})…`);
  let anilistData = null;
  try {
    anilistData = await getAniListByMalId(match.mal_id);
  } catch (e) {
    onProgress(`AniList fetch failed: ${e.message}. Continuing with search result.`);
  }
  const merged = anilistData || match;

  onProgress(`Probing MegaPlay for sub + dub episode counts (this can take 10-30s)…`);
  const [subCount, dubCount] = await Promise.all([
    probeMegaPlayEpisodeCount(match.mal_id, "sub").catch(() => 0),
    probeMegaPlayEpisodeCount(match.mal_id, "dub").catch(() => 0),
  ]);

  if (subCount === 0 && dubCount === 0) {
    return {
      ok: false,
      error: `MegaPlay doesn't have "${match.title}" in any language. Not added.`,
    };
  }

  const enriched = {
    ...merged,
    is_sub: subCount,
    is_dub: dubCount,
    episodes_count: Math.max(subCount, dubCount),
  };

  const anime = toAnisawAnime(enriched, null);
  const elapsedMs = Date.now() - started;

  return {
    ok: true,
    anime,
    subCount,
    dubCount,
    episodeCount: Math.max(subCount, dubCount),
    elapsedMs,
  };
}

// ---------------------------------------------------------------------------
// addAnimeWithSeasons — add an anime AND its TV sequel seasons as ONE record
// (Naruto → Naruto Shippuden → Boruto all under the same catalog entry)
// ---------------------------------------------------------------------------

/**
 * Add an anime plus its TV sequel/prequel chain as ONE catalog record with
 * multiple Season entries inside its `seasons[]` tree.
 *
 * Workflow:
 *   1. Search Jikan/AniList → resolve MAL ID
 *   2. Get the season chain via getSeasonsByMalId() — only TV-format entries
 *      are returned (movies/OVAs/specials are excluded by the scraper).
 *      If the main anime is itself a MOVIE/OVA/SPECIAL, the chain is just
 *      [main] and the resulting anime is a standalone single-season record.
 *   3. For every TV season in the chain:
 *        - Quick-probe MegaPlay (skip seasons MegaPlay doesn't have)
 *        - Full episode-count probe for sub + dub independently
 *        - Fetch full AniList metadata (poster, staff, characters) — the
 *          FIRST available TV season's metadata is used as the base for
 *          the anime record (poster, banner, synopsis, staff, characters).
 *   4. Build ONE Anime object with:
 *        - id = `megaplay-mal-{firstSeasonMalId}` (stable across re-imports)
 *        - malId = first TV season's MAL ID (so the catalog entry is stable)
 *        - seasons[] = one Season per TV season found on MegaPlay, each with
 *          its own malId/anilistId, episode list, and sub/dub sources
 *   5. Return `{ animes: [singleAnime] }` so the frontend's mergeAnime can
 *      match it against the existing catalog entry (by base malId OR by any
 *      season's malId) and smart-merge the seasons[] tree.
 *
 * Movies/OVAs/specials are NEVER grouped into a TV series' season selector.
 * They are returned as standalone single-season anime records with their own
 * catalog entry, poster, and watch page. This is enforced by
 * getSeasonsByMalId() which returns `[main]` only when the main anime is
 * not TV format.
 *
 * @returns {Promise<{ ok, animes: Anime[], seasonsFound, seasonsAdded, totalEpisodes, error? }>}
 */
// ---------------------------------------------------------------------------
// pickFranchiseRoot — choose the correct franchise root from search results
// ---------------------------------------------------------------------------
//
//  PROBLEM: AniList/Jikan search rankings often return a MOVIE, OVA, or
//  sequel season as the top result for a franchise name. For example,
//  searching "demon slayer" returns:
//    1. Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train (MOVIE)
//    2. Demon Slayer: Kimetsu no Yaiba (TV)
//    3. Demon Slayer: Kimetsu no Yaiba Mugen Train Arc (TV)
//    ...
//
//  If the importer blindly uses results[0] (or only matches by exact title),
//  it picks the MOVIE as the franchise root — which means:
//    • The "season chain" walk starts from the movie and finds nothing
//      (because getSeasonsByMalId returns [main] for non-TV formats).
//    • No TV seasons are discovered.
//    • No franchise movies are discovered (the movie IS the root).
//    • The user sees only one entry in the catalog.
//
//  SOLUTION: This function picks the BEST franchise root from the search
//  results using a deterministic priority order that works for ANY franchise:
//
//    1. TV format preferred (MOVIE/OVA/ONA/SPECIAL only when no TV exists).
//       This guarantees we start from a real TV series when one exists, so
//       the season chain walk can find all sequel seasons.
//
//    2. Among TV results, prefer the one whose title best matches the user's
//       query — exact title > exact english title > title starts with query.
//       This handles "add demon slayer" picking "Demon Slayer: Kimetsu no
//       Yaiba" (the original TV series) over "Demon Slayer: Mugen Train Arc"
//       (a sequel season).
//
//    3. Among equally-good title matches, prefer the EARLIEST year. The
//       first season of a TV series is almost always the oldest entry, so
//       this picks S1 over S2/S3/S4.
//
//    4. Last resort: results[0]. Only used when no TV result exists AND no
//       title-match heuristic fired (e.g. a single movie with no TV series).
//
//  This is a GENERIC algorithm — no anime-specific hardcoding. It works for
//  Demon Slayer, Black Clover, One Piece, Naruto, Bleach, Dragon Ball, My
//  Hero Academia, Fate, Monogatari, Gundam, Pokémon, Detective Conan,
//  Digimon, Love Live, Violet Evergarden, Madoka Magica, and any future
//  franchise.
//
function pickFranchiseRoot(results, userQuery) {
  if (!results || results.length === 0) return null;
  const q = String(userQuery || "").toLowerCase().trim();

  // Helper: score a result by how well its title matches the user's query.
  // Lower score = better match. 0 = exact, 1 = starts-with, 2 = contains,
  // 3 = no match.
  function titleScore(r) {
    const title = String(r.title || "").toLowerCase();
    const english = String(r.title_english || "").toLowerCase();
    const romaji = String(r.title_romaji || "").toLowerCase();
    if (title === q || english === q || romaji === q) return 0;
    if (title.startsWith(q) || english.startsWith(q) || romaji.startsWith(q)) return 1;
    if (title.includes(q) || english.includes(q) || romaji.includes(q)) return 2;
    return 3;
  }

  // Helper: parse year (returns Infinity for unknown so it sorts last).
  function yearOf(r) {
    const y = Number(r.year);
    return Number.isFinite(y) && y > 1900 ? y : Infinity;
  }

  // Step 1: Filter to TV format results. If we have any, the root MUST be a
  // TV series — never a movie/OVA/special.
  const tvResults = results.filter((r) => (r.format || "").toUpperCase() === "TV");

  // Step 2: If we have TV results, pick the best one.
  if (tvResults.length > 0) {
    const sorted = tvResults.sort((a, b) => {
      const sa = titleScore(a);
      const sb = titleScore(b);
      if (sa !== sb) return sa - sb;          // better title match first
      return yearOf(a) - yearOf(b);           // then earliest year
    });
    return sorted[0];
  }

  // Step 3: No TV results. Fall back to the best non-TV result by title
  // match, then by year. This handles "add sword of the wizard king" (a
  // movie with no TV series) — we still pick the best-matching movie.
  const nonTvSorted = results.slice().sort((a, b) => {
    const sa = titleScore(a);
    const sb = titleScore(b);
    if (sa !== sb) return sa - sb;
    return yearOf(a) - yearOf(b);
  });
  return nonTvSorted[0] || results[0];
}

// ---------------------------------------------------------------------------
// buildStandaloneAnime — build a fully-populated anime record for any entry
// ---------------------------------------------------------------------------
//
//  Used for MOVIE / OVA / ONA / SPECIAL entries (and as a fallback for TV
//  when the season chain fails). Each call:
//    1. Fetches FULL AniList metadata via getAniListByMalId(malId) — this
//       includes poster, banner, synopsis, genres, studios, staff (with
//       images + descriptions), characters (with VAs), status, score, year.
//    2. DEEP-MERGES with `baseMeta` (the cached relation-node metadata from
//       getFranchiseEntriesByMalId) so EVERY field has a non-empty value
//       whenever ANY source provided one. This is the FIX for the movie
//       metadata bug — previously a failed AniList re-fetch would leave
//       poster/banner/synopsis empty even though the BFS had already
//       fetched them in the relation node.
//    3. Probes MegaPlay for sub + dub episode counts.
//    4. Builds a single-season seasons[] tree with the MegaPlay sources.
//
//  This guarantees the resulting anime record has ALL available metadata —
//  no empty poster, no empty synopsis, no missing staff/characters. If
//  AniList has the data, we use it; if AniList is down, the cached
//  relation-node metadata fills in poster/banner/synopsis/genres/studios.
//
//  `formatOverride` lets the caller force a specific format (e.g. "MOVIE")
//  even when the search result's format is missing or wrong.
//
async function buildStandaloneAnime(malId, baseMeta, formatOverride, onProgress) {
  if (!malId) return null;

  // Step 1: Fetch full AniList metadata. Falls back to baseMeta on failure.
  let fullMeta = null;
  try {
    fullMeta = await getAniListByMalId(malId);
  } catch (e) {
    if (onProgress) onProgress(`AniList metadata fetch failed for mal:${malId}: ${e.message}. Using cached relation-node metadata.`);
  }

  // Step 2: DEEP-MERGE fullMeta over baseMeta. Prefer non-empty values from
  // either source — this ensures the movie record always has a poster,
  // banner, and synopsis even when the re-fetch fails (rate-limit 429).
  // fullMeta is authoritative when it has data; baseMeta fills the gaps.
  const base = baseMeta || {};
  const full = fullMeta || {};
  const meta = {
    ...base,
    ...full,
    // For array fields, prefer the longer (more complete) array.
    genres: (full.genres?.length ? full.genres : base.genres) || [],
    studios: (full.studios?.length ? full.studios : base.studios) || [],
    staff: full.staff?.length ? full.staff : (base.staff || []),
    characters: full.characters?.length ? full.characters : (base.characters || []),
    // For scalar fields, prefer the non-empty value from fullMeta, fall
    // back to baseMeta.
    poster: full.poster || base.poster || "",
    banner: full.banner || base.banner || full.poster || base.poster || "",
    description: full.description || base.description || "",
    title: full.title_english || full.title || base.title || "Unknown",
    title_english: full.title_english || base.title_english || full.title || base.title || "",
    year: full.year || base.year || "",
    season: full.season || base.season || "",
    status: full.status || base.status || "",
    score: Number(full.score) || Number(base.score) || 0,
    duration: full.duration || base.duration || "",
    anilist_id: full.anilist_id || base.anilist_id,
  };

  // Step 3: Probe MegaPlay for sub + dub episode counts.
  const [hasSub, hasDub] = await Promise.all([
    quickProbeMegaPlay(malId, "sub").catch(() => true),
    quickProbeMegaPlay(malId, "dub").catch(() => false),
  ]);
  const [subCount, dubCount] = await Promise.all([
    hasSub ? probeMegaPlayEpisodeCount(malId, "sub").catch(() => 0) : Promise.resolve(0),
    hasDub ? probeMegaPlayEpisodeCount(malId, "dub").catch(() => 0) : Promise.resolve(0),
  ]);

  if (subCount === 0 && dubCount === 0) {
    return null; // MegaPlay doesn't have this anime — caller will skip it
  }

  // Step 4: Build the single-season tree with MegaPlay sources.
  const seasonsTree = buildSeasonsTree({
    ...meta,
    mal_id: malId,
    anilist_id: meta.anilist_id,
    is_sub: subCount,
    is_dub: dubCount,
  });

  // Step 5: Assemble the fully-populated anime record. Every metadata field
  // is filled from the deep-merged `meta` (full AniList data when available,
  // cached relation-node data as fallback). Empty strings ONLY when neither
  // source had the data.
  return {
    id: `megaplay-mal-${malId}`,
    anilistId: meta.anilist_id ? String(meta.anilist_id) : undefined,
    malId: String(malId),
    format: formatOverride || meta.format || "TV",
    season: meta.season || "",
    seasonYear: Number(meta.year) || undefined,
    title: meta.title_english || meta.title || baseMeta?.title || "Unknown",
    year: Number(meta.year) || new Date().getFullYear(),
    studio: (meta.studios && meta.studios[0]) || "",
    genre: (meta.genres && meta.genres[0]) || "Action",
    genres: meta.genres?.length ? meta.genres : ["Action"],
    tags: [],
    rating: Number(meta.score) || 0,
    status: meta.status || "",
    poster: meta.poster || "",
    banner: meta.banner || meta.poster || "",
    synopsis: meta.description || "",
    staff: meta.staff?.length ? meta.staff : [],
    characters: meta.characters?.length ? meta.characters : [],
    seasons: seasonsTree,
  };
}

// ---------------------------------------------------------------------------
// addAnimeWithSeasons — add an anime AND its TV sequel seasons as ONE record
// (Naruto → Naruto Shippuden → Boruto all under the same catalog entry)
// PLUS every franchise MOVIE as standalone catalog entries.
// ---------------------------------------------------------------------------

/**
 * Add an anime plus its TV sequel/prequel chain as ONE catalog record with
 * multiple Season entries inside its `seasons[]` tree, PLUS every franchise
 * MOVIE as a separate standalone catalog entry.
 *
 * WORKFLOW:
 *   1. Search Jikan/AniList → resolve a list of candidate MAL IDs.
 *   2. pickFranchiseRoot() chooses the correct root — prefers TV format,
 *      then earliest year, then best title match. NEVER picks a MOVIE as
 *      the root when a TV series exists.
 *   3. getSeasonsByMalId() walks the AniList PREQUEL/SEQUEL chain from the
 *      root. Only TV-format entries are returned (movies/OVAs/specials are
 *      excluded by the scraper). If the root is itself a MOVIE/OVA/SPECIAL,
 *      the chain is just [root] and the resulting anime is a standalone
 *      single-season record.
 *   4. For every TV season in the chain:
 *        - Quick-probe MegaPlay (skip seasons MegaPlay doesn't have)
 *        - Full episode-count probe for sub + dub independently
 *        - Fetch full AniList metadata (poster, staff, characters) — the
 *          FIRST available TV season's metadata is used as the base for
 *          the anime record.
 *   5. Build ONE TV Anime object with:
 *        - id = `megaplay-mal-{firstSeasonMalId}` (stable across re-imports)
 *        - malId = first TV season's MAL ID
 *        - seasons[] = one Season per TV season, each with its own malId,
 *          episode list, sub/dub sources, and extracted arcName
 *   6. FRANCHISE NON-TV DISCOVERY: Walk the full AniList relation graph from
 *      the TV root via getFranchiseEntriesByMalId(). For every non-TV entry
 *      (MOVIE / OVA / ONA / SPECIAL) MegaPlay has, build a STANDALONE
 *      single-season Anime record with FULL AniList metadata (poster, banner,
 *      synopsis, staff, characters, genres, etc.). Non-TV entries never
 *      appear inside the TV series' Season Selector — they get their own
 *      catalog entry.
 *   7. Return `{ animes: [tvAnime, ...movieAnimes] }` so the frontend's
 *      mergeAnime creates separate catalog entries for each.
 *
 * Movies/OVAs/specials are NEVER grouped into a TV series' season selector.
 * They are returned as standalone single-season anime records with their own
 * catalog entry, poster, and watch page. This is enforced by
 * getSeasonsByMalId() which returns `[main]` only when the main anime is
 * not TV format, and by the franchise movie discovery loop which builds
 * each movie as its own Anime record.
 *
 * @returns {Promise<{ ok, animes: Anime[], seasonsFound, seasonsAdded, moviesFound, moviesAdded, totalEpisodes, error? }>}
 */
async function addAnimeWithSeasons(title, options = {}) {
  const onProgress = options.onProgress || (() => {});
  const started = Date.now();

  // ─── Step 1: Search ──────────────────────────────────────────────────
  onProgress(`Searching for "${title}"…`);
  const results = await searchAnimeCombined(title);
  if (results.length === 0) {
    return { ok: false, error: `"${title}" not found.` };
  }

  // ─── Step 2: Pick the franchise root ─────────────────────────────────
  // This is the FIX for "wrong franchise root" — never pick a MOVIE when a
  // TV series exists in the search results.
  const match = pickFranchiseRoot(results, title);
  if (!match?.mal_id) {
    return { ok: false, error: `Couldn't resolve a MAL ID for "${title}".` };
  }
  onProgress(`Franchise root: "${match.title}" (mal:${match.mal_id}, format:${match.format || "unknown"})`);

  // ─── Step 3: Build the TV season chain ───────────────────────────────
  onProgress(`Fetching season chain from AniList (S1 → S2 → ...)…`);
  let seasons = [];
  try {
    seasons = await getSeasonsByMalId(match.mal_id);
  } catch (e) {
    onProgress(`Season chain fetch failed: ${e.message}. Adding as a single season.`);
  }
  if (!seasons.length) seasons = [match];

  // ─── Step 4: Probe every TV season on MegaPlay ───────────────────────
  // Seasons MegaPlay doesn't have are silently skipped — the resulting
  // anime only contains seasons that have at least one playable episode.
  const seasonsData = [];
  let totalEps = 0;
  let baseAnimeMeta = null; // metadata (poster/synopsis/staff/chars) for the catalog entry

  for (let i = 0; i < seasons.length; i++) {
    const season = seasons[i];
    if (!season?.mal_id) continue;

    onProgress(`[${i + 1}/${seasons.length}] Probing MegaPlay for "${season.title}" (mal:${season.mal_id})…`);

    // Quick probe first to skip anime MegaPlay doesn't have at all
    const [hasSub, hasDub] = await Promise.all([
      quickProbeMegaPlay(season.mal_id, "sub").catch(() => true),
      quickProbeMegaPlay(season.mal_id, "dub").catch(() => false),
    ]);

    if (!hasSub && !hasDub) {
      onProgress(`[${i + 1}/${seasons.length}] MegaPlay doesn't have "${season.title}". Skipping.`);
      continue;
    }

    // Full episode count probe (only for languages MegaPlay has)
    const [subCount, dubCount] = await Promise.all([
      hasSub ? probeMegaPlayEpisodeCount(season.mal_id, "sub").catch(() => 0) : Promise.resolve(0),
      hasDub ? probeMegaPlayEpisodeCount(season.mal_id, "dub").catch(() => 0) : Promise.resolve(0),
    ]);

    if (subCount === 0 && dubCount === 0) {
      onProgress(`[${i + 1}/${seasons.length}] "${season.title}": no episodes found on MegaPlay.`);
      continue;
    }

    // Enrich with full AniList metadata (characters + staff). The first
    // available TV season's metadata becomes the base for the catalog
    // entry (poster, banner, synopsis, staff, characters).
    let enriched = season;
    try {
      const full = await getAniListByMalId(season.mal_id);
      if (full) {
        enriched = { ...full, ...season, ...full };
        if (!baseAnimeMeta) baseAnimeMeta = enriched;
      }
    } catch {
      /* keep the basic data */
      if (!baseAnimeMeta) baseAnimeMeta = enriched;
    }

    seasonsData.push({
      mal_id: season.mal_id,
      anilist_id: season.anilist_id || enriched?.anilist_id,
      title: season.title || `Season ${seasonsData.length + 1}`,
      is_sub: subCount,
      is_dub: dubCount,
      // Season number is the position in the chronological chain (1-indexed).
      // We use seasonsData.length + 1 here so skipped (MegaPlay-missing)
      // seasons don't leave gaps in the numbering — Season 1 is always the
      // first playable season the user will see in the selector.
      season_number: seasonsData.length + 1,
    });

    totalEps += Math.max(subCount, dubCount);
    onProgress(`[${i + 1}/${seasons.length}] Added "${season.title}" with ${subCount} sub + ${dubCount} dub episodes.`);
  }

  // ─── Step 5: Build the TV anime record (or standalone if no TV seasons) ──
  if (seasonsData.length === 0) {
    // No TV seasons found on MegaPlay. As a last resort, try the franchise
    // root itself as a standalone anime (it might be a movie or a TV series
    // MegaPlay has under a single MAL ID).
    onProgress(`No TV seasons found on MegaPlay. Trying "${match.title}" as a standalone entry…`);
    const standalone = await buildStandaloneAnime(match.mal_id, match, match.format, onProgress);
    if (!standalone) {
      return {
        ok: false,
        error: `MegaPlay doesn't have "${match.title}" or any of its seasons in any language.`,
      };
    }
    onProgress(`Done. Built standalone entry for "${standalone.title}".`);
    return {
      ok: true,
      animes: [standalone],
      seasonsFound: 0,
      seasonsAdded: standalone.seasons.length,
      moviesFound: 0,
      moviesAdded: 0,
      totalEpisodes: standalone.seasons[0]?.parts[0]?.episodes.length || 0,
      elapsedMs: Date.now() - started,
    };
  }

  // Use the first available TV season's metadata as the base. If we never
  // fetched full metadata (AniList was down), fall back to the search match.
  const base = baseAnimeMeta || match;
  const firstSeason = seasonsData[0];
  const isMovie = (base.format || "") !== "TV" && seasons.length === 1;

  // The base franchise title is used by buildMultiSeasonTree to extract arc
  // names from each season's full AniList title (e.g. "Mugen Train Arc" from
  // "Demon Slayer: Kimetsu no Yaiba Mugen Train Arc").
  const baseFranchiseTitle = base.title_english || base.title || match.title || "";

  // For movies/OVAs/specials (single-season, non-TV), build a single-season
  // anime exactly like addAnimeByTitle does — they get their own catalog
  // entry and never appear inside another anime's Season Selector.
  const seasonsTree = isMovie
    ? buildSeasonsTree({ ...base, mal_id: firstSeason.mal_id, anilist_id: firstSeason.anilist_id, is_sub: firstSeason.is_sub, is_dub: firstSeason.is_dub })
    : buildMultiSeasonTree(seasonsData, { baseFranchiseTitle });

  // Stable anime id: based on the first playable season's MAL ID. This
  // means "add Solo Leveling" and "add Solo Leveling Season 2" both
  // resolve to the same catalog entry (because S1 is always the first
  // playable season in the chronologically-sorted chain, so both commands
  // produce the same `megaplay-mal-{S1 malId}` id).
  const animeId = `megaplay-mal-${firstSeason.mal_id}`;

  const anime = {
    id: animeId,
    anilistId: base.anilist_id ? String(base.anilist_id) : (firstSeason.anilist_id ? String(firstSeason.anilist_id) : undefined),
    malId: String(firstSeason.mal_id),
    format: base.format || "TV",
    season: base.season || "",
    seasonYear: Number(base.year) || undefined,
    title: base.title_english || base.title || match.title || "Unknown",
    year: Number(base.year) || new Date().getFullYear(),
    studio: (base.studios && base.studios[0]) || "",
    genre: (base.genres && base.genres[0]) || "Action",
    genres: base.genres?.length ? base.genres : ["Action"],
    tags: [],
    rating: Number(base.score) || 0,
    status: base.status || "",
    poster: base.poster || "",
    banner: base.banner || base.poster || "",
    synopsis: base.description || "",
    staff: base.staff?.length ? base.staff : [],
    characters: base.characters?.length ? base.characters : [],
    seasons: seasonsTree,
  };

  onProgress(`Done. Built ${seasonsTree.length} TV season(s) for "${anime.title}".`);

  // ─── Step 6: Franchise non-TV discovery (MOVIE / OVA / ONA / SPECIAL) ─
  // Walk the FULL AniList relation graph to find every NON-TV entry
  // connected to this franchise (e.g. Demon Slayer: Mugen Train + Infinity
  // Castle Part 1/2/3, Black Clover: Sword of the Wizard King, OVA
  // compilations, ONA spin-offs, etc.). Each becomes its OWN standalone
  // anime record with its own catalog entry — it must NOT appear inside
  // the TV series' Season Selector.
  //
  // Each non-TV entry's `parentSeriesId` is set to the TV series' anime ID
  // so future UI can group them under the franchise (Netflix-style
  // "Movies in this franchise" rail). The frontend already has the
  // `parentSeriesId` field in the Anime type (currently unused) — this
  // populates it.
  //
  // We skip this discovery when the franchise root itself is a non-TV
  // entry (no point looking for franchise movies when the user typed
  // "add mugen train" — the Mugen Train movie IS the entry we just built).
  const allAnimes = [anime];
  let moviesFound = 0;       // count of MOVIE entries discovered (back-compat)
  let moviesAdded = 0;       // count of MOVIE entries MegaPlay had (back-compat)
  let extrasFound = 0;       // total non-TV entries discovered (MOVIE+OVA+ONA+SPECIAL)
  let extrasAdded = 0;       // total non-TV entries MegaPlay had
  let extrasEpisodesTotal = 0;

  if (!isMovie) {
    onProgress(`Discovering franchise entries (movies / OVAs / specials) for "${anime.title}"…`);
    try {
      const franchiseEntries = await getFranchiseEntriesByMalId(firstSeason.mal_id);
      extrasFound = franchiseEntries.length;
      moviesFound = franchiseEntries.filter((e) => (e.format || "").toUpperCase() === "MOVIE").length;
      onProgress(`Found ${extrasFound} non-TV entr${extrasFound === 1 ? "y" : "ies"} (${moviesFound} movie(s), ${extrasFound - moviesFound} OVA/ONA/special(s)). Probing each on MegaPlay…`);

      for (let i = 0; i < franchiseEntries.length; i++) {
        const entry = franchiseEntries[i];
        if (!entry?.mal_id) continue;

        // Skip if this entry's MAL ID is the same as the TV series' (defensive).
        if (String(entry.mal_id) === String(firstSeason.mal_id)) continue;

        const fmt = (entry.format || "").toUpperCase() || "MOVIE";
        const label = fmt === "MOVIE" ? "movie" : fmt.toLowerCase();
        onProgress(`  [${i + 1}/${franchiseEntries.length}] Probing ${label} "${entry.title}" (mal:${entry.mal_id})…`);

        // buildStandaloneAnime deep-merges the cached relation-node
        // metadata (poster/banner/synopsis/genres/studios) with the full
        // AniList re-fetch (staff/characters). Always non-empty metadata
        // for any field AniList knows about. Returns null if MegaPlay
        // doesn't have the entry.
        const entryAnime = await buildStandaloneAnime(entry.mal_id, entry, fmt, onProgress);
        if (!entryAnime) {
          onProgress(`  [${i + 1}/${franchiseEntries.length}] MegaPlay doesn't have "${entry.title}". Skipping.`);
          continue;
        }

        // Tag the entry with the TV series' anime ID so the frontend can
        // group franchise entries together (Netflix-style movie collection).
        entryAnime.parentSeriesId = anime.id;

        allAnimes.push(entryAnime);
        extrasAdded++;
        if (fmt === "MOVIE") moviesAdded++;
        const epCount = entryAnime.seasons[0]?.parts[0]?.episodes.length || 0;
        extrasEpisodesTotal += epCount;
        onProgress(`  [${i + 1}/${franchiseEntries.length}] Added ${label} "${entryAnime.title}" with ${epCount} episode(s).`);
      }

      if (extrasAdded > 0) {
        const parts = [];
        if (moviesAdded > 0) parts.push(`${moviesAdded} movie(s)`);
        const otherAdded = extrasAdded - moviesAdded;
        if (otherAdded > 0) parts.push(`${otherAdded} OVA/ONA/special(s)`);
        onProgress(`Done. Imported ${parts.join(" + ")} for the "${anime.title}" franchise.`);
      } else if (extrasFound > 0) {
        onProgress(`Found ${extrasFound} non-TV entries in the franchise but MegaPlay doesn't have any of them.`);
      } else {
        onProgress(`No movies / OVAs / specials found in the "${anime.title}" franchise.`);
      }
    } catch (e) {
      onProgress(`Franchise non-TV discovery failed: ${e.message}. Continuing with TV series only.`);
    }
  }

  return {
    ok: true,
    animes: allAnimes,
    seasonsFound: seasons.length,
    seasonsAdded: seasonsTree.length,
    // Back-compat: keep moviesFound / moviesAdded keys (Admin.tsx reads them)
    moviesFound,
    moviesAdded,
    // New: total non-TV (MOVIE + OVA + ONA + SPECIAL) counts
    extrasFound,
    extrasAdded,
    totalEpisodes: totalEps + extrasEpisodesTotal,
    elapsedMs: Date.now() - started,
  };
}

// ---------------------------------------------------------------------------
// updateAnime — re-probe an existing anime for new episodes + metadata
// ---------------------------------------------------------------------------

/**
 * Update one existing anime. Re-fetches AniList metadata (in case it changed)
 * and re-probes MegaPlay to find new episodes.
 *
 * MULTI-SEASON SUPPORT: If the existing anime has multiple seasons with
 * `malId` set on each (the new TV-series format from addAnimeWithSeasons),
 * every season is re-probed INDEPENDENTLY:
 *   • Each season's MAL ID is probed for sub + dub episode counts.
 *   • Each season's episodes[] is rebuilt with fresh MegaPlay URLs.
 *   • Seasons MegaPlay no longer has are kept as-is (preserving existing data).
 *   • Brand-new seasons discovered via the AniList season chain are APPENDED
 *     to the seasons[] tree (so "update Solo Leveling" will pick up S3 when
 *     it releases, without creating a duplicate catalog entry).
 *
 * SINGLE-SEASON FALLBACK: For anime without per-season malIds (legacy
 * imports, admin-authored anime, movies/OVAs/specials), the original
 * behavior is preserved — probe the anime's malId once and rebuild its
 * single season.
 *
 * @param {object} existingAnime  Anisaw Anime object (must have malId or anilistId)
 * @param {object} options
 * @returns {Promise<{ ok, anime?, newEpisodes?, error? }>}
 */
async function updateAnime(existingAnime, options = {}) {
  const onProgress = options.onProgress || (() => {});
  const malId = Number(existingAnime.malId);
  const anilistId = Number(existingAnime.anilistId);

  if (!malId && !anilistId) {
    return { ok: false, error: `Anime "${existingAnime.title}" has no MAL or AniList ID — can't probe MegaPlay.` };
  }

  // ─── Multi-season path ────────────────────────────────────────────────
  // Detect by looking for any season with a `malId` field. This is set by
  // the new addAnimeWithSeasons / buildMultiSeasonTree code path. Legacy
  // anime (single season, no per-season malId) fall through to the original
  // single-probe path below.
  //
  // MULTI-PART SUPPORT: Each season may have multiple Parts, each with its
  // own `malId` (set by buildMultiSeasonTree when Part/Cour splits are
  // detected). This path re-probes EVERY part independently — not just the
  // season's first malId — so new episodes in Part 2/Part 3 are picked up.
  //
  // The full AniList season chain is re-walked and re-run through
  // assignSeasonAndPartNumbersForImporter so that newly-released Parts/Cours
  // are discovered and grouped correctly (e.g. "update Attack on Titan"
  // picks up Final Season Part 3 when it releases, appended as Part 3 of
  // the existing Final Season — NOT as a brand-new Season 5).
  const multiSeasons = (existingAnime.seasons || []).filter((s) => s && s.malId);
  if (multiSeasons.length > 0) {
    onProgress(`Re-probing "${existingAnime.title}" (multi-season, ${multiSeasons.length} season(s))…`);

    // Refresh the base anime metadata from AniList (poster/synopsis/etc.).
    let baseMeta = null;
    try {
      baseMeta = await getAniListByMalId(malId);
    } catch (e) {
      onProgress(`AniList fetch failed: ${e.message}. Continuing with existing metadata.`);
    }

    // ─── Build a map of all existing parts by malId ───────────────────
    // This lets us preserve parts that MegaPlay no longer has (their
    // episodes are kept as-is) AND detect which chain entries are new.
    const existingPartsByMalId = new Map();
    for (const s of existingAnime.seasons || []) {
      if (!s) continue;
      // Multi-part seasons: each part has its own malId.
      for (const p of s.parts || []) {
        if (p.malId) existingPartsByMalId.set(String(p.malId), { season: s, part: p });
      }
      // Backwards compat: old single-part seasons where only the Season
      // has a malId (parts don't). Map the season's malId to its first part.
      if (s.malId && !existingPartsByMalId.has(String(s.malId))) {
        const firstPart = s.parts?.[0];
        if (firstPart) existingPartsByMalId.set(String(s.malId), { season: s, part: firstPart });
      }
    }

    // ─── Re-walk the full AniList season chain + assign Part/Cour numbers ──
    // The chain is re-walked from the franchise root (existingAnime.malId).
    // assignSeasonAndPartNumbersForImporter detects "Part N" / "Cour N" in
    // each entry's title and groups split-cour entries into the same season.
    let chainAssigned = [];
    try {
      onProgress(`Re-walking AniList season chain for "${existingAnime.title}"…`);
      const chain = await getSeasonsByMalId(malId);
      // Filter to TV format (getSeasonsByMalId already does this, but be
      // defensive — non-TV entries belong in their own catalog entry).
      chainAssigned = assignSeasonAndPartNumbersForImporter(
        chain.filter((c) => !c.format || c.format === "TV")
      );
    } catch (e) {
      onProgress(`Season chain re-walk failed: ${e.message}. Re-probing existing parts only.`);
    }

    // ─── Probe every chain entry on MegaPlay ───────────────────────────
    // For each entry, we either:
    //   • Re-probe + rebuild (if MegaPlay has it), OR
    //   • Preserve the existing part (if MegaPlay no longer has it but we
    //     already have it stored), OR
    //   • Skip (if MegaPlay doesn't have it AND we don't have it stored).
    const probedEntries = []; // {entry, subCount, dubCount, sn, pn, existingPart?}
    let newEpisodesTotal = 0;
    let totalSub = 0;
    let totalDub = 0;
    let totalEps = 0;

    for (const entry of chainAssigned) {
      if (!entry?.mal_id) continue;
      const entryMalId = Number(entry.mal_id);
      const key = String(entry.mal_id);
      const existing = existingPartsByMalId.get(key);
      const sn = Number(entry.season_number) || 1;
      const pn = Number(entry.part_number) || 1;

      onProgress(`Probing MegaPlay for "${entry.title_english || entry.title}" (mal:${entryMalId})…`);

      const [subCount, dubCount] = await Promise.all([
        probeMegaPlayEpisodeCount(entryMalId, "sub").catch(() => 0),
        probeMegaPlayEpisodeCount(entryMalId, "dub").catch(() => 0),
      ]);

      if (subCount === 0 && dubCount === 0) {
        // MegaPlay doesn't have this entry.
        if (existing) {
          // Preserve the existing part (keep its old episodes).
          onProgress(`"${entry.title_english || entry.title}": MegaPlay no longer has this. Preserving existing episodes.`);
          probedEntries.push({ entry, subCount: 0, dubCount: 0, sn, pn, existingPart: existing.part });
          // Count existing episodes for totals
          const existingEps = (existing.part.episodes || []);
          totalEps += existingEps.length;
          for (const ep of existingEps) {
            if (ep.sources?.some((s) => s.language === "Japanese")) totalSub++;
            if (ep.sources?.some((s) => s.language === "English")) totalDub++;
          }
        }
        // If not existing and not on MegaPlay, skip entirely.
        continue;
      }

      // MegaPlay has it — count new episodes and rebuild.
      if (existing) {
        const existingEps = (existing.part.episodes || []);
        const existingMax = existingEps.reduce((max, e) => Math.max(max, Number(e.number) || 0), 0);
        const newMax = Math.max(subCount, dubCount);
        newEpisodesTotal += Math.max(0, newMax - existingMax);
      } else {
        // Brand-new part — all episodes are "new"
        newEpisodesTotal += Math.max(subCount, dubCount);
      }
      totalSub += subCount;
      totalDub += dubCount;
      totalEps += Math.max(subCount, dubCount);

      probedEntries.push({ entry, subCount, dubCount, sn, pn, existingPart: existing?.part });
      onProgress(`"${entry.title_english || entry.title}": ${subCount} sub + ${dubCount} dub episodes.`);
    }

    // ─── Also preserve existing parts that the chain MISSED ───────────
    // This happens when the AniList chain walk fails or is incomplete —
    // we keep the existing parts so no data is lost.
    for (const [key, { season, part }] of existingPartsByMalId) {
      if (!probedEntries.some((pe) => String(pe.entry.mal_id) === key)) {
        const pn = extractPartNumberFromId(part.id) || 1;
        probedEntries.push({
          entry: { mal_id: Number(key), title: part.title || season.title },
          subCount: 0, dubCount: 0,
          sn: season.number, pn,
          existingPart: part,
        });
        const existingEps = (part.episodes || []);
        totalEps += existingEps.length;
        for (const ep of existingEps) {
          if (ep.sources?.some((s) => s.language === "Japanese")) totalSub++;
          if (ep.sources?.some((s) => s.language === "English")) totalDub++;
        }
      }
    }

    // ─── Re-number seasons sequentially (compact, no gaps) ────────────
    // The assigned season_numbers from the full chain may have gaps (when
    // MegaPlay is missing a middle season). We compact them to 1, 2, 3...
    // based on the chronological order of each group's first entry.
    //
    // Group by the ORIGINAL assigned season_number first (to keep the
    // Part/Cour grouping intact), then re-number the groups.
    const groupsByOrigSn = new Map();
    for (const pe of probedEntries) {
      if (!groupsByOrigSn.has(pe.sn)) groupsByOrigSn.set(pe.sn, []);
      groupsByOrigSn.get(pe.sn).push(pe);
    }

    // Sort groups by their original season number (chronological order).
    const sortedGroups = [...groupsByOrigSn.entries()].sort((a, b) => a[0] - b[0]);

    const updatedSeasons = [];
    let compactSeasonNumber = 0;
    for (const [origSn, entries] of sortedGroups) {
      compactSeasonNumber++;
      // Sort parts by part_number within the group.
      entries.sort((a, b) => a.pn - b.pn);

      const isMultiPart = entries.length > 1 || entries.some((e) => e.pn > 1);
      const firstEntry = entries[0];
      const firstMalId = firstEntry.existingPart?.malId
        ? Number(firstEntry.existingPart.malId)
        : Number(firstEntry.entry.mal_id);
      const firstAnilistId = firstEntry.existingPart?.anilistId
        ? Number(firstEntry.existingPart.anilistId)
        : (firstEntry.entry.anilist_id ? Number(firstEntry.entry.anilist_id) : undefined);

      // Build each Part.
      const parts = entries.map((pe) => {
        const malId = pe.existingPart?.malId
          ? Number(pe.existingPart.malId)
          : Number(pe.entry.mal_id);
        const anilistId = pe.existingPart?.anilistId
          ? Number(pe.existingPart.anilistId)
          : (pe.entry.anilist_id ? Number(pe.entry.anilist_id) : undefined);

        // If MegaPlay doesn't have this part (subCount=0, dubCount=0) but
        // we have it stored, preserve the existing part unchanged.
        if (pe.subCount === 0 && pe.dubCount === 0 && pe.existingPart) {
          return pe.existingPart;
        }

        // Rebuild with fresh episodes.
        const episodes = buildEpisodesForPart(malId, anilistId, pe.subCount, pe.dubCount);
        return {
          id: pe.existingPart?.id || `megaplay-${malId || anilistId}-part-${pe.pn}`,
          title: pe.pn > 1 ? `Part ${pe.pn}` : "Episodes",
          malId: malId ? String(malId) : undefined,
          anilistId: anilistId ? String(anilistId) : undefined,
          episodes,
        };
      });

      // Extract arcName.
      // For multi-part: use extractMultiPartArcName on the first entry's title.
      // For single-part: try the existing season's arcName first (preserve),
      // then fall back to extractArcName.
      let arcName;
      if (isMultiPart) {
        arcName = extractMultiPartArcName(
          firstEntry.entry.title_english || firstEntry.entry.title,
          baseMeta?.title_english || baseMeta?.title || existingAnime.title
        );
      } else {
        // Preserve existing arcName if the season already had one.
        const existingSeason = findExistingSeasonByMalId(existingAnime, firstMalId);
        arcName = existingSeason?.arcName
          || extractArcName(
            firstEntry.entry.title_english || firstEntry.entry.title,
            baseMeta?.title_english || baseMeta?.title || existingAnime.title,
            compactSeasonNumber
          )
          || undefined;
      }

      // Preserve the existing season id when possible (so the frontend
      // doesn't think this is a brand-new season).
      const existingSeasonForId = findExistingSeasonByMalId(existingAnime, firstMalId);

      updatedSeasons.push({
        id: existingSeasonForId?.id || `megaplay-${firstMalId || firstAnilistId}-season-${compactSeasonNumber}`,
        title: `Season ${compactSeasonNumber}`,
        number: compactSeasonNumber,
        arcName,
        malId: firstMalId ? String(firstMalId) : undefined,
        anilistId: firstAnilistId ? String(firstAnilistId) : undefined,
        parts,
      });
    }

    // ─── Append admin-authored seasons (no malId) unchanged ──────────
    for (const s of existingAnime.seasons || []) {
      if (s && !s.malId) updatedSeasons.push(s);
    }

    // Sort seasons by number so the selector shows them in order.
    updatedSeasons.sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));

    const updated = {
      ...existingAnime,
      poster: baseMeta?.poster || existingAnime.poster,
      banner: baseMeta?.banner || baseMeta?.poster || existingAnime.banner,
      synopsis: baseMeta?.description || existingAnime.synopsis,
      // v17: No-downgrade rule. Only use the fresh staff/characters when
      // they are EQUALLY OR MORE complete than what's already in the DB.
      // The old `baseMeta?.staff?.length ? baseMeta.staff : existingAnime.staff`
      // would overwrite 36 existing characters with 25 fresh-partial ones.
      staff: (baseMeta?.staff?.length ?? 0) >= (existingAnime.staff?.length ?? 0)
        ? (baseMeta?.staff?.length ? baseMeta.staff : existingAnime.staff)
        : existingAnime.staff,
      characters: (baseMeta?.characters?.length ?? 0) >= (existingAnime.characters?.length ?? 0)
        ? (baseMeta?.characters?.length ? baseMeta.characters : existingAnime.characters)
        : existingAnime.characters,
      genres: baseMeta?.genres?.length ? baseMeta.genres : existingAnime.genres,
      studio: (baseMeta?.studios && baseMeta.studios[0]) || existingAnime.studio,
      status: baseMeta?.status || existingAnime.status,
      rating: Number(baseMeta?.score) || existingAnime.rating,
      seasons: updatedSeasons,
    };

    return {
      ok: true,
      anime: updated,
      newEpisodes: newEpisodesTotal,
      subCount: totalSub,
      dubCount: totalDub,
      episodeCount: totalEps,
    };
  }

  // ─── Single-season path (legacy / movies / OVAs / specials) ──────────
  // Step 1: re-fetch AniList metadata (in case poster/banner/synopsis changed)
  let scraperAnime = null;
  try {
    if (malId) {
      onProgress(`Fetching fresh AniList metadata for "${existingAnime.title}"…`);
      scraperAnime = await getAniListByMalId(malId);
    }
    if (!scraperAnime && anilistId) {
      scraperAnime = await getAniListByMalId(anilistId);
    }
  } catch (e) {
    onProgress(`AniList fetch failed: ${e.message}. Continuing with existing metadata.`);
  }
  if (!scraperAnime) {
    // Use the existing anime as the base (so we still have a title/poster)
    scraperAnime = {
      mal_id: malId || null,
      anilist_id: anilistId || null,
      title: existingAnime.title,
      title_english: existingAnime.title,
      poster: existingAnime.poster,
      banner: existingAnime.banner,
      description: existingAnime.synopsis,
      year: String(existingAnime.year || ""),
      genres: existingAnime.genres,
      studios: existingAnime.studio ? [existingAnime.studio] : [],
      score: existingAnime.rating,
      status: existingAnime.status,
      staff: existingAnime.staff,
      characters: existingAnime.characters,
    };
  }

  // Step 2: re-probe MegaPlay for the new episode counts
  onProgress(`Probing MegaPlay for new episodes of "${existingAnime.title}"…`);
  const probeId = malId || anilistId;
  const [subCount, dubCount] = await Promise.all([
    probeMegaPlayEpisodeCount(probeId, "sub").catch(() => 0),
    probeMegaPlayEpisodeCount(probeId, "dub").catch(() => 0),
  ]);

  if (subCount === 0 && dubCount === 0) {
    return {
      ok: false,
      error: `MegaPlay no longer has "${existingAnime.title}". Skipping (preserving existing data).`,
    };
  }

  // Step 3: figure out how many NEW episodes we found
  const existingEpisodes = (existingAnime.seasons || []).flatMap((s) => s.parts).flatMap((p) => p.episodes);
  const existingMaxEp = existingEpisodes.reduce((max, e) => Math.max(max, Number(e.number) || 0), 0);
  const newMaxEp = Math.max(subCount, dubCount);
  const newEpisodes = Math.max(0, newMaxEp - existingMaxEp);

  // Step 4: build the updated anime (preserving the existing id + audit trail)
  const enriched = {
    ...scraperAnime,
    is_sub: subCount,
    is_dub: dubCount,
    episodes_count: newMaxEp,
  };
  const updated = toAnisawAnime(enriched, existingAnime);

  return {
    ok: true,
    anime: updated,
    newEpisodes,
    subCount,
    dubCount,
    episodeCount: newMaxEp,
  };
}

/**
 * Update every anime in the database. Processes in batches to avoid
 * hammering MegaPlay/AniList rate limits. Stops on first hard error
 * (DB corruption, etc) but continues past individual anime failures.
 *
 * @param {Array<Anime>} animes  Full list of existing anime
 * @param {object} options
 * @param {Function} options.onProgress  called with (done, total, message)
 * @returns {Promise<{ ok, updated: Anime[], newEpisodesTotal, failed: Array<{title,error}> }>}
 */
async function updateAllAnime(animes, options = {}) {
  const onProgress = options.onProgress || (() => {});
  const BATCH_SIZE = 3; // MegaPlay probes are slow — keep concurrency low
  const updated = [];
  const failed = [];
  let newEpisodesTotal = 0;
  let done = 0;
  const total = animes.length;

  // Process in batches
  for (let i = 0; i < animes.length; i += BATCH_SIZE) {
    const batch = animes.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (anime) => {
        try {
          const result = await updateAnime(anime, {
            onProgress: (msg) => onProgress(done, total, `${anime.title}: ${msg}`),
          });
          if (result.ok) {
            return { ok: true, anime: result.anime, newEpisodes: result.newEpisodes || 0, title: anime.title };
          }
          return { ok: false, title: anime.title, error: result.error };
        } catch (e) {
          return { ok: false, title: anime.title, error: e.message };
        }
      })
    );

    for (const r of results) {
      done++;
      if (r.ok) {
        updated.push(r.anime);
        newEpisodesTotal += r.newEpisodes;
        onProgress(done, total, `Updated "${r.title}" (+${r.newEpisodes} new ep)`);
      } else {
        failed.push({ title: r.title, error: r.error });
        onProgress(done, total, `Failed "${r.title}": ${r.error}`);
      }
    }
    // small inter-batch delay so the UI can paint
    await sleep(50);
  }

  return { ok: true, updated, newEpisodesTotal, failed };
}

export {
  addAnimeByTitle,
  addAnimeWithSeasons,
  updateAnime,
  updateAllAnime,
  toAnisawAnime,
  buildSeasonsTree,
  buildMultiSeasonTree,
  buildStandaloneAnime,
  buildEpisodesForPart,
  extractArcName,
  extractMultiPartArcName,
  analyzeSeasonTitle,
  assignSeasonAndPartNumbersForImporter,
  extractPartNumberFromId,
  findExistingSeasonByMalId,
  pickFranchiseRoot,
  makeId,
};
