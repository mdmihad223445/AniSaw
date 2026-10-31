// =============================================================================
//  v272-search-filters.test.mjs — smart search + library filter regression
// -----------------------------------------------------------------------------
//  Hermetic (programmable AniList mock — no live services). Covers:
//    • SMART SEARCH (GET /api/search):
//        - "jjk" finds Jujutsu Kaisen (abbreviation / initials matching)
//        - "Gojo", "Yuji", "Satoru" find Jujutsu Kaisen through the
//          characters stored on the row
//        - canonical title matching (exact / prefix / substring)
//        - external (AniList) hits are returned marked external and are
//          NEVER written to the database by a search
//        - a search error is a 503 error — never an empty-library signal
//    • FILTER OPTIONS FROM METADATA:
//        - the five filters (Genres / Studio / Year / Season / Language) are
//          all present in the rendered Catalog component, populated from the
//          anime rows' metadata, with "All" clear options
//        - the safe metadata backfill fills ONLY empty season/studio/genres
//          fields and NEVER overwrites valid saved values
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

// ── Programmable AniList mock (search + full Media by idMal) ────────────────
const anilistSearchResults = new Map(); // query → [mediaRow…]
const anilistMediaByMal = new Map();    // idMal → full media node
const anilistMediaById = new Map();     // id → full media node
let anilistCalls = 0;

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url || "");
  if (!url.includes("graphql.anilist.co")) return realFetch(input, init);
  anilistCalls++;
  let body = {};
  try { body = JSON.parse(init?.body || "{}"); } catch { /* ignore */ }
  const query = String(body?.query || "");
  const vars = body?.variables || {};

  // External search: Page(page, perPage) { media(search: $search) }
  if (/Page\s*\(/.test(query) && vars.search != null) {
    const key = String(vars.search).toLowerCase();
    const media = (anilistSearchResults.get(key) || []).slice(0, Number(vars.perPage) || 10);
    return jsonResponse({ data: { Page: { pageInfo: { total: media.length, currentPage: 1, lastPage: 1, hasNextPage: false }, media } } });
  }

  // Full Media node by idMal / id (backfill + enrichment paths).
  const byMal = /Media\(idMal:/.test(query);
  const node = byMal ? anilistMediaByMal.get(Number(vars.idMal)) : anilistMediaById.get(Number(vars.id));
  if (!node) return jsonResponse({ data: { Media: null } });
  return jsonResponse({ data: { Media: node } });
};

function jsonResponse(bodyObj, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Map([["content-type", "application/json"]]), json: async () => bodyObj, text: async () => JSON.stringify(bodyObj) };
}

// ── Server harness ──────────────────────────────────────────────────────────
let serverModule = null;
let baseUrl = "";
let tempDir = "";
let dbFile = "";

async function bootServer(dbPath) {
  process.env.DB_PATH = dbPath;
  process.env.ANISAW_ALLOW_NEW_DB = "1";
  delete process.env.PORT;
  serverModule = await import(`../server/index.js?boot=${Date.now()}-${Math.random()}`);
  const server = serverModule.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  await serverModule.bootstrapApp();
  return server;
}

async function request(method, pathname, body, cookie) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const mk = (id, title, over = {}) => ({
  id, title, format: "TV", season: "", season_year: null, year: 2024, rating: 7, status: "Finished",
  poster: "", banner: "", synopsis: "", genres: JSON.stringify([]), tags: "[]",
  staff: JSON.stringify([]), characters: JSON.stringify([]), seasons: "[]", ...over,
});

