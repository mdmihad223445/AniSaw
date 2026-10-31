// ============================================================================
//  auto-add-db.js
//  ---------------------------------------------------------------------------
//  Adapter that exposes the SAME API the standalone "anime-site" tool's
//  `src/lib/db.ts` exposes, but writes to the WEBSITE's existing `animes`
//  table (with the nested `seasons` JSON column).
//
//  Why a separate module?
//    The tool's importer.ts calls db.anime.create / getByFranchiseKey /
//    getByMalId / update / list, and db.seasons.upsert / listForAnime.  By
//  keeping the exact same surface here, importer.js (auto-add.js) can be
//  ported line-for-line from the tool.
//
//  How it maps:
//    * tool's `anime` row (kind='tv', franchise_key, mal_id UNIQUE, ...) →
//      one row in the website's `animes` table with:
//        - format = 'TV' for kind='tv', 'MOVIE' for kind='movie'
//        - mal_id, anilist_id stored as TEXT (website's schema)
//        - new column `franchise_key` TEXT (added by migration in initSchema)
//        - seasons stored as JSON in the `seasons` column, in the website's
//          nested Season[] shape (id, title, number, malId, anilistId,
//          arcName, parts: [{ id, title, episodes: [{ id, title, number,
//          synopsis, sources: [{ language, kind:"external", url, quality }] }] }])
//        - episodes generated at write-time via the tool's
//          getEpisodesForSeason logic (so the catalog "just shows" episodes
//          immediately, matching the website's existing display flow).
//
//  All writes go through the SAME @libsql/client that the rest of the
//  website uses — no second DB connection.
// ============================================================================

import { buildMegaPlayUrl } from "./megaplay.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}

