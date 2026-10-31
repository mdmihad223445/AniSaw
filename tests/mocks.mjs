// =============================================================================
//  tests/mocks.mjs — offline upstream mocking for the automated test suite
// -----------------------------------------------------------------------------
//  The Auto Add engine talks to AniList (GraphQL), Jikan/MAL, MegaPlay and
//  AnimeSalt over global fetch. To keep `npm test` fully OFFLINE (never
//  importing real titles, never hitting live services), tests install this
//  programmable fetch router on globalThis.fetch BEFORE importing the server
//  modules. It serves small deterministic fixtures:
//
//    • graphql.anilist.co — routed by the query shape:
//        - Page(page, perPage){ media(type:ANIME, genre_in:…) }  → discovery
//          pages from a fixture catalog (per-genre lists, pageInfo with
//          lastPage/hasNextPage, isAdult flags, banner vs poster fields)
//        - Media(id:|idMal:|search:)                              → single node
//        - aliased a0:/b0:/… genre+tag batches                    → tags batch
//    • everything else → a captive 204 (scraper probes find nothing, which
//      is the correct hermetic behaviour: "no streamable episodes").
//
//  Deterministic ordering is guaranteed: every fixture list is sorted, and the
//  router records every call (url + parsed body) so tests can assert exact
//  request patterns (e.g. "one genre per query").
// =============================================================================

export const HENTAI_TITLES = [
  { id: 5343, idMal: 3433, isAdult: true, genres: ["Hentai"], title: "Overflow", bannerImage: "https://img.anilist/hentai/overflow-banner.jpg" },
  { id: 5344, idMal: 3434, isAdult: true, genres: ["Hentai", "Action"], title: "Kite", bannerImage: "https://img.anilist/hentai/kite-banner.jpg" },
  { id: 5345, idMal: 3435, isAdult: true, genres: ["Hentai"], title: "Boku no Pico", bannerImage: null },
  { id: 5346, idMal: 3436, isAdult: true, genres: ["Hentai", "Fantasy"], title: "euphoria", bannerImage: null },
  { id: 5347, idMal: 3437, isAdult: true, genres: ["Hentai"], title: "Yarichin☆Bitch-bu", bannerImage: null },
  { id: 5348, idMal: 3438, isAdult: true, genres: ["Hentai"], title: "Redo of Healer", bannerImage: "https://img.anilist/hentai/redo-banner.jpg" },
  { id: 5349, idMal: 3439, isAdult: true, genres: ["Hentai"], title: "Bible Black", bannerImage: null },
];

export const ACTION_TITLES = [
  { id: 21, idMal: 21, isAdult: false, genres: ["Action", "Comedy", "Supernatural"], title: "One Piece", bannerImage: "https://img.anilist/action/one-piece-banner.jpg" },
  { id: 22, idMal: 22, isAdult: false, genres: ["Action", "Adventure"], title: "Naruto", bannerImage: "https://img.anilist/action/naruto-banner.jpg" },
  { id: 23, idMal: 23, isAdult: false, genres: ["Action"], title: "Attack on Titan", bannerImage: "https://img.anilist/action/aot-banner.jpg" },
  { id: 24, idMal: 24, isAdult: false, genres: ["Action", "Drama"], title: "Tokyo Ghoul", bannerImage: "https://img.anilist/action/tg-banner.jpg" },
  { id: 25, idMal: 25, isAdult: false, genres: ["Action"], title: "Fullmetal Alchemist", bannerImage: "https://img.anilist/action/fma-banner.jpg" },
  { id: 26, idMal: 26, isAdult: false, genres: ["Action", "Sports"], title: "Haikyuu!!", bannerImage: "https://img.anilist/action/haikyuu-banner.jpg" },
  // Cross-genre duplicate: an R18 title tagged Action appears in BOTH the
  // Action and the Hentai genre streams — exactly what the round-robin
  // virtual page space surfaces (dedup is the resolver's/walker's job).
  { id: 5344, idMal: 3434, isAdult: true, genres: ["Hentai", "Action"], title: "Kite", bannerImage: "https://img.anilist/hentai/kite-banner.jpg" },
];

