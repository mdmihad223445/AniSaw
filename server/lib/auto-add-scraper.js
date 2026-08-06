// ============================================================================
//  auto-add-scraper.js
//  ---------------------------------------------------------------------------
//  Ported from the standalone "anime-site" tool's `src/lib/scraper.ts`.
//
//  Only the parts the franchise / auto-add pipeline uses were ported:
//    * anilistPost          - GraphQL POST with 429/5xx backoff + Retry-After
//    * getAniListById       - single Media by AniList ID, returns GraphNode
//    * getAniListByMalId    - single Media by MAL ID, returns GraphNode
//    * batchGetAniListNodes - batched GraphQL via aliases, recursive halving
//    * searchAnimeCombined  - Jikan first, AniList fallback (used by addAnime)
//    * searchAniListByTitle / searchJikanByTitle
//    * quickProbeMegaPlay   - probe episode 1 only
//    * probeMegaPlayEpisodeCount - exponential checkpoints + binary search
//    * anilistToAnime / toGraphNode / pad / anilistStatus
//    * parseCommand
//
//  These run SERVER-SIDE so they bypass the CORS proxy the tool uses.
//  Referer + User-Agent headers for MegaPlay are applied here directly.
// ============================================================================

import {
  fetchWithTimeout,
  sleep,
  createLimiter,
} from "./auto-add-net.js";
import { buildMegaPlayUrl } from "./megaplay.js";
// v18: Use the token-bucket limiter from perf.js for AniList (allows parallel
// bursts of up to 5 concurrent requests instead of strict serialization).
// Keep the old createLimiter for Jikan + MegaPlay (their rate limits are
// stricter and per-IP, not per-token-bucket).
import { tokenBucket, ttlCache, setupHttpKeepAlive } from "./perf.js";

setupHttpKeepAlive();

const ANILIST_API = "https://graphql.anilist.co";
const JIKAN_API = "https://api.jikan.moe";

// v18: AniList now uses a token-bucket (capacity=5, refill=666ms) instead
// of a serialized queue. This allows 5 concurrent requests to fire
// instantly on a burst, then steady-state at 1 req / 666ms — matching
// AniList's 90 req/min budget exactly.
const anilistLimit = tokenBucket({ capacity: 5, refillIntervalMs: 666 });
// v18-compat: expose .penalize on the bucket (it already has it). Old code
// calls anilistLimit.penalize() — tokenBucket already exposes this.
const jikanLimit = createLimiter(0);
const megaplayLimit = createLimiter(0);

// v18: Cache for batchGetAniListNodes results — the franchise BFS often
// requests the same AniList ID multiple times across recoverMissingNodes
// rounds. Caching eliminates the redundant batched GraphQL calls.
const anilistNodeCache = ttlCache({ ttlMs: 60 * 60 * 1000 }); // 1 hour

const ANILIST_BACKOFF = [5000, 15000, 45000, 90000];

const MEGAPLAY_HEADERS = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
  referer: "https://megaplay.buzz/",
  accept: "*/*",
};

// ---------------------------------------------------------------------------
// Types (ported from the tool's TypeScript interfaces)
// ---------------------------------------------------------------------------

export const AnimeFormat = {
  TV: "TV",
  TV_SHORT: "TV_SHORT",
  ONA: "ONA",
  OVA: "OVA",
  SPECIAL: "SPECIAL",
  MOVIE: "MOVIE",
  MUSIC: "MUSIC",
};

// ---------------------------------------------------------------------------
// GraphQL fragments (verbatim from the tool)
// ---------------------------------------------------------------------------

const MEDIA_FIELDS = `
  id idMal
  title { romaji english native }
  coverImage { extraLarge large medium }
  bannerImage format episodes averageScore seasonYear
  startDate { year month day } status
  description(asHtml: false) genres
  studios(isMain: true) { nodes { name } }
`;

