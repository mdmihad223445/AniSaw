// ============================================================================
//  franchise.js
//  ---------------------------------------------------------------------------
//  Ported VERBATIM from the standalone "anime-site" tool's `src/lib/franchise.ts`.
//
//  This is the single source of truth for franchise structure. Both the
//  manual `addAnime()` and the auto-add background task call `buildFranchise()`
//  to discover the complete franchise for a seed anime.
//
//  The algorithm:
//    1. Resolve the seed via AniList ID (preferred) or MAL ID (fallback).
//    2. BFS one depth at a time, MAX_DEPTH=15, MAX_NODES=120.
//    3. At each depth: collect unfetched frontier IDs, batchGetAniListNodes
//       them (chunk=20, recursive halving on error), expand neighbours for
//       every non-ignored node.
//    4. After the main walk, run recoverMissingNodes (up to 5 rounds) to
//       re-fetch any ID we have an edge to but never managed to fetch — this
//       fixes the "S5 fetch failed → S6/S7/S8 unreachable" bug.
//    5. organizeFranchise: pick TV_SEASON_FORMATS if franchise has any TV/
//       TV_SHORT entry, else SEASON_FORMATS (incl. ONA). Sort seasons +
//       movies by start_date. Root = earliest season. franchise.key =
//       String(root.anilist_id ?? root.mal_id ?? seedNode.anilist_id).
//    6. assignSeasonAndPartNumbers: walk chronologically, parse each title
//       with analyzeSeasonTitle, decide continuation vs new season via the
//       split-cour rules.
//
//  DO NOT modify this logic — it is the EXACT implementation the tool uses.
// ============================================================================

import {
  getAniListById,
  getAniListByMalId,
  batchGetAniListNodes,
} from "./auto-add-scraper.js";

// ---------------------------------------------------------------------------
// Format / relation tables (VERBATIM)
// ---------------------------------------------------------------------------

// Relations we walk: keep us inside the same story/franchise.
// ADAPTATION / SOURCE / CHARACTER / OTHER / SPIN_OFF are deliberately excluded.
export const TRAVERSE_RELATIONS = new Set([
  "PREQUEL",
  "SEQUEL",
  "PARENT",
  "SIDE_STORY",
  "ALTERNATIVE",
  "CONTAINS",
]);

// Relations that always continue the main story — always expanded further.
export const CORE_RELATIONS = new Set(["PREQUEL", "SEQUEL", "PARENT"]);

// Formats that count as a "season".
// ONA is included as a FALLBACK for franchises with no TV entries (e.g. Hetalia).
export const SEASON_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);
export const TV_SEASON_FORMATS = new Set(["TV", "TV_SHORT"]);
export const MOVIE_FORMATS = new Set(["MOVIE"]);
export const IGNORED_FORMATS = new Set(["MUSIC"]);

const MAX_NODES = 120;
const MAX_DEPTH = 15;

// ---------------------------------------------------------------------------
// resolveSeed (VERBATIM)
// ---------------------------------------------------------------------------

export async function resolveSeed(seed) {
  if (seed.anilist_id) {
    const node = await getAniListById(Number(seed.anilist_id));
    if (node) return node;
  }
  if (seed.mal_id) {
    return getAniListByMalId(Number(seed.mal_id));
  }
  return null;
}

// ---------------------------------------------------------------------------
// isExpandable + collectNeighbours (VERBATIM)
// ---------------------------------------------------------------------------

function isExpandable(node) {
  return !IGNORED_FORMATS.has(node.format);
}

function collectNeighbours(node) {
  return node.relations
    .filter((edge) => TRAVERSE_RELATIONS.has(edge.relationType))
    .filter((edge) => !IGNORED_FORMATS.has(edge.format))
    .filter((edge) => {
      // CORE relations (PREQUEL/SEQUEL/PARENT) are always followed.
      // Side stories / alternatives / contains only join the franchise when
      // they are a watchable season or movie.
      if (CORE_RELATIONS.has(edge.relationType)) return true;
      return SEASON_FORMATS.has(edge.format) || MOVIE_FORMATS.has(edge.format);
    })
    .map((edge) => edge.anilist_id)
    .filter((id) => id != null);
}