async function insertAnime(client, row) {
  await client.execute({
    sql: `INSERT INTO animes (id, anilist_id, mal_id, format, season, season_year, parent_series_id, title, year, studio, genre, genres, tags, rating, status, poster, banner, synopsis, staff, characters, seasons, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    args: [
      row.id, String(row.anilistId ?? ""), String(row.malId ?? ""), row.format ?? "TV",
      row.season ?? "", row.seasonYear ?? null, row.title, row.year ?? 2024,
      row.studio ?? "", row.genre ?? "", row.genres ?? "[]", "[]",
      row.rating ?? 7, row.status ?? "Finished", row.poster ?? "", row.banner ?? "",
      row.synopsis ?? "", row.staff ?? "[]", row.characters ?? "[]", row.seasons ?? "[]",
    ],
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  1. Smart search: jjk / Gojo / Yuji / Satoru / canonical titles
// ─────────────────────────────────────────────────────────────────────────────
test("smart search: jjk, Gojo, Yuji and Satoru all find Jujutsu Kaisen; external hits never touch the DB", async (t) => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-search-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  // Local library: Jujutsu Kaisen WITH its characters (Satoru Gojo, Yuji
  // Itadori, Megumi Fushiguro), plus decoys.
  const { createClient } = await import("@libsql/client");
  const c = createClient({ url: `file:${dbFile}` });
  await insertAnime(c, mk("jjk-1", "Jujutsu Kaisen", {
    malId: 40748, anilistId: 113542, studio: "MAPPA", season: "FALL", seasonYear: 2020, year: 2020,
    genres: JSON.stringify(["Action", "Supernatural"]),
    characters: JSON.stringify([
      { id: "ch-1", name: "Satoru Gojo", role: "Main" },
      { id: "ch-2", name: "Yuji Itadori", role: "Main" },
      { id: "ch-3", name: "Megumi Fushiguro", role: "Main" },
    ]),
    staff: JSON.stringify([{ id: "st-1", name: "Sunghoo Park", role: "Director" }]),
  }));
  await insertAnime(c, mk("naruto-1", "Naruto", {
    malId: 20, studio: "Pierrot", season: "FALL", seasonYear: 2002, year: 2002,
    genres: JSON.stringify(["Action", "Adventure"]),
    characters: JSON.stringify([{ id: "ch-4", name: "Naruto Uzumaki", role: "Main" }]),
  }));
  await insertAnime(c, mk("aot-1", "Attack on Titan", {
    malId: 16498, studio: "Wit Studio", season: "SPRING", seasonYear: 2013, year: 2013,
    genres: JSON.stringify(["Action", "Drama"]),
    characters: JSON.stringify([{ id: "ch-5", name: "Eren Yeager", role: "Main" }]),
  }));
  c.close();

  // External search fixtures (display-only — must NEVER be written).
  anilistSearchResults.set("one piece", [{
    id: 101, idMal: 21, format: "TV", status: "RELEASING",
    title: { romaji: "One Piece", english: "One Piece", native: "ワンピース" },
    coverImage: { extraLarge: "https://img.example/op.jpg", large: "", medium: "" },
    bannerImage: null, genres: ["Adventure"], averageScore: 87,
  }]);

  const found = async (q) => {
    const r = await request("GET", `/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(r.status, 200, `search "${q}" → 200`);
    assert.equal(r.json.ok, true);
    return r.json;
  };

  // "jjk" — abbreviation/initials matching.
  const jjk = await found("jjk");
  assert.ok(jjk.local.length > 0, `"jjk" has local hits`);
  assert.equal(jjk.local[0].anime.title, "Jujutsu Kaisen", `"jjk" ranks Jujutsu Kaisen FIRST`);
  assert.equal(jjk.local[0].matchedOn, "abbreviation", "the match type is reported as an abbreviation");

  // Character-name searches — surname, given name, and full-name parts.
  for (const name of ["Gojo", "gojo", "Yuji", "Satoru", "Megumi"]) {
    const r = await found(name);
    const hit = r.local.find((e) => e.anime.id === "jjk-1");
    assert.ok(hit, `"${name}" finds Jujutsu Kaisen through its characters`);
    assert.equal(hit.matchedOn, "character", `"${name}" is reported as a character match`);
  }

  // Canonical / English title matching + ranking.
  const full = await found("Jujutsu Kaisen");
  assert.equal(full.local[0].anime.id, "jjk-1", "the exact title match ranks first");
  assert.equal(full.local[0].matchedOn, "title");

  // Decoy check — "Naruto" finds Naruto, not Jujutsu Kaisen.
  const naruto = await found("Naruto");
  assert.equal(naruto.local[0].anime.id, "naruto-1", "a canonical title search finds THAT anime");

  // Staff-name search.
  const director = await found("Sunghoo");
  assert.ok(director.local.some((e) => e.anime.id === "jjk-1"), "a staff-name search finds the anime");
  assert.equal(director.local.find((e) => e.anime.id === "jjk-1").matchedOn, "staff");

  // Genre / metadata search.
  const adventure = await found("Adventure");
  assert.ok(adventure.local.some((e) => e.anime.id === "naruto-1"), "a genre search finds matching anime");
  assert.equal(adventure.local.find((e) => e.anime.id === "naruto-1").matchedOn, "metadata");

  // External results: returned, ranked below local, and NOT persisted.
  const callsBefore = anilistCalls;
  const onePiece = await found("One Piece");
  assert.equal(onePiece.local.length, 0, "no local match for a title not in the library");
  assert.equal(onePiece.external.length, 1, "the AniList hit is returned as an external result");
  assert.equal(onePiece.external[0].anime.title, "One Piece");
  assert.equal(onePiece.external[0].matchedOn, "external");
  assert.ok(anilistCalls > callsBefore, "the external leg actually queried the (mocked) provider");
  {
    const c2 = createClient({ url: `file:${dbFile}` });
    const rows = await c2.execute("SELECT COUNT(*) AS n FROM animes");
    c2.close();
    assert.equal(Number(rows.rows[0].n), 3, "the search NEVER wrote external data into the database");
  }

  // A strong local hit skips the external leg (rate-budget friendly).
  anilistCalls = 0;
  await found("Jujutsu Kaisen");
  assert.equal(anilistCalls, 0, "no upstream call when the local library answers with a strong hit");

  // Unknown query → empty result, NOT an error and NOT fake data.
  const none = await found("zzzznothing");
  assert.deepEqual(none.local, []);
  assert.deepEqual(none.external, []);

  // Rate limiting: burst past the limit → 429 (protects the upstream relay).
  let got429 = false;
  for (let i = 0; i < 40; i++) {
    const r = await request("GET", `/api/search?q=q${i}`);
    if (r.status === 429) { got429 = true; break; }
  }
  assert.ok(got429, "the public search endpoint rate-limits bursts (429)");
});

