// =============================================================================
//  v272-franchise.test.mjs — full-franchise import regression suite
// -----------------------------------------------------------------------------
//  Hermetic (programmable AniList + Jikan + MegaPlay mocks — no live data).
//  A bare title ("Naruto") must discover and import the WHOLE franchise:
//    • the TV seasons of ONE grouped anime row: Naruto, Naruto Shippuden,
//      and the sequel Boruto as seasons 1-3;
//    • related movies AND OVAs/specials as standalone rows (v27.2: OVA and
//      SPECIAL formats used to be silently DROPPED from the franchise);
//    • episodes per season WITH sub/dub sources (no fabricated data);
//    • characters + staff enrichment (inline, Ani Ai path);
//    • NO unrelated titles (an unrelated show exists in the mock catalog but
//      is not relation-reachable — it must never be imported);
//    • NO duplicates on a second identical import (stable provider IDs);
//    • the job finishes and the engine goes idle by itself (auto-stop).
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

// ── The mock franchise graph ────────────────────────────────────────────────
// AniList ids are the stable provider IDs used for dedup.
const NODES = new Map(); // anilistId → node
function node(anilistId, malId, title, format, relations, extra = {}) {
  const n = {
    id: anilistId, idMal: malId, format,
    title: { romaji: title, english: title, native: `${title} JP` },
    coverImage: { extraLarge: `https://img.example/${anilistId}.jpg`, large: "", medium: "" },
    bannerImage: `https://img.example/${anilistId}-banner.jpg`,
    episodes: extra.episodes ?? 26, averageScore: 80, seasonYear: extra.year ?? 2002,
    startDate: { year: extra.year ?? 2002, month: 10, day: 5 }, status: "FINISHED",
    description: `${title} synopsis.`, genres: extra.genres ?? ["Action"],
    studios: { nodes: [{ name: extra.studio ?? "Pierrot" }] },
    relations: { edges: (relations ?? []).map(([relationType, id]) => ({
      relationType,
      node: { id, idMal: NODES.get(id)?.idMal ?? id, format: NODES.get(id)?.format ?? "TV" },
    })) },
    // Enrichment fields (used by the FULL Media query only).
    characters: { pageInfo: { hasNextPage: false, total: 2, currentPage: 1 }, edges: [
      { role: "MAIN", node: { id: anilistId * 10 + 1, name: { first: "Naruto", last: "Uzumaki", full: "Naruto Uzumaki" }, image: { large: "", medium: "" }, favourites: 500 }, voiceActors: [{ id: 1, name: { full: "Junko Takeuchi" }, language: "English" }] },
      { role: "MAIN", node: { id: anilistId * 10 + 2, name: { first: "Sasuke", last: "Uchiha", full: "Sasuke Uchiha" }, image: { large: "", medium: "" }, favourites: 400 }, voiceActors: [] },
    ] },
    staff: { pageInfo: { hasNextPage: false, total: 2, currentPage: 1 }, edges: [
      { role: "Director", node: { id: anilistId * 100 + 1, name: { first: "Hayato", last: "Date", full: "Hayato Date" }, image: { large: "", medium: "" }, favourites: 10 } },
      { role: "Original Story", node: { id: anilistId * 100 + 2, name: { first: "Masashi", last: "Kishimoto", full: "Masashi Kishimoto" }, image: { large: "", medium: "" }, favourites: 20 } },
    ] },
  };
  NODES.set(anilistId, n);
  return n;
}
// Build the graph: Naruto → Shippuden (SEQUEL) → Boruto (SEQUEL);
// movies/OVA/special hang off SIDE_STORY; One Piece is UNRELATED.
const narutoNode = node(20, 20, "Naruto", "TV", [
  ["SEQUEL", 1735],
  ["SIDE_STORY", 1001],
  ["SIDE_STORY", 2001],
  ["SIDE_STORY", 2002],
], { episodes: 220, year: 2002 });
node(1735, 1735, "Naruto: Shippuden", "TV", [
  ["PREQUEL", 20],
  ["SEQUEL", 30000],
  ["SIDE_STORY", 1002],
], { episodes: 500, year: 2007 });
node(30000, 34566, "Boruto: Naruto Next Generations", "TV", [["PREQUEL", 1735]], { episodes: 293, year: 2017 });
node(1001, 1001, "Naruto the Movie: Ninja Clash in the Land of Snow", "MOVIE", [], { episodes: 1, year: 2004 });
node(1002, 1002, "Naruto Shippuden the Movie", "MOVIE", [], { episodes: 1, year: 2007 });
node(2001, 2001, "Naruto: Akupa Adventure no Kiseki", "OVA", [], { episodes: 1, year: 2003 });
node(2002, 2002, "Naruto: Haru no Chocobakudan Kassei", "SPECIAL", [], { episodes: 1, year: 2003 });
node(21, 21, "One Piece", "TV", [], { episodes: 1000, year: 1999 }); // UNRELATED decoy