// ---------------------------------------------------------------------------
// discoverFranchiseGraph — the main BFS walk (VERBATIM)
// ---------------------------------------------------------------------------

export async function discoverFranchiseGraph(seedNode) {
  const nodes = new Map();
  nodes.set(seedNode.anilist_id, seedNode);

  const allKnownIds = new Set([seedNode.anilist_id]);

  let frontier = collectNeighbours(seedNode);
  frontier.forEach((id) => allKnownIds.add(id));

  let depth = 0;

  while (frontier.length > 0 && depth < MAX_DEPTH && nodes.size < MAX_NODES) {
    const pending = frontier
      .filter((id) => !nodes.has(id))
      .slice(0, MAX_NODES - nodes.size);
    if (pending.length === 0) break;

    const fetched = await batchGetAniListNodes(pending);
    const next = [];

    for (const [id, node] of fetched) {
      if (IGNORED_FORMATS.has(node.format)) continue;
      nodes.set(id, node);
      const neighbours = collectNeighbours(node);
      neighbours.forEach((nid) => allKnownIds.add(nid));
      if (isExpandable(node)) next.push(...neighbours);
    }

    frontier = [...new Set(next)];
    depth++;
  }

  // v18 TURBO: Only run the (up to 5 rounds of) recoverMissingNodes if
  // there are actually missing IDs — i.e. IDs we have an edge to but
  // never managed to fetch (because they failed the first time, or
  // because we hit MAX_NODES before fetching them).
  //
  // For a small franchise (1-3 seasons, fully fetched on first try),
  // `allKnownIds.size === nodes.size` and recovery would be a no-op.
  // Skipping it saves 1-5 AniList batch calls (each ~200ms) — that's
  // the difference between "franchise discovery feels instant" and
  // "franchise discovery takes 1-2 extra seconds for no reason".
  if (allKnownIds.size > nodes.size) {
    await recoverMissingNodes(nodes, allKnownIds);
  }

  return nodes;
}

// ---------------------------------------------------------------------------
// recoverMissingNodes — second-pass chain recovery (VERBATIM)
// ---------------------------------------------------------------------------

async function recoverMissingNodes(nodes, allKnownIds) {
  for (let round = 0; round < 5; round++) {
    if (nodes.size >= MAX_NODES) break;

    const missing = [...allKnownIds].filter((id) => !nodes.has(id));
    if (missing.length === 0) break;

    const recovered = await batchGetAniListNodes(missing);
    if (recovered.size === 0) break;

    const newNeighbours = [];
    for (const [id, node] of recovered) {
      if (IGNORED_FORMATS.has(node.format)) continue;
      if (nodes.size >= MAX_NODES) break;
      nodes.set(id, node);
      const neighbours = collectNeighbours(node);
      neighbours.forEach((nid) => {
        if (!allKnownIds.has(nid)) newNeighbours.push(nid);
        allKnownIds.add(nid);
      });
    }
    // Loop continues — newly discovered neighbours will be picked up in the
    // next round's `missing` list.
  }
}

// ---------------------------------------------------------------------------
// organizeFranchise (VERBATIM)
// ---------------------------------------------------------------------------

function byChronology(a, b) {
  const da = a.start_date || 99999999;
  const db = b.start_date || 99999999;
  if (da !== db) return da - db;
  return (a.anilist_id ?? 0) - (b.anilist_id ?? 0);
}

function stripRelations(node) {
  const rest = { ...node };
  delete rest.relations;
  return rest;
}

export function organizeFranchise(nodes, seedNode) {
  const all = [...nodes.values()].filter((n) => !IGNORED_FORMATS.has(n.format));

  const hasTvEntry = all.some((n) => TV_SEASON_FORMATS.has(n.format));
  const seasonFormats = hasTvEntry ? TV_SEASON_FORMATS : SEASON_FORMATS;

  const seasonNodes = all
    .filter((n) => seasonFormats.has(n.format) && n.mal_id)
    .sort(byChronology);
  const movieNodes = all
    .filter((n) => MOVIE_FORMATS.has(n.format) && n.mal_id)
    .sort(byChronology);

  const root = seasonNodes[0] ?? seedNode;
  const seasons = assignSeasonAndPartNumbers(seasonNodes);

  return {
    key: String(root.anilist_id ?? root.mal_id ?? seedNode.anilist_id),
    title: franchiseTitle(root),
    root: stripRelations(root),
    seasons,
    movies: movieNodes.map(stripRelations),
  };
}

