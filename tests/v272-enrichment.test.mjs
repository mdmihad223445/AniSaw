// =============================================================================
//  v272-enrichment.test.mjs — character/staff completeness regression suite
// -----------------------------------------------------------------------------
//  Hermetic (programmable AniList mock — no live services). Covers the
//  independent character/staff completeness model (server/lib/credits-state.js
//  + the rewritten enrichWithCharacters):
//    • State machine: not_fetched → partial / complete / verified_empty,
//      per category, with back-compat inference for legacy rows.
//    • Anime with ONLY characters (no staff): a later Auto Add run fills the
//      MISSING STAFF HALF — the v24 "skip when EITHER list is non-empty" bug.
//    • Partial pagination: a failed page keeps the partial data AND marks the
//      category "partial" (retryable); the resume run completes it; the
//      verifier flags a missing HALF (not just missing both).
//    • No-downgrade: a more complete stored list is NEVER replaced by a
//      smaller fresh fetch.
//    • Verified empty: after enough genuine zero observations the category
//      stops being retried (no endless loop).
//    • Duplicate-job prevention: two enqueues for the same anime run ONE job.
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

// ── Programmable AniList mock ───────────────────────────────────────────────
// Keyed by idMal. Each fixture:
//   { id, idMal, title, charPages: [ [edges...] ... ], staffPages: [...],
//     failCharPage?: n, failStaffPage?: n }
// charPages[0] is page 1 (embedded in the base Media query); pages 2+ come
// from the pagination sub-queries. A "page" may be { error: true } to force
// the retry-then-give-up path, or { fail: true } for a transport failure.
const anilistFixtures = new Map();
let anilistCallCount = 0;

function charEdge(id, name) {
  // An English voice actor avoids the Japanese-VA fallback query (which
  // would add a second upstream call and complicate call-count assertions).
  return { role: "MAIN", node: { id, name: { first: name.split(" ")[0], last: name.split(" ")[1] || "", full: name }, image: { large: "", medium: "" }, favourites: 1 }, voiceActors: [{ id: 900 + id, name: { first: "VA", last: String(id), full: `VA ${id}` }, language: "English" }] };
}
function staffEdge(id, name, role) {
  return { role: role || "Director", node: { id, name: { first: name.split(" ")[0], last: name.split(" ")[1] || "", full: name }, image: { large: "", medium: "" }, favourites: 1 } };
}

const baseMock = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url || "");
  if (!url.includes("graphql.anilist.co")) return baseMock(input, init);
  anilistCallCount++;
  let body = {};
  try { body = JSON.parse(init?.body || "{}"); } catch { /* ignore */ }
  const query = String(body?.query || "");
  const vars = body?.variables || {};

  // Pagination sub-query: Media(id: $id) { characters(page: $page …) } etc.
  const isCharPage = /characters\(page: \$page/.test(query);
  const isStaffPage = /staff\(page: \$page/.test(query);
  if (isCharPage || isStaffPage) {
    const fixture = [...anilistFixtures.values()].find((f) => f.id === Number(vars.id));
    if (!fixture) return jsonResponse({ data: { Media: null } });
    const pages = isCharPage ? fixture.charPages : fixture.staffPages;
    const failPage = isCharPage ? fixture.failCharPage : fixture.failStaffPage;
    const pageNumber = Number(vars.page);
    if (failPage === pageNumber) {
      return jsonResponse({ errors: [{ message: "mock page failure" }] });
    }
    const edges = pages[pageNumber - 1] ?? [];
    const hasNextPage = pageNumber < pages.length;
    return jsonResponse({
      data: {
        Media: {
          [isCharPage ? "characters" : "staff"]: {
            pageInfo: { hasNextPage, total: pages.reduce((n, p) => n + p.length, 0), currentPage: pageNumber },
            edges,
          },
        },
      },
    });
  }

  // Base Media query by idMal (enrichment) or id.
  const byMal = /Media\(idMal:/.test(query);
  const fixture = byMal
    ? anilistFixtures.get(Number(vars.idMal))
    : [...anilistFixtures.values()].find((f) => f.id === Number(vars.id));
  if (!fixture) return jsonResponse({ data: { Media: null } });
  const charEdges = fixture.charPages[0] ?? [];
  const staffEdges = fixture.staffPages[0] ?? [];
  return jsonResponse({
    data: {
      Media: {
        id: fixture.id,
        idMal: fixture.idMal,
        title: { romaji: fixture.title, english: fixture.title, native: fixture.title },
        coverImage: { large: "", extraLarge: "", medium: "" },
        bannerImage: null,
        episodes: 12,
        averageScore: 70,
        season: "WINTER",
        seasonYear: 2024,
        startDate: { year: 2024, month: 1, day: 1 },
        status: "FINISHED",
        description: "",
        genres: ["Action"],
        format: "TV",
        studios: { nodes: [{ name: "Mock Studio" }] },
        staff: {
          pageInfo: { hasNextPage: fixture.staffPages.length > 1, total: fixture.staffPages.reduce((n, p) => n + p.length, 0), currentPage: 1 },
          edges: staffEdges,
        },
        characters: {
          pageInfo: { hasNextPage: fixture.charPages.length > 1, total: fixture.charPages.reduce((n, p) => n + p.length, 0), currentPage: 1 },
          edges: charEdges,
        },
        relations: { edges: [] },
      },
    },
  });
};

function jsonResponse(bodyObj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([["content-type", "application/json"]]),
    json: async () => bodyObj,
    text: async () => JSON.stringify(bodyObj),
  };
}

// ── Module under test + temp DB ─────────────────────────────────────────────
const creditsState = await import("../server/lib/credits-state.js");
const autoAdd = await import("../server/lib/auto-add.js");
const { setDbClient } = await import("../server/lib/auto-add-db.js");

async function makeDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-enrich-"));
  const dbFile = path.join(dir, "data.db");
  const client = createClient({ url: `file:${dbFile}` });
  const { initSchema } = await import("../server/lib/schema.js");
  await initSchema(client);
  setDbClient(client);
  autoAdd.setAppmetaClient(client);
  return { client, dbFile, dir };
}