const BY_MAL = new Map([...NODES.values()].map((n) => [n.idMal, n]));

// Episodes available on the (mocked) streaming source, per MAL id:
//   sub/dub counts per season + 1 episode for each movie/OVA/special.
const STREAMS = new Map([
  [20, { sub: 220, dub: 220 }],
  [1735, { sub: 500, dub: 500 }],
  [34566, { sub: 293, dub: 0 }],
  [1001, { sub: 1, dub: 1 }],
  [1002, { sub: 1, dub: 1 }],
  [2001, { sub: 1, dub: 0 }],
  [2002, { sub: 1, dub: 0 }],
]);

// ── The mock router ─────────────────────────────────────────────────────────
const realFetch = globalThis.fetch;
let upstreamCalls = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url || "");
  upstreamCalls++;

  // ── MegaPlay: valid player pages for existing episodes only ──
  if (url.includes("megaplay.buzz")) {
    const m = /\/stream\/mal\/(\d+)\/(\d+)\/(\w+)/.exec(url);
    if (m) {
      const [, malIdStr, epStr, lang] = m;
      const stream = STREAMS.get(Number(malIdStr));
      const count = stream ? (lang === "dub" ? stream.dub : stream.sub) : 0;
      if (Number(epStr) >= 1 && Number(epStr) <= count) {
        return htmlResponse(`<!doctype html><html><head><title>File ${epStr} - MegaPlay</title></head><body><div data-id="${malIdStr}" class="player">episode ${epStr}</div></body></html>`);
      }
    }
    return htmlResponse(`<!doctype html><html><head><title>Error</title></head><body>Error Code: 410</body></html>`);
  }

  // ── Jikan: title search (the importer's first resolution step) ──
  if (url.includes("api.jikan.moe")) {
    const q = new URL(url).searchParams.get("q") || "";
    if (q.toLowerCase().includes("naruto")) {
      return jsonResponse({ data: [{ mal_id: 20, title: "Naruto", title_english: "Naruto", images: { jpg: { large_image_url: "" } }, episodes: 220, score: 8, year: 2002, status: "Finished Airing", genres: [{ name: "Action" }], studios: [{ name: "Pierrot" }] }] });
    }
    return jsonResponse({ data: [] });
  }

  // ── AniList GraphQL ──
  if (url.includes("graphql.anilist.co")) {
    let body = {};
    try { body = JSON.parse(init?.body || "{}"); } catch { /* ignore */ }
    const query = String(body?.query || "");
    const vars = body?.variables || {};

    // Title search (Page { media(search: …) }).
    if (/Page\s*\(/.test(query) && vars.search != null) {
      const key = String(vars.search).toLowerCase();
      const hits = [...NODES.values()].filter((n) => (n.title.english || "").toLowerCase().includes(key)).slice(0, 10);
      return jsonResponse({ data: { Page: { pageInfo: { total: hits.length, currentPage: 1, lastPage: 1, hasNextPage: false }, media: hits } } });
    }

    // Aliased batch: query { m0: Media(id: N …) {…} m1: … }
    const aliasBatch = /query \{\s*(m\d+): Media\(/.test(query);
    if (aliasBatch) {
      const data = {};
      const re = /m(\d+): Media\(id: (\d+), type: ANIME\)/g;
      let match;
      while ((match = re.exec(query)) !== null) {
        const alias = `m${match[1]}`;
        const n = NODES.get(Number(match[2]));
        if (n) data[alias] = n;
      }
      return jsonResponse({ data });
    }

    // Single Media node — full (with characters/staff) or graph (relations only).
    const fullQuery = query.includes("characters(page:");
    const byMal = /Media\(idMal:/.test(query);
    const n = byMal ? BY_MAL.get(Number(vars.idMal)) : NODES.get(Number(vars.id));
    if (!n) return jsonResponse({ data: { Media: null } });
    if (fullQuery) return jsonResponse({ data: { Media: n } });
    // Graph node: strip the heavy fields the graph query never selects (harmless
    // either way, but mirrors the real response shape).
    const { characters, staff, ...graphNode } = n;
    return jsonResponse({ data: { Media: graphNode } });
  }

  // Everything else (animesalt Hindi probes etc.) → unavailable.
  return { ok: false, status: 204, headers: new Map(), json: async () => ({}), text: async () => "" };
};

function jsonResponse(bodyObj, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Map([["content-type", "application/json"]]), json: async () => bodyObj, text: async () => JSON.stringify(bodyObj) };
}
function htmlResponse(html, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Map([["content-type", "text/html"]]), json: async () => ({}), text: async () => html };
}

// ── Module under test + temp DB ─────────────────────────────────────────────
const autoAdd = await import("../server/lib/auto-add.js");
const { setDbClient } = await import("../server/lib/auto-add-db.js");

test("Naruto: one bare-title command imports the full franchise once — seasons, movies, OVAs, specials, episodes, no dupes, no unrelated titles", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-franchise-"));
  const dbFile = path.join(dir, "data.db");
  const client = createClient({ url: `file:${dbFile}` });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  const { initSchema } = await import("../server/lib/schema.js");
  await initSchema(client);
  setDbClient(client);
  autoAdd.setAppmetaClient(client);
  autoAdd.clearLogs("aniai");

  // A bare title works as an import command (the parser routes it as a title).
  const parsed = autoAdd.parseAniAiCommand("Naruto");
  assert.equal(parsed.kind, "title");
  assert.equal(parsed.title, "Naruto");
  const parsedAdd = autoAdd.parseAniAiCommand("add Naruto");
  assert.equal(parsedAdd.kind, "title", '"add Naruto" is also a title import');

  // Queue the import — the HTTP layer would answer instantly; here we drive
  // the engine directly and wait for it to finish on its own.
  const queued = autoAdd.addAnimeBackground("Naruto");
  assert.equal(queued.ok, true, "the import is queued (instant ack)");

  // The engine finishes by itself — poll with a generous ceiling.
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const state = autoAdd.getAniAiState();
    if (!state.running && state.active === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  const finalState = autoAdd.getAniAiState();
  assert.equal(finalState.running, false, "the Ani Ai engine is idle again (job done, auto-stop)");
  // Drain any background enrichment the completeness verifier triggered.
  await autoAdd.waitForEnrichment(60_000);

  // ── What landed in the database ────────────────────────────────────────────
  const rows = (await client.execute("SELECT id, mal_id, anilist_id, title, format, franchise_key, seasons, characters, staff, credits_state FROM animes")).rows.map((r) => ({
    id: String(r.id), malId: String(r.mal_id ?? ""), anilistId: String(r.anilist_id ?? ""),
    title: String(r.title), format: String(r.format), franchiseKey: String(r.franchise_key ?? ""),
    seasons: JSON.parse(r.seasons || "[]"),
    characters: JSON.parse(r.characters || "[]"),
    staff: JSON.parse(r.staff || "[]"),
    creditsState: r.credits_state ? JSON.parse(r.credits_state) : null,
  }));

  // ONE grouped TV row for the whole franchise…
  const tvRows = rows.filter((r) => r.format === "TV");
  assert.equal(tvRows.length, 1, "the franchise's TV entries form ONE grouped anime row");
  const tv = tvRows[0];
  assert.equal(tv.title, "Naruto", "the grouped row is named after the root franchise");

  // …with Naruto, Shippuden AND Boruto as seasons 1-3 — verified through
  // their STABLE provider (MAL) ids, which is also what dedup relies on.
  const seasonTitles = tv.seasons.map((s) => s.title);
  assert.equal(tv.seasons.length, 3, "Naruto + Shippuden + Boruto are the three seasons");
  const seasonMalIds = new Set(tv.seasons.map((s) => Number(s.malId)));
  assert.ok(seasonMalIds.has(20), "the root season (Naruto, mal 20) is present");
  assert.ok(seasonMalIds.has(1735), "Naruto: Shippuden (mal 1735) imported as a season");
  assert.ok(seasonMalIds.has(34566), "Boruto (mal 34566, the sequel) imported as a season");

  // …with REAL episode data and preserved sub/dub (never fabricated):
  const s1 = tv.seasons.find((s) => Number(s.malId) === 20);
  const s1Episodes = (s1.parts || []).flatMap((p) => p.episodes || []);
  assert.equal(s1Episodes.length, 220, "Naruto season 1 has its 220 episodes");
  const e1Sources = s1Episodes[0].sources || [];
  assert.ok(e1Sources.some((src) => src.language === "Japanese"), "the sub (Japanese) source is preserved");
  assert.ok(e1Sources.some((src) => src.language === "English"), "the dub (English) source is preserved");
  assert.ok(e1Sources.every((src) => typeof src.url === "string" && src.url.length > 0), "every source URL is a real (provider-built) URL — nothing fabricated");

  // Movies + OVA + SPECIAL are standalone rows — the OVA/SPECIAL formats
  // used to be silently dropped by the franchise organizer.
  const movieRows = rows.filter((r) => r.format === "MOVIE");
  assert.equal(movieRows.length, 2, "both franchise movies imported as standalone rows");
  const ovaRow = rows.find((r) => r.format === "OVA");
  assert.ok(ovaRow, "the franchise OVA is imported (format preserved — used to be dropped)");
  const specialRow = rows.find((r) => r.format === "SPECIAL");
  assert.ok(specialRow, "the franchise SPECIAL is imported (format preserved — used to be dropped)");

  // NO unrelated titles: One Piece exists in the mocked catalog but is not
  // relation-reachable from Naruto.
  assert.ok(!rows.some((r) => /one piece/i.test(r.title)), "no unrelated title was imported");

  // Characters + staff enrichment completed on the TV row (inline Ani Ai path).
  assert.ok(tv.characters.length >= 2, `characters enriched (${tv.characters.length})`);
  assert.ok(tv.staff.length >= 2, `staff enriched (${tv.staff.length})`);
  assert.equal(tv.creditsState?.chars, "complete", "characters state is complete");
  assert.equal(tv.creditsState?.staff, "complete", "staff state is complete");

  // ── The SECOND identical import must not duplicate anything ───────────────
  const countsBefore = rows.length;
  const seasonCountBefore = tv.seasons.length;
  autoAdd.addAnimeBackground("Naruto");
  const deadline2 = Date.now() + 90_000;
  while (Date.now() < deadline2) {
    const state = autoAdd.getAniAiState();
    if (!state.running && state.active === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await autoAdd.waitForEnrichment(30_000);

  const rows2 = (await client.execute("SELECT id, title, format, seasons FROM animes")).rows.map((r) => ({
    title: String(r.title), format: String(r.format), seasons: JSON.parse(r.seasons || "[]"),
  }));
  assert.equal(rows2.length, countsBefore, "the second import added ZERO new rows (stable provider ids dedup)");
  const tv2 = rows2.find((r) => r.format === "TV");
  assert.equal(tv2.seasons.length, seasonCountBefore, "no duplicate seasons either");
});

// NOTE: node --test runs each test FILE in its own child process — the mock
// router above lives and dies with this suite's process.
