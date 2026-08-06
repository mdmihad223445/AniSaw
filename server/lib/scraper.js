// =============================================================================
//  MegaPlay scraper (server-side)
// -----------------------------------------------------------------------------
//  This module is the merge of tool.zip's `scraper.js` + `animeApi.js`,
//  refactored to run on the Node server (no CORS limits, no Vite proxy).
//
//  Responsibilities:
//    • searchJikanByTitle(query)        → resolve title → MAL ID via Jikan/MAL
//    • searchAniListByTitle(query)      → fallback title search via AniList
//    • searchAnimeCombined(query)       → try Jikan first, then AniList
//    • getAniListByMalId(malId)         → full anime details incl. characters/staff
//    • getSeasonsByMalId(malId)         → chronological season chain (S1, S2, ...)
//    • batchGetAniListRelations(ids)    → 1 GraphQL call for 50 anime relations
//    • batchGetAniListMetadata(ids)     → 1 GraphQL call for 50 anime metadata
//    • probeMegaPlayEpisode(malId, ep, lang) → check if a single episode exists
//    • probeMegaPlayEpisodeCount(malId, lang) → binary-search the real ep count
//    • quickProbeMegaPlay(malId, lang)  → just check episode 1 (fast)
//
//  All network calls go through fetchWithTimeout so a stuck request can never
//  hang the import queue.
//
//  v18 PERFORMANCE:
//    • AniList responses are memoized in a TTL cache (1 hour). Repeated calls
//      for the same MAL ID (e.g. franchise BFS re-visits a node) hit the cache
//      instead of the API.
//    • The serialized AniList queue is replaced with a token-bucket limiter
//      that allows short parallel bursts (5 concurrent requests) while still
//      respecting the 90 req/min budget.
//    • MegaPlay probe results are also cached (1 hour TTL) — re-importing an
//      anime no longer re-probes every episode.
// ============================================================================

import { ttlCache, tokenBucket, setupHttpKeepAlive } from "./perf.js";

// Enable HTTP keep-alive + connection pooling on module load.
setupHttpKeepAlive();

const ANILIST_API = "https://graphql.anilist.co";
const JIKAN_API = "https://api.jikan.moe";
const MEGAPLAY_MAL = "https://megaplay.buzz/stream/mal";
const TIMEOUT_MS = 10000;

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