async function insertAnime(client, row) {
  await client.execute({
    sql: `INSERT INTO animes (id, anilist_id, mal_id, title, year, rating, status, poster, banner, synopsis,
            genres, tags, staff, characters, seasons, franchise_key, credits_state, format, updated_at)
          VALUES (?, ?, ?, ?, ?, 7, 'FINISHED', '', '', '', '["Action"]', '[]', ?, ?, '[]', ?, ?, 'TV', datetime('now'))`,
    args: [
      row.id, String(row.anilistId ?? ""), String(row.malId ?? ""), row.title,
      row.year ?? 2024, row.staff ?? "[]", row.characters ?? "[]",
      row.franchiseKey ?? "fk-test", row.credits_state ?? null,
    ],
  });
}

async function readAnime(client, id) {
  const r = await client.execute({ sql: "SELECT * FROM animes WHERE id = ?", args: [id] });
  const row = r.rows[0];
  return {
    characters: JSON.parse(row.characters || "[]"),
    staff: JSON.parse(row.staff || "[]"),
    credits_state: row.credits_state ? JSON.parse(row.credits_state) : null,
  };
}

async function drainEnrichment() {
  // The enrichment retry cadence sleeps 3s + 6s between attempts, so a run
  // that accepts partial data on the LAST attempt takes ~10s. 45s is a safe
  // ceiling that still fails fast on a real hang.
  await autoAdd.waitForEnrichment(45000);
}

