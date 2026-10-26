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
  abortableSleep,
  createLimiter,
} from "./auto-add-net.js";
import { buildMegaPlayUrl } from "./megaplay.js";

// Re-export the AnimeSalt Hindi probe so auto-add.js can import everything
// from one place (matches the tool's "scraper.ts is the single export hub"
// convention).  animesalt.js has its own per-host rate limiter and in-memory
// caches — see server/lib/animesalt.js for the full pipeline.
export { probeAnimeSaltForSeason, probeAnimeSaltForFranchise } from "./animesalt.js";

const ANILIST_API = "https://graphql.anilist.co";
const JIKAN_API = "https://api.jikan.moe";

// TURBO MODE v2 — 0ms gap. Per-host serialization only.
// (Same as the tool — relies on penalize() being called on 429s.)
const anilistLimit = createLimiter(0);
const jikanLimit = createLimiter(0);
const megaplayLimit = createLimiter(0);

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
// anilistPost — the 429 retry engine (VERBATIM) + v24 abort awareness
// ---------------------------------------------------------------------------
// v24 FORCE STOP: `shouldAbort` is threaded through EVERY network function.
//   • checked when the limiter task STARTS — queued tasks that were waiting
//     for the serialized limiter are dropped instantly instead of running
//   • checked before every retry
//   • backoff sleeps use abortableSleep() — a force stop rejects an in-flight
//     90s backoff within ~100ms
// Aborts throw Error("FORCE_STOP") which the importer treats as a clean
// cancel (NOT a failure).
// ---------------------------------------------------------------------------

async function anilistPost(query, variables = {}, shouldAbort = null) {
  return anilistLimit(async () => {
    // v24: drop queued requests instantly on force stop — this is what made
    // force stop wait for the whole serialized AniList queue to drain.
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    const MAX_ATTEMPTS = ANILIST_BACKOFF.length + 1; // = 5
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // v24: the fetch itself is abort-aware — a force stop kills the IN-FLIGHT
      // request within ~100ms instead of waiting out its full duration (a slow
      // AniList fuzzy search could hold the serialized limiter for 30s+).
      const resp = await fetchWithTimeout(ANILIST_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables }),
      }, undefined, shouldAbort);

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
        await abortableSleep(backoff, shouldAbort); // v24: abortable
        continue;
      }

      if (resp.status >= 500 && attempt < 3) {
        anilistLimit.penalize(2000 * (attempt + 1));
        await abortableSleep(2000 * (attempt + 1), shouldAbort); // v24: abortable
        continue;
      }

      if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
      return resp.json();
    }
    throw new Error("AniList rate limited");
  });
}

// ---------------------------------------------------------------------------
// Single-node fetchers (VERBATIM)
// ---------------------------------------------------------------------------

export async function getAniListById(anilistId, shouldAbort = null) {
  if (!anilistId) return null;
  const query = `
    query ($id: Int) {
      Media(id: $id, type: ANIME) {
        ${MEDIA_FIELDS}
        ${RELATION_FIELDS}
      }
    }`;
  try {
    const data = await anilistPost(query, { id: Number(anilistId) }, shouldAbort);
    const media = data?.data?.Media;
    return media ? toGraphNode(media) : null;
  } catch (err) {
    if (err?.message === "FORCE_STOP") throw err; // v24: clean cancel propagates
    console.warn("[auto-add-scraper] getAniListById failed:", err?.message || err);
    return null;
  }
}