function fetchWithTimeout(url, opts = {}, timeout = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  return fetch(url, { ...opts, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// v18 CACHES — memoize AniList + MegaPlay responses for 1 hour
// ---------------------------------------------------------------------------
//  These caches are PROCESS-LIFETIME (lost on restart). They de-duplicate
//  requests WITHIN a single import run, which is where most of the waste
//  happens (e.g. a franchise BFS that re-visits the same MAL ID via
//  different relation paths, or a re-import of the same anime).
const ANILIST_CACHE_TTL_MS = 60 * 60 * 1000;       // 1 hour
const ANILIST_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min (search results change more often)
const MEGAPLAY_CACHE_TTL_MS = 60 * 60 * 1000;      // 1 hour

const anilistByMalCache = ttlCache({ ttlMs: ANILIST_CACHE_TTL_MS });
const anilistByIdCache = ttlCache({ ttlMs: ANILIST_CACHE_TTL_MS });
const anilistSearchCache = ttlCache({ ttlMs: ANILIST_SEARCH_CACHE_TTL_MS });
const megaplayEpisodeCache = ttlCache({ ttlMs: MEGAPLAY_CACHE_TTL_MS });
const megaplayCountCache = ttlCache({ ttlMs: MEGAPLAY_CACHE_TTL_MS });

// ---------------------------------------------------------------------------
// v18 TOKEN BUCKET — replaces the serialized AniList queue
// ---------------------------------------------------------------------------
//  AniList's budget is 90 req/min (≈ 1 token per 666ms). With capacity=5,
//  the first 5 requests in any burst fire INSTANTLY (no 200ms wait each),
//  then steady-state refills at 1 token per 666ms. This is ~3-5× faster
//  than the old serialized queue for character pagination (which fetches
//  8 pages in parallel batches).
//
//  429 responses call `anilistBucket.penalize(ms)` to push the refill
//  clock forward — same behaviour as the old `penalize()` on the limiter.
const anilistBucket = tokenBucket({ capacity: 5, refillIntervalMs: 666 });
const ANILIST_MAX_RETRIES = 5;

async function anilistPost(query, variables) {
  return anilistBucket(() => _anilistPostWithRetry(query, variables));
}

async function _anilistPostWithRetry(query, variables) {
  let lastError = null;
  for (let attempt = 0; attempt <= ANILIST_MAX_RETRIES; attempt++) {
    try {
      const resp = await fetchWithTimeout(
        ANILIST_API,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "user-agent": "AniSaw/1.0 (megaplay-scraper)",
          },
          body: JSON.stringify({ query, variables }),
        },
        TIMEOUT_MS
      );

      // 429 = rate limited. Honor Retry-After if present, else backoff.
      if (resp.status === 429 || resp.status >= 500) {
        const retryAfter = Number(resp.headers.get("retry-after")) || 0;
        const backoffMs = retryAfter > 0
          ? Math.min(retryAfter * 1000, 30000)
          : Math.min(1000 * Math.pow(2, attempt), 16000);
        // v18: Penalize the token bucket so future requests also slow down.
        anilistBucket.penalize(backoffMs);
        if (attempt === ANILIST_MAX_RETRIES) {
          throw new Error(`AniList HTTP ${resp.status} (after ${attempt + 1} attempts)`);
        }
        await sleep(backoffMs);
        continue;
      }

      if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
      return resp.json();
    } catch (e) {
      lastError = e;
      // Network/timeout/abort: retry once with a short delay.
      if (attempt < ANILIST_MAX_RETRIES) {
        await sleep(500 * Math.pow(2, attempt));
        continue;
      }
    }
  }
  throw lastError || new Error("AniList request failed (unknown reason)");
}

// ---------------------------------------------------------------------------
// Jikan / MAL — title search
// ---------------------------------------------------------------------------

async function jikanGet(path) {
  const resp = await fetchWithTimeout(JIKAN_API + path, {
    headers: { "user-agent": "AniSaw/1.0 (megaplay-scraper)" },
  });
  if (!resp.ok) throw new Error(`Jikan HTTP ${resp.status}`);
  return resp.json();
}

/** Search Jikan/MAL by title. Returns up to `limit` matches with MAL IDs. */
async function searchJikanByTitle(query, limit = 10) {
  const data = await jikanGet(
    `/v4/anime?q=${encodeURIComponent(query)}&limit=${limit}&sfw=true&order_by=members&sort=desc`
  );
  return (data.data || []).map((j) => ({
    mal_id: j.mal_id,
    title: j.title_english || j.title,
    title_english: j.title_english || "",
    title_romaji: j.title || "",
    title_japanese: j.title_japanese || "",
    poster: j.images?.jpg?.large_image_url || j.images?.jpg?.image_url || "",
    banner: j.images?.jpg?.large_image_url || "",
    episodes_count: j.episodes || 0,
    score: j.score || 0,
    year: j.year || j.aired?.prop?.from?.year || "",
    status: j.status || "",
    genres: (j.genres || []).map((g) => g.name),
    studios: (j.studios || []).map((s) => s.name),
    synopsis: j.synopsis || "",
    source: "jikan",
  }));
}

// ---------------------------------------------------------------------------
// AniList — full details + relations (seasons) + characters/staff
// ---------------------------------------------------------------------------
//
// All AniList calls go through the rate-limited `anilistPost` defined above
// (429 retry + 700ms throttle). Direct fetch() to AniList is forbidden.

/** Get full anime details from AniList by MAL ID (incl. staff + characters). */
async function getAniListByMalId(malId) {
  // v18: Cache by MAL ID. The franchise BFS often re-visits the same node
  // via different relation paths — caching saves a full AniList round-trip
  // + character pagination on every re-visit.
  const cacheKey = `mal:${malId}`;
  return anilistByMalCache.getOrSet(cacheKey, async () => _getAniListByMalIdUncached(malId));
}

async function _getAniListByMalIdUncached(malId) {
  // v17 FIX: AniList caps perPage at 25 for characters/staff sub-fields
  // (NOT 50 as the docs imply — confirmed via live API test). The previous
  // code asked for perPage:50, got 25 back, and the pagination guard
  // (`if (length >= PER_PAGE)` where PER_PAGE=50) never triggered — so
  // long anime like One Piece/Naruto/Bleach only ever got their first 25
  // characters and first 25 staff. Now we ask for 25 (the real cap) and
  // paginate using pageInfo.hasNextPage so we always get the FULL list.
  const q = `
    query ($idMal: Int) {
      Media(idMal: $idMal, type: ANIME) {
        id
        idMal
        title { romaji english native }
        coverImage { large extraLarge medium color }
        bannerImage
        episodes
        averageScore
        season
        seasonYear
        startDate { year month day }
        endDate { year month day }
        status
        description(asHtml: false)
        genres
        duration
        format
        source
        studios(isMain: true) { nodes { name } }
        staff(page: 1, perPage: 25, sort: RELEVANCE) {
          pageInfo { hasNextPage currentPage lastPage }
          edges { role node { id name { full native } image { large } description siteUrl } }
        }
        characters(page: 1, perPage: 25, sort: [ROLE, RELEVANCE, ID]) {
          pageInfo { hasNextPage currentPage lastPage }
          edges { role node { id name { full native } image { large } description siteUrl } voiceActors(language: JAPANESE, sort: RELEVANCE) { name { full } image { large } } }
        }
        relations {
          edges {
            relationType
            node {
              id
              idMal
              title { romaji english native }
              format
              episodes
              duration
              season
              seasonYear
              startDate { year }
              status
              averageScore
              genres
              description(asHtml: false)
              coverImage { large extraLarge medium }
              bannerImage
              studios(isMain: true) { nodes { name } }
            }
          }
        }
      }
    }`;
  const data = await anilistPost(q, { idMal: Number(malId) });
  if (data?.errors?.length) {
    throw new Error(`AniList error: ${data.errors.map((e) => e.message).join("; ")}`);
  }
  const m = data?.data?.Media;
  if (!m) return null;
  // v16: Paginate characters + staff to get ALL of them (AniList caps
  // perPage at 50 for sub-fields, so we fetch pages 2, 3, ... until a
  // page returns fewer than 50 edges).  Pages are fetched in parallel.
  await paginateCharactersAndStaff(m, "idMal", malId);
  return anilistToAnime(m);
}

/** Get full anime details from AniList by AniList ID. */
async function getAniListById(anilistId) {
  // v18: Cache by AniList ID.
  const cacheKey = `anilist:${anilistId}`;
  return anilistByIdCache.getOrSet(cacheKey, async () => _getAniListByIdUncached(anilistId));
}

async function _getAniListByIdUncached(anilistId) {
  // v17 FIX: perPage=25 (AniList's actual cap) + pageInfo-driven pagination.
  const q = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        id
        idMal
        title { romaji english native }
        coverImage { large extraLarge medium color }
        bannerImage
        episodes
        averageScore
        season
        seasonYear
        startDate { year month day }
        endDate { year month day }
        status
        description(asHtml: false)
        genres
        duration
        format
        source
        studios(isMain: true) { nodes { name } }
        staff(page: 1, perPage: 25, sort: RELEVANCE) {
          pageInfo { hasNextPage currentPage lastPage }
          edges { role node { id name { full native } image { large } description siteUrl } }
        }
        characters(page: 1, perPage: 25, sort: [ROLE, RELEVANCE, ID]) {
          pageInfo { hasNextPage currentPage lastPage }
          edges { role node { id name { full native } image { large } description siteUrl } voiceActors(language: JAPANESE, sort: RELEVANCE) { name { full } image { large } } }
        }
        relations {
          edges {
            relationType
            node {
              id
              idMal
              title { romaji english native }
              format
              episodes
              duration
              season
              seasonYear
              startDate { year }
              status
              averageScore
              genres
              description(asHtml: false)
              coverImage { large extraLarge medium }
              bannerImage
              studios(isMain: true) { nodes { name } }
            }
          }
        }
      }
    }`;
  const data = await anilistPost(q, { id: Number(anilistId) });
  if (data?.errors?.length) {
    throw new Error(`AniList error: ${data.errors.map((e) => e.message).join("; ")}`);
  }
  const m = data?.data?.Media;
  if (!m) return null;
  // v16: Paginate characters + staff to get ALL of them.
  await paginateCharactersAndStaff(m, "id", anilistId);
  return anilistToAnime(m);
}

// v17 UNLIMITED: Paginate characters + staff sub-fields using pageInfo.
//
// CRITICAL FIX: AniList's `characters` and `staff` sub-fields are silently
// capped at perPage=25 (NOT 50 as the GraphQL schema suggests — confirmed
// via live API: a request for perPage=50 returns pageInfo.perPage=25 and
// lastPage=ceil(total/25)). The old code used perPage=50 and only paginated
// when a page returned >=50 edges, which NEVER happened, so anime were
// stuck with only their first 25 characters and first 25 staff.
//
// New strategy: use perPage=25, read pageInfo.hasNextPage + lastPage from
// the FIRST response, then fetch the remaining pages (2..lastPage) in
// parallel batches of 8. This guarantees we get 100% of the cast/staff
// (e.g. One Piece's ~2500 characters, Naruto's ~500 characters).
async function paginateCharactersAndStaff(media, idField, idValue) {
  const anilistId = media.id;
  if (!anilistId) return;
  const PER_PAGE = 25; // AniList's actual hard cap for sub-fields
  const MAX_PAGES = 200; // safety cap (200 × 25 = 5000 entries — covers One Piece)
  const PARALLEL_BATCH = 8; // fetch up to 8 pages concurrently

  const fetchCharPage = async (page) => {
    const q = `
      query ($id: Int, $page: Int) {
        Media(id: $id, type: ANIME) {
          characters(page: $page, perPage: ${PER_PAGE}, sort: [ROLE, RELEVANCE, ID]) {
            edges { role node { id name { full native } image { large } description siteUrl } voiceActors(language: JAPANESE, sort: RELEVANCE) { name { full } image { large } } }
          }
        }
      }`;
    try {
      const data = await anilistPost(q, { id: Number(anilistId), page });
      return data?.data?.Media?.characters?.edges ?? [];
    } catch { return []; }
  };
  const fetchStaffPage = async (page) => {
    const q = `
      query ($id: Int, $page: Int) {
        Media(id: $id, type: ANIME) {
          staff(page: $page, perPage: ${PER_PAGE}, sort: RELEVANCE) {
            edges { role node { id name { full native } image { large } description siteUrl } }
          }
        }
      }`;
    try {
      const data = await anilistPost(q, { id: Number(anilistId), page });
      return data?.data?.Media?.staff?.edges ?? [];
    } catch { return []; }
  };

  let charEdges = media.characters?.edges ?? [];
  let staffEdges = media.staff?.edges ?? [];

  // Determine how many pages we need from pageInfo returned on page 1.
  // (AniList returns lastPage = ceil(total/perPage).) Fall back to the
  // "only paginate if page 1 was full" heuristic if pageInfo is missing.
  const charLastPage = Number(media.characters?.pageInfo?.lastPage) || 0;
  const charHasNext = Boolean(media.characters?.pageInfo?.hasNextPage);
  const staffLastPage = Number(media.staff?.pageInfo?.lastPage) || 0;
  const staffHasNext = Boolean(media.staff?.pageInfo?.hasNextPage);

  const charNeedsPagination = charHasNext || charEdges.length >= PER_PAGE;
  const staffNeedsPagination = staffHasNext || staffEdges.length >= PER_PAGE;

  // Build the list of pages to fetch (2..lastPage), capped at MAX_PAGES.
  const pagesForChar = charNeedsPagination
    ? Array.from({ length: Math.max(0, Math.min(charLastPage || MAX_PAGES, MAX_PAGES) - 1) }, (_, i) => i + 2)
    : [];
  const pagesForStaff = staffNeedsPagination
    ? Array.from({ length: Math.max(0, Math.min(staffLastPage || MAX_PAGES, MAX_PAGES) - 1) }, (_, i) => i + 2)
    : [];

  // Fetch pages in parallel batches of PARALLEL_BATCH.
  const fetchInBatches = async (pages, fetcher, sink) => {
    for (let i = 0; i < pages.length; i += PARALLEL_BATCH) {
      const batch = pages.slice(i, i + PARALLEL_BATCH);
      const results = await Promise.all(batch.map(fetcher));
      for (const edges of results) {
        if (edges.length > 0) sink.push(...edges);
      }
    }
  };

  if (pagesForChar.length > 0) {
    await fetchInBatches(pagesForChar, fetchCharPage, charEdges);
  }
  if (pagesForStaff.length > 0) {
    await fetchInBatches(pagesForStaff, fetchStaffPage, staffEdges);
  }

  // Merge back into the media object.
  if (!media.characters) media.characters = { edges: [] };
  media.characters.edges = charEdges;
  if (!media.staff) media.staff = { edges: [] };
  media.staff.edges = staffEdges;
}

/**
 * Get a list of all seasons in a series, ordered chronologically.
 * For Naruto: returns [Naruto (mal 20), Naruto: Shippuden (mal 1735), ...].
 *
 * IMPORTANT: If the main anime's format is NOT TV (e.g. MOVIE, OVA, ONA,
 * SPECIAL), returns just [main]. Movies/OVAs/specials are standalone — they
 * should never pull TV prequels/sequels into their season tree. This keeps
 * "add Black Clover: Sword of the Wizard King" from dragging the Black Clover
 * TV series into a movie's season selector.
 */
async function getSeasonsByMalId(malId) {
  const main = await getAniListByMalId(malId);
  if (!main) return [];

  // Non-TV main entry → standalone, no season walk.
  if (main.format && main.format !== "TV") return [main];

  const visited = new Set([main.mal_id].filter(Boolean));
  const seasons = [main];

  async function walk(node) {
    if (!node?.relations?.edges) return;
    for (const edge of node.relations.edges) {
      const rel = edge.relationType;
      const n = edge.node;
      if (!n.idMal) continue;
      if (visited.has(n.idMal)) continue;
      if (rel !== "PREQUEL" && rel !== "SEQUEL") continue;
      if (n.format && n.format !== "TV") continue;
      visited.add(n.idMal);
      const seasonData = anilistNodeToAnime(n, rel);
      seasons.push(seasonData);
      try {
        const full = await getAniListByMalId(n.idMal);
        if (full) await walk(full);
      } catch {
        // rate limit or error — stop walking this branch
      }
    }
  }

  await walk(main);

  // Sort chronologically by year (ascending) so S1 is first, S2 is second,
  // etc. Falls back to insertion order when years are missing.
  seasons.sort((a, b) => {
    const ya = Number(a.year) || 9999;
    const yb = Number(b.year) || 9999;
    if (ya !== yb) return ya - yb;
    return 0;
  });

  return seasons.filter(Boolean);
}

/**
 * Walk the FULL AniList relation graph starting from `malId` and return every
 * NON-TV entry (MOVIE, OVA, ONA, SPECIAL) as a standalone record. Used by
 * the importer to automatically pull in every movie / OVA / special
 * connected to a franchise (e.g. all Demon Slayer movies when the user
 * types "add demon slayer", or all Black Clover OVAs).
 *
 * Walks EVERY relation type EXCEPT:
 *   • ADAPTATION / SOURCE — the original manga/novel (not anime we'd stream)
 *   • CHARACTER — cameo/crossover shorts that aren't part of the franchise
 *
 * Includes SEQUEL, PREQUEL, SIDE_STORY, SPIN_OFF, ALTERNATIVE, PARENT, and
 * OTHER — any of these can connect to a non-TV entry (e.g. Demon Slayer's
 * Mugen Train movie is a SEQUEL of the TV series; the Infinity Castle
 * trilogy are SEQUELs of the Hashira Training Arc TV season).
 *
 * CRITICAL: Each returned entry carries FULL cached metadata
 * (poster, banner, synopsis, genres, studios, score, status, year, format,
 * anilist_id, mal_id) extracted from the relation node during the BFS.
 * This means buildStandaloneAnime() always has a non-empty poster/banner/
 * synopsis EVEN IF the subsequent getAniListByMalId() re-fetch fails
 * (rate-limit 429 after TV seasons saturated the budget). Previously the
 * BFS stripped all metadata, producing movie records with empty
 * poster/banner/synopsis — the exact bug we are fixing.
 *
 * TV-format entries are intentionally excluded here — they belong in the
 * TV series' Season Selector (handled by getSeasonsByMalId), not as
 * standalone catalog entries.
 *
 * @param {number} malId  MAL ID of the franchise root (usually S1 of the TV series)
 * @returns {Promise<Array<{mal_id, anilist_id, title, year, format, poster, banner, description, genres, studios, score, status, season, duration, relation}>>}
 */
async function getFranchiseEntriesByMalId(malId) {
  const visited = new Set();
  const entries = [];
  const queue = [Number(malId)];
  let apiCalls = 0;
  const MAX_API_CALLS = 60; // hard cap so a huge franchise can't hang the import

  while (queue.length > 0 && apiCalls < MAX_API_CALLS) {
    const currentMalId = queue.shift();
    if (!currentMalId || visited.has(currentMalId)) continue;
    visited.add(currentMalId);

    let node = null;
    try {
      node = await getAniListByMalId(currentMalId);
      apiCalls++;
    } catch {
      // rate limit or 404 — skip this node, keep walking. The rate-limit
      // queue now retries with backoff, so this is rare.
      continue;
    }
    if (!node) continue;

    // Classify: TV → skip (handled by getSeasonsByMalId); everything else
    // (MOVIE, OVA, ONA, SPECIAL, MUSIC) → standalone entry.
    const fmt = (node.format || "").toUpperCase();
    if (fmt !== "TV") {
      // Use the FULL anilistNodeToAnime-like metadata already populated by
      // getAniListByMalId → anilistToAnime. node already has poster, banner,
      // description, genres, studios, score, status, season, duration, year.
      entries.push({
        mal_id: node.mal_id,
        anilist_id: node.anilist_id,
        title: node.title_english || node.title || "Unknown",
        year: node.year || "",
        season: node.season || "",
        format: fmt || "MOVIE",
        poster: node.poster || "",
        banner: node.banner || node.poster || "",
        description: node.description || "",
        genres: node.genres || [],
        studios: node.studios || [],
        score: node.score || 0,
        status: node.status || "",
        duration: node.duration || "",
        relation: "FRANCHISE_ENTRY",
      });
    }

    const edges = node.relations?.edges || [];
    for (const edge of edges) {
      const rel = edge.relationType;
      const n = edge.node;
      if (!n?.idMal) continue;
      if (visited.has(n.idMal)) continue;
      // Skip source-material and cameo relations — they aren't franchise
      // entries we want to import.
      if (rel === "ADAPTATION" || rel === "SOURCE" || rel === "CHARACTER") continue;
      // Walk every other relation type — non-TV entries can hide behind
      // SEQUEL, PREQUEL, SIDE_STORY, SPIN_OFF, ALTERNATIVE, PARENT, OTHER.
      queue.push(n.idMal);
    }
  }

  // De-duplicate by mal_id (defensive — the visited set already handles this
  // but a second guard is cheap).
  const seen = new Set();
  const unique = entries.filter((m) => {
    if (!m.mal_id || seen.has(m.mal_id)) return false;
    seen.add(m.mal_id);
    return true;
  });

  // Sort chronologically by year so the importer reports them in order.
  unique.sort((a, b) => (Number(a.year) || 9999) - (Number(b.year) || 9999));
  return unique;
}

/**
 * @deprecated Use {@link getFranchiseEntriesByMalId} instead.
 *
 * Backwards-compatible alias kept so any external caller that imports
 * `getFranchiseMoviesByMalId` continues to work. Filters the new rich
 * result down to MOVIE entries only.
 */
async function getFranchiseMoviesByMalId(malId) {
  const entries = await getFranchiseEntriesByMalId(malId);
  return entries
    .filter((e) => (e.format || "").toUpperCase() === "MOVIE")
    .map((e) => ({
      mal_id: e.mal_id,
      anilist_id: e.anilist_id,
      title: e.title,
      year: e.year,
      format: "MOVIE",
      // Carry the cached metadata so buildStandaloneAnime has a non-empty
      // fallback even if the re-fetch fails.
      poster: e.poster,
      banner: e.banner,
      description: e.description,
      genres: e.genres,
      studios: e.studios,
      score: e.score,
      status: e.status,
      season: e.season,
      duration: e.duration,
      relation: e.relation,
    }));
}

/**
 * Batch-fetch AniList relations for multiple MAL IDs in ONE GraphQL request.
 * Returns a Map: mal_id → { mal_id, title, has_prequel, sequels: [...], prequels: [...] }
 */
async function batchGetAniListRelations(malIds) {
  if (!malIds || malIds.length === 0) return {};

  const CHUNK_SIZE = 50;
  const result = {};

  for (let i = 0; i < malIds.length; i += CHUNK_SIZE) {
    const chunk = malIds.slice(i, i + CHUNK_SIZE);
    const aliases = chunk.map((id, idx) => {
      return `m${idx}: Media(idMal: ${Number(id)}, type: ANIME) {
        id idMal
        title { english romaji }
        relations {
          edges {
            relationType
            node {
              id idMal
              title { english romaji }
              format
              episodes
            }
          }
        }
      }`;
    });
    const query = `query { ${aliases.join(" ")} }`;

    try {
      const data = await anilistPost(query, {});
      if (data?.errors?.length) {
        // skip this chunk
        continue;
      }
      if (data?.data) {
        chunk.forEach((malId, idx) => {
          const m = data.data[`m${idx}`];
          if (m) {
            const edges = m.relations?.edges || [];
            const sequels = edges
              .filter(
                (e) =>
                  e.relationType === "SEQUEL" &&
                  e.node.idMal &&
                  (!e.node.format || e.node.format === "TV")
              )
              .map((e) => ({
                mal_id: e.node.idMal,
                title: e.node.title?.english || e.node.title?.romaji || "Unknown",
                episodes: e.node.episodes || 0,
              }));
            const prequels = edges
              .filter(
                (e) =>
                  e.relationType === "PREQUEL" &&
                  e.node.idMal &&
                  (!e.node.format || e.node.format === "TV")
              )
              .map((e) => ({
                mal_id: e.node.idMal,
                title: e.node.title?.english || e.node.title?.romaji || "Unknown",
              }));
            result[malId] = {
              mal_id: m.idMal,
              title: m.title?.english || m.title?.romaji || "Unknown",
              has_prequel: prequels.length > 0,
              prequels,
              sequels,
            };
          }
        });
      }
    } catch (e) {
      console.warn("[megaplay-scraper] batchGetAniListRelations failed:", e.message);
    }
  }

  return result;
}

/** Batch-fetch full AniList metadata for multiple MAL IDs. */
async function batchGetAniListMetadata(malIds) {
  if (!malIds || malIds.length === 0) return {};

  const CHUNK_SIZE = 50;
  const result = {};

  for (let i = 0; i < malIds.length; i += CHUNK_SIZE) {
    const chunk = malIds.slice(i, i + CHUNK_SIZE);
    const aliases = chunk.map((id, idx) => {
      return `m${idx}: Media(idMal: ${Number(id)}, type: ANIME) {
        id idMal
        title { english romaji native }
        coverImage { large extraLarge medium }
        bannerImage
        episodes
        averageScore
        seasonYear
        status
        description(asHtml: false)
        genres
        studios(isMain: true) { nodes { name } }
      }`;
    });
    const query = `query { ${aliases.join(" ")} }`;

    try {
      const data = await anilistPost(query, {});
      if (data?.errors?.length) continue;
      if (data?.data) {
        chunk.forEach((malId, idx) => {
          const m = data.data[`m${idx}`];
          if (m) {
            result[malId] = anilistToAnime(m);
          }
        });
      }
    } catch (e) {
      console.warn("[megaplay-scraper] batchGetAniListMetadata failed:", e.message);
    }
  }

  return result;
}

/** Search AniList by title (alternative to Jikan when Jikan is down). */
async function searchAniListByTitle(query, limit = 10) {
  const q = `
    query ($search: String, $perPage: Int) {
      Page(perPage: $perPage) {
        media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
          id
          idMal
          title { romaji english native }
          coverImage { large extraLarge medium color }
          bannerImage
          episodes
          averageScore
          seasonYear
          status
          description(asHtml: false)
          genres
          format
        }
      }
    }`;
  const data = await anilistPost(q, { search: query, perPage: limit });
  if (data?.errors?.length) {
    throw new Error(`AniList error: ${data.errors.map((e) => e.message).join("; ")}`);
  }
  const media = data?.data?.Page?.media || [];
  return media
    .filter((m) => m.idMal)
    .filter((m) => m.format === "TV" || m.format === "MOVIE" || m.format === "OVA")
    .map(anilistToAnime);
}

/** Try Jikan first (better at English title matching), then AniList. */
async function searchAnimeCombined(query) {
  // v18: Cache search results for 10 minutes. Repeated "add <title>" commands
  // for the same anime (common when re-importing) hit the cache instead of
  // re-querying Jikan + AniList.
  const cacheKey = `search:${String(query || "").toLowerCase().trim()}`;
  return anilistSearchCache.getOrSet(cacheKey, async () => _searchAnimeCombinedUncached(query));
}

async function _searchAnimeCombinedUncached(query) {
  try {
    const results = await searchJikanByTitle(query, 10);
    if (results.length > 0) return results;
  } catch {
    /* fall through to AniList */
  }
  try {
    return await searchAniListByTitle(query, 10);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// MegaPlay probe — find the real episode count for a MAL ID
// ---------------------------------------------------------------------------

/**
 * Probe a single MegaPlay episode URL. Returns true if the episode exists.
 *
 * MegaPlay doesn't send CORS headers AND requires a Referer header to bypass
 * its direct-access block — both are easy to set server-side.
 */
async function probeMegaPlayEpisode(malId, epNum, language) {
  // v18: Cache probe results. Episode existence rarely changes within an
  // import session, and the binary-search in probeMegaPlayEpisodeCount
  // hits the same (malId, ep, lang) tuple many times across re-imports.
  const cacheKey = `ep:${malId}:${epNum}:${language}`;
  return megaplayEpisodeCache.getOrSet(cacheKey, async () => _probeMegaPlayEpisodeUncached(malId, epNum, language));
}

async function _probeMegaPlayEpisodeUncached(malId, epNum, language) {
  const directUrl = `${MEGAPLAY_MAL}/${malId}/${epNum}/${language}`;
  try {
    // v16 TURBO: Reduced timeout from 5000ms to 4000ms — MegaPlay responds
    // in <1s normally, so 4s is still generous but fails faster on dead
    // episodes (which speeds up the binary search).
    const resp = await fetchWithTimeout(
      directUrl,
      {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
          referer: "https://anime-stream-hub.local/",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      },
      4000
    );
    if (!resp.ok) return false;
    const html = await resp.text();
    return isMegaPlayPageValid(html);
  } catch {
    return false;
  }
}

function isMegaPlayPageValid(html) {
  if (!html || html.length < 100) return false;
  const low = html.toLowerCase();
  // MegaPlay's "not found" page has "Error" in the title and "Error Code: 410"
  if (low.includes("<title>error")) return false;
  if (low.includes("error code:")) return false;
  if (low.includes("error-code")) return false;
  // The valid page has "File N - MegaPlay" in the title
  if (low.includes("file ") && low.includes("megaplay")) return true;
  // Fallback: look for player indicators
  if (low.includes("data-id") || low.includes("player")) return true;
  return false;
}

/**
 * Probe MegaPlay to find how many episodes of an anime are available in
 * the given language.
 *
 * v16 TURBO: All checkpoints are probed IN PARALLEL (one batch) instead of
 * sequentially.  This cuts the probing time from ~13 sequential round-trips
 * to just 1 batch + a short binary search.  For a typical 12-24 episode
 * anime, this is 3-5x faster.  For a 100+ episode anime, it's 8-10x faster.
 *
 * The result is identical to the old sequential approach — same episode
 * count, same accuracy.  Only the speed changes.
 */
async function probeMegaPlayEpisodeCount(malId, language = "sub") {
  // v18: Cache the final episode count. Re-importing the same anime no
  // longer re-probes every checkpoint + binary-search step.
  const cacheKey = `count:${malId}:${language}`;
  return megaplayCountCache.getOrSet(cacheKey, async () => _probeMegaPlayEpisodeCountUncached(malId, language));
}

async function _probeMegaPlayEpisodeCountUncached(malId, language = "sub") {
  // Step 1: does episode 1 exist? (sequential — needed to know if anime
  // is on MegaPlay at all)
  const ep1Exists = await probeMegaPlayEpisode(malId, 1, language);
  if (!ep1Exists) return 0;

  // Step 2: probe ALL checkpoints IN PARALLEL (one batch).
  // Old code probed these one at a time — that was the bottleneck.
  const checkpoints = [12, 24, 25, 26, 50, 100, 150, 200, 300, 500, 750, 1000, 1500];
  const checkpointResults = await Promise.all(
    checkpoints.map((ep) => probeMegaPlayEpisode(malId, ep, language).then((exists) => ({ ep, exists })))
  );

  // Find the boundary: lastExists = highest checkpoint that exists,
  // firstMissing = lowest checkpoint that doesn't exist.
  let lastExists = 1;
  let firstMissing = null;
  for (const { ep, exists } of checkpointResults) {
    if (exists) {
      lastExists = ep;
    } else {
      firstMissing = ep;
      break;  // checkpoints are in ascending order — first miss is the boundary
    }
  }

  // If all checkpoints exist, the anime has 1500+ episodes — return 1500.
  if (!firstMissing) return lastExists;

  // Step 3: binary search between lastExists and firstMissing (sequential —
  // each step depends on the previous, but the range is now tight).
  let lo = lastExists;
  let hi = firstMissing - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi + 1) / 2);
    const exists = await probeMegaPlayEpisode(malId, mid, language);
    if (exists) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

/** Quick MegaPlay probe — only checks if episode 1 exists. */
async function quickProbeMegaPlay(malId, language = "sub") {
  return probeMegaPlayEpisode(malId, 1, language);
}

// ---------------------------------------------------------------------------
// AniList object converters
// ---------------------------------------------------------------------------

function anilistToAnime(m) {
  const title = m.title?.english || m.title?.romaji || m.title?.native || "Unknown";
  const staffEdges = m.staff?.edges ?? [];
  const charEdges = m.characters?.edges ?? [];

  const staff = staffEdges.map((edge) => ({
    id: edge.node?.id ? `anilist-staff-${edge.node.id}` : undefined,
    name: edge.node?.name?.full || "",
    nativeName: edge.node?.name?.native || "",
    role: edge.role || "Staff",
    image: edge.node?.image?.large || "",
    description: compactDescription(edge.node?.description),
    siteUrl: edge.node?.siteUrl || "",
  }));

  const characters = charEdges.map((edge) => {
    const voiceActor = edge.voiceActors?.[0];
    return {
      id: edge.node?.id ? `anilist-character-${edge.node.id}` : undefined,
      name: edge.node?.name?.full || "",
      nativeName: edge.node?.name?.native || "",
      role:
        [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""]
          .filter(Boolean)
          .join(" - ") || "Character",
      image: edge.node?.image?.large || "",
      description: compactDescription(edge.node?.description),
      siteUrl: edge.node?.siteUrl || "",
    };
  });

  return {
    mal_id: m.idMal || null,
    anilist_id: m.id,
    title,
    title_english: m.title?.english || title,
    title_romaji: m.title?.romaji || "",
    title_japanese: m.title?.native || "",
    poster: m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || "",
    banner: m.bannerImage || m.coverImage?.extraLarge || m.coverImage?.large || "",
    description: stripHtml(m.description),
    year: m.seasonYear ? String(m.seasonYear) : (m.startDate?.year ? String(m.startDate.year) : ""),
    season: m.season || "",
    genres: m.genres || [],
    episodes_count: m.episodes || 0,
    duration: m.duration ? String(m.duration) : "",
    format: m.format || "TV",
    score: m.averageScore ? m.averageScore / 10 : 0,
    status: anilistStatus(m.status),
    studios: (m.studios?.nodes || []).map((s) => s.name),
    staff,
    characters,
    // Preserve the raw relations tree so getSeasonsByMalId() can walk the
    // PREQUEL/SEQUEL chain. Without this field, the walk function hits
    // `if (!node?.relations?.edges) return;` and exits immediately,
    // causing only the first season to be discovered.
    relations: m.relations || null,
    source: "anilist",
  };
}

function anilistNodeToAnime(n, relationType) {
  const title = n.title?.english || n.title?.romaji || "Unknown";
  return {
    mal_id: n.idMal,
    anilist_id: n.id,
    title,
    title_english: n.title?.english || title,
    title_romaji: n.title?.romaji || "",
    title_japanese: n.title?.native || "",
    // ─── FULL metadata from the relation node (was previously empty) ───
    // The relation GraphQL query now includes coverImage, bannerImage,
    // description, duration, genres, studios, averageScore, status, season,
    // and startDate — so we cache ALL of them here. This means
    // buildStandaloneAnime always has a non-empty poster/banner/synopsis
    // even if the subsequent getAniListByMalId() re-fetch fails (rate limit
    // 429, 5xx, 404). Previously movie records were committed with EMPTY
    // poster/banner/synopsis when AniList was rate-limited.
    poster: n.coverImage?.extraLarge || n.coverImage?.large || n.coverImage?.medium || "",
    banner: n.bannerImage || n.coverImage?.extraLarge || n.coverImage?.large || "",
    description: stripHtml(n.description || ""),
    year: n.seasonYear ? String(n.seasonYear) : (n.startDate?.year ? String(n.startDate.year) : ""),
    season: n.season || "",
    genres: n.genres || [],
    episodes_count: n.episodes || 0,
    duration: n.duration ? String(n.duration) : "",
    score: n.averageScore ? n.averageScore / 10 : 0,
    status: anilistStatus(n.status),
    studios: (n.studios?.nodes || []).map((s) => s.name),
    // Staff/characters are NOT included in relation nodes — only the full
    // Media query carries them. These stay empty until buildStandaloneAnime
    // re-fetches the full record (which is now retried via the rate-limit
    // queue, so it almost always succeeds).
    staff: [],
    characters: [],
    source: "anilist",
    relation: relationType,
  };
}

function anilistStatus(s) {
  if (!s) return "";
  const map = {
    FINISHED: "Finished Airing",
    RELEASING: "Currently Airing",
    NOT_YET_RELEASED: "Not yet aired",
    CANCELLED: "Cancelled",
  };
  return map[s] || s;
}

function stripHtml(text) {
  return String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .trim();
}

function compactDescription(text) {
  return stripHtml(text).replace(/\s+/g, " ").slice(0, 220);
}

// ---------------------------------------------------------------------------
// Command parsing — minimal port of the scraper's parseCommand
// ---------------------------------------------------------------------------

function parseCommand(command) {
  let cmd = String(command || "").toLowerCase().trim();
  cmd = cmd.replace(/^(add|all)\s+/, "");
  return cmd.replace(/\s+/g, " ").trim();
}

export {
  // search
  searchJikanByTitle,
  searchAniListByTitle,
  searchAnimeCombined,
  // anilist
  getAniListByMalId,
  getAniListById,
  getSeasonsByMalId,
  getFranchiseEntriesByMalId,
  getFranchiseMoviesByMalId, // deprecated alias (filters to MOVIE only)
  batchGetAniListRelations,
  batchGetAniListMetadata,
  // megaplay probe
  probeMegaPlayEpisode,
  probeMegaPlayEpisodeCount,
  quickProbeMegaPlay,
  // misc
  parseCommand,
  sleep,
  stripHtml,
  compactDescription,
  anilistToAnime,
};
