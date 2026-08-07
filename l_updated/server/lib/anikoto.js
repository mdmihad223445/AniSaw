// =============================================================================
//  Anikoto API client (server-side)
// -----------------------------------------------------------------------------
//  The Anikoto API (https://anikotoapi.site) returns anime that are confirmed
//  to be hosted on MegaPlay. Two endpoints:
//
//    GET /recent-anime?page=N&per_page=M   — paginated catalog (8900+ anime)
//    GET /series/{id}                       — full series + episode list
//
//  Every anime returned by Anikoto is on MegaPlay, so we can skip the slow
//  MegaPlay verification step entirely. The response includes:
//    mal_id, ani_id, title, native, poster, background_image,
//    is_dub (count of dubbed eps), is_sub (count of subbed eps),
//    year, season, status, score, description, genres, studios
//
//  Anikoto does NOT send CORS headers, so browser fetches are blocked —
//  but the server can call it directly. That's the whole reason this
//  module lives on the server side now.
// =============================================================================



const ANIKOTO_REAL = "https://anikotoapi.site";
const TIMEOUT_MS = 12000;

function fetchWithTimeout(url, opts = {}, timeout = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return fetch(url, { ...opts, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

async function anikotoGet(path) {
  const url = ANIKOTO_REAL + path;
  const resp = await fetchWithTimeout(url, {
    headers: { "user-agent": "AniSaw/1.0 (megaplay-scraper)" },
  });
  if (!resp.ok) throw new Error(`Anikoto HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data || !data.ok) throw new Error(`Anikoto response not ok: ${path}`);
  return data;
}

/** Fetch one page of recent anime from Anikoto. */
async function fetchRecentAnime(page = 1, perPage = 20) {
  const data = await anikotoGet(
    `/recent-anime?page=${page}&per_page=${perPage}`
  );
  return {
    anime: (data.data || []).map(anikotoToAnime),
    pagination: {
      page: data.pagination?.page || page,
      perPage: data.pagination?.per_page || perPage,
      total: data.pagination?.total || 0,
      totalPages: data.pagination?.total_pages || 1,
    },
  };
}

/** Fetch full series for one anime (including per-episode embed IDs). */
async function fetchSeries(anikotoId) {
  const data = await anikotoGet(`/series/${anikotoId}`);
  const anime = data.data?.anime;
  const episodes = data.data?.episodes || [];
  return {
    anime: anime ? anikotoToAnime(anime) : null,
    episodes: episodes.map((ep) => ({
      number: ep.number,
      title: ep.title,
      japaneseTitle: ep.jp_title,
      episodeEmbedId: ep.episode_embed_id,
      subUrl: ep.embed_url?.sub,
      dubUrl: ep.embed_url?.dub,
    })),
  };
}

/** Find a single anime in Anikoto's catalog by MAL ID. */
async function findAnikotoByMalId(malId, maxPages = 60) {
  const target = Number(malId);
  if (!target) return null;

  const CONCURRENCY = 5;
  for (let batch = 1; batch <= Math.ceil(maxPages / CONCURRENCY); batch++) {
    const startPage = (batch - 1) * CONCURRENCY + 1;
    const endPage = Math.min(startPage + CONCURRENCY - 1, maxPages);
    const pages = [];
    for (let p = startPage; p <= endPage; p++) pages.push(p);

    const results = await Promise.all(
      pages.map(async (p) => {
        try {
          const { anime } = await fetchRecentAnime(p, 50);
          return anime.find((a) => a.mal_id === target) || null;
        } catch {
          return null;
        }
      })
    );
    const found = results.find((r) => r !== null);
    if (found) return found;
  }
  return null;
}

/** Convert Anikoto's anime object to our internal anime shape. */
function anikotoToAnime(a) {
  const allTitles = (a.titles || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const title = a.title || a.alternative || a.native || "Unknown";
  const romaji = allTitles.find((t) => isRomaji(t) && t !== title) || "";

  return {
    anikoto_id: a.id,
    mal_id: a.mal_id ? Number(a.mal_id) : null,
    anilist_id: a.ani_id ? Number(a.ani_id) : null,
    title,
    title_english: title,
    title_japanese: a.native || "",
    title_romaji: romaji,
    poster: a.poster || "",
    banner: a.background_image || a.poster || "",
    description: a.description || "",
    year: a.year ? String(a.year) : "",
    season: a.season || "",
    status: a.status || "",
    score: parseFloat(a.score) || 0,
    rating: a.rating || "",
    duration: a.duration || "",
    source: a.source || "",
    genres: extractGenres(a),
    studios: extractStudios(a),
    is_dub: Number(a.is_dub) || 0,
    is_sub: Number(a.is_sub) || 0,
    next_air_ep: a.next_air_ep || null,
    next_air_schedule_time: a.next_air_schedule_time || null,
  };
}

function isRomaji(s) {
  return /^[\x00-\x7F]+$/.test(s) && /[A-Za-z]/.test(s);
}

function extractGenres(a) {
  const t = a.terms_by_type;
  if (!t) return [];
  return [...(t.genre || []), ...(t.theme || [])];
}

function extractStudios(a) {
  const t = a.terms_by_type;
  if (!t) return [];
  return t.studios || [];
}

export {
  ANIKOTO_REAL,
  fetchRecentAnime,
  fetchSeries,
  findAnikotoByMalId,
  anikotoToAnime,
};