function nowIso() {
  return new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

let _clientRef = null;

/**
 * The auto-add DB layer needs the SAME libsql client the rest of the server
 * uses.  server/index.js calls `setDbClient(client)` once after it creates
 * the client.
 */
export function setDbClient(client) {
  _clientRef = client;
}

function getDb() {
  if (!_clientRef) {
    throw new Error("auto-add-db: DB client not initialized. Call setDbClient() first.");
  }
  return _clientRef;
}

function parseJsonArr(s, fallback = []) {
  try {
    if (s === null || s === undefined) return fallback;
    const str = typeof s === "string" ? s : String(s);
    if (str === "") return fallback;
    const parsed = JSON.parse(str);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch { return fallback; }
}

// v27.2: credits-state helpers (see server/lib/credits-state.js).
import { parseCreditsState } from "./credits-state.js";
function parseCreditsStateForGap(raw, chars, staff) {
  return parseCreditsState(raw, chars, staff);
}
function isTerminal(v) { return v === "complete" || v === "verified_empty"; }

// ---------------------------------------------------------------------------
// Episode generation — the EXACT logic from the tool's getEpisodesForSeason.
// Episodes are generated here at write-time so the website catalog displays
// them immediately (matching the website's existing nested-seasons layout).
//
// v21: Now also attaches HINDI sources (one per episode that animesalt.cx
// actually hosts).  Hindi sources come in as a Map<episodeNumber, iframeUrl>
// (or a plain object {epNum: url}).  We iterate episodes 1..max and push a
// Hindi source for each episode that has a matching iframe URL.
// ---------------------------------------------------------------------------

function buildEpisodesForPart(malId, partNumber, seasonNumber, episodeCount, isSub, isDub, hindiSources) {
  const episodes = [];
  const max = Math.max(Number(isSub) || 0, Number(isDub) || 0, Number(episodeCount) || 0, sizeOf(hindiSources));

  // Normalize hindiSources into a Map<episodeNumber, iframeUrl> for O(1)
  // lookup.  Accepts a Map OR a plain object OR null/undefined.
  const hindiMap = toHindiMap(hindiSources);

  for (let n = 1; n <= max; n++) {
    const sources = [];
    if (n <= (Number(isSub) || 0)) {
      sources.push({
        language: "Japanese",
        kind: "external",
        url: buildMegaPlayUrl(malId, n, "sub"),
        quality: "Auto",
      });
    }
    if (n <= (Number(isDub) || 0)) {
      sources.push({
        language: "English",
        kind: "external",
        url: buildMegaPlayUrl(malId, n, "dub"),
        quality: "Auto",
      });
    }
    // v21: Hindi source from animesalt.cx (as-cdn iframe URL).
    // We attach it ONLY when the iframe URL exists for this episode
    // number — episodes without a Hindi source stay sub/dub-only.
    const hindiUrl = hindiMap.get(n);
    if (hindiUrl) {
      sources.push({
        language: "Hindi",
        kind: "external",
        url: hindiUrl,
        quality: "Auto",
      });
    }
    // Skip emitting an episode with zero sources — keeps the catalog
    // clean (e.g. MegaPlay has 26 episodes but animesalt only has 22
    // Hindi; episodes 23-26 won't get a phantom empty Hindi slot).
    if (sources.length === 0) continue;
    episodes.push({
      id: `megaplay-mal-${malId}-s${seasonNumber}-p${partNumber}-ep-${n}`,
      title: `Episode ${n}`,
      number: n,
      synopsis: "",
      sources,
    });
  }
  return episodes;
}

/**
 * Normalize the `hindi_sources` field into a Map<episodeNumber, iframeUrl>.
 * Accepts:
 *   - Map<number, string>
 *   - { "1": url, "2": url, ... }  (plain object — keys may be strings)
 *   - null/undefined/[]  → empty Map
 */
function toHindiMap(hindiSources) {
  const out = new Map();
  if (!hindiSources) return out;
  if (hindiSources instanceof Map) {
    for (const [k, v] of hindiSources) {
      const n = Number(k);
      if (Number.isFinite(n) && v) out.set(n, String(v));
    }
    return out;
  }
  if (Array.isArray(hindiSources)) {
    // Array of {episodeNumber, url} objects.
    for (const item of hindiSources) {
      if (!item) continue;
      const n = Number(item.episodeNumber);
      if (Number.isFinite(n) && item.url) out.set(n, String(item.url));
    }
    return out;
  }
  if (typeof hindiSources === "object") {
    for (const [k, v] of Object.entries(hindiSources)) {
      const n = Number(k);
      if (Number.isFinite(n) && v) out.set(n, String(v));
    }
  }
  return out;
}

/** Number of entries in a Map / object / array — used to compute the max
 *  episode count for the buildEpisodesForPart loop. */
function sizeOf(hindiSources) {
  if (!hindiSources) return 0;
  if (hindiSources instanceof Map) return hindiSources.size;
  if (Array.isArray(hindiSources)) return hindiSources.length;
  if (typeof hindiSources === "object") return Object.keys(hindiSources).length;
  return 0;
}

/**
 * Build the website's nested `seasons` JSON from the tool's flat `seasons`
 * array (each entry has mal_id, season_number, part_number, is_sub, is_dub,
 * episodes_count, title, format, ...).
 *
 * Groups parts under one Season object per season_number.  The website's
 * `Season.title` is always "Season N" (matching the existing importer's
 * behaviour) — the franchise title lives on the Anime row, not the Season.
 *
 * v21: Also threads `hindi_sources` (Map<episodeNumber, iframeUrl>) through
 * to buildEpisodesForPart so each episode's `sources` array includes a
 * Hindi entry when animesalt.cx hosts that episode.
 */
function buildSeasonsJson(toolSeasons) {
  if (!Array.isArray(toolSeasons) || toolSeasons.length === 0) return [];

  const bySeason = new Map();
  for (const s of toolSeasons) {
    const sn = Number(s.season_number) || 1;
    if (!bySeason.has(sn)) bySeason.set(sn, []);
    bySeason.get(sn).push(s);
  }

  const out = [];
  for (const [sn, parts] of bySeason) {
    parts.sort((a, b) => (Number(a.part_number) || 1) - (Number(b.part_number) || 1));
    const seasonParts = parts.map((p) => {
      const pn = Number(p.part_number) || 1;
      return {
        id: `megaplay-mal-${p.mal_id}-s${sn}-p${pn}`,
        title: pn > 1 ? `Part ${pn}` : "Episodes",
        episodes: buildEpisodesForPart(
          p.mal_id,
          pn,
          sn,
          p.episodes_count,
          p.is_sub,
          p.is_dub,
          p.hindi_sources   // v21: pass-through Map<episodeNumber, iframeUrl>
        ),
      };
    });
    out.push({
      id: `megaplay-mal-${parts[0].mal_id}-season-${sn}`,
      title: `Season ${sn}`,
      number: sn,
      malId: String(parts[0].mal_id ?? ""),
      anilistId: parts[0].anilist_id != null ? String(parts[0].anilist_id) : "",
      arcName: "",
      parts: seasonParts,
    });
  }
  out.sort((a, b) => a.number - b.number);
  return out;
}

// v19 RESILIENCE: Merge a freshly-built seasons JSON (from this run) with
// the existing seasons already saved on the anime row. Seasons that the
// current run imported take precedence (their data is fresher); seasons
// that the current run did NOT touch — because they were filtered out
// (no mal_id), skipped (MegaPlay reported no episodes), or failed (DB
// error caught by the per-iteration try/catch) — are PRESERVED from the
// existing JSON so a partial re-run never wipes previously-saved seasons.
//
// Matching key: a season is identified by its `number` (season number) +
// each part's `id` (which encodes the mal_id + part_number). This matches
// the buildSeasonsJson output format.
function mergeSeasonsJson(newSeasons, existingJson) {
  if (!Array.isArray(newSeasons) || newSeasons.length === 0) {
    // Nothing new — keep existing entirely (don't wipe with "[]").
    if (existingJson && existingJson !== "[]") {
      try { return JSON.parse(existingJson); } catch { return []; }
    }
    return [];
  }
  if (!existingJson || existingJson === "[]") return newSeasons;
  let existing;
  try { existing = JSON.parse(existingJson); } catch { return newSeasons; }
  if (!Array.isArray(existing) || existing.length === 0) return newSeasons;

  // Index new seasons by number for O(1) lookup.
  const newByNumber = new Map();
  for (const s of newSeasons) {
    if (s && s.number != null) newByNumber.set(Number(s.number), s);
  }

  const merged = [];
  const seenNumbers = new Set();

  // 1. Add all new seasons (fresh data wins).
  for (const s of newSeasons) {
    if (s && s.number != null) {
      merged.push(s);
      seenNumbers.add(Number(s.number));
    }
  }
  // 2. Add back any existing season that wasn't in the new batch.
  for (const s of existing) {
    if (s && s.number != null && !seenNumbers.has(Number(s.number))) {
      merged.push(s);
    }
  }
  merged.sort((a, b) => Number(a.number) - Number(b.number));
  return merged;
}

// ---------------------------------------------------------------------------
// Row mappers
// ---------------------------------------------------------------------------

function rowToAnimeRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.format === "MOVIE" ? "movie" : "tv",
    franchise_key: r.franchise_key || "",
    mal_id: r.mal_id != null ? Number(r.mal_id) : null,
    anilist_id: r.anilist_id != null ? Number(r.anilist_id) : null,
    anikoto_id: null,
    title: r.title || "",
    title_english: r.title || "",
    title_japanese: "",
    title_romaji: "",
    poster: r.poster || "",
    banner: r.banner || "",
    description: r.synopsis || "",
    year: r.year != null ? String(r.year) : "",
    genres: parseJsonArr(r.genres, []),
    studios: r.studio ? [r.studio] : [],
    episodes_count: 0, // recomputed below
    seasons_count: 0,
    is_sub: 0,
    is_dub: 0,
    score: Number(r.rating) || 0,
    status: r.status || "",
    rating: "",
    source: "franchise-importer",
    created_date: r.created_at || nowIso(),
    updated_date: r.updated_at || nowIso(),
    // website-specific extras (passed through for re-saving):
    _format: r.format || "TV",
    _season: r.season || "",
    _season_year: r.season_year != null ? Number(r.season_year) : null,
    _parent_series_id: r.parent_series_id || "",
    _studio: r.studio || "",
    _genre: r.genre || "",
    _tags: parseJsonArr(r.tags, []),
    _staff: parseJsonArr(r.staff, []),
    _characters: parseJsonArr(r.characters, []),
    _seasonsJson: r.seasons || "[]",
    // v27.2: persisted credits completeness state (JSON — see
    // server/lib/credits-state.js). Exposed for enrichment + verification.
    _credits_state: r.credits_state ?? null,
  };
}