export const FANTASY_TITLES = [
  { id: 31, idMal: 31, isAdult: false, genres: ["Fantasy", "Adventure"], title: "Mushoku Tensei", bannerImage: "https://img.anilist/fantasy/mt-banner.jpg" },
  { id: 32, idMal: 32, isAdult: false, genres: ["Fantasy"], title: "Re:Zero", bannerImage: "https://img.anilist/fantasy/rezero-banner.jpg" },
  { id: 33, idMal: 33, isAdult: false, genres: ["Fantasy"], title: "Frieren", bannerImage: "https://img.anilist/fantasy/frieren-banner.jpg" },
];

// Tag-only "genre" options (Isekai, Military…) must return NOTHING from
// AniList genre_in — that is real upstream behaviour and the engine must
// route those selections to the Anikoto catalog walk instead.
export const TAG_ONLY_GENRES = new Set(["Isekai", "Harem", "Military", "Cyberpunk", "Reverse Harem", "Historical", "Iyashikei", "Parody"]);

const GENRE_CATALOG = {
  Hentai: HENTAI_TITLES,
  Action: ACTION_TITLES,
  Fantasy: FANTASY_TITLES,
};

function mediaRow(m) {
  return {
    id: m.id, idMal: m.idMal, format: "TV", status: "FINISHED", isAdult: m.isAdult === true,
    episodes: 1,
    title: { romaji: m.title, english: m.title, native: m.title },
    coverImage: { extraLarge: `https://img.anilist/cover/${m.id}.jpg`, large: "", medium: "" },
    bannerImage: m.bannerImage || null,
    genres: m.genres,
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// ── The router ──────────────────────────────────────────────────────────────

export const calls = [];

// Optional artificial per-call latency for AniList responses — lets tests
// keep an engine run in flight deterministically (a mock that answers in
// 0ms can complete a whole batch before the first status poll lands).
let anilistDelayMs = 0;
export function setAniListDelay(ms) {
  anilistDelayMs = Math.max(0, Number(ms) || 0);
}

async function handleAniList(url, bodyText) {
  if (anilistDelayMs > 0) await sleep(anilistDelayMs);
  let body = {};
  try { body = JSON.parse(bodyText || "{}"); } catch { /* not JSON */ }
  const query = String(body?.query || "");
  const vars = body?.variables || {};

  // ── Discovery page: Page(page, perPage) { media(genre_in) } ────────────
  if (/Page\s*\(/.test(query) && /genre_in/.test(query)) {
    const genreIn = Array.isArray(vars.genre_in) ? vars.genre_in.map(String) : [];
    const genre = genreIn[0] || null;
    const page = Math.max(1, Number(vars.page) || 1);
    const perPage = Math.max(1, Number(vars.perPage) || 50);

    // An invalid genre string (an AniList TAG, not a genre) is silently
    // IGNORED by the real API: alone it returns 0 results.
    let list = [];
    if (genre && !TAG_ONLY_GENRES.has(genre) && GENRE_CATALOG[genre]) {
      list = GENRE_CATALOG[genre];
    }
    // The real API displays a capped "total" — 5000 for big genres.
    const total = genre && GENRE_CATALOG[genre] && !TAG_ONLY_GENRES.has(genre)
      ? (genre === "Hentai" ? 5000 : list.length * 40) // big catalog for Hentai
      : 0;
    const lastPage = total > 0 ? Math.min(Math.ceil(total / perPage), 100) : 0;
    const start = (page - 1) * perPage;
    const pageItems = list.slice(start, start + perPage);
    return jsonResponse({
      data: {
        Page: {
          pageInfo: {
            total, currentPage: page, lastPage, hasNextPage: page < lastPage,
          },
          media: pageItems.map(mediaRow),
        },
      },
    });
  }

  // ── Aliased genre+tag batch: a0:/b0: Media(id:|idMal:) { genres tags } ───
  if (/query\s*\{\s*(a\d+|b\d+):\s*Media\(/m.test(query)) {
    const data = {};
    const aliasRe = /(a\d+|b\d+):\s*Media\((?:id|idMal):\s*(\d+)\)/g;
    // The genre-batch query shape is: Media(idMal: N, type: ANIME) { id idMal isAdult genres tags { name } }
    const aliasRe2 = /(a\d+|b\d+):\s*Media\((idMal|id):\s*(\d+),\s*type:\s*ANIME\)\s*\{\s*id idMal isAdult genres tags \{ name \} \}/g;
    let m2;
    while ((m2 = aliasRe2.exec(query)) !== null) {
      const alias = m2[1];
      const by = m2[2];
      const id = Number(m2[3]);
      const found = [...HENTAI_TITLES, ...ACTION_TITLES, ...FANTASY_TITLES].find((t) => (by === "id" ? t.id === id : t.idMal === id));
      if (found) {
        data[alias] = {
          id: found.id, idMal: found.idMal, isAdult: found.isAdult === true,
          genres: found.genres,
          tags: found.genres.includes("Hentai") ? [] : ["Survival"],
        };
      }
    }
    // Fallback: the simpler alias shape without isAdult (older query form).
    if (Object.keys(data).length === 0) {
      let m1;
      while ((m1 = aliasRe.exec(query)) !== null) {
        data[m1[1]] = { id: Number(m1[2]), idMal: null, genres: [], tags: [] };
      }
    }
    return jsonResponse({ data });
  }

  // ── Single Media node (id / idMal / search) ────────────────────────────
  if (/Media\s*\(/.test(query)) {
    const all = [...HENTAI_TITLES, ...ACTION_TITLES, ...FANTASY_TITLES];
    let found = null;
    const byId = /Media\s*\(\s*id:\s*(\d+)/.exec(query);
    const byMal = /Media\s*\(\s*idMal:\s*(\d+)/.exec(query);
    if (byId) found = all.find((t) => t.id === Number(byId[1]));
    else if (byMal) found = all.find((t) => t.idMal === Number(byMal[1]));
    else if (vars.search) found = all.find((t) => t.title.toLowerCase() === String(vars.search).toLowerCase());
    if (!found) return jsonResponse({ data: { Media: null } });
    return jsonResponse({
      data: {
        Media: {
          ...mediaRow(found),
          description: `Synthetic ${found.title} synopsis.`,
          relations: { edges: [] },
          characters: { pageInfo: { total: 2 }, edges: [] },
          staff: { pageInfo: { total: 2 }, edges: [] },
        },
      },
    });
  }

  // Anything else GraphQL → empty data (relations batches etc.)
  return jsonResponse({ data: {} });
}

export function installFetchMock() {
  const realFetch = globalThis.fetch;
  globalThis.__realFetch = realFetch;
  calls.length = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : String(input?.url || "");
    // Local/test-server requests pass through untouched — only the UPSTREAM
    // services (AniList, Jikan, MegaPlay, AnimeSalt) are mocked.
    if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(url)) {
      return realFetch(input, init);
    }
    const bodyText = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, bodyText, method: init?.method || "GET" });
    // Abort-aware: the real fetch rejects when the caller's AbortController
    // fires (the engine's force stop aborts in-flight requests at the socket
    // level — the mock must behave the same so force-stop latency is
    // testable offline).
    const signal = init?.signal;
    const work = url.includes("graphql.anilist.co")
      ? handleAniList(url, bodyText)
      : Promise.resolve({
          ok: false,
          status: 204,
          headers: new Map(),
          json: async () => ({}),
          text: async () => "",
        });
    if (!signal) return work;
    return Promise.race([
      work,
      new Promise((_, reject) => {
        const onAbort = () => {
          const err = new Error("This operation was aborted");
          err.name = "AbortError";
          reject(err);
        };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  };
  return () => {
    globalThis.fetch = realFetch;
    calls.length = 0;
  };
}

// ── Assertions helpers ─────────────────────────────────────────────────────

export function anilistDiscoveryCalls() {
  return calls.filter((c) => c.url.includes("graphql.anilist.co") && /genre_in/.test(c.bodyText));
}

export function parseDiscoveryCall(c) {
  const body = JSON.parse(c.bodyText);
  return {
    genres: Array.isArray(body?.variables?.genre_in) ? body.variables.genre_in : null,
    page: Number(body?.variables?.page) || 1,
    perPage: Number(body?.variables?.perPage) || 50,
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