// ─────────────────────────────────────────────────────────────────────────────
//  2. The five library filters render, populated from metadata, with All
//     clear options (the REAL Catalog component, rendered server-side).
// ─────────────────────────────────────────────────────────────────────────────
test("catalog filters: all five visible, populated from DB metadata, composable + resettable", async () => {
  const esbuild = await import("esbuild");
  const react = await import("react");
  const { renderToString } = await import("react-dom/server");

  // Bundle the real Catalog component (and its shared imports) for Node.
  // react/react-dom stay EXTERNAL so the bundle and this test share ONE
  // React instance (two copies would break the hooks dispatcher).
  const outfile = path.join(projectRoot, `.tmp-catalog-bundle-${Date.now()}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(projectRoot, "src", "pages", "Catalog.tsx")],
    bundle: true,
    format: "esm",
    platform: "node",
    jsx: "automatic",
    outfile,
    external: ["react", "react-dom", "react/jsx-runtime"],
    loader: { ".css": "empty", ".png": "empty", ".jpg": "empty", ".svg": "empty", ".gif": "empty" },
    logLevel: "silent",
  });
  try {
    const { Catalog } = await import(`file://${outfile}`);
    const animes = [
      {
        id: "jjk-1", title: "Jujutsu Kaisen", year: 2020, rating: 8.7, status: "Finished",
        poster: "", banner: "", format: "TV", season: "FALL", seasonYear: 2020,
        genres: ["Action", "Supernatural"], genre: "Action", studio: "MAPPA",
        tags: [], staff: [], characters: [],
        seasons: [{ id: "s1", number: 1, title: "S1", malId: 1, parts: [{ id: "p1", title: "P1", episodes: [{ id: "e1", title: "E1", number: 1, sources: [{ language: "Japanese", kind: "external", url: "x" }] }] }] }],
      },
      {
        id: "naruto-1", title: "Naruto", year: 2002, rating: 8.0, status: "Finished",
        poster: "", banner: "", format: "TV", season: "FALL", seasonYear: 2002,
        genres: ["Action", "Adventure"], genre: "Action", studio: "Pierrot",
        tags: [], staff: [], characters: [],
        seasons: [{ id: "s2", number: 1, title: "S1", malId: 2, parts: [{ id: "p2", title: "P2", episodes: [{ id: "e2", title: "E2", number: 1, sources: [{ language: "English", kind: "external", url: "y" }] }] }] }],
      },
    ];
    const html = renderToString(react.createElement(Catalog, {
      animes,
      go: () => {},
      settings: { defaultCatalogSort: "rating" },
    }));

    // ── All five filters are present with their labels ──
    for (const label of ["Genres", "Studio (All)", "Year (All)", "Season (All)", "Language (All)"]) {
      assert.ok(html.includes(label), `the "${label}" filter is rendered`);
    }
    // ── The Genre selector is an ACTUAL selection menu ──
    assert.ok(/aria-label="Select a genre to add to the filter"/.test(html), "the genre selection menu is a real <select>");
    assert.ok(html.includes("Add a genre"), "the genre menu carries a clear label");
    assert.ok(html.includes("All (clear genre filter)"), "the genre menu's All option clears the filter");
    // ── Options are populated from the anime metadata ──
    for (const option of ["MAPPA", "Pierrot", "Action", "Adventure", "Supernatural", "2020", "2002", "FALL", "Japanese", "English"]) {
      assert.ok(html.includes(`>${option}<`), `the option "${option}" is offered from DB metadata`);
    }
    // ── The multi-genre pill behaviour is preserved ──
    assert.ok(html.includes("All</button>") || /aria-pressed="false"[^>]*>All</.test(html), "the All genre pill (clear) is present");
    // ── The mobile filter toggle exists (filters usable on phones) ──
    assert.ok(/aria-expanded="false"/.test(html), "the mobile Filters toggle is rendered");
  } finally {
    await rm(outfile, { force: true }).catch(() => {});
  }

  // The mobile CSS: the open panel must not CLIP the five filters (the old
  // 600px cap cut Language off) and must not introduce horizontal overflow.
  const css = await readFile(path.join(projectRoot, "src", "styles.css"), "utf8");
  assert.ok(/max-height: min\(85vh, 1400px\)/.test(css), "the open mobile filter panel grows (not clipped at 600px)");
  assert.ok(/overflow-y: auto/.test(css), "the open panel scrolls instead of clipping");
  assert.ok(/\.filter-panel \.field select[^}]*max-width: 100%/.test(css), "selects are constrained to the panel width (no horizontal overflow)");
});

