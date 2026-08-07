// ============================================================================
//  auto-add-anikoto.js
//  ---------------------------------------------------------------------------
//  Ported from the standalone "anime-site" tool's `src/lib/anikoto.ts`, then
//  PATCHED to match the CURRENT Anikoto API response shape.
//
//  The tool's original `anikoto.ts` expected the catalog list under
//  `data.anime` and pagination under `data.pagination.{perPage,totalPages}`
//  (camelCase).  The live API now returns the list under `data.data` with
//  pagination in `data.pagination.{per_page,total_pages}` (snake_case), and
//  exposes the AniList ID as `ani_id` rather than `anilist_id`.
//
//  The parser below accepts BOTH shapes (current API + the legacy shape the
//  tool was originally written against) so the importer keeps working even
//  if the API changes back.
// ============================================================================

import { fetchWithTimeout } from "./auto-add-net.js";

const ANIKOTO_API = "https://anikotoapi.site";

const HEADERS = {
  accept: "application/json",
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
};

// ---------------------------------------------------------------------------
// Helpers (ported from the tool's anikoto.ts)
// ---------------------------------------------------------------------------

function isRomaji(s) {
  return /^[\x00-\x7F]+$/.test(s) && /[A-Za-z]/.test(s);
}

function extractTerms(a, keys) {
  const out = [];
  const byType = a?.terms_by_type || {};
  for (const k of keys) {
    const arr = byType[k];
    if (Array.isArray(arr)) out.push(...arr);
  }
  return out;
}

function toNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Map a raw Anikoto record to the tool's internal AnikotoAnime shape.
 *
 * Accepts both the legacy field names (`anilist_id`, `banner`) and the
 * current API field names (`ani_id`, `background_image`) so the importer
 * keeps working regardless of which shape the API returns.
 */
function anikotoToAnime(a) {
  // Anikoto returns titles as a comma-separated string. Split + trim.
  const titles = (a.titles || "").split(/[;,]/).map((t) => t.trim()).filter(Boolean);
  // Try romaji first (ASCII-only + has letters), then english (non-romaji
  // from the titles list), then fall back to the main `title` field.
  const titleRomaji = titles.find(isRomaji) || "";
  const titleEnglish = titles.find((t) => t !== titleRomaji) || "";
  const title = a.title || titleEnglish || titleRomaji || "Unknown";

  // The current API exposes the AniList ID as `ani_id`; the tool's
  // original parser read `anilist_id`.  Accept either.
  const anilistId = a.anilist_id != null ? a.anilist_id : a.ani_id;

  // The current API exposes the banner as `background_image`; the tool's
  // original parser read `banner`.  Accept either.
  const banner = a.banner || a.background_image || "";

  return {
    anikoto_id: a.id ?? null,
    mal_id: a.mal_id != null ? toNumber(a.mal_id) : null,
    anilist_id: anilistId != null ? toNumber(anilistId) : null,
    title,
    title_english: titleEnglish || title,
    title_japanese: a.native || "",
    title_romaji: titleRomaji,
    poster: a.poster || "",
    banner,
    description: a.description || "",
    year: a.year != null ? String(a.year) : "",
    status: a.status || "",
    score: toNumber(a.score),
    rating: a.rating || "",
    // is_sub / is_dub are episode counts in the current API (e.g. 6 = 6
    // subbed episodes available).  The tool's importer treats them as
    // counts in `resolveAvailability` when the Anikoto entry's mal_id
    // matches the season's mal_id, so this is correct.
    genres: extractTerms(a, ["genre", "theme"]),
    studios: extractTerms(a, ["studios"]),
    is_sub: toNumber(a.is_sub),
    is_dub: toNumber(a.is_dub),
  };
}

// ---------------------------------------------------------------------------
// fetchRecentAnime — the catalog walk used by startAutoAdd
// ---------------------------------------------------------------------------

async function anikotoGet(path) {
  const url = `${ANIKOTO_API}${path}`;
  const resp = await fetchWithTimeout(url, { headers: HEADERS }, 12000);
  if (!resp.ok) throw new Error(`Anikoto HTTP ${resp.status}`);
  const data = await resp.json().catch(() => null);
  if (!data || data.ok === false) {
    throw new Error(`Anikoto request failed: ${path}`);
  }
  return data;
}

export async function fetchRecentAnime(page = 1, perPage = 20) {
  const data = await anikotoGet(`/recent-anime?page=${page}&per_page=${perPage}`);

  // The catalog list: current API uses `data`, the tool's original code
  // expected `anime`.  Accept either, prefer `data` (current).
  const rawList = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.anime)
      ? data.anime
      : [];
  const anime = rawList.map(anikotoToAnime);

  // Pagination: current API uses snake_case (per_page, total_pages), the
  // tool's original code expected camelCase.  Accept either.
  const p = data?.pagination || {};
  const pagination = {
    page: toNumber(p.page ?? page),
    perPage: toNumber(p.per_page ?? p.perPage ?? perPage),
    total: toNumber(p.total ?? 0),
    totalPages: toNumber(p.total_pages ?? p.totalPages ?? 0),
  };

  return { anime, pagination };
}
