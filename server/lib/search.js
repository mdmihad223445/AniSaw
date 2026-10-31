// =============================================================================
//  AniSaw smart search — server/lib/search.js
// -----------------------------------------------------------------------------
//  v27.2 — SMART SEARCH (local library + metadata sources).
//
//  Goals (from the requirement list):
//    • Canonical titles, English / Japanese / Romaji names, aliases,
//      abbreviations, and CHARACTER names all resolve.
//    • "jjk" finds Jujutsu Kaisen (initials / abbreviation matching).
//    • "Gojo", "Yuji", "Satoru" find Jujutsu Kaisen through the characters
//      stored on the anime row (given name OR surname).
//    • Searches BOTH the local library and a supported metadata source
//      (AniList), with local results ranked FIRST.
//    • External hits are NEVER written to the database — they are displayed
//      with the existing import action for admins.
//
//  Ranking (higher = better; first sort key):
//    100  exact title match (case-insensitive)
//     90  query equals the title's initials (jjk → Jujutsu Kaisen)
//     80  title starts with the query
//     70  character or staff name token match (Gojo / Yuji / Satoru)
//     60  title contains the query
//     40  genre / studio / year contains the query
//     30  external (AniList) match — always below every local match
// =============================================================================

import { searchAniListByTitle } from "./scraper.js";

// ── Small helpers ───────────────────────────────────────────────────────────

function normalize(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d]/g, "'")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ") // keep letters (any script), digits, spaces, hyphens
    .replace(/\s+/g, " ")
    .trim();
}

/** Initials of the significant words: "Jujutsu Kaisen" → "jk",
 *  "Shingeki no Kyojin" → "snk". Matches queries like "jjk"/"aot"/"snk". */
function titleInitials(title) {
  const words = normalize(title).split(" ").filter(Boolean);
  return words
    .filter((w) => w.length > 1 || /^[a-z0-9]$/.test(w)) // skip single non-alnum junk
    .map((w) => w[0])
    .join("");
}

/** Alias table for abbreviations that initials alone cannot cover. */
const COMMON_ALIAS_MAP = {
  jjk: "jujutsu kaisen",
  aot: "attack on titan",
  snk: "attack on titan",
  opm: "one punch man",
  mha: "my hero academia",
  bnh: "my hero academia",
  tvd: "the vampire diaries",
  fma: "fullmetal alchemist",
  hxc: "hunter x hunter",
  hxh: "hunter x hunter",
  ngnl: "no game no life",
  oshi: "oshi no ko",
  konosuba: "kono subarashii",
  rezero: "re zero starting life in another world",
  dressrosa: "one piece",
};

/** Every name token of a character/staff entry ("Satoru Gojo" →
 *  ["satoru", "gojo", "satoru gojo"]). Supports the character-name search. */
function nameTokens(entry) {
  const name = normalize(entry?.name);
  if (!name) return [];
  const tokens = name.split(" ").filter(Boolean);
  return [name, ...tokens];
}

// ── Local library search ────────────────────────────────────────────────────

/**
 * Search the LOCAL library. Returns ranked results:
 *   [{ anime, score, matchedOn }] — best first.
 *
 * @param client   libsql client
 * @param q        raw query string
 * @param limit    max results (default 12)
 */
