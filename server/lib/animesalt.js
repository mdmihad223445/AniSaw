// ============================================================================
//  animesalt.js
//  ---------------------------------------------------------------------------
//  Hindi scraper for https://animesalt.cx/.
//
//  This module is the "third leg" of the auto-add importer — alongside
//  MegaPlay (English dub + Japanese sub) and Anikoto (catalog walk), it
//  adds HINDI sources to episodes of anime that animesalt.cx hosts.
//
//  Why a separate module?
//    * Animesalt's data model is title-based, not MAL-ID-based (no MAL id).
//      MegaPlay's URL scheme keys off the MAL ID, so it's a clean probe.
//      Animesalt keys off a per-series slug + per-episode SxEE, so a
//      different probe pipeline is needed.
//    * Animesalt has its OWN season taxonomy — a single AniList "season"
//      (e.g. One Piece S1 with 1122 eps) may map to MANY animesalt seasons
//      (e.g. 21 animesalt seasons with cumulative episode numbers).
//      Conversely, seasonal anime (Demon Slayer, Jujutsu Kaisen) have a 1:1
//      match between AniList seasons and animesalt seasons.
//
//  Public API (used by auto-add.js):
//    * probeAnimeSaltForSeason(franchiseTitle, seasonNumber, episodeCount, hooks)
//        → { hindiSources: Map<episodeNumber, iframeUrl>, count: number }
//
//  Detection of numbering scheme:
//    Season 2's first episode number is the giveaway.
//      • starts at > 1  (e.g. 2x62 for One Piece)  → cumulative/absolute
//      • starts at == 1 (e.g. 2x1 for Demon Slayer) → per-season
//
//  Rate limiting:
//    Uses the SAME createLimiter() the rest of the auto-add pipeline uses
//    (per-host serialization, 0ms gap, penalize() on 429). So a single 429
//    on animesalt.cx pushes the next allowed request out by 5s, the same
//    way MegaPlay/AniList rate-limit recovery works.
//
//  Robustness:
//    * Every probe is wrapped in try/catch — a failure here NEVER aborts
//      the franchise import (English/Japanese still get added via MegaPlay).
//    * Iframe fetches are batched (5 in parallel) and capped at
//      MAX_IFRAME_FETCHES per season (200) so a 1000-episode show doesn't
//      burn 1000 HTTP round-trips.
//    * Series-page lookups + season-episode-lists are cached in-memory per
//      series slug, so multiple seasons of the same franchise don't
//      re-search / re-fetch the series page.
// ============================================================================
"use strict";

import {
  fetchWithTimeout,
  sleep,
  createLimiter,
} from "./auto-add-net.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ANIMESALT_BASE = "https://animesalt.cx";
const ANIMESALT_SEARCH = "https://animesalt.cx/?s=";
const ANIMESALT_AJAX = "https://animesalt.cx/wp-admin/admin-ajax.php";

// Per-host serialization — penalized on 429 like the MegaPlay / AniList
// limiters. 0ms gap, relies entirely on penalize().
const animesaltLimit = createLimiter(0);

// Cap the number of iframe-URL fetches per season.  A 1000-episode show
// would otherwise burn 1000 HTTP round-trips just to get iframe URLs.
// If we hit the cap, we attach the first 200 Hindi sources and skip the
// rest (the user can manually re-run the importer to fill in the gap).
const MAX_IFRAME_FETCHES = 200;

// Concurrency for iframe-URL fetches.  5 is a safe value — animesalt.cx
// is fronted by Cloudflare and tolerates ~5 concurrent requests per IP
// without triggering a challenge.
const IFRAME_FETCH_CONCURRENCY = 5;

const HEADERS = {
  accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
};

// ---------------------------------------------------------------------------
// In-memory caches
// ---------------------------------------------------------------------------
// These are process-lifetime caches.  They prevent re-searching +
// re-fetching the same series page when the importer walks multiple
// seasons of the same franchise (e.g. Demon Slayer S1, S2, S3, S4 all
// hit the same animesalt series page).

/** Map<lowercaseFranchiseTitle, seriesUrl|null> */
const seriesMatchCache = new Map();