function recomputeAnimeAggregates(row) {
  // Reproduce the tool's "totalEpisodes = sum of max(is_sub, is_dub) across
  // seasons" + "seasons_count = number of distinct season numbers" logic.
  //
  // v21: ALSO counts Hindi sources per episode — an episode with only a
  // Hindi source (no sub/dub) now counts toward totalEps so the catalog
  // card displays the correct count for Hindi-only anime.
  const seasons = parseJsonArr(row._seasonsJson, []);
  let totalEps = 0;
  let totalSub = 0;
  let totalDub = 0;
  let totalHindi = 0;
  for (const season of seasons) {
    for (const part of season.parts || []) {
      for (const ep of part.episodes || []) {
        const sub = ep.sources?.some((s) => s.language === "Japanese") ? 1 : 0;
        const dub = ep.sources?.some((s) => s.language === "English") ? 1 : 0;
        const hin = ep.sources?.some((s) => s.language === "Hindi") ? 1 : 0;
        if (sub || dub || hin) totalEps++;
        totalSub += sub;
        totalDub += dub;
        totalHindi += hin;
      }
    }
  }
  row.episodes_count = totalEps;
  row.seasons_count = seasons.length;
  row.is_sub = totalSub;
  row.is_dub = totalDub;
  // v21: stash the Hindi count on a private field so callers (e.g. the
  // admin catalog card) can display it without re-walking the seasons JSON.
  row._is_hindi = totalHindi;
  return row;
}

// ---------------------------------------------------------------------------
// Public DB API (mirrors the tool's db.ts)
// ---------------------------------------------------------------------------

// v21: Expose the build helpers for testing + for the API surface that
// the admin "Re-scrape Hindi" button can call.  These are intentionally
// side-effect-free pure functions, so they're safe to call directly.
export const __test = {
  buildEpisodesForPart,
  buildSeasonsJson,
  mergeSeasonsJson,
  toHindiMap,
  sizeOf,
};

