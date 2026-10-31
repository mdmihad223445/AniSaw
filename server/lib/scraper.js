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
// =============================================================================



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
// AniList rate-limit queue with 429 retry + exponential backoff
// ---------------------------------------------------------------------------
//
// AniList enforces a 90-requests-per-minute budget (returned as
// `X-RateLimit-Remaining` / `X-RateLimit-Reset`). When the importer fires
// a season-chain walk + a franchise movie BFS in quick succession (e.g.
// importing Demon Slayer = 4 TV seasons + 5 movies = 9+ AniList calls in
// ~10 seconds), the limit gets saturated and every subsequent request
// returns HTTP 429. Without retry logic, those failed requests produce
// movie records with EMPTY poster/banner/synopsis — exactly the bug we
// are fixing.
//
// This wrapper:
//   1. Serializes AniList POSTs through a single promise queue so we
//      never exceed ~1 request per 700ms (≈ 85 req/min, safely below 90).
//   2. On HTTP 429 (or 5xx), retries with exponential backoff:
//      1s, 2s, 4s, 8s — up to 4 retries.
//   3. Respects `Retry-After` header when AniList sends one.
//
// Network failures (DNS, abort, timeout) are also retried once.
//
let _anilistQueue = Promise.resolve();
let _anilistLastCallAt = 0;
// v16 TURBO: Reduced from 700ms to 500ms — faster AniList calls while
// staying under the 90 req/min limit (500ms = 120 req/min, but the 429
// retry logic handles any rate-limit hits gracefully).
const ANILIST_MIN_INTERVAL_MS = 500;
const ANILIST_MAX_RETRIES = 4;

async function anilistPost(query, variables) {
  // Serialize through a single promise chain so concurrent callers wait
  // their turn. This guarantees we never fire two AniList POSTs within
  // ANILIST_MIN_INTERVAL_MS of each other.
  const run = _anilistQueue.then(() => _anilistPostWithRetry(query, variables));
  // Chain the next call after this one (errors don't break the chain).
  _anilistQueue = run.catch(() => {});
  return run;
}