export async function getAniListByMalId(malId, shouldAbort = null) {
  if (!malId) return null;
  const query = `
    query ($idMal: Int) {
      Media(idMal: $idMal, type: ANIME) {
        ${MEDIA_FIELDS}
        ${RELATION_FIELDS}
      }
    }`;
  try {
    const data = await anilistPost(query, { idMal: Number(malId) }, shouldAbort);
    const media = data?.data?.Media;
    return media ? toGraphNode(media) : null;
  } catch (err) {
    if (err?.message === "FORCE_STOP") throw err; // v24: clean cancel propagates
    console.warn("[auto-add-scraper] getAniListByMalId failed:", err?.message || err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// v23 LIGHT GENRE+TAG BATCH — used by the Auto Add genre filter.
// ---------------------------------------------------------------------------
// Queries ONLY `genres` + `tags { name }` (a tiny payload) for many IDs at
// once via GraphQL aliases — instead of the full MEDIA_FIELDS+RELATION_FIELDS
// batch (which is ~20x bigger and was eating the shared AniList rate budget).
// Supports lookups by AniList id OR by MAL id, and returns a merged Map keyed
// by "al:<id>" / "mal:<id>".
// ---------------------------------------------------------------------------

export async function batchGetGenreTags(anilistIds = [], malIds = [], shouldAbort = null) {
  const out = new Map();

  async function fetchChunk(entries) {
    if (entries.length === 0) return;
    const aliases = entries
      .map((e, idx) => `${e.alias}: Media(${e.by === "mal" ? `idMal: ${e.id}` : `id: ${e.id}`}, type: ANIME) { id idMal genres tags { name } }`)
      .join("\n");
    try {
      const data = await anilistPost(`query { ${aliases} }`, {}, shouldAbort);
      for (let i = 0; i < entries.length; i++) {
        const media = data?.data?.[entries[i].alias];
        if (!media) continue;
        out.set(entries[i].key, {
          genres: Array.isArray(media.genres) ? media.genres : [],
          tags: (Array.isArray(media.tags) ? media.tags : []).map((t) => t?.name).filter(Boolean),
        });
      }
      return;
    } catch (error) {
      if (error?.message === "FORCE_STOP") throw error; // v24: don't halve on abort
      if (entries.length <= 1) {
        console.warn(`[auto-add-scraper] genre batch failed for ${entries[0]?.key}:`, error?.message || error);
        return;
      }
      const mid = Math.ceil(entries.length / 2);
      await fetchChunk(entries.slice(0, mid));
      await fetchChunk(entries.slice(mid));
    }
  }

  const entries = [];
  for (const id of [...new Set(anilistIds.filter(Boolean).map(Number))]) {
    entries.push({ by: "al", id, key: `al:${id}`, alias: `a${entries.length}` });
  }
  for (const id of [...new Set(malIds.filter(Boolean).map(Number))]) {
    entries.push({ by: "mal", id, key: `mal:${id}`, alias: `b${entries.length}` });
  }

  // Small payload → bigger chunks than the full node batch (20). 50 keeps the
  // GraphQL query well under AniList's size limits.
  const CHUNK = 50;
  for (let i = 0; i < entries.length; i += CHUNK) {
    await fetchChunk(entries.slice(i, i + CHUNK));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Batch fetch via GraphQL aliases (VERBATIM, with recursive halving on error)
// ---------------------------------------------------------------------------

export async function batchGetAniListNodes(anilistIds, shouldAbort = null) {
  const out = new Map();
  const unique = [...new Set(anilistIds.filter(Boolean).map(Number))];

  async function fetchChunk(ids) {
    if (ids.length === 0) return;

    const aliases = ids
      .map((id, idx) => `m${idx}: Media(id: ${id}, type: ANIME) { ${MEDIA_FIELDS} ${RELATION_FIELDS} }`)
      .join("\n");

    try {
      const data = await anilistPost(`query { ${aliases} }`, {}, shouldAbort);
      for (let i = 0; i < ids.length; i++) {
        const media = data?.data?.[`m${i}`];
        const id = ids[i];
        if (media && id !== undefined) out.set(id, toGraphNode(media));
      }
      return;
    } catch (error) {
      if (error?.message === "FORCE_STOP") throw error; // v24: don't halve on abort
      if (ids.length <= 1) {
        console.warn(`[auto-add-scraper] AniList fetch failed for id ${ids[0]}:`, error?.message || error);
        return;
      }
      const mid = Math.ceil(ids.length / 2);
      await fetchChunk(ids.slice(0, mid));
      await fetchChunk(ids.slice(mid));
    }
  }

  // v16 TURBO: Process chunks IN PARALLEL (3 at a time) instead of
  // sequentially.  Old code processed 20 IDs at a time, one chunk after
  // another — for a 10-season franchise that was 1 chunk (fast), but for
  // recovering missing nodes (up to 120 IDs) it was 6 sequential chunks.
  // Now we run 3 chunks concurrently, halving the wall-clock time.
  // The rate limiter (anilistLimit) still serializes actual HTTP requests,
  // so this stays within AniList's rate budget.
  const CHUNK = 20;
  const chunks = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    chunks.push(unique.slice(i, i + CHUNK));
  }
  const PARALLEL = 3;
  for (let i = 0; i < chunks.length; i += PARALLEL) {
    await Promise.all(chunks.slice(i, i + PARALLEL).map(fetchChunk));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Search (used by the manual addAnime flow — VERBATIM from the tool)
// ---------------------------------------------------------------------------

// v24 CRITICAL FIX — SELF-DEADLOCK: this function used to wrap its body in
// `anilistLimit(...)` AND call `anilistPost(...)` (which acquires the SAME
// non-reentrant serialized limiter). The outer task held the limiter slot
// while waiting for the inner task to acquire it → deadlock. It only fired
// when the Jikan search came back empty/failed (Jikan 429 / DNS hiccup) —
// exactly the "manual add hangs forever / force stop does nothing" reports.
// anilistPost ALREADY serializes (and checks shouldAbort at task start), so
// the outer wrapper is simply removed.
export async function searchAniListByTitle(query, limit = 10, shouldAbort = null) {
  const q = `
      query ($search: String, $perPage: Int) {
        Page(perPage: $perPage) {
          media(search: $search, sort: SEARCH_MATCH, type: ANIME) {
            ${MEDIA_FIELDS}
          }
        }
      }`;
  try {
    const data = await anilistPost(q, { search: query, perPage: limit }, shouldAbort);
    const media = data?.data?.Page?.media ?? [];
    return media
      .filter((m) => m.format !== "MUSIC")
      .map(anilistToAnime);
  } catch (err) {
    if (err?.message === "FORCE_STOP") throw err; // v24: clean cancel propagates
    console.warn("[auto-add-scraper] searchAniListByTitle failed:", err?.message || err);
    return [];
  }
}

export async function searchJikanByTitle(query, limit = 10, shouldAbort = null) {
  return jikanLimit(async () => {
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP"); // v24
    const url = `${JIKAN_API}/v4/anime?q=${encodeURIComponent(query)}&limit=${limit}&sfw=true&order_by=members&sort=desc`;
    try {
      const resp = await fetchWithTimeout(url, { headers: { accept: "application/json" } }, undefined, shouldAbort);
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
      if (err?.message === "FORCE_STOP") throw err; // v24: clean cancel propagates
      console.warn("[auto-add-scraper] searchJikanByTitle failed:", err?.message || err);
      return [];
    }
  });
}

export async function searchAnimeCombined(query, shouldAbort = null) {
  // Jikan first (best English matching); AniList fallback.
  const jikan = await searchJikanByTitle(query, 10, shouldAbort);
  if (jikan.length > 0) return jikan;
  return searchAniListByTitle(query, 10, shouldAbort);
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

// v19 RESILIENCE: Distinguish "MegaPlay says this episode doesn't exist"
// (HTTP 200 with empty/invalid page) from "MegaPlay is rate-limiting us"
// (HTTP 429/503). The OLD code conflated these two cases — a 429 mid-batch
// would cause seasons to be silently skipped as "no episodes available".
//
// Now: 429/503 retries up to 4 times with exponential backoff. If all retries
// fail, we return `null` (sentinel for "rate-limited, treat as unknown") and
// the caller (resolveAvailability) treats `null` as "assume available" so the
// season is NOT dropped from the franchise. The episode count will be probed
// again on the next run once MegaPlay has cooled down.
async function probeMegaPlayEpisodeRaw(malId, epNum, language, shouldAbort = null) {
  return megaplayLimit(async () => {
    // v24 FORCE STOP: a task that was QUEUED behind the serialized limiter is
    // dropped instantly instead of running its HTTP request.
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    try {
      const resp = await fetchWithTimeout(
        buildMegaPlayUrl(malId, epNum, language),
        { headers: MEGAPLAY_HEADERS },
        8000,
        shouldAbort // v24: abort the in-flight probe too
      );
      if (resp.status === 429 || resp.status === 503) {
        megaplayLimit.penalize(5000);
        return null; // rate-limited sentinel
      }
      if (!resp.ok) return false;
      return isMegaPlayPageValid(await resp.text());
    } catch (err) {
      // v24: a force-stop abort must PROPAGATE — the old catch swallowed it
      // and reported "assume available", making the abort take much longer.
      if (err?.message === "FORCE_STOP") throw err;
      // Could not verify — assume available so we never drop a valid entry.
      return true;
    }
  });
}

async function probeMegaPlayEpisode(malId, epNum, language, shouldAbort = null) {
  // v19 RESILIENCE: Retry on rate-limit (null sentinel). Previously a single
  // 429 mid-batch would mark the season as "no episodes" and skip it.
  const backoffs = [2000, 5000, 10000, 15000];
  for (let attempt = 0; attempt < backoffs.length; attempt++) {
    // v23 FORCE STOP: bail out before every retry wait — a force stop must
    // not sit through up to 32s of 429 backoff sleeps.
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    const result = await probeMegaPlayEpisodeRaw(malId, epNum, language, shouldAbort);
    if (result !== null) return result; // true = exists, false = confirmed missing
    // Wait then retry — MegaPlay usually recovers within a few seconds.
    // v24: abortable — a force stop breaks out of the backoff within ~100ms.
    await abortableSleep(backoffs[attempt], shouldAbort);
  }
  // All retries exhausted — return `true` ("assume available") so the season
  // is NOT dropped. The episode COUNT probe will then run on the next run
  // when MegaPlay has cooled down. Dropping the season here would corrupt
  // the franchise (STOPPING POINT #2 from the investigation).
  return true;
}

export async function quickProbeMegaPlay(malId, language = "sub", shouldAbort = null) {
  return probeMegaPlayEpisode(malId, 1, language, shouldAbort);
}

export async function probeMegaPlayEpisodeCount(malId, language = "sub", known = 0, shouldAbort = null) {
  if (!(await probeMegaPlayEpisode(malId, 1, language, shouldAbort))) return 0;

  // v23 FAST PATH: when AniList already tells us the episode count, verify it
  // with just TWO probes (the last episode + the one right after it) instead
  // of running the full checkpoint + binary search (~6-10 probes). For a
  // finished show this is 3 probes total instead of ~8 — a ~2.5x speedup on
  // the MegaPlay host, which is fully serialized.
  const knownCount = Number(known) || 0;
  let lastExists = 1; // episode 1 was verified above
  if (knownCount > 1) {
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    const [at, beyond] = await Promise.all([
      probeMegaPlayEpisode(malId, knownCount, language, shouldAbort),
      probeMegaPlayEpisode(malId, knownCount + 1, language, shouldAbort),
    ]);
    if (at && !beyond) return knownCount; // exact match — done.
    if (at) lastExists = knownCount;      // more than AniList says — search above it.
    // (!at → the real count is BELOW AniList's number — search from 1.)
  }

  const checkpoints = [12, 24, 25, 26, 50, 100, 150, 200, 300, 500, 750, 1000, 1500];
  let firstMissing = null;

  for (const ep of checkpoints) {
    if (ep <= lastExists) continue;
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    if (await probeMegaPlayEpisode(malId, ep, language, shouldAbort)) {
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
    if (shouldAbort && shouldAbort()) throw new Error("FORCE_STOP");
    const mid = Math.ceil((lo + hi + 1) / 2);
    if (await probeMegaPlayEpisode(malId, mid, language, shouldAbort)) lo = mid;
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