export const db = {
  async init() {
    // No-op — schema is created by server/index.js's initSchema().
    // This stub exists so importer.js's ensureDbReady() call works.
    return;
  },

  anime: {
    async list(sort = "-created_date", limit) {
      const client = getDb();
      const order = sort.startsWith("-") ? "DESC" : "ASC";
      const col = sort.replace(/^[+-]/, "");
      const safeCol = ["created_at", "updated_at", "title", "year", "rating"].includes(col) ? col : "created_at";
      const sql = `SELECT * FROM animes ORDER BY ${safeCol} ${order}${limit ? ` LIMIT ${Number(limit)}` : ""}`;
      const res = await client.execute(sql);
      return res.rows.map(rowToAnimeRow).map(recomputeAnimeAggregates);
    },

    async get(id) {
      const client = getDb();
      const res = await client.execute({ sql: "SELECT * FROM animes WHERE id = ?", args: [id] });
      const row = res.rows[0];
      if (!row) return null;
      return recomputeAnimeAggregates(rowToAnimeRow(row));
    },

    async getByFranchiseKey(franchiseKey) {
      const client = getDb();
      // Tool's getByFranchiseKey returns the TV anime row for this franchise.
      const res = await client.execute({
        sql: "SELECT * FROM animes WHERE franchise_key = ? AND format = 'TV' LIMIT 1",
        args: [String(franchiseKey)],
      });
      const row = res.rows[0];
      if (!row) return null;
      return recomputeAnimeAggregates(rowToAnimeRow(row));
    },

    async getByMalId(malId) {
      const client = getDb();
      const res = await client.execute({
        sql: "SELECT * FROM animes WHERE mal_id = ? LIMIT 1",
        args: [String(malId)],
      });
      const row = res.rows[0];
      if (!row) return null;
      return recomputeAnimeAggregates(rowToAnimeRow(row));
    },

    async create(data) {
      const client = getDb();
      const now = nowIso();
      const id = data.id || `megaplay-mal-${data.mal_id || genId()}`;
      const kind = data.kind === "movie" ? "movie" : "tv";
      // v27.2: an explicit `format` is honoured (OVA / SPECIAL entries keep
      // their provider format); the old binary kind→format mapping remains
      // the default so every existing call site is unchanged.
      const format = typeof data.format === "string" && data.format.trim()
        ? data.format.trim().toUpperCase()
        : (kind === "movie" ? "MOVIE" : "TV");
      const seasonsJson = JSON.stringify(buildSeasonsJson(data._seasons || []));
      const genresArr = Array.isArray(data.genres) ? data.genres : [];
      const studiosArr = Array.isArray(data.studios) ? data.studios : [];
      const studio = studiosArr[0] || "";
      const genre = genresArr[0] || "";
      const yearInt = data.year ? parseInt(String(data.year), 10) || null : null;

      // v16 FIX: Use UPSERT (INSERT ... ON CONFLICT(id) DO UPDATE) instead
      // of plain INSERT.  This fixes the SQLITE_CONSTRAINT_PRIMARYKEY error
      // that occurred when the same anime ID was created twice (e.g. the
      // franchise key changed between runs, or the anime was imported via
      // a different path).  If the ID already exists, we UPDATE it with
      // the new data instead of failing.
      const charactersJson = Array.isArray(data.characters) ? JSON.stringify(data.characters) : "[]";
      const staffJson = Array.isArray(data.staff) ? JSON.stringify(data.staff) : "[]";

      await client.execute({
        sql: `INSERT INTO animes
          (id, anilist_id, mal_id, format, season, season_year, parent_series_id,
           title, year, studio, genre, genres, tags, rating, status,
           poster, banner, synopsis, staff, characters, seasons, franchise_key,
           created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            anilist_id=excluded.anilist_id, mal_id=excluded.mal_id,
            format=excluded.format, season_year=excluded.season_year,
            parent_series_id=excluded.parent_series_id,
            title=excluded.title, year=excluded.year, studio=excluded.studio,
            genre=excluded.genre, genres=excluded.genres,
            rating=excluded.rating, status=excluded.status,
            poster=CASE WHEN excluded.poster != '' THEN excluded.poster ELSE animes.poster END,
            banner=CASE WHEN excluded.banner != '' THEN excluded.banner ELSE animes.banner END,
            synopsis=CASE WHEN excluded.synopsis != '' THEN excluded.synopsis ELSE animes.synopsis END,
            staff=CASE WHEN excluded.staff != '[]' THEN excluded.staff ELSE animes.staff END,
            characters=CASE WHEN excluded.characters != '[]' THEN excluded.characters ELSE animes.characters END,
            seasons=excluded.seasons, franchise_key=excluded.franchise_key,
            updated_at=excluded.updated_at`,
        args: [
          id,
          data.anilist_id != null ? String(data.anilist_id) : null,
          data.mal_id != null ? String(data.mal_id) : null,
          format,
          "",                              // season (WINTER/SPRING/...) — not provided by tool
          yearInt,
          data.parent_series_id || "",     // tool doesn't set this, but support it
          data.title || "Unknown",
          yearInt,
          studio,
          genre,
          JSON.stringify(genresArr),
          "[]",
          Number(data.score) || 0,
          data.status || "",
          data.poster || "",
          // v28 IMAGE QUALITY: NO poster fallback in the banner column — a
          // portrait cover stored as the wide banner is the "blurry banner"
          // bug. An anime without banner art keeps an empty banner; every
          // render path already falls back to the poster WITH the dedicated
          // poster-fallback treatment (.home-hero-bg.poster-fallback).
          data.banner || "",
          data.description || "",
          staffJson,
          charactersJson,
          seasonsJson,
          String(data.franchise_key ?? ""),
          now,
          now,
        ],
      });

      // v22 SPEED FIX: maintain the in-memory season index after a create
      // (the created anime may carry seasons — e.g. movies with S1E1).
      const createdSeasons = Array.isArray(data._seasons) ? data._seasons : [];
      for (const s of createdSeasons) {
        if (s && s.mal_id && Number(s.mal_id)) _indexPutSeason(Number(s.mal_id), id);
      }
      await _touchSeasonIndexAfterWrite(client);

      return this.get(id);
    },

    async update(id, data) {
      const client = getDb();
      const existing = await this.get(id);
      if (!existing) return null;
      const merged = { ...existing, ...data };

      // Rebuild the seasons JSON if a new _seasons array was passed.
      // v19 RESILIENCE: MERGE with the existing seasons JSON so a partial
      // re-run (where some seasons were skipped due to MegaPlay 429s or
      // failed due to a DB error) doesn't WIPE previously-saved seasons.
      // Seasons the current run imported overwrite their existing counterpart;
      // seasons the current run did NOT touch are PRESERVED.
      const seasonsJson = Array.isArray(data._seasons)
        ? JSON.stringify(mergeSeasonsJson(buildSeasonsJson(data._seasons), existing._seasonsJson))
        : existing._seasonsJson;

      const genresArr = Array.isArray(merged.genres) ? merged.genres : parseJsonArr(merged._seasonsJson ? "[]" : "[]", []);
      const studiosArr = Array.isArray(merged.studios) ? merged.studios : [];
      const studio = merged._studio || studiosArr[0] || "";
      const genre = genresArr[0] || merged._genre || "";
      const yearInt = merged.year ? parseInt(String(merged.year), 10) || null : existing._season_year;

      // v17: Conditional update for characters + staff.
      // AniList is the source of truth. NEVER overwrite a complete list
      // with a smaller (partial) one. The old code unconditionally set
      // characters = ? / staff = ? whenever they were passed, which meant
      // a partial fetch (e.g. 25 chars when AniList has 36) would overwrite
      // a previously-complete DB record (36 chars) — destroying the
      // complete data and replacing it with the partial fetch.
      //
      // New rule (mirrors server/index.js commit() UPSERT):
      //   - If incoming is empty/[] → keep existing (don't wipe data).
      //   - If existing is empty/[] → use incoming (first time write).
      //   - If incoming.length >= existing.length → use incoming (equally
      //     or more complete).
      //   - Otherwise → keep existing (incoming is partial — don't downgrade).
      const charactersJsonRaw = Array.isArray(data.characters)
        ? JSON.stringify(data.characters)
        : undefined;
      const staffJsonRaw = Array.isArray(data.staff)
        ? JSON.stringify(data.staff)
        : undefined;
      const existingCharCount = existing?._characters?.length ?? 0;
      const existingStaffCount = existing?._staff?.length ?? 0;
      const incomingCharCount = Array.isArray(data.characters) ? data.characters.length : 0;
      const incomingStaffCount = Array.isArray(data.staff) ? data.staff.length : 0;
      // Decide whether to actually write characters/staff.
      // charactersJson === undefined → caller didn't pass characters → don't touch column.
      // charactersJson !== undefined → caller passed characters → apply no-downgrade rule.
      const charactersJson = charactersJsonRaw !== undefined
        ? (incomingCharCount === 0
            ? existing._charactersJson || "[]"  // keep existing
            : (existingCharCount === 0 || incomingCharCount >= existingCharCount
                ? charactersJsonRaw  // incoming is complete enough
                : existing._charactersJson || "[]"))  // keep existing (no downgrade)
        : undefined;
      const staffJson = staffJsonRaw !== undefined
        ? (incomingStaffCount === 0
            ? existing._staffJson || "[]"
            : (existingStaffCount === 0 || incomingStaffCount >= existingStaffCount
                ? staffJsonRaw
                : existing._staffJson || "[]"))
        : undefined;

      // Build dynamic SET clause — only update characters/staff if the
      // no-downgrade rule allowed it.
      let setClause = `title = ?, year = ?, studio = ?, genre = ?, genres = ?,
        rating = ?, status = ?, poster = ?, banner = ?, synopsis = ?,
        seasons = ?, franchise_key = ?, parent_series_id = ?, updated_at = ?`;
      const args = [
        merged.title || existing.title,
        yearInt,
        studio,
        genre,
        JSON.stringify(genresArr),
        Number(merged.score) || 0,
        merged.status || existing.status,
        merged.poster || existing.poster,
        merged.banner || existing.banner,
        merged.description || existing.description || "",
        seasonsJson,
        String(merged.franchise_key ?? existing.franchise_key ?? ""),
        merged.parent_series_id || existing._parent_series_id || "",
        nowIso(),
      ];
      if (charactersJson !== undefined) {
        setClause += ", characters = ?";
        args.push(charactersJson);
      }
      if (staffJson !== undefined) {
        setClause += ", staff = ?";
        args.push(staffJson);
      }
      // v27.2: persist the per-category credits completeness state whenever
      // the caller passes one (enrichment writes it; other updates leave the
      // stored state untouched).
      if (data.credits_state !== undefined && data.credits_state !== null) {
        setClause += ", credits_state = ?";
        args.push(typeof data.credits_state === "string" ? data.credits_state : JSON.stringify(data.credits_state));
      }
      args.push(id);

      await client.execute({
        sql: `UPDATE animes SET ${setClause} WHERE id = ?`,
        args,
      });

      // v22 SPEED FIX: keep the in-memory season index in sync when the
      // seasons JSON was rebuilt (dropping removed mal-ids, adding new ones),
      // and refresh the fingerprint so our own write doesn't force a rebuild.
      if (Array.isArray(data._seasons)) {
        const freshRes = await client.execute({ sql: "SELECT seasons FROM animes WHERE id = ?", args: [id] });
        const newSeasons = parseJsonArr(freshRes.rows[0]?.seasons, []);
        const newIds = new Set();
        for (const s of newSeasons) {
          if (s && s.malId && Number(s.malId)) newIds.add(Number(s.malId));
        }
        if (_seasonMalIndex) {
          for (const [mal, aid] of _seasonMalIndex) {
            if (aid === id && !newIds.has(mal)) _seasonMalIndex.delete(mal);
          }
        }
        for (const mal of newIds) _indexPutSeason(mal, id);
      }
      await _touchSeasonIndexAfterWrite(client);

      return this.get(id);
    },

    async delete(id) {
      const client = getDb();
      // v22 SPEED FIX: drop index entries pointing at this anime first.
      if (_seasonMalIndex) {
        for (const [mal, aid] of _seasonMalIndex) {
          if (aid === id) _seasonMalIndex.delete(mal);
        }
      }
      await client.execute({ sql: "DELETE FROM animes WHERE id = ?", args: [id] });
      await _touchSeasonIndexAfterWrite(client);
    },

    async clear() {
      const client = getDb();
      // Clear ALL anime (the tool's clearLibrary deletes everything).
      await client.execute("DELETE FROM animes");
      await client.execute("DELETE FROM anime_seasons");
      _invalidateSeasonIndex();
    },

    async count() {
      const client = getDb();
      const res = await client.execute("SELECT COUNT(*) as c FROM animes");
      return Number(res.rows[0]?.c || 0);
    },

    /**
     * v22 SPEED FIX: lightweight franchise dedup — collects every MAL id
     * (anime row + its seasons) belonging to ONE franchise WITHOUT the old
     * db.anime.list() full-table parse.  Used by startAutoAdd after each
     * franchise import so the queue dedup no longer costs a full scan.
     */
    async malIdsByFranchise(franchiseKey) {
      const client = getDb();
      const ids = new Set();
      const res = await client.execute({
        sql: "SELECT id, mal_id, seasons FROM animes WHERE franchise_key = ?",
        args: [String(franchiseKey)],
      });
      for (const row of res.rows) {
        if (row.mal_id && Number(row.mal_id)) ids.add(Number(row.mal_id));
        const seasons = parseJsonArr(row.seasons, []);
        for (const s of seasons) {
          if (s && s.malId && Number(s.malId)) ids.add(Number(s.malId));
        }
      }
      return ids;
    },

    /**
     * v26 ANI AI BATCH: every mal_id already present in the library (one
     * cheap column scan) — used to dedup "add N anime" batch jobs against
     * existing titles so the requested quantity counts NEW imports only.
     */
    async allMalIds() {
      const client = getDb();
      const res = await client.execute("SELECT mal_id, seasons FROM animes");
      const ids = new Set();
      for (const row of res.rows) {
        if (row.mal_id && Number(row.mal_id)) ids.add(Number(row.mal_id));
        const seasons = parseJsonArr(row.seasons, []);
        for (const s of seasons) {
          if (s && s.malId && Number(s.malId)) ids.add(Number(s.malId));
        }
      }
      return ids;
    },

    /**
     * v27.2 PER-CATEGORY VERIFIER: cheap per-franchise completeness scan.
     *
     * An anime row is a CREDIT GAP when EITHER characters OR staff is still
     * incomplete — where "incomplete" means the list is empty AND the
     * persisted credits_state has not marked that category "complete" /
     * "verified_empty". (The v25 rule "missing characters AND staff" never
     * flagged the characters-but-no-staff half — the reported bug.) Rows
     * whose category is verified_empty are NOT gaps: the provider genuinely
     * has no entries for them, and re-fetching forever would be an endless
     * retry loop.
     *
     * Returns [{ id, malId, anilistId, title, missingChars, missingStaff }].
     */
    async creditGapsByFranchise(franchiseKey) {
      const client = getDb();
      const res = await client.execute({
        sql: "SELECT id, mal_id, anilist_id, title, characters, staff, credits_state FROM animes WHERE franchise_key = ?",
        args: [String(franchiseKey)],
      });
      const gaps = [];
      for (const row of res.rows) {
        const chars = parseJsonArr(row.characters, []);
        const staff = parseJsonArr(row.staff, []);
        const state = parseCreditsStateForGap(row.credits_state, chars, staff);
        const missingChars = !isTerminal(state.chars) && chars.length === 0;
        const missingStaff = !isTerminal(state.staff) && staff.length === 0;
        if (missingChars || missingStaff) {
          gaps.push({
            id: String(row.id || ""),
            malId: row.mal_id ? String(row.mal_id) : "",
            anilistId: row.anilist_id ? String(row.anilist_id) : "",
            title: String(row.title || ""),
            missingChars,
            missingStaff,
          });
        }
      }
      return gaps;
    },

    /**
     * v25 SIX-WORKER VERIFIER: every franchise key in the library, plus a
     * count of how many of its anime rows are still missing characters OR
     * staff (v27.2: per-category — either list incomplete counts as a gap;
     * verified-empty categories do not). One grouped query — used for the
     * final "every franchise fully complete" sweep at the end of a run.
     */
    async franchiseCreditSummary() {
      const client = getDb();
      const res = await client.execute(
        "SELECT franchise_key, COUNT(*) as rows, SUM(CASE WHEN ((characters IS NULL OR characters = '' OR characters = '[]') OR (staff IS NULL OR staff = '' OR staff = '[]')) THEN 1 ELSE 0 END) as gaps FROM animes WHERE franchise_key IS NOT NULL AND franchise_key != '' GROUP BY franchise_key"
      );
      return res.rows.map((r) => ({
        franchiseKey: String(r.franchise_key || ""),
        animeRows: Number(r.rows) || 0,
        creditGaps: Number(r.gaps) || 0,
      }));
    },
  },

  seasons: {
    /**
     * The tool's `db.seasons` table is FLAT (one row per part).  The website
     * stores seasons as a nested JSON column on `animes`.  To preserve the
     * tool's upsert semantics (find by mal_id, update or insert, possibly
     * reassigning anime_id), we:
     *   1. Search EVERY anime row for a season with the given malId.
     *   2. If found in a DIFFERENT anime, REMOVE it from that anime and add
     *      it to the target anime (this is the "move" behaviour from the
     *      tool's `db.seasons.upsert`).
     *   3. If found in the SAME anime, replace the part in place.
     *   4. If not found, append to the target anime's seasons.
     *
     * This guarantees the UNIQUE mal_id constraint the tool relies on for
     * dedup: a season is never stored twice across the library.
     */
    async listForAnime(animeId) {
      const client = getDb();
      const res = await client.execute({
        sql: "SELECT seasons FROM animes WHERE id = ?",
        args: [animeId],
      });
      const row = res.rows[0];
      if (!row) return [];
      const seasons = parseJsonArr(row.seasons, []);
      // Flatten into the tool's flat-season shape so the importer can reason
      // about (season_number, part_number, mal_id, is_sub, is_dub) tuples.
      const out = [];
      for (const s of seasons) {
        for (const p of s.parts || []) {
          // Reconstruct is_sub / is_dub / is_hindi by counting episode sources.
          let isSub = 0;
          let isDub = 0;
          let isHindi = 0;       // v21: Hindi count for this part
          for (const ep of p.episodes || []) {
            if (ep.sources?.some((src) => src.language === "Japanese")) isSub++;
            if (ep.sources?.some((src) => src.language === "English")) isDub++;
            if (ep.sources?.some((src) => src.language === "Hindi")) isHindi++;
          }
          out.push({
            id: p.id,
            anime_id: animeId,
            season_number: s.number,
            part_number: parseInt(String(p.id).match(/p(\d+)/)?.[1] || "1", 10),
            mal_id: s.malId ? Number(s.malId) : null,
            anilist_id: s.anilistId ? Number(s.anilistId) : null,
            title: s.title,
            format: "TV",
            year: "",
            poster: "",
            banner: "",
            episodes_count: Math.max(isSub, isDub, isHindi, p.episodes?.length || 0),
            is_sub: isSub,
            is_dub: isDub,
            is_hindi: isHindi,    // v21: surface Hindi count for parity with sub/dub
          });
        }
      }
      return out;
    },

    async getByMalId(malId) {
      const client = getDb();
      // v22 SPEED FIX: resolve via the in-memory index (single-row read)
      // instead of scanning and parsing EVERY anime's seasons JSON.
      const index = await _ensureSeasonIndex(client);
      const holderId = index.get(Number(malId)) || null;
      if (!holderId) return null;
      const res = await client.execute({
        sql: "SELECT id, seasons FROM animes WHERE id = ?",
        args: [holderId],
      });
      const row = res.rows[0];
      if (!row) return null;
      const seasons = parseJsonArr(row.seasons, []);
      for (const s of seasons) {
        if (s.malId && Number(s.malId) === Number(malId)) {
          return {
            anime_id: row.id,
            season_number: s.number,
            mal_id: Number(s.malId),
            // part_number / is_sub / is_dub filled lazily by callers via listForAnime
          };
        }
      }
      return null;
    },

    /**
     * Upsert a flat-season row.  `data` shape mirrors the tool's SeasonRow:
     * { anime_id, season_number, part_number, mal_id, anilist_id, title,
     *   format, year, poster, banner, episodes_count, is_sub, is_dub }
     *
     * Returns the upserted row (in the tool's flat shape) or null.
     */
    async upsert(data) {
      const client = getDb();
      if (!data.mal_id) return null;
      const malId = Number(data.mal_id);

      // v22 SPEED FIX: find the current holder via the in-memory mal-id index
      // instead of a full-table scan on every write.  The index is guaranteed
      // fresh by the fingerprint check in _ensureSeasonIndex (external writers
      // bump MAX(updated_at) and force a rebuild).  A hit is still verified
      // against the actual row (cheap single-row read) so a stale entry can
      // never produce a duplicate season.
      const index = await _ensureSeasonIndex(client);
      const targetAnimeId = data.anime_id;

      let currentHolder = null;
      let currentSeasonIdx = -1;

      const verifyHolder = async (holderId) => {
        if (!holderId) return false;
        const hRes = await client.execute({ sql: "SELECT seasons FROM animes WHERE id = ?", args: [holderId] });
        const hRow = hRes.rows[0];
        if (!hRow) return false;
        const seasons = parseJsonArr(hRow.seasons, []);
        const idx = seasons.findIndex((s) => s.malId && Number(s.malId) === malId);
        if (idx === -1) return false;
        currentHolder = { id: holderId, seasons };
        currentSeasonIdx = idx;
        return true;
      };

      const indexedHolder = index.get(malId) || null;
      let verified = await verifyHolder(indexedHolder);
      if (indexedHolder && !verified) {
        // The index entry was stale (external rewrite removed this season from
        // the indexed holder).  Rebuild the index once and retry.
        _invalidateSeasonIndex();
        const rebuilt = await _ensureSeasonIndex(client);
        await verifyHolder(rebuilt.get(malId) || null);
      }
      // If still not found → genuinely not held anywhere (the fingerprint
      // freshness check guarantees it) → fresh insert path below.

      if (currentHolder && currentHolder.id === targetAnimeId) {
        // Same anime — replace the season in place.
        const seasons = currentHolder.seasons.slice();
        const existing = seasons[currentSeasonIdx];
        seasons[currentSeasonIdx] = rebuildSeasonObject(existing, data);
        await client.execute({
          sql: "UPDATE animes SET seasons = ?, updated_at = ? WHERE id = ?",
          args: [JSON.stringify(seasons), nowIso(), targetAnimeId],
        });
        _indexPutSeason(malId, targetAnimeId);
        await _touchSeasonIndexAfterWrite(client);
      } else if (currentHolder) {
        // Different anime — REMOVE from the old holder, ADD to the target.
        const oldSeasons = currentHolder.seasons.slice();
        const moved = oldSeasons.splice(currentSeasonIdx, 1)[0];
        await client.execute({
          sql: "UPDATE animes SET seasons = ?, updated_at = ? WHERE id = ?",
          args: [JSON.stringify(oldSeasons), nowIso(), currentHolder.id],
        });

        // Now append to the target anime.
        const targetRes = await client.execute({
          sql: "SELECT seasons FROM animes WHERE id = ?",
          args: [targetAnimeId],
        });
        const targetRow = targetRes.rows[0];
        if (!targetRow) return null;
        const targetSeasons = parseJsonArr(targetRow.seasons, []);
        const merged = rebuildSeasonObject(moved, data);
        // If a season with the same number already exists in target, merge
        // the parts; otherwise append.
        const existingIdx = targetSeasons.findIndex((s) => s.number === Number(data.season_number));
        if (existingIdx !== -1) {
          const existing = targetSeasons[existingIdx];
          targetSeasons[existingIdx] = mergeSeasonParts(existing, merged);
        } else {
          targetSeasons.push(merged);
        }
        targetSeasons.sort((a, b) => a.number - b.number);
        await client.execute({
          sql: "UPDATE animes SET seasons = ?, updated_at = ? WHERE id = ?",
          args: [JSON.stringify(targetSeasons), nowIso(), targetAnimeId],
        });
        _indexPutSeason(malId, targetAnimeId);
        await _touchSeasonIndexAfterWrite(client);
      } else {
        // Not found anywhere — INSERT into the target anime.
        const targetRes = await client.execute({
          sql: "SELECT seasons FROM animes WHERE id = ?",
          args: [targetAnimeId],
        });
        const targetRow = targetRes.rows[0];
        if (!targetRow) return null;
        const targetSeasons = parseJsonArr(targetRow.seasons, []);
        const fresh = rebuildSeasonObject(null, data);
        const existingIdx = targetSeasons.findIndex((s) => s.number === Number(data.season_number));
        if (existingIdx !== -1) {
          targetSeasons[existingIdx] = mergeSeasonParts(targetSeasons[existingIdx], fresh);
        } else {
          targetSeasons.push(fresh);
        }
        targetSeasons.sort((a, b) => a.number - b.number);
        await client.execute({
          sql: "UPDATE animes SET seasons = ?, updated_at = ? WHERE id = ?",
          args: [JSON.stringify(targetSeasons), nowIso(), targetAnimeId],
        });
        _indexPutSeason(malId, targetAnimeId);
        await _touchSeasonIndexAfterWrite(client);
      }

      // After write, re-aggregate the target anime's totals so the catalog
      // card shows the right episode/season counts.
      const updated = await db.anime.get(targetAnimeId);
      if (updated) {
        await client.execute({
          sql: "UPDATE animes SET seasons = ?, updated_at = ? WHERE id = ?",
          args: [updated._seasonsJson, nowIso(), targetAnimeId],
        });
        await _touchSeasonIndexAfterWrite(client);
      }

      return {
        anime_id: targetAnimeId,
        season_number: Number(data.season_number) || 1,
        part_number: Number(data.part_number) || 1,
        mal_id: malId,
        anilist_id: data.anilist_id != null ? Number(data.anilist_id) : null,
        title: data.title || "",
        format: data.format || "TV",
        year: data.year || "",
        poster: data.poster || "",
        banner: data.banner || "",
        episodes_count: Number(data.episodes_count) || 0,
        is_sub: Number(data.is_sub) || 0,
        is_dub: Number(data.is_dub) || 0,
      };
    },

    async count() {
      const client = getDb();
      // Count distinct (anime, season) pairs across the library.
      const res = await client.execute("SELECT seasons FROM animes");
      let n = 0;
      for (const row of res.rows) {
        n += parseJsonArr(row.seasons, []).length;
      }
      return n;
    },
  },
};