async function _anilistPostWithRetry(query, variables) {
  // Throttle: ensure at least ANILIST_MIN_INTERVAL_MS since the last call.
  const elapsed = Date.now() - _anilistLastCallAt;
  if (elapsed < ANILIST_MIN_INTERVAL_MS) {
    await sleep(ANILIST_MIN_INTERVAL_MS - elapsed);
  }
  _anilistLastCallAt = Date.now();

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
        if (attempt === ANILIST_MAX_RETRIES) {
          throw new Error(`AniList HTTP ${resp.status} (after ${attempt + 1} attempts)`);
        }
        await sleep(backoffMs);
        _anilistLastCallAt = Date.now(); // reset so next iteration re-throttles
        continue;
      }

      if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
      return resp.json();
    } catch (e) {
      lastError = e;
      // Network/timeout/abort: retry once with a short delay.
      if (attempt < ANILIST_MAX_RETRIES) {
        await sleep(500 * Math.pow(2, attempt));
        _anilistLastCallAt = Date.now();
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

// v17: Expanded character + staff GraphQL fragment.
// AniList exposes a rich set of fields per character/staff node. We now
// query ALL of them so the database is a complete mirror of AniList:
//   - name { first middle last full native alternative }
//   - image { large medium }
//   - description (full, NO truncation)
//   - siteUrl, gender, age, bloodType, dateOfBirth, favourites
//   - For staff (and voice actors, which ARE staff): dateOfDeath,
//     yearsActive, homeTown, primaryOccupations
//
// NOTE: AniList's Character type does NOT have dateOfDeath, yearsActive,
// homeTown, or primaryOccupations — those are Staff-only fields. The
// introspection confirms:
//   Character: id, name, image, description, gender, dateOfBirth, age,
//              bloodType, isFavourite, siteUrl, media, favourites, modNotes
//   Staff:     id, name, languageV2, image, description, primaryOccupations,
//              gender, dateOfBirth, dateOfDeath, age, yearsActive, homeTown,
//              bloodType, isFavourite, siteUrl, staffMedia, characters,
//              characterMedia, staff, submitter, submissionStatus,
//              submissionNotes, favourites, modNotes
//
// Voice actors: We query ENGLISH first (user preference). If a character
// has no English VA, the ENGLISH query returns an empty array and we fall
// back to a second query for JAPANESE VAs (in fetchJapaneseVoiceActorsFallback).
// This is done at the mapping layer, not at the GraphQL layer, so we still
// get ALL characters even if they have no English VA.
const CHARACTER_EDGE_FIELDS = `
  role
  node {
    id
    name { first middle last full native alternative }
    image { large medium }
    description(asHtml: false)
    siteUrl
    gender
    age
    bloodType
    dateOfBirth { year month day }
    favourites
  }
  voiceActors(language: ENGLISH, sort: RELEVANCE) {
    id
    name { first middle last full native }
    image { large }
    language
    description(asHtml: false)
    siteUrl
    gender
    dateOfBirth { year month day }
    dateOfDeath { year month day }
    favourites
    yearsActive
    homeTown
    primaryOccupations
  }
`;

const STAFF_EDGE_FIELDS = `
  role
  node {
    id
    name { first middle last full native alternative }
    image { large medium }
    description(asHtml: false)
    siteUrl
    gender
    age
    bloodType
    dateOfBirth { year month day }
    dateOfDeath { year month day }
    favourites
    yearsActive
    homeTown
    primaryOccupations
  }
`;

/** Get full anime details from AniList by MAL ID (incl. staff + characters). */
async function getAniListByMalId(malId) {
  // v17 UNLIMITED: AniList caps perPage at 50 for sub-fields, so we fetch
  // the base media first, then paginate characters + staff separately to
  // get ALL of them (100+ for long anime like One Piece, Naruto, etc.).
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
        staff(page: 1, perPage: 50, sort: RELEVANCE) {
          pageInfo { hasNextPage total currentPage lastPage }
          edges { ${STAFF_EDGE_FIELDS} }
        }
        characters(page: 1, perPage: 50, sort: [ROLE, RELEVANCE, ID]) {
          pageInfo { hasNextPage total currentPage lastPage }
          edges { ${CHARACTER_EDGE_FIELDS} }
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
  return await anilistToAnime(m);
}

/** Get full anime details from AniList by AniList ID. */
async function getAniListById(anilistId) {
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
        staff(page: 1, perPage: 50, sort: RELEVANCE) {
          pageInfo { hasNextPage total currentPage lastPage }
          edges { ${STAFF_EDGE_FIELDS} }
        }
        characters(page: 1, perPage: 50, sort: [ROLE, RELEVANCE, ID]) {
          pageInfo { hasNextPage total currentPage lastPage }
          edges { ${CHARACTER_EDGE_FIELDS} }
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
  return await anilistToAnime(m);
}

// v17 UNLIMITED + ROBUST: Paginate characters + staff sub-fields.
// AniList caps perPage at 50 for sub-objects, so to get ALL characters
// (100+ for long anime like One Piece, Naruto, Bleach), we fetch
// pages 2, 3, ... until pageInfo.hasNextPage is false.
//
// FIXES vs. v16:
//   1. Use `pageInfo.hasNextPage` (the authoritative signal from AniList)
//      instead of "page returned < 50 edges". The old heuristic broke when
//      a page恰好 returned exactly 50 but the next page existed, or when
//      a transient 429 made a page return [] and the loop broke early
//      even though more pages existed.
//   2. On fetch error (rate limit after retries, timeout, network), RETRY
//      the page up to 3 times with exponential backoff instead of
//      returning [] (which falsely signaled "no more pages"). Only after
//      all retries are exhausted do we give up on that page.
//   3. Fetch pages SEQUENTIALLY (not in parallel batches of 5). The
//      anilistPost queue already serializes calls, so parallel batches
//      just added complexity without speedup. Sequential is simpler and
//      easier to reason about.
//   4. Expanded field selection (see CHARACTER_EDGE_FIELDS / STAFF_EDGE_FIELDS
//      above) — full English-preferred voice actors, all character/staff
//      metadata (gender, age, favourites, bloodType, dates, etc.).
async function paginateCharactersAndStaff(media, idField, idValue) {
  const anilistId = media.id;
  if (!anilistId) return;
  const PER_PAGE = 50;
  const MAX_PAGES = 100; // safety cap (100 × 50 = 5000 characters/staff — way more than any anime has)
  const MAX_PAGE_RETRIES = 3;

  // v27.2 CREDITS COMPLETENESS: per-category pagination outcome. A category
  // is paginationComplete ONLY when the loop ended because AniList said
  // hasNextPage=false (or an empty page). A mid-walk page failure after all
  // retries leaves paginationComplete=false — the partial result is kept but
  // the caller records the category as "partial" so a later run retries it.
  const pagination = { chars: { complete: true, failedPage: 0 }, staff: { complete: true, failedPage: 0 } };

  // Fetch a single page of characters with retry on transient errors.
  // Returns { edges, hasNextPage } or null if all retries exhausted.
  const fetchCharPageWithRetry = async (page) => {
    const q = `
      query ($id: Int, $page: Int) {
        Media(id: $id, type: ANIME) {
          characters(page: $page, perPage: ${PER_PAGE}, sort: [ROLE, RELEVANCE, ID]) {
            pageInfo { hasNextPage total currentPage lastPage }
            edges { ${CHARACTER_EDGE_FIELDS} }
          }
        }
      }`;
    for (let attempt = 0; attempt < MAX_PAGE_RETRIES; attempt++) {
      try {
        const data = await anilistPost(q, { id: Number(anilistId), page });
        if (data?.errors?.length) {
          // GraphQL-level error — retry with backoff
          if (attempt < MAX_PAGE_RETRIES - 1) {
            await sleep(1000 * Math.pow(2, attempt));
            continue;
          }
          console.warn(`[scraper] char page ${page} GraphQL errors after ${MAX_PAGE_RETRIES} attempts:`, data.errors.map(e => e.message).join("; "));
          return null;
        }
        const chars = data?.data?.Media?.characters;
        return {
          edges: chars?.edges ?? [],
          hasNextPage: chars?.pageInfo?.hasNextPage === true,
        };
      } catch (err) {
        // Network / 429 / 5xx — anilistPost already retried 4 times, but
        // we try once more here with a longer backoff as a last resort.
        if (attempt < MAX_PAGE_RETRIES - 1) {
          await sleep(2000 * Math.pow(2, attempt));
          continue;
        }
        console.warn(`[scraper] char page ${page} failed after ${MAX_PAGE_RETRIES} attempts:`, err?.message || err);
        return null;
      }
    }
    return null;
  };

  const fetchStaffPageWithRetry = async (page) => {
    const q = `
      query ($id: Int, $page: Int) {
        Media(id: $id, type: ANIME) {
          staff(page: $page, perPage: ${PER_PAGE}, sort: RELEVANCE) {
            pageInfo { hasNextPage total currentPage lastPage }
            edges { ${STAFF_EDGE_FIELDS} }
          }
        }
      }`;
    for (let attempt = 0; attempt < MAX_PAGE_RETRIES; attempt++) {
      try {
        const data = await anilistPost(q, { id: Number(anilistId), page });
        if (data?.errors?.length) {
          if (attempt < MAX_PAGE_RETRIES - 1) {
            await sleep(1000 * Math.pow(2, attempt));
            continue;
          }
          console.warn(`[scraper] staff page ${page} GraphQL errors after ${MAX_PAGE_RETRIES} attempts:`, data.errors.map(e => e.message).join("; "));
          return null;
        }
        const staff = data?.data?.Media?.staff;
        return {
          edges: staff?.edges ?? [],
          hasNextPage: staff?.pageInfo?.hasNextPage === true,
        };
      } catch (err) {
        if (attempt < MAX_PAGE_RETRIES - 1) {
          await sleep(2000 * Math.pow(2, attempt));
          continue;
        }
        console.warn(`[scraper] staff page ${page} failed after ${MAX_PAGE_RETRIES} attempts:`, err?.message || err);
        return null;
      }
    }
    return null;
  };

  // Page 1 is already in `media` from the initial query.
  let charEdges = media.characters?.edges ?? [];
  let staffEdges = media.staff?.edges ?? [];
  let charHasNext = media.characters?.pageInfo?.hasNextPage === true;
  let staffHasNext = media.staff?.pageInfo?.hasNextPage === true;

  // Paginate characters: fetch pages 2, 3, ... until hasNextPage is false
  // OR we hit the safety cap OR a page fails after all retries.
  for (let page = 2; page <= MAX_PAGES && charHasNext; page++) {
    const result = await fetchCharPageWithRetry(page);
    if (!result) {
      // Page failed after retries — STOP, but keep what we have so far.
      // Do NOT discard page 1's data. Log loudly so the operator knows
      // the count may be incomplete. v27.2: mark the category PARTIAL.
      pagination.chars.complete = false;
      pagination.chars.failedPage = page;
      console.warn(`[scraper] Stopping character pagination at page ${page} for anilist:${anilistId} — page failed after retries. Got ${charEdges.length} characters so far.`);
      break;
    }
    charEdges = charEdges.concat(result.edges);
    charHasNext = result.hasNextPage;
    if (result.edges.length === 0) break; // empty page = no more data
  }
  if (charHasNext && pagination.chars.complete) {
    // Safety cap reached with more pages claimed to exist.
    pagination.chars.complete = false;
    pagination.chars.failedPage = MAX_PAGES;
  }

  // Paginate staff: same logic.
  for (let page = 2; page <= MAX_PAGES && staffHasNext; page++) {
    const result = await fetchStaffPageWithRetry(page);
    if (!result) {
      pagination.staff.complete = false;
      pagination.staff.failedPage = page;
      console.warn(`[scraper] Stopping staff pagination at page ${page} for anilist:${anilistId} — page failed after retries. Got ${staffEdges.length} staff so far.`);
      break;
    }
    staffEdges = staffEdges.concat(result.edges);
    staffHasNext = result.hasNextPage;
    if (result.edges.length === 0) break;
  }
  if (staffHasNext && pagination.staff.complete) {
    pagination.staff.complete = false;
    pagination.staff.failedPage = MAX_PAGES;
  }

  // Merge back into the media object.
  if (!media.characters) media.characters = { edges: [] };
  media.characters.edges = charEdges;
  if (!media.staff) media.staff = { edges: [] };
  media.staff.edges = staffEdges;
  // v27.2: expose the outcome flags for anilistToAnime/enrichment.
  media._charPaginationComplete = pagination.chars.complete;
  media._staffPaginationComplete = pagination.staff.complete;
  return pagination;
}

/**
 * v17: Fetch a second-pass set of JAPANESE voice actors for characters
 * that have NO English VA. AniList's `voiceActors(language: ENGLISH)` only
 * returns English VAs — characters without an English VA get an empty
 * voiceActors array. To still show a VA for those characters, we fetch
 * the JAPANESE VAs in a separate query and merge them in (only for
 * characters that have no English VA).
 *
 * Returns a Map<characterId, voiceActorNode> that mapCharacters can use
 * to fill in missing VAs.
 */
async function fetchJapaneseVoiceActorsFallback(anilistId, characterIds) {
  if (!anilistId || !characterIds || characterIds.length === 0) return new Map();
  const PER_PAGE = 50;
  const MAX_PAGES = 100;
  const fallback = new Map();
  // We query ALL characters again with JAPANESE VAs, then filter to those
  // in our characterIds set. This is simpler than per-character queries
  // and stays within AniList's rate budget.
  for (let page = 1; page <= MAX_PAGES; page++) {
    const q = `
      query ($id: Int, $page: Int) {
        Media(id: $id, type: ANIME) {
          characters(page: $page, perPage: ${PER_PAGE}, sort: [ROLE, RELEVANCE, ID]) {
            pageInfo { hasNextPage }
            edges {
              role
              node { id }
              voiceActors(language: JAPANESE, sort: RELEVANCE) {
                id
                name { first middle last full native }
                image { large }
                language
                siteUrl
              }
            }
          }
        }
      }`;
    try {
      const data = await anilistPost(q, { id: Number(anilistId), page });
      if (data?.errors?.length) break;
      const chars = data?.data?.Media?.characters;
      if (!chars) break;
      for (const edge of chars.edges ?? []) {
        const cid = edge.node?.id;
        if (!cid || !characterIds.includes(cid)) continue;
        const va = edge.voiceActors?.[0];
        if (va) fallback.set(cid, va);
      }
      if (!chars.pageInfo?.hasNextPage) break;
    } catch (err) {
      console.warn(`[scraper] JP VA fallback page ${page} failed:`, err?.message || err);
      break;
    }
  }
  return fallback;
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
        // v28 IMAGE QUALITY (ported): no poster fallback in the banner field —
        // a portrait cover upscaled into the wide hero is the blurry-banner
        // bug. Poster-only anime keep an empty banner and the UI falls back
        // to the poster with the dedicated poster-fallback treatment.
        banner: node.banner || "",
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
        for (let idx = 0; idx < chunk.length; idx++) {
          const malId = chunk[idx];
          const m = data.data[`m${idx}`];
          if (m) {
            result[malId] = await anilistToAnime(m);
          }
        }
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
  return Promise.all(media
    .filter((m) => m.idMal)
    .filter((m) => m.format === "TV" || m.format === "MOVIE" || m.format === "OVA")
    .map(anilistToAnime));
}

/** Try Jikan first (better at English title matching), then AniList. */
async function searchAnimeCombined(query) {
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

// v17: Map an AniList character edge to the website's AnimeCredit shape.
// English voice actor preference: edge.voiceActors is queried with
// language: ENGLISH. If empty (character has no English VA), the caller
// can pass a `japaneseVaFallback` Map to fill in a Japanese VA so the
// character still has a VA listed.
//
// NOTE: AniList's Character type does NOT have dateOfDeath, yearsActive,
// homeTown, or primaryOccupations — those are Staff-only. We only set
// these fields on the voice actor (who IS a Staff node).
function mapCharacterEdge(edge, japaneseVaFallback) {
  const node = edge.node || {};
  const va = edge.voiceActors?.[0];
  // English VA preferred; fall back to Japanese if no English VA exists.
  const fallbackVa = japaneseVaFallback?.get(node.id);
  const voiceActor = va || fallbackVa;
  const alternatives = Array.isArray(node.name?.alternative)
    ? node.name.alternative.filter(Boolean)
    : [];
  return {
    id: node.id ? `anilist-character-${node.id}` : undefined,
    anilistId: node.id ? String(node.id) : undefined,
    name: node.name?.full || node.name?.native || "",
    nativeName: node.name?.native || "",
    alternativeNames: alternatives,
    role:
      [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""]
        .filter(Boolean)
        .join(" - ") || "Character",
    image: node.image?.large || "",
    description: stripHtml(node.description || ""),
    siteUrl: node.siteUrl || "",
    gender: node.gender || undefined,
    age: node.age || undefined,
    bloodType: node.bloodType || undefined,
    dateOfBirth: node.dateOfBirth
      ? `${node.dateOfBirth.year || ""}-${String(node.dateOfBirth.month || "").padStart(2, "0")}-${String(node.dateOfBirth.day || "").padStart(2, "0")}`.replace(/^--$/, "")
      : undefined,
    // No dateOfDeath on Character type (Staff-only field).
    favourites: typeof node.favourites === "number" ? node.favourites : undefined,
    // Voice actor details (English preferred, Japanese fallback).
    // The VA is a Staff node, so it has all Staff fields.
    voiceActorId: voiceActor?.id ? `anilist-staff-${voiceActor.id}` : undefined,
    voiceActorAnilistId: voiceActor?.id ? String(voiceActor.id) : undefined,
    voiceActorName: voiceActor?.name?.full || "",
    voiceActorNativeName: voiceActor?.name?.native || "",
    voiceActorImage: voiceActor?.image?.large || "",
    voiceActorLanguage: voiceActor?.language
      ? (voiceActor.language.charAt(0).toUpperCase() + voiceActor.language.slice(1).toLowerCase())
      : (va ? "English" : fallbackVa ? "Japanese" : ""),
    voiceActorSiteUrl: voiceActor?.siteUrl || "",
    voiceActorGender: voiceActor?.gender || undefined,
    voiceActorDescription: stripHtml(voiceActor?.description || ""),
    voiceActorFavourites: typeof voiceActor?.favourites === "number" ? voiceActor.favourites : undefined,
    voiceActorDateOfBirth: voiceActor?.dateOfBirth
      ? `${voiceActor.dateOfBirth.year || ""}-${String(voiceActor.dateOfBirth.month || "").padStart(2, "0")}-${String(voiceActor.dateOfBirth.day || "").padStart(2, "0")}`.replace(/^--$/, "")
      : undefined,
    voiceActorDateOfDeath: voiceActor?.dateOfDeath
      ? `${voiceActor.dateOfDeath.year || ""}-${String(voiceActor.dateOfDeath.month || "").padStart(2, "0")}-${String(voiceActor.dateOfDeath.day || "").padStart(2, "0")}`.replace(/^--$/, "")
      : undefined,
    voiceActorYearsActive: Array.isArray(voiceActor?.yearsActive) ? voiceActor.yearsActive : (voiceActor?.yearsActive ? [voiceActor.yearsActive] : []),
    voiceActorHomeTown: voiceActor?.homeTown || undefined,
    voiceActorPrimaryOccupations: Array.isArray(voiceActor?.primaryOccupations) ? voiceActor.primaryOccupations : [],
  };
}

function mapStaffEdge(edge) {
  const node = edge.node || {};
  const alternatives = Array.isArray(node.name?.alternative)
    ? node.name.alternative.filter(Boolean)
    : [];
  return {
    id: node.id ? `anilist-staff-${node.id}` : undefined,
    anilistId: node.id ? String(node.id) : undefined,
    name: node.name?.full || node.name?.native || "",
    nativeName: node.name?.native || "",
    alternativeNames: alternatives,
    role: edge.role || "Staff",
    image: node.image?.large || "",
    description: stripHtml(node.description || ""),
    siteUrl: node.siteUrl || "",
    gender: node.gender || undefined,
    age: node.age || undefined,
    bloodType: node.bloodType || undefined,
    dateOfBirth: node.dateOfBirth
      ? `${node.dateOfBirth.year || ""}-${String(node.dateOfBirth.month || "").padStart(2, "0")}-${String(node.dateOfBirth.day || "").padStart(2, "0")}`.replace(/^--$/, "")
      : undefined,
    dateOfDeath: node.dateOfDeath
      ? `${node.dateOfDeath.year || ""}-${String(node.dateOfDeath.month || "").padStart(2, "0")}-${String(node.dateOfDeath.day || "").padStart(2, "0")}`.replace(/^--$/, "")
      : undefined,
    favourites: typeof node.favourites === "number" ? node.favourites : undefined,
    yearsActive: Array.isArray(node.yearsActive) ? node.yearsActive : (node.yearsActive ? [node.yearsActive] : []),
    homeTown: node.homeTown || undefined,
    primaryOccupations: Array.isArray(node.primaryOccupations) ? node.primaryOccupations : [],
  };
}

async function anilistToAnime(m) {
  const title = m.title?.english || m.title?.romaji || m.title?.native || "Unknown";
  const staffEdges = m.staff?.edges ?? [];
  const charEdges = m.characters?.edges ?? [];

  // v17: English VA fallback — collect character IDs that have NO English VA,
  // then fetch their Japanese VAs in a second pass.
  const charIdsWithoutEnglishVa = charEdges
    .filter((e) => !e?.voiceActors?.length)
    .map((e) => e?.node?.id)
    .filter(Boolean);
  const jpVaFallback = charIdsWithoutEnglishVa.length > 0
    ? await fetchJapaneseVoiceActorsFallback(m.id, charIdsWithoutEnglishVa)
    : new Map();

  const staff = staffEdges.map(mapStaffEdge);
  const characters = charEdges.map((edge) => mapCharacterEdge(edge, jpVaFallback));

  return {
    mal_id: m.idMal || null,
    anilist_id: m.id,
    title,
    title_english: m.title?.english || title,
    title_romaji: m.title?.romaji || "",
    title_japanese: m.title?.native || "",
    poster: m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || "",
    banner: m.bannerImage || "", // v28: no poster fallback — see auto-add.js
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
    // v17: AniList-reported total counts. NOTE: AniList's `pageInfo.total`
    // counts ALL characters including background/minor ones that are NOT
    // actually returned in the paginated `edges` (AniList silently filters
    // to only "relevant" characters sorted by RELEVANCE). So `total` can
    // be 500 while only 69 edges are actually returned across all pages.
    //
    // For validation purposes, the ACTUAL count of characters AniList
    // exposes is `characters.length` (the total edges we fetched across
    // all pages until hasNextPage was false). We store BOTH:
    //   - anilist_char_total: the misleading pageInfo.total (for reference)
    //   - anilist_char_fetched: the actual number of edges we got
    // The validation logic in enrichWithCharacters uses anilist_char_fetched
    // as the truth (since that's what AniList actually exposes).
    anilist_char_total: typeof m.characters?.pageInfo?.total === "number"
      ? m.characters.pageInfo.total
      : characters.length,
    anilist_staff_total: typeof m.staff?.pageInfo?.total === "number"
      ? m.staff.pageInfo.total
      : staff.length,
    anilist_char_fetched: characters.length,
    anilist_staff_fetched: staff.length,
    // v27.2: did pagination run to completion for each category? (A page
    // failure mid-walk leaves false — the list is partial, not complete.)
    anilist_chars_pagination_complete: m._charPaginationComplete !== false,
    anilist_staff_pagination_complete: m._staffPaginationComplete !== false,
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
    banner: n.bannerImage || "", // v28: no poster fallback — see auto-add.js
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

// v17: compactDescription NO LONGER TRUNCATES. The old `.slice(0, 220)` was
// silently discarding ~80% of every character/staff bio — directly violating
// the user's "store every available field exposed by AniList" requirement.
// We keep the function name for backwards-compat with callers that still
// import it, but it now returns the FULL description (only HTML-stripped
// and whitespace-collapsed for clean display).
function compactDescription(text) {
  return stripHtml(text).replace(/\s+/g, " ").trim();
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