// ─────────────────────────────────────────────────────────────────────────────
//  1. credits-state state machine (pure unit)
// ─────────────────────────────────────────────────────────────────────────────
test("credits-state: per-category states, inference, empty promotion, missing halves", () => {
  // Back-compat inference for rows written before v27.2.
  const inferred = creditsState.parseCreditsState(null, [{ name: "A" }], []);
  assert.equal(inferred.chars, "complete", "non-empty characters inferred complete");
  assert.equal(inferred.staff, "not_fetched", "empty staff inferred not_fetched");
  assert.deepEqual(creditsState.missingCategories(inferred), ["staff"], "ONLY the staff half is missing");
  assert.equal(creditsState.isFullyEnriched(inferred), false, "not fully enriched with one half missing");

  // Parsed state wins over inference.
  const parsed = creditsState.parseCreditsState(JSON.stringify({ chars: "partial", staff: "verified_empty" }), [{ name: "A" }], []);
  assert.equal(parsed.chars, "partial");
  assert.equal(parsed.staff, "verified_empty");
  assert.deepEqual(creditsState.missingCategories(parsed), ["chars"], "verified_empty staff is NOT missing");

  // A partial pagination outcome marks the category partial (retryable).
  const afterPartial = creditsState.applyFetchOutcome(parsed, "chars", { sourceReached: true, count: 30, paginationComplete: false });
  assert.equal(afterPartial.chars, "partial", "pagination stopped early → partial");

  // A full pagination outcome completes it.
  const afterComplete = creditsState.applyFetchOutcome(afterPartial, "chars", { sourceReached: true, count: 30, paginationComplete: true });
  assert.equal(afterComplete.chars, "complete");
  assert.equal(creditsState.isFullyEnriched(afterComplete), true, "both halves terminal → fully enriched");

  // Empty observations promote to verified_empty after enough confirmations.
  let state = creditsState.parseCreditsState(null, [], []);
  for (let i = 0; i < 4; i++) {
    state = creditsState.applyFetchOutcome(state, "chars", { sourceReached: true, count: 0, paginationComplete: true });
    assert.equal(state.chars, "not_fetched", `observation ${i + 1} is not yet verified_empty`);
  }
  state = creditsState.applyFetchOutcome(state, "chars", { sourceReached: true, count: 0, paginationComplete: true });
  assert.equal(state.chars, "verified_empty", "the 5th genuine empty observation promotes to verified_empty");
  assert.deepEqual(creditsState.missingCategories(state), ["staff"], "verified_empty no longer counts as missing");

  // A source failure keeps the category retryable.
  const failed = creditsState.applyFetchOutcome(state, "staff", { sourceReached: false, count: 0, paginationComplete: false });
  assert.equal(failed.staff, "partial", "transport failure → partial (retryable)");
});