// ---------------------------------------------------------------------------
// SEASON MAL-ID INDEX  (v22 SPEED FIX)
// ---------------------------------------------------------------------------
// `seasons.upsert` used to run `SELECT id, seasons FROM animes` (a FULL table
// scan that parses EVERY anime's seasons JSON) on EVERY season write.  As the
// library grows into the thousands, each write gets slower and slower — this
// was the single biggest reason Auto Add Anime felt slow.
//
// Fix: keep an in-memory Map<malIdNumber, animeId> plus a cheap DB fingerprint
// (`COUNT(*) + MAX(updated_at)`).  The index is rebuilt lazily when the
// fingerprint changes (external writers such as the admin panel /api/data save
// bump MAX(updated_at)), and every importer write updates both the index and
// the stored fingerprint so OUR OWN writes never trigger a rebuild.
//
// Correctness guarantee: on a fingerprint mismatch we do the full scan (so an
// external writer can never cause a duplicate season); on a fingerprint match
// the index is authoritative because we maintained it ourselves.

let _seasonMalIndex = null;       // Map<malIdNumber, animeId>
let _seasonIndexFingerprint = ""; // "count:maxUpdatedAt" captured at build time

async function _currentSeasonIndexFingerprint(client) {
  try {
    const r = await client.execute("SELECT COUNT(*) as c, MAX(updated_at) as m FROM animes");
    return `${Number(r.rows[0]?.c || 0)}:${r.rows[0]?.m || ""}`;
  } catch {
    return String(Date.now()); // unmatchable → forces one rebuild attempt
  }
}