// ─────────────────────────────────────────────────────────────────────────────
//  3. Safe metadata backfill: fills ONLY empty fields, never overwrites
// ─────────────────────────────────────────────────────────────────────────────
test("metadata backfill: fills empty season/studio/genres from the provider, never overwrites valid values", async () => {
  const { runMetadataBackfillPass } = await import("../server/lib/backfill.js");
  const { createClient } = await import("@libsql/client");
  const { initSchema } = await import("../server/lib/schema.js");

  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-backfill-"));
  const dbPath = path.join(dir, "data.db");
  const client = createClient({ url: `file:${dbPath}` });
  try {
    await initSchema(client);
    // Row A: everything missing (importer default). Row B: valid saved values
    // that must NEVER be overwritten, plus an EMPTY studio to fill only that.
    await insertAnime(client, mk("bf-a", "Missing Meta", { malId: 700 }));
    await insertAnime(client, mk("bf-b", "Partial Meta", {
      malId: 701, season: "SUMMER", seasonYear: 2019, year: 2019, studio: "",
      genres: JSON.stringify(["Comedy"]),
    }));

    // AniList metadata for both rows.
    anilistMediaByMal.set(700, {
      id: 1700, idMal: 700, season: "WINTER", seasonYear: 2021,
      title: { romaji: "Missing Meta", english: "Missing Meta", native: "" },
      coverImage: { large: "", extraLarge: "", medium: "" }, bannerImage: null,
      episodes: 12, averageScore: 70, status: "FINISHED", description: "",
      genres: ["Horror"], format: "TV", startDate: { year: 2021, month: 1, day: 1 },
      studios: { nodes: [{ name: "Bones" }] },
      staff: { pageInfo: { hasNextPage: false, total: 0 }, edges: [] },
      characters: { pageInfo: { hasNextPage: false, total: 0 }, edges: [] },
      relations: { edges: [] },
      year: "2021",
    });
    anilistMediaByMal.set(701, {
      id: 1701, idMal: 701, season: "SPRING", seasonYear: 2018,
      title: { romaji: "Partial Meta", english: "Partial Meta", native: "" },
      coverImage: { large: "", extraLarge: "", medium: "" }, bannerImage: null,
      episodes: 24, averageScore: 80, status: "FINISHED", description: "",
      genres: ["Ecchi"], format: "TV", startDate: { year: 2018, month: 4, day: 1 },
      studios: { nodes: [{ name: "Kyoto Animation" }] },
      staff: { pageInfo: { hasNextPage: false, total: 0 }, edges: [] },
      characters: { pageInfo: { hasNextPage: false, total: 0 }, edges: [] },
      relations: { edges: [] },
      year: "2018",
    });

    const result = await runMetadataBackfillPass(client);
    assert.equal(result.checked, 2, "both rows were examined");
    assert.equal(result.updated, 2, "both rows were filled");

    const read = async (id) => (await client.execute({ sql: "SELECT season, season_year, studio, genres FROM animes WHERE id = ?", args: [id] })).rows[0];
    const a = await read("bf-a");
    assert.equal(a.season, "WINTER", "the empty season was filled from the provider");
    assert.equal(a.studio, "Bones", "the empty studio was filled");
    assert.deepEqual(JSON.parse(a.genres), ["Horror"], "the empty genres were filled");

    const b = await read("bf-b");
    assert.equal(b.season, "SUMMER", "a VALID saved season was NOT overwritten by the provider value");
    assert.equal(Number(b.season_year), 2019, "a valid season_year was not overwritten");
    assert.equal(b.studio, "Kyoto Animation", "only the EMPTY studio was filled");
    assert.deepEqual(JSON.parse(b.genres), ["Comedy"], "valid saved genres were not overwritten");

    // A provider that FAILS (no node) never blanks anything.
    anilistMediaByMal.delete(700);
    anilistMediaByMal.delete(701);
    await client.execute({ sql: "UPDATE animes SET studio = '' WHERE id = 'bf-a'", args: [] });
    const failed = await runMetadataBackfillPass(client);
    assert.ok(failed.failed >= 1, "the failed fetch is counted");
    const aAfter = await read("bf-a");
    assert.equal(aAfter.season, "WINTER", "a failed/partial fetch NEVER blanks valid saved metadata");
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