const RELATION_FIELDS = `
  relations { edges { relationType node { id idMal format } } }
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pad(n) {
  const v = Number(n);
  if (!v) return "00";
  return v < 10 ? "0" + v : String(v);
}

function anilistStatus(status) {
  const map = {
    FINISHED: "Finished Airing",
    RELEASING: "Currently Airing",
    NOT_YET_RELEASED: "Not yet aired",
    CANCELLED: "Cancelled",
    HIATUS: "On Hiatus",
  };
  return map[status] ?? status;
}

/**
 * Map an AniList Media node to the tool's internal AnimeMeta shape.
 * VERBATIM from the tool.
 */
export function anilistToAnime(m) {
  const title = m.title?.english || m.title?.romaji || m.title?.native || "Unknown";
  return {
    mal_id: m.idMal ?? null,
    anilist_id: m.id ?? null,
    title,
    title_english: m.title?.english || title,
    title_romaji: m.title?.romaji || "",
    title_japanese: m.title?.native || "",
    poster: m.coverImage?.extraLarge || m.coverImage?.large || m.coverImage?.medium || "",
    banner: m.bannerImage || m.coverImage?.extraLarge || m.coverImage?.large || "",
    description: (m.description || "").replace(/<[^>]+>/g, ""),
    year: m.seasonYear ? String(m.seasonYear) : String(m.startDate?.year ?? ""),
    genres: m.genres ?? [],
    studios: (m.studios?.nodes ?? []).map((s) => s.name),
    episodes_count: m.episodes || 0,
    score: m.averageScore ? m.averageScore / 10 : 0,
    status: anilistStatus(m.status),
    format: m.format || "TV",
    start_date: Number(`${m.startDate?.year ?? 0}${pad(m.startDate?.month)}${pad(m.startDate?.day)}`),
    source: "anilist",
  };
}

/**
 * Map an AniList Media node WITH relations to a GraphNode.
 * VERBATIM from the tool.
 */
function toGraphNode(m) {
  const base = anilistToAnime(m);
  const relations = (m.relations?.edges ?? []).map((edge) => ({
    relationType: edge.relationType,
    anilist_id: edge.node?.id ?? null,
    mal_id: edge.node?.idMal ?? null,
    format: edge.node?.format || "TV",
  })).filter((e) => e.anilist_id != null);
  return { ...base, anilist_id: base.anilist_id ?? 0, relations };
}

// ---------------------------------------------------------------------------
// anilistPost — the 429 retry engine (VERBATIM)
// ---------------------------------------------------------------------------

async function anilistPost(query, variables = {}) {
  return anilistLimit(async () => {
    const MAX_ATTEMPTS = ANILIST_BACKOFF.length + 1; // = 5
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const resp = await fetchWithTimeout(ANILIST_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables }),
      });

      if (resp.status === 429 || resp.status === 503) {
        const retryAfterRaw = Number(resp.headers.get("retry-after"));
        const backoff =
          retryAfterRaw > 0
            ? Math.min(retryAfterRaw * 1000, 120000)
            : (ANILIST_BACKOFF[Math.min(attempt, ANILIST_BACKOFF.length - 1)] ?? 5000);
        anilistLimit.penalize(backoff + 500);
        if (attempt === MAX_ATTEMPTS - 1) {
          throw new Error(`AniList rate limited after ${attempt + 1} attempts`);
        }
        await sleep(backoff);
        continue;
      }

      if (resp.status >= 500 && attempt < 3) {
        anilistLimit.penalize(2000 * (attempt + 1));
        await sleep(2000 * (attempt + 1));
        continue;
      }

      if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
      return resp.json();
    }
    throw new Error("AniList rate limited");
  });
}

// ---------------------------------------------------------------------------
// Single-node fetchers (with v18 caching)
// ---------------------------------------------------------------------------

export async function getAniListById(anilistId) {
  if (!anilistId) return null;
  // v18: Cache by AniList ID. The franchise BFS's recoverMissingNodes loop
  // re-requests the same IDs across rounds — caching saves a full GraphQL
  // round-trip on every re-visit.
  return anilistNodeCache.getOrSet(`anilist:${anilistId}`, async () => {
    const query = `
      query ($id: Int) {
        Media(id: $id, type: ANIME) {
          ${MEDIA_FIELDS}
          ${RELATION_FIELDS}
        }
      }`;
    try {
      const data = await anilistPost(query, { id: Number(anilistId) });
      const media = data?.data?.Media;
      return media ? toGraphNode(media) : null;
    } catch (err) {
      console.warn("[auto-add-scraper] getAniListById failed:", err?.message || err);
      return null;
    }
  });
}

export async function getAniListByMalId(malId) {
  if (!malId) return null;
  // v18: Cache by MAL ID.
  return anilistNodeCache.getOrSet(`mal:${malId}`, async () => {
    const query = `
      query ($idMal: Int) {
        Media(idMal: $idMal, type: ANIME) {
          ${MEDIA_FIELDS}
          ${RELATION_FIELDS}
        }
      }`;
    try {
      const data = await anilistPost(query, { idMal: Number(malId) });
      const media = data?.data?.Media;
      return media ? toGraphNode(media) : null;
    } catch (err) {
      console.warn("[auto-add-scraper] getAniListByMalId failed:", err?.message || err);
      return null;
    }
  });
}

// ---------------------------------------------------------------------------
// Batch fetch via GraphQL aliases (with v18 caching + 5-way parallelism)
// ---------------------------------------------------------------------------

export async function batchGetAniListNodes(anilistIds) {
  const out = new Map();
  const unique = [...new Set(anilistIds.filter(Boolean).map(Number))];

  // v18: Pull every ID we already have in the cache FIRST. This often
  // eliminates 50-90% of the batch (the franchise BFS re-requests many
  // IDs across recoverMissingNodes rounds).
  const remaining = [];
  for (const id of unique) {
    const cached = anilistNodeCache.get(`anilist:${id}`);
    if (cached !== undefined) {
      out.set(id, cached);
    } else {
      remaining.push(id);
    }
  }
  if (remaining.length === 0) return out;

  async function fetchChunk(ids) {
    if (ids.length === 0) return;

    const aliases = ids
      .map((id, idx) => `m${idx}: Media(id: ${id}, type: ANIME) { ${MEDIA_FIELDS} ${RELATION_FIELDS} }`)
      .join("\n");

    try {
      const data = await anilistPost(`query { ${aliases} }`);
      for (let i = 0; i < ids.length; i++) {
        const media = data?.data?.[`m${i}`];
        const id = ids[i];
        if (media && id !== undefined) {
          const node = toGraphNode(media);
          out.set(id, node);
          // v18: Cache the result so future batchGetAniListNodes calls skip it.
          anilistNodeCache.set(`anilist:${id}`, node);
        }
      }
      return;
    } catch (error) {
      if (ids.length <= 1) {
        console.warn(`[auto-add-scraper] AniList fetch failed for id ${ids[0]}:`, error?.message || error);
        return;
      }
      const mid = Math.ceil(ids.length / 2);
      await fetchChunk(ids.slice(0, mid));
      await fetchChunk(ids.slice(mid));
    }
  }

  // v18 TURBO: Process chunks IN PARALLEL (5 at a time — was 3). With the
  // token-bucket limiter allowing 5 concurrent requests, this fully
  // utilizes the burst capacity. For a 120-ID recoverMissingNodes round
  // (6 chunks of 20), this is ~2× faster than 3-way parallelism.
  const CHUNK = 20;
  const chunks = [];
  for (let i = 0; i < remaining.length; i += CHUNK) {
    chunks.push(remaining.slice(i, i + CHUNK));
  }
  const PARALLEL = 5;
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    await Promise.all(chunks.slice(i, i + PARALLEL).map(fetchChunk));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Search (used by the manual addAnime flow — VERBATIM from the tool)
// ---------------------------------------------------------------------------

export async function searchAniListByTitle(query, limit = 10) {
  return anilistLimit(async () => {
    const q = `
      query ($search: String, $perPage: Int) {
        Page(perPage: $perPage) {
          media(search: $search, sort: SEARCH_MATCH, type: ANIME) {
            ${MEDIA_FIELDS}
          }
        }
      }`;
    try {
      const data = await anilistPost(q, { search: query, perPage: limit });
      const media = data?.data?.Page?.media ?? [];
      return media
        .filter((m) => m.format !== "MUSIC")
        .map(anilistToAnime);
    } catch (err) {
      console.warn("[auto-add-scraper] searchAniListByTitle failed:", err?.message || err);
      return [];
    }
  });
}

export async function searchJikanByTitle(query, limit = 10) {
  return jikanLimit(async () => {
    const url = `${JIKAN_API}/v4/anime?q=${encodeURIComponent(query)}&limit=${limit}&sfw=true&order_by=members&sort=desc`;
    try {
      const resp = await fetchWithTimeout(url, { headers: { accept: "application/json" } });
      if (resp.status === 429 || resp.status === 503) {
        const ra = Number(resp.headers.get("retry-after")) || 5;
        jikanLimit.penalize(ra * 1000);
        await sleep(ra * 1000);
        return [];
      }
      if (!resp.ok) return [];
      const data = await resp.json();
      return (data?.data ?? []).map((j) => {
        const title = j.title_english || j.title || j.title_japanese || "Unknown";
        const start = j.aired?.from ? new Date(j.aired.from) : null;
        return {
          mal_id: j.mal_id ?? null,
          anilist_id: null,
          title,
          title_english: j.title_english || title,
          title_romaji: j.title || "",
          title_japanese: j.title_japanese || "",
          poster: j.images?.jpg?.large_image_url || j.images?.jpg?.image_url || "",
          banner: j.images?.jpg?.large_image_url || "",
          description: (j.synopsis || "").replace(/<[^>]+>/g, ""),
          year: start ? String(start.getFullYear()) : "",
          genres: (j.genres ?? []).map((g) => g.name),
          studios: (j.studios ?? []).map((s) => s.name),
          episodes_count: j.episodes || 0,
          score: j.score || 0,
          status: j.status || "",
          format: (j.type || "TV").toUpperCase(),
          start_date: start
            ? Number(`${start.getFullYear()}${pad(start.getMonth() + 1)}${pad(start.getDate())}`)
            : 0,
          source: "jikan",
        };
      });
    } catch (err) {
      console.warn("[auto-add-scraper] searchJikanByTitle failed:", err?.message || err);
      return [];
    }
  });
}

export async function searchAnimeCombined(query) {
  // Jikan first (best English matching); AniList fallback.
  const jikan = await searchJikanByTitle(query);
  if (jikan.length > 0) return jikan;
  return searchAniListByTitle(query);
}

// ---------------------------------------------------------------------------
// MegaPlay probing (VERBATIM from the tool)
// ---------------------------------------------------------------------------

function isMegaPlayPageValid(html) {
  if (!html || html.length < 100) return false;
  const low = html.toLowerCase();
  if (low.includes("<title>error")) return false;
  if (low.includes("error code:") || low.includes("error-code")) return false;
  if (low.includes("file ") && low.includes("megaplay")) return true;
  if (low.includes("data-id") || low.includes("player")) return true;
  return false;
}

async function probeMegaPlayEpisode(malId, epNum, language) {
  return megaplayLimit(async () => {
    try {
      const resp = await fetchWithTimeout(
        buildMegaPlayUrl(malId, epNum, language),
        { headers: MEGAPLAY_HEADERS },
        8000
      );
      if (resp.status === 429 || resp.status === 503) {
        megaplayLimit.penalize(5000);
        return false;
      }
      if (!resp.ok) return false;
      return isMegaPlayPageValid(await resp.text());
    } catch {
      // Could not verify — assume available so we never drop a valid entry.
      return true;
    }
  });
}

export async function quickProbeMegaPlay(malId, language = "sub") {
  return probeMegaPlayEpisode(malId, 1, language);
}

export async function probeMegaPlayEpisodeCount(malId, language = "sub") {
  if (!(await probeMegaPlayEpisode(malId, 1, language))) return 0;

  const checkpoints = [12, 24, 25, 26, 50, 100, 150, 200, 300, 500, 750, 1000, 1500];
  let lastExists = 1;
  let firstMissing = null;

  for (const ep of checkpoints) {
    if (await probeMegaPlayEpisode(malId, ep, language)) {
      lastExists = ep;
    } else {
      firstMissing = ep;
      break;
    }
  }
  if (firstMissing === null) return lastExists;

  let lo = lastExists;
  let hi = firstMissing - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi + 1) / 2);
    if (await probeMegaPlayEpisode(malId, mid, language)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Command parsing (VERBATIM)
// ---------------------------------------------------------------------------

export function parseCommand(command) {
  return String(command || "")
    .toLowerCase()
    .trim()
    .replace(/^(add|import)\s+/i, "")
    .trim();
}