/** Map<seriesUrl, {postId, seasons:number[]}> */
const seriesPageCache = new Map();

/** Map<"postId:seasonNum", [{url, episodeNumber, seasonNumber}]> */
const seasonEpisodesCache = new Map();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Decode HTML entities + strip tags.  Animesalt returns titles like
 * "Demon Slayer: Kimetsu no Yaiba" with entities; we want clean text.
 */
function decodeHtml(s) {
  if (!s) return "";
  return String(s)
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#8217;|&rsquo;/g, "’")
    .replace(/&#8211;|&ndash;/g, "–")
    .replace(/&#8212;|&mdash;/g, "—")
    .trim();
}

/**
 * Normalize a title for matching.  Lowercase, strip punctuation, collapse
 * whitespace.  "Demon Slayer: Kimetsu no Yaiba" → "demon slayer kimetsu no yaiba".
 */
function normalizeTitle(s) {
  if (!s) return "";
  return String(s)
    .toLowerCase()
    .replace(/[''`]/g, "")
    .replace(/[:\-–—|,.&!?()[\]{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a search query for animesalt's ?s= endpoint.
 * "Demon Slayer" → "demon+slayer"
 */
function buildSearchQuery(title) {
  return normalizeTitle(title).replace(/\s+/g, "+");
}

/**
 * Kebab-case a title for fuzzy matching against animesalt's series slug.
 * "Demon Slayer" → "demon-slayer"
 */
function toKebab(title) {
  return normalizeTitle(title).replace(/\s+/g, "-");
}

/**
 * Extract the season + episode numbers from an animesalt episode URL slug.
 * "https://animesalt.cx/episode/one-piece-2x62/" → {season:2, episode:62}
 * Returns null if the slug doesn't match the SxEE pattern.
 */
function parseEpisodeUrl(url) {
  if (!url) return null;
  const m = String(url).match(/-(\d+)x(\d+)\/?$/);
  if (!m) return null;
  const season = parseInt(m[1], 10);
  const episode = parseInt(m[2], 10);
  if (!Number.isFinite(season) || !Number.isFinite(episode)) return null;
  return { season, episode };
}

/**
 * Extract the series slug from a series URL.
 * "https://animesalt.cx/series/demon-slayer/" → "demon-slayer"
 */
function parseSeriesSlug(url) {
  if (!url) return "";
  const m = String(url).match(/\/series\/([^/]+)\/?/);
  return m ? m[1] : "";
}

// ---------------------------------------------------------------------------
// Core HTTP fetch — goes through the rate limiter
// ---------------------------------------------------------------------------

async function fetchAnimesalt(url, opts = {}, timeout = 15000, shouldAbort = null) {
  // v28: shouldAbort also goes to the limiter so a queued animesalt request
  // waiting out a 429 penalty aborts immediately on force stop.
  return animesaltLimit(async () => {
    // v28 FORCE STOP: thread shouldAbort into the fetch — an in-flight
    // animesalt request now aborts at the socket level within ~100ms of a
    // force stop instead of running to its 15s timeout (the episode-iframe
    // loop used to keep the Hindi worker "alive" for up to a minute after
    // a force stop because every in-flight iframe fetch was uninterruptible).
    const resp = await fetchWithTimeout(url, { ...opts, headers: HEADERS }, timeout, shouldAbort);
    if (resp.status === 429 || resp.status === 503) {
      animesaltLimit.penalize(5000);
      throw new Error(`AnimeSalt rate-limited (HTTP ${resp.status})`);
    }
    return resp;
  }, shouldAbort);
}

// ---------------------------------------------------------------------------
// 1. SEARCH  —  ?s=<query>
// ---------------------------------------------------------------------------
// Returns [{title, url, slug}] for every series the WP search returns.
// The search endpoint returns a normal WP search-results page; each result
// has an <a class="lnk-blk" href="https://animesalt.cx/series/<slug>/">.

async function searchAnimeSalt(query, shouldAbort = null) {
  if (!query) return [];
  const url = `${ANIMESALT_SEARCH}${encodeURIComponent(query).replace(/%20/g, "+")}`;
  try {
    const resp = await fetchAnimesalt(url, {}, 12000, shouldAbort);
    if (!resp.ok) {
      console.warn(`[animesalt] search HTTP ${resp.status} for "${query}"`);
      return [];
    }
    const html = await resp.text();
    if (!html) return [];

    // Each series link looks like:
    //   <a href="https://animesalt.cx/series/<slug>/" class="lnk-blk">
    // We grab them all; dedup by slug.
    const out = [];
    const seen = new Set();
    const re = /<a[^>]*href="(https:\/\/animesalt\.cx\/series\/[^"]+\/)"[^>]*>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const url = m[1];
      const slug = parseSeriesSlug(url);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);

      // Try to grab the series title from the surrounding HTML — it's
      // usually inside an <h2> or <h3> near the <a>.  If we can't find it,
      // fall back to the slug (good enough for matching).
      let title = "";
      const titleMatch = html.slice(Math.max(0, m.index - 500), m.index + 500).match(
        /<h[23][^>]*>([^<]+)<\/h[23]>/i
      );
      if (titleMatch) title = decodeHtml(titleMatch[1]);
      if (!title) {
        // Slug → title ("demon-slayer" → "Demon Slayer")
        title = slug
          .split("-")
          .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : w))
          .join(" ");
      }

      out.push({ title, url, slug });
    }
    return out;
  } catch (err) {
    console.warn(`[animesalt] search failed for "${query}":`, err?.message || err);
    return [];
  }
}

/**
 * Pick the best animesalt series for a given franchise title.
 *
 * Strategy:
 *   1. Exact kebab match (normalized franchise title == series slug).
 *   2. Series slug STARTS WITH the franchise's kebab (covers long-tail
 *      variants like "demon-slayer-kimetsu-no-yaiba" matching
 *      "demon-slayer").
 *   3. Franchise kebab STARTS WITH the series slug (covers the reverse —
 *      "demon-slayer-kimetsu-no-yaiba" franchise title matches the
 *      shorter "demon-slayer" series slug).
 *   4. Fall back to the first search result.
 */
function pickBestSeries(franchiseTitle, results) {
  if (!results || results.length === 0) return null;
  const target = toKebab(franchiseTitle);
  if (!target) return results[0];

  // Exact kebab match.
  const exact = results.find((r) => r.slug === target);
  if (exact) return exact;

  // Slug starts with the target kebab (e.g. "demon-slayer-kimetsu..."
  // starts with "demon-slayer").  EXCLUDE live-action adaptations —
  // the user explicitly asked for Hindi anime, not live-action.
  const startsWithTarget = results.find(
    (r) => r.slug.startsWith(target) && !r.slug.includes("live-action")
  );
  if (startsWithTarget) return startsWithTarget;

  // Target kebab starts with the slug (e.g. franchise title is
  // "Demon Slayer: Kimetsu no Yaiba" → kebab "demon-slayer-kimetsu-no-yaiba";
  // series slug "demon-slayer" is a prefix).
  const targetStartsWith = results.find(
    (r) => target.startsWith(r.slug) && !r.slug.includes("live-action") && r.slug.length >= 4
  );
  if (targetStartsWith) return targetStartsWith;

  // Fall back to the first non-live-action result.
  const nonLiveAction = results.find((r) => !r.slug.includes("live-action"));
  return nonLiveAction || results[0];
}

// ---------------------------------------------------------------------------
// 2. SERIES PAGE  —  /series/<slug>/
// ---------------------------------------------------------------------------
// Returns {postId, seasons:[1,2,3,...]}.
// postId is extracted from the season buttons' data-post attribute.

async function getSeriesPage(seriesUrl, shouldAbort = null) {
  const cached = seriesPageCache.get(seriesUrl);
  if (cached) return cached;

  try {
    const resp = await fetchAnimesalt(seriesUrl, {}, 15000, shouldAbort);
    if (!resp.ok) {
      console.warn(`[animesalt] series page HTTP ${resp.status} for ${seriesUrl}`);
      return null;
    }
    const html = await resp.text();
    if (!html) return null;

    // All season buttons have data-post="<id>" data-season="<n>".
    // The post_id is the same for every season (it's the WP post ID of
    // the series page itself).
    const postIdMatch = html.match(/data-post="(\d+)"/);
    const postId = postIdMatch ? parseInt(postIdMatch[1], 10) : null;

    // Collect all data-season numbers (sorted, deduped).
    const seasonSet = new Set();
    const seasonRe = /data-season="(\d+)"/g;
    let m;
    while ((m = seasonRe.exec(html)) !== null) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n)) seasonSet.add(n);
    }
    const seasons = [...seasonSet].sort((a, b) => a - b);

    // Fallback: if the page has no data-season buttons (very short
    // single-season series — sometimes Animesalt omits the wrapper), treat
    // it as having only season 1.  postId might still be extractable from
    // other markup; if not, we fall back to scraping the season-1 episodes
    // directly from the series page HTML (which always shows S1 episodes).
    if (seasons.length === 0) seasons.push(1);

    const result = { postId, seasons };
    seriesPageCache.set(seriesUrl, result);
    return result;
  } catch (err) {
    console.warn(`[animesalt] getSeriesPage failed for ${seriesUrl}:`, err?.message || err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 3. SEASON EPISODE LIST  —  admin-ajax.php?action=action_select_season
// ---------------------------------------------------------------------------
// Returns [{url, seasonNumber, episodeNumber}] for every episode in the
// given season.  We parse the <a class="lnk-blk" href="...episode/<slug>-SxEE/">
// tags from the AJAX HTML response.
//
// NOTE: For season 1, the series page itself ALREADY contains the episode
// list — we could skip the AJAX call.  But the AJAX endpoint returns the
// SAME HTML for season 1, so for code simplicity we always use the AJAX
// endpoint (cached per (postId, season)).

async function getSeasonEpisodes(postId, seasonNumber, shouldAbort = null) {
  if (!postId || !seasonNumber) return [];
  const cacheKey = `${postId}:${seasonNumber}`;
  const cached = seasonEpisodesCache.get(cacheKey);
  if (cached) return cached;

  try {
    const url = `${ANIMESALT_AJAX}?action=action_select_season&season=${seasonNumber}&post=${postId}`;
    const resp = await fetchAnimesalt(url, {}, 12000, shouldAbort);
    if (!resp.ok) {
      console.warn(`[animesalt] AJAX HTTP ${resp.status} for post=${postId} season=${seasonNumber}`);
      return [];
    }
    const html = await resp.text();
    if (!html) return [];

    // Extract every episode URL.  We use a regex that captures the full
    // URL so we can later fetch the iframe from the episode page.
    const out = [];
    const seen = new Set();
    const re = /<a[^>]*href="(https:\/\/animesalt\.cx\/episode\/[^"]+)"[^>]*>/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      const epUrl = m[1].endsWith("/") ? m[1] : m[1] + "/";
      if (seen.has(epUrl)) continue;
      seen.add(epUrl);
      const parsed = parseEpisodeUrl(epUrl);
      if (!parsed) continue;
      out.push({
        url: epUrl,
        seasonNumber: parsed.season,
        episodeNumber: parsed.episode,
      });
    }
    // Sort by episode number ascending.
    out.sort((a, b) => a.episodeNumber - b.episodeNumber);

    seasonEpisodesCache.set(cacheKey, out);
    return out;
  } catch (err) {
    console.warn(`[animesalt] getSeasonEpisodes failed (post=${postId} season=${seasonNumber}):`, err?.message || err);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 4. EPISODE IFRAME  —  /episode/<slug>-SxEE/
// ---------------------------------------------------------------------------
// Returns the as-cdn26.top iframe src URL, or null if not found.
//
// The episode page has MULTIPLE iframes:
//   * The video iframe (the one we want):  src="https://as-cdn26.top/video/<hash>"
//   * A multi-language player iframe (data-src=...multi-lang-plyr/...)
// We specifically match the as-cdn pattern because that's the player
// the watch-page <iframe> embeds directly (no extra wrapper needed).

async function getEpisodeIframe(episodeUrl, shouldAbort = null) {
  if (!episodeUrl) return null;
  try {
    const resp = await fetchAnimesalt(episodeUrl, {}, 12000, shouldAbort);
    if (!resp.ok) {
      // 404 = episode page doesn't exist; 429 = rate-limited (retry later).
      // Either way, return null — we just skip this episode's Hindi source.
      return null;
    }
    const html = await resp.text();
    if (!html) return null;

    // Match the FIRST as-cdn URL on the page.  The page reliably has
    //   <iframe src="https://as-cdn26.top/video/<hash>" ...>
    // (sometimes with data-src= duplication — we prefer the actual src).
    const m = html.match(/<iframe[^>]*\ssrc="(https:\/\/as-cdn\d*\.top\/video\/[^"]+)"/i);
    if (m) return m[1];

    // Fallback: data-src= attribute (some pages only set data-src and
    // rely on a JS loader to copy it to src).
    const m2 = html.match(/<iframe[^>]*\sdata-src="(https:\/\/as-cdn\d*\.top\/video\/[^"]+)"/i);
    if (m2) return m2[1];

    // Last resort: any as-cdn URL anywhere in the page (sometimes it
    // appears inside a JSON blob or <script> tag).
    const m3 = html.match(/(https:\/\/as-cdn\d*\.top\/video\/[a-f0-9]+)/i);
    if (m3) return m3[1];

    return null;
  } catch (err) {
    // Don't log here — episode pages frequently 404 / rate-limit and we
    // don't want to spam the console.  The caller logs the summary.
    return null;
  }
}

// ---------------------------------------------------------------------------
// 5. PROBE  —  the high-level function called from auto-add.js
// ---------------------------------------------------------------------------

/**
 * Find the best-matching animesalt series for a franchise title.
 * Cached per-franchise-title so multiple seasons of the same franchise
 * (e.g. Demon Slayer S1, S2, S3, S4) don't re-search.
 */
async function findBestSeriesMatch(franchiseTitle, shouldAbort = null) {
  const key = normalizeTitle(franchiseTitle);
  if (seriesMatchCache.has(key)) return seriesMatchCache.get(key);

  const query = buildSearchQuery(franchiseTitle);
  const results = await searchAnimeSalt(query, shouldAbort);
  const best = pickBestSeries(franchiseTitle, results);
  seriesMatchCache.set(key, best || null);
  return best || null;
}

/**
 * Probe animesalt.cx for the Hindi sources of a single AniList season.
 *
 * @param {string} franchiseTitle  - cleaned franchise title (from franchise.js)
 * @param {number} seasonNumber   - AniList season number (1, 2, 3, ...)
 * @param {number} episodeCount   - how many episodes this season has
 *                                  (from MegaPlay probe — we won't fetch
 *                                  more Hindi iframes than MegaPlay has)
 * @param {object} hooks          - { log(level,msg), shouldStop() }
 *
 * @returns {Promise<{hindiSources: Map<number,string>, count: number}>}
 *   hindiSources: Map<episodeNumber, iframeUrl>
 *   count: number of episodes for which a Hindi iframe URL was found
 */
export async function probeAnimeSaltForSeason(
  franchiseTitle,
  seasonNumber,
  episodeCount,
  hooks = {}
) {
  const log = typeof hooks.log === "function" ? hooks.log : () => {};
  const shouldStop = typeof hooks.shouldStop === "function" ? hooks.shouldStop : () => false;

  // Defensive: episode count must be a positive integer.  If MegaPlay
  // reported 0 episodes, there's nothing to probe — return early.
  const eps = Math.max(0, Math.floor(Number(episodeCount) || 0));
  if (!franchiseTitle || !seasonNumber || eps <= 0) {
    return { hindiSources: new Map(), count: 0 };
  }

  try {
    // ---- Step 1: find the animesalt series for this franchise -----------------
    const seriesMatch = await findBestSeriesMatch(franchiseTitle, shouldStop);
    if (!seriesMatch) {
      log("info", `AnimeSalt: no Hindi series found for "${franchiseTitle}" — skipping Hindi probe`);
      return { hindiSources: new Map(), count: 0 };
    }

    if (shouldStop()) return { hindiSources: new Map(), count: 0 };

    // ---- Step 2: fetch the series page → postId + season list ----------------
    const seriesData = await getSeriesPage(seriesMatch.url, shouldStop);
    if (!seriesData || !seriesData.postId) {
      log("warn", `AnimeSalt: could not extract post_id from ${seriesMatch.url} — skipping Hindi probe`);
      return { hindiSources: new Map(), count: 0 };
    }

    if (shouldStop()) return { hindiSources: new Map(), count: 0 };

    // ---- Step 3: detect numbering scheme (cumulative vs per-season) ----------
    //   Animesalt season 2+ episode 1 tells us:
    //     - if episode 1 number > 1 → cumulative numbering (e.g. One Piece:
    //       S2 starts at 2x62 — the 62 means it's the 62nd episode overall)
    //     - if episode 1 number == 1 → per-season numbering (e.g. Demon
    //       Slayer: S2 starts at 2x1 — episode 1 of season 2)
    //
    //   This determines whether we probe ONLY season N (per-season case)
    //   or aggregate across ALL animesalt seasons (cumulative case).
    let isCumulative = false;
    if (seriesData.seasons.length > 1) {
      // Probe season 2 (or the next season after 1) to detect numbering.
      const probeSeason = seriesData.seasons.find((s) => s > 1) || seriesData.seasons[0];
      const epsProbe = await getSeasonEpisodes(seriesData.postId, probeSeason, shouldStop);
      if (epsProbe.length > 0) {
        const firstEp = epsProbe[0];
        isCumulative = firstEp.episodeNumber > 1;
      }
    }

    if (shouldStop()) return { hindiSources: new Map(), count: 0 };

    // ---- Step 4: collect the episode URLs we need to probe --------------------
    // episodeList: [{url, seasonNumber, episodeNumber}] — what we'll probe
    const episodeList = [];

    if (isCumulative) {
      // Cumulative numbering — aggregate across ALL animesalt seasons
      // until we have episodes 1..eps.  Each animesalt season's URLs
      // already carry the absolute episode number in the slug.
      log("info", `AnimeSalt: "${franchiseTitle}" uses cumulative episode numbering — aggregating ${seriesData.seasons.length} season(s)`);
      const maxNeeded = eps;
      for (const sn of seriesData.seasons) {
        if (shouldStop()) break;
        const epsHere = await getSeasonEpisodes(seriesData.postId, sn, shouldStop);
        for (const ep of epsHere) {
          if (ep.episodeNumber >= 1 && ep.episodeNumber <= maxNeeded) {
            episodeList.push(ep);
          }
        }
        // Early-exit: do we already have enough coverage?
        const maxSoFar = episodeList.reduce((mx, e) => Math.max(mx, e.episodeNumber), 0);
        if (maxSoFar >= maxNeeded) break;
      }
    } else {
      // Per-season numbering — match AniList's season number to
      // animesalt's season number directly.
      //
      // Edge case: AniList may have a season number that animesalt doesn't
      // (e.g. AniList S5 but animesalt only has S1-S4).  In that case,
      // there's nothing to probe — return empty.
      if (seriesData.seasons.includes(seasonNumber)) {
        const epsHere = await getSeasonEpisodes(seriesData.postId, seasonNumber, shouldStop);
        for (const ep of epsHere) {
          if (ep.episodeNumber >= 1 && ep.episodeNumber <= eps) {
            episodeList.push(ep);
          }
        }
        log("info", `AnimeSalt: "${franchiseTitle}" S${seasonNumber} matched animesalt season ${seasonNumber} — ${episodeList.length} episode URL(s)`);
      } else {
        log("warn", `AnimeSalt: "${franchiseTitle}" S${seasonNumber} not found on animesalt (has seasons ${seriesData.seasons.join(",")}) — skipping Hindi probe`);
        return { hindiSources: new Map(), count: 0 };
      }
    }

    if (episodeList.length === 0) {
      log("warn", `AnimeSalt: no episode URLs found for "${franchiseTitle}" S${seasonNumber}`);
      return { hindiSources: new Map(), count: 0 };
    }

    if (shouldStop()) return { hindiSources: new Map(), count: 0 };

    // ---- Step 5: fetch the as-cdn iframe URL for each episode ----------------
    // Batched (IFRAME_FETCH_CONCURRENCY in parallel) + capped at
    // MAX_IFRAME_FETCHES per season so we don't burn 1000 HTTP requests
    // for a 1000-episode show.  If we hit the cap, the first N episodes
    // get Hindi sources and the rest stay English/Japanese-only.
    const toFetch = episodeList.slice(0, MAX_IFRAME_FETCHES);
    if (episodeList.length > MAX_IFRAME_FETCHES) {
      log("warn", `AnimeSalt: capping Hindi probe at ${MAX_IFRAME_FETCHES} episodes (${episodeList.length} total available for "${franchiseTitle}" S${seasonNumber})`);
    }

    const hindiSources = new Map();
    let fetched = 0;
    for (let i = 0; i < toFetch.length; i += IFRAME_FETCH_CONCURRENCY) {
      if (shouldStop()) break;
      const batch = toFetch.slice(i, i + IFRAME_FETCH_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (ep) => {
          const iframe = await getEpisodeIframe(ep.url, shouldStop);
          return { ep, iframe };
        })
      );
      for (const { ep, iframe } of results) {
        if (iframe) {
          hindiSources.set(ep.episodeNumber, iframe);
          fetched++;
        }
      }
    }

    log(
      fetched > 0 ? "success" : "warn",
      `AnimeSalt: ${fetched} Hindi source(s) attached to "${franchiseTitle}" S${seasonNumber}` +
        (fetched === 0 ? " (no as-cdn iframes found on any episode page)" : "")
    );

    return { hindiSources, count: fetched };
  } catch (err) {
    // NEVER let an animesalt failure abort the franchise import —
    // English/Japanese sources still get added via MegaPlay.
    log("error", `AnimeSalt: probe failed for "${franchiseTitle}" S${seasonNumber}: ${err?.message || err}`);
    return { hindiSources: new Map(), count: 0 };
  }
}

// ---------------------------------------------------------------------------
// 6. MANUAL PROBE  —  used by the manual addAnime flow + the API surface
// ---------------------------------------------------------------------------
// Convenience wrapper: given a franchise title + a flat list of (season,
// part, episodes) tuples, return a Map<"seasonNumber:partNumber", Map<episodeNumber, iframeUrl>>
// that the importer can attach to the seasons DB row.
//
// This is NOT used by the auto background run (which calls probeAnimeSaltForSeason
// per-season directly inside importFranchise), but IS exposed for:
//   * The Manual Add Anime button on the admin page.
//   * Future API endpoints that re-probe a single anime for Hindi sources.
//   * Tests.

export async function probeAnimeSaltForFranchise(
  franchiseTitle,
  seasons /* [{seasonNumber, partNumber, episodesCount}] */,
  hooks = {}
) {
  const log = typeof hooks.log === "function" ? hooks.log : () => {};
  const out = new Map();
  if (!franchiseTitle || !Array.isArray(seasons) || seasons.length === 0) return out;

  for (const s of seasons) {
    const { hindiSources } = await probeAnimeSaltForSeason(
      franchiseTitle,
      Number(s.seasonNumber) || 1,
      Number(s.episodesCount) || 0,
      hooks
    );
    if (hindiSources.size > 0) {
      out.set(`${Number(s.seasonNumber) || 1}:${Number(s.partNumber) || 1}`, hindiSources);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 7. PUBLIC API  —  the search/series/iframe functions are exported too,
// so the existing scraper endpoints (server/index.js's /api/scraper/*)
// can offer Hindi probes for the admin "Update anime" buttons.
// ---------------------------------------------------------------------------

export {
  searchAnimeSalt,
  getSeriesPage,
  getSeasonEpisodes,
  getEpisodeIframe,
  findBestSeriesMatch,
  ANIMESALT_BASE,
};