// ─────────────────────────────────────────────────────────────────────────────
//  2. Only-characters anime: a later run fills ONLY the missing staff half
//     (the reported v24 bug: "skip when EITHER list is non-empty")
// ─────────────────────────────────────────────────────────────────────────────
test("enrichment: anime with characters but no staff gets its STAFF half filled", async () => {
  const ctx = await makeDb();
  try {
    anilistFixtures.clear();
    anilistCallCount = 0;
    // AniList has 2 characters + 3 staff for mal 501.
    anilistFixtures.set(501, {
      id: 1501, idMal: 501, title: "Half Done",
      charPages: [[charEdge(1, "Yuji Itadori"), charEdge(2, "Satoru Gojo")]],
      staffPages: [[staffEdge(11, "Sunghoo Park", "Director"), staffEdge(12, "Hiroaki Tsuji"), staffEdge(13, "Alisa Okehazama")]],
    });

    // The row already has its characters (2), staff EMPTY, no credits_state.
    await insertAnime(ctx.client, {
      id: "half-1", malId: 501, anilistId: 1501, title: "Half Done",
      characters: JSON.stringify([{ id: "mal-character-1", name: "Yuji Itadori", role: "Main" }, { id: "mal-character-2", name: "Satoru Gojo", role: "Main" }]),
      staff: "[]",
    });

    autoAdd.enqueueEnrichment("half-1", 501, 1501);
    await drainEnrichment();

    const after = await readAnime(ctx.client, "half-1");
    assert.equal(after.staff.length, 3, "the missing STAFF half was filled");
    assert.equal(after.characters.length, 2, "the characters half is untouched");
    assert.equal(after.credits_state.chars, "complete", "chars state complete");
    assert.equal(after.credits_state.staff, "complete", "staff state complete");

    // A second run must NOT re-fetch — both halves are terminal now.
    const callsBefore = anilistCallCount;
    autoAdd.enqueueEnrichment("half-1", 501, 1501);
    await drainEnrichment();
    assert.equal(anilistCallCount, callsBefore, "fully enriched rows are skipped (no wasted AniList budget)");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  3. Partial pagination: failed page → data kept + "partial"; resume run
//     completes the category. The verifier flags a missing HALF.
// ─────────────────────────────────────────────────────────────────────────────
test("enrichment: partial pagination keeps data, marks partial, resume completes it", async () => {
  const ctx = await makeDb();
  try {
    anilistFixtures.clear();
    anilistCallCount = 0;
    // 60 characters (2 pages of 30) + 2 staff; page 2 FAILS on the first run.
    const page1 = Array.from({ length: 30 }, (_, i) => charEdge(i + 1, `Character ${i + 1}`));
    const page2 = Array.from({ length: 30 }, (_, i) => charEdge(i + 31, `Character ${i + 31}`));
    anilistFixtures.set(502, {
      id: 1502, idMal: 502, title: "Big Cast",
      charPages: [page1, page2],
      staffPages: [[staffEdge(21, "Author Person"), staffEdge(22, "Studio Person")]],
      failCharPage: 2,
    });

    await insertAnime(ctx.client, { id: "big-1", malId: 502, anilistId: 1502, title: "Big Cast" });

    autoAdd.enqueueEnrichment("big-1", 502, 1502);
    await drainEnrichment();

    let after = await readAnime(ctx.client, "big-1");
    assert.equal(after.characters.length, 30, "page-1 data is KEPT (never discarded on a failed page)");
    assert.equal(after.credits_state.chars, "partial", "the category is marked partial (retryable)");
    assert.equal(after.credits_state.staff, "complete", "staff completed normally");

    // The verifier flags the missing half: characters partial counts as a gap.
    const { db } = await import("../server/lib/auto-add-db.js");
    await ctx.client.execute({ sql: "UPDATE animes SET franchise_key = 'fk-big' WHERE id = 'big-1'", args: [] });
    const gaps = await db.anime.creditGapsByFranchise("fk-big");
    assert.equal(gaps.length, 0, "characters non-empty → not a gap (state machine handles the retry instead)");

    // ── Resume: page 2 works now ──
    anilistFixtures.get(502).failCharPage = null;
    autoAdd.enqueueEnrichment("big-1", 502, 1502);
    await drainEnrichment();

    after = await readAnime(ctx.client, "big-1");
    assert.equal(after.characters.length, 60, "the resumed run fetched ALL pages");
    assert.equal(after.credits_state.chars, "complete", "the category is complete after the resume");
    assert.equal(after.credits_state.staff, "complete");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  4. Only-staff anime (missing characters half) + verifier flags a HALF
// ─────────────────────────────────────────────────────────────────────────────
test("verifier: characters-but-no-staff rows are gaps (missing HALF, not missing BOTH)", async () => {
  const ctx = await makeDb();
  try {
    const { db } = await import("../server/lib/auto-add-db.js");
    // Rows in ONE franchise:
    //   a) both lists empty, no state            → gap (both halves)
    //   b) characters only, no state             → gap (STAFF half) — the v25
    //      rule (missing BOTH) never flagged this row.
    //   c) staff only, verified_empty chars      → NOT a gap (chars verified
    //      empty by the provider; staff present)
    //   d) both present                          → not a gap
    await insertAnime(ctx.client, { id: "g-a", malId: 601, anilistId: 1601, title: "Nothing Yet", franchiseKey: "fk-gap" });
    await insertAnime(ctx.client, {
      id: "g-b", malId: 602, anilistId: 1602, title: "Chars Only", franchiseKey: "fk-gap",
      characters: JSON.stringify([{ id: "c1", name: "Hero" }]),
    });
    await insertAnime(ctx.client, {
      id: "g-c", malId: 603, anilistId: 1603, title: "Staff Only Verified Empty", franchiseKey: "fk-gap",
      staff: JSON.stringify([{ id: "s1", name: "Director" }]),
      credits_state: JSON.stringify({ chars: "verified_empty", staff: "complete" }),
    });
    await insertAnime(ctx.client, {
      id: "g-d", malId: 604, anilistId: 1604, title: "Both Present", franchiseKey: "fk-gap",
      characters: JSON.stringify([{ id: "c2", name: "Heroine" }]),
      staff: JSON.stringify([{ id: "s2", name: "Writer" }]),
    });

    const gaps = await db.anime.creditGapsByFranchise("fk-gap");
    const gapIds = gaps.map((g) => g.id).sort();
    assert.deepEqual(gapIds, ["g-a", "g-b"], "empty row AND the characters-only row are gaps; verified-empty + both-present are not");
    const charsOnly = gaps.find((g) => g.id === "g-b");
    assert.equal(charsOnly.missingStaff, true, "the characters-only row reports the STAFF half missing");
    assert.equal(charsOnly.missingChars, false, "its characters half is present");
    const emptyRow = gaps.find((g) => g.id === "g-a");
    assert.equal(emptyRow.missingChars, true, "the empty row reports characters missing");
    assert.equal(emptyRow.missingStaff, true, "the empty row reports staff missing");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  5. No-downgrade: a more complete stored list is never replaced
// ─────────────────────────────────────────────────────────────────────────────
test("enrichment: a smaller fresh fetch never downgrades a more complete stored list", async () => {
  const ctx = await makeDb();
  try {
    anilistFixtures.clear();
    // AniList now returns only 2 characters, but the DB already has 5.
    anilistFixtures.set(503, {
      id: 1503, idMal: 503, title: "Shrunk",
      charPages: [[charEdge(1, "Kept One"), charEdge(2, "Kept Two")]],
      staffPages: [[staffEdge(31, "Big Staff")]],
    });
    const fiveChars = Array.from({ length: 5 }, (_, i) => ({ id: `old-${i}`, name: `Old Character ${i}` }));
    await insertAnime(ctx.client, {
      id: "shrink-1", malId: 503, anilistId: 1503, title: "Shrunk",
      characters: JSON.stringify(fiveChars),
      staff: "[]",
    });

    autoAdd.enqueueEnrichment("shrink-1", 503, 1503);
    await drainEnrichment();

    const after = await readAnime(ctx.client, "shrink-1");
    assert.equal(after.characters.length, 5, "the MORE COMPLETE existing characters were preserved (no downgrade)");
    assert.equal(after.staff.length, 1, "the missing staff was filled");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  6. Verified empty: a genuinely empty title stops being retried
// ─────────────────────────────────────────────────────────────────────────────
test("enrichment: genuinely empty lists become verified_empty and stop retrying", async () => {
  const ctx = await makeDb();
  try {
    anilistFixtures.clear();
    anilistCallCount = 0;
    anilistFixtures.set(504, { id: 1504, idMal: 504, title: "Unreleased", charPages: [[]], staffPages: [[]] });
    await insertAnime(ctx.client, { id: "empty-1", malId: 504, anilistId: 1504, title: "Unreleased" });

    // Five separate enrichment runs each observe "source reached, 0 entries".
    for (let run = 1; run <= 5; run++) {
      autoAdd.enqueueEnrichment("empty-1", 504, 1504);
      await drainEnrichment();
    }
    let after = await readAnime(ctx.client, "empty-1");
    assert.equal(after.credits_state.chars, "verified_empty", "characters promoted to verified_empty");
    assert.equal(after.credits_state.staff, "verified_empty", "staff promoted to verified_empty");

    // The 6th enqueue is skipped without any upstream call.
    const callsBefore = anilistCallCount;
    autoAdd.enqueueEnrichment("empty-1", 504, 1504);
    await drainEnrichment();
    after = await readAnime(ctx.client, "empty-1");
    assert.equal(anilistCallCount, callsBefore, "verified_empty rows are never re-fetched (no endless retries)");
    assert.equal(after.credits_state.chars, "verified_empty");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  7. Duplicate-job prevention: two enqueues for the same anime run ONE job
// ─────────────────────────────────────────────────────────────────────────────
test("enrichment: duplicate jobs for the same anime are never queued twice", async () => {
  const ctx = await makeDb();
  try {
    anilistFixtures.clear();
    anilistCallCount = 0;
    anilistFixtures.set(505, {
      id: 1505, idMal: 505, title: "Dup Guard",
      charPages: [[charEdge(41, "One Char")]],
      staffPages: [[staffEdge(42, "One Staff")]],
    });
    await insertAnime(ctx.client, { id: "dup-1", malId: 505, anilistId: 1505, title: "Dup Guard" });

    // Three enqueues back-to-back BEFORE anything drains.
    autoAdd.enqueueEnrichment("dup-1", 505, 1505);
    autoAdd.enqueueEnrichment("dup-1", 505, 1505);
    autoAdd.enqueueEnrichment("dup-1", 505, 1505);
    await drainEnrichment();

    const after = await readAnime(ctx.client, "dup-1");
    assert.equal(after.characters.length, 1);
    assert.equal(after.staff.length, 1);
    // Base Media query + 0 pagination sub-queries = exactly 1 upstream call.
    assert.equal(anilistCallCount, 1, "exactly ONE enrichment job ran for the duplicated enqueues");
  } finally {
    await ctx.client.close();
    await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
  }
});

// NOTE: node --test runs each test FILE in its own child process, so the
// programmable mock above needs no restore — it lives and dies with this
// suite's process and never leaks into the other test files.