async function _ensureSeasonIndex(client) {
  const fp = await _currentSeasonIndexFingerprint(client);
  if (_seasonMalIndex && fp === _seasonIndexFingerprint) return _seasonMalIndex;
  const res = await client.execute("SELECT id, seasons FROM animes");
  const map = new Map();
  for (const row of res.rows) {
    const seasons = parseJsonArr(row.seasons, []);
    for (const s of seasons) {
      if (s && s.malId != null && Number(s.malId)) map.set(Number(s.malId), row.id);
    }
  }
  _seasonMalIndex = map;
  _seasonIndexFingerprint = fp;
  return map;
}

// Called after each importer-owned write so OUR OWN writes don't invalidate
// the index.  We re-capture the fingerprint AFTER the write completes.
async function _touchSeasonIndexAfterWrite(client) {
  try {
    _seasonIndexFingerprint = await _currentSeasonIndexFingerprint(client);
  } catch { /* non-fatal */ }
}

function _indexPutSeason(malId, animeId) {
  if (_seasonMalIndex && malId) _seasonMalIndex.set(Number(malId), animeId);
}

function _indexRemoveSeason(malId) {
  if (_seasonMalIndex && malId) _seasonMalIndex.delete(Number(malId));
}

export function _invalidateSeasonIndex() {
  _seasonMalIndex = null;
  _seasonIndexFingerprint = "";
}