export async function searchLocalLibrary(client, q, limit = 12) {
  const query = String(q || "").trim();
  if (!query) return [];
  const nq = normalize(query);

  // Fetch the candidate rows in SQL (cheap LIKE prefilter keeps the JSON
  // column scans bounded), then score in JS. The LIKE prefilter matches
  // title/genre/studio text; character + staff + initials scoring happens on
  // the (already small) candidate set.
  const like = `%${nq.replace(/[%_]/g, "")}%`;
  let rows;
  try {
    const res = await client.execute({
      sql: `SELECT id, title, genres, genre, studio, year, format, season, season_year,
                   poster, banner, rating, status, synopsis, characters, staff, anilist_id, mal_id
            FROM animes
            WHERE LOWER(title) LIKE ?
               OR LOWER(COALESCE(genre,'')) LIKE ?
               OR LOWER(COALESCE(genres,'')) LIKE ?
               OR LOWER(COALESCE(studio,'')) LIKE ?
               OR LOWER(COALESCE(characters,'')) LIKE ?
               OR LOWER(COALESCE(staff,'')) LIKE ?
            ORDER BY rating DESC
            LIMIT 400`,
      args: [like, like, like, like, like, like],
    });
    rows = res.rows;
  } catch {
    rows = [];
  }

  // The SQL prefilter can miss initials matches ("jjk" is not a substring of
  // "Jujutsu Kaisen") and full-name token matches. Pull a bounded extra set
  // of high-rating rows and score them too — cheap (title only).
  try {
    const extra = await client.execute({
      sql: `SELECT id, title, genres, genre, studio, year, format, season, season_year,
                   poster, banner, rating, status, synopsis, characters, staff, anilist_id, mal_id
            FROM animes ORDER BY rating DESC LIMIT 1500`,
      args: [],
    });
    const seen = new Set(rows.map((r) => String(r.id)));
    for (const r of extra.rows) {
      if (!seen.has(String(r.id))) rows.push(r);
    }
  } catch { /* extra scan is best-effort */ }

  const aliasTarget = COMMON_ALIAS_MAP[nq.replace(/\s+/g, "")] || null;
  const results = [];
  for (const row of rows) {
    const title = String(row.title || "");
    const nt = normalize(title);
    if (!nt) continue;
    const initials = titleInitials(title);
    let score = 0;
    let matchedOn = null;

    if (nt === nq || (aliasTarget && nt === aliasTarget)) {
      // A common-alias hit ("jjk" → "jujutsu kaisen") IS an abbreviation
      // match — report it as one so the UI badge is meaningful.
      score = 100; matchedOn = aliasTarget && nt === aliasTarget ? "abbreviation" : "title";
    } else if (initials && initials === nq.replace(/[^a-z0-9]/g, "")) {
      score = 90; matchedOn = "abbreviation";
    } else if (nt.startsWith(nq)) {
      score = 80; matchedOn = "title";
    } else if (nt.includes(nq)) {
      score = 60; matchedOn = "title";
    }

    // Character + staff name associations (Gojo / Yuji / Satoru …). Checked
    // on the row's stored JSON — no network, no database writes.
    if (score < 70) {
      let chars = [];
      let staff = [];
      try { chars = JSON.parse(row.characters || "[]"); } catch { chars = []; }
      try { staff = JSON.parse(row.staff || "[]"); } catch { staff = []; }
      const characterHit = chars.some((c) => nameTokens(c).some((t) => t === nq || t.startsWith(nq)));
      const staffHit = staff.some((s) => nameTokens(s).some((t) => t === nq || t.startsWith(nq)));
      if (characterHit || staffHit) {
        score = 70;
        matchedOn = characterHit ? "character" : "staff";
      }
    }

    // Genre / studio / year text match — lowest local tier.
    if (score === 0) {
      const genresRaw = String(row.genres || row.genre || "");
      const studioRaw = String(row.studio || "");
      const yearRaw = row.year != null ? String(row.year) : "";
      const hay = normalize(`${genresRaw} ${studioRaw} ${yearRaw}`);
      if (hay && hay.includes(nq)) {
        score = 40;
        matchedOn = "metadata";
      }
    }

    if (score > 0) {
      // Popularity tiebreak within the same tier: rating DESC, then title.
      results.push({
        anime: {
          id: String(row.id || ""),
          title,
          year: Number(row.year) || 0,
          rating: Number(row.rating) || 0,
          status: String(row.status || ""),
          poster: String(row.poster || ""),
          banner: String(row.banner || ""),
          format: String(row.format || "TV"),
          season: row.season || "",
          seasonYear: row.season_year || undefined,
          genres: (() => { try { return JSON.parse(row.genres || "[]"); } catch { return []; } })(),
          genre: String(row.genre || ""),
          studio: row.studio || undefined,
          anilistId: row.anilist_id || undefined,
          malId: row.mal_id || undefined,
        },
        score,
        matchedOn,
      });
    }
  }

  results.sort((a, b) => (b.score - a.score) || (b.anime.rating - a.anime.rating) || a.anime.title.localeCompare(b.anime.title));
  return results.slice(0, limit);
}

// ── External (AniList) search ───────────────────────────────────────────────

/**
 * Search the supported metadata source (AniList) for titles NOT in the
 * library. Results are display-only — NOTHING is written to the database.
 * Bounded: one request, perPage cap, TV/MOVIE/OVA formats only.
 */
export async function searchExternal(q, limit = 8) {
  const query = String(q || "").trim();
  if (!query) return [];
  // Initials queries ("jjk") are meaningless to AniList's fuzzy search —
  // skip the upstream call instead of burning rate budget on noise.
  if (query.length < 3 && !/\s/.test(query)) return [];
  try {
    const found = await searchAniListByTitle(query, limit);
    return (found || []).slice(0, limit).map((a) => ({
      anime: {
        id: a.mal_id ? `mal-${a.mal_id}` : `anilist-${a.anilist_id}`,
        title: a.title || "Unknown",
        year: a.year ? Number(a.year) : 0,
        rating: a.score || 0,
        status: a.status || "",
        poster: a.poster || "",
        banner: a.banner || "",
        format: a.format || "TV",
        genres: a.genres || [],
        studio: (a.studios || [])[0] || undefined,
        anilistId: a.anilist_id || undefined,
        malId: a.mal_id || undefined,
      },
      score: 30,
      matchedOn: "external",
    }));
  } catch {
    return []; // upstream unavailable — local results still show
  }
}

// ── The combined smart search ──────────────────────────────────────────────

/** Simple in-memory rate limiter for the PUBLIC /api/search endpoint so an
 *  anonymous client cannot relay unbounded upstream queries (the external
 *  part calls AniList). 30 searches/minute/IP — plenty for a human. */
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 30;
const rateBuckets = new Map();
export function searchRateLimited(ip) {
  const key = String(ip || "unknown");
  const now = Date.now();
  const bucket = rateBuckets.get(key) ?? { count: 0, start: now };
  if (now - bucket.start > RATE_LIMIT_WINDOW_MS) {
    bucket.count = 0;
    bucket.start = now;
  }
  bucket.count++;
  rateBuckets.set(key, bucket);
  if (rateBuckets.size > 5000) {
    // Prevent unbounded growth from spoofed IPs.
    for (const [k, b] of rateBuckets) {
      if (now - b.start > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  return bucket.count > RATE_LIMIT_MAX;
}

/**
 * Combined smart search: local library first (ranked), then external
 * metadata hits. Pure read path — never writes unverified external data to
 * the database (imports go through the existing admin import action).
 */
export async function smartSearch(client, q, { includeExternal = true } = {}) {
  const local = await searchLocalLibrary(client, q, 12);
  let external = [];
  if (includeExternal) {
    // Only query upstream when the local library does not already answer the
    // query with a strong (title-level) hit.
    const strongLocal = local.some((r) => r.score >= 90);
    if (!strongLocal) external = await searchExternal(q, 8);
  }
  return {
    query: String(q || "").trim(),
    local,
    external,
  };
}