// ---------------------------------------------------------------------------
// assignSeasonAndPartNumbers + analyzeSeasonTitle (VERBATIM)
// ---------------------------------------------------------------------------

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

function assignSeasonAndPartNumbers(nodes) {
  const out = [];
  let currentSeason = 0;
  let currentPart = 0;
  let prevStartDate = null; // YYYYMMDD number

  for (const node of nodes) {
    const title = node.title_english || node.title || "";
    const info = analyzeSeasonTitle(title);
    // v16 FIX: Use start_date (YYYYMMDD) for tight-continuation detection.
    // Two TV entries are "parts of the same season" if they aired within
    // 6 months of each other AND neither has an explicit "Season N" title.
    // This fixes Demon Slayer: Mugen Train Arc (2021-10) + Entertainment
    // District Arc (2021-12) → Season 2 Part 1 + Part 2 (even though
    // seasonYear differs: 2021 vs 2022).
    const nodeStartDate = node.start_date || 0;

    // 6 months ≈ 183 days ≈ 1_8_3_0_0_0_0 in YYYYMMDD-ish math.
    // We compare the difference in "months" by converting to a month number.
    const toMonths = (d) => {
      if (!d) return null;
      const y = Math.floor(d / 10000);
      const m = Math.floor((d % 10000) / 100);
      return y * 12 + m;
    };
    const prevMonths = toMonths(prevStartDate);
    const nodeMonths = toMonths(nodeStartDate || 0);
    const monthDiff = (prevMonths != null && nodeMonths != null)
      ? (nodeMonths - prevMonths)
      : null;
    // Within 6 months AND same or adjacent year → treat as Part.
    const tightContinuation =
      currentSeason > 0 &&
      info.explicitSeason === null &&
      !info.isSplitCour &&
      monthDiff !== null &&
      monthDiff >= 1 &&
      monthDiff <= 6;

    const isContinuation =
      currentSeason > 0 &&
      (info.isSplitCour ||
        (info.explicitSeason !== null &&
          info.explicitSeason === currentSeason) ||
        tightContinuation);

    if (isContinuation) {
      currentPart++;
    } else {
      if (info.explicitSeason !== null && info.explicitSeason > currentSeason) {
        // Title has an explicit season number higher than current — use it.
        currentSeason = info.explicitSeason;
      } else {
        currentSeason++;
      }
      currentPart = 1;
    }

    prevStartDate = nodeStartDate || prevStartDate;

    out.push({
      ...stripRelations(node),
      season_number: currentSeason,
      part_number: currentPart,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// franchiseTitle — title cleanup (VERBATIM)
// ---------------------------------------------------------------------------

export function franchiseTitle(root) {
  const raw = root.title_english || root.title || root.title_romaji || "Unknown";
  return raw
    .replace(/\s*(season|part|cour)\s*\d+.*$/i, "")
    .replace(/\s*\b(2nd|3rd|4th|5th|6th|7th|8th|9th)\s+season\b.*$/i, "")
    .replace(/\s*\b(2nd|3rd|4th|5th|6th|7th|8th|9th)\s+(season|part|cour)\b.*$/i, "")
    .replace(/\s+:\s*(final|the final)\s+season.*$/i, "")
    .replace(/\s*[:\-–]\s*(final|the final)\s+season.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// buildFranchise — the public pipeline (VERBATIM)
// ---------------------------------------------------------------------------

export async function buildFranchise(seed) {
  const seedNode = await resolveSeed(seed);
  if (!seedNode) return null;
  const graph = await discoverFranchiseGraph(seedNode);
  return organizeFranchise(graph, seedNode);
}