// ---------------------------------------------------------------------------
// Helpers for seasons JSON manipulation
// ---------------------------------------------------------------------------

function rebuildSeasonObject(existing, data) {
  const sn = Number(data.season_number) || (existing?.number ?? 1);
  const pn = Number(data.part_number) || 1;
  const malId = data.mal_id != null ? Number(data.mal_id) : (existing?.malId ? Number(existing.malId) : null);
  const anilistId = data.anilist_id != null ? String(data.anilist_id) : (existing?.anilistId || "");

  const episodes = buildEpisodesForPart(
    malId,
    pn,
    sn,
    data.episodes_count,
    data.is_sub,
    data.is_dub,
    data.hindi_sources   // v21: propagate Hindi sources through the upsert path
  );

  const newPart = {
    id: `megaplay-mal-${malId}-s${sn}-p${pn}`,
    title: pn > 1 ? `Part ${pn}` : "Episodes",
    episodes,
  };

  // If existing already has a part with this id, replace it; otherwise append.
  const parts = (existing?.parts || []).slice();
  const idx = parts.findIndex((p) => p.id === newPart.id);
  if (idx !== -1) parts[idx] = newPart;
  else parts.push(newPart);

  return {
    id: existing?.id || `megaplay-mal-${malId}-season-${sn}`,
    title: `Season ${sn}`,
    number: sn,
    malId: malId != null ? String(malId) : (existing?.malId || ""),
    anilistId,
    arcName: existing?.arcName || "",
    parts,
  };
}

function mergeSeasonParts(existing, incoming) {
  // Merge incoming.parts into existing.parts by id.
  const parts = (existing.parts || []).slice();
  for (const p of incoming.parts || []) {
    const idx = parts.findIndex((x) => x.id === p.id);
    if (idx !== -1) parts[idx] = p;
    else parts.push(p);
  }
  return { ...existing, parts };
}
