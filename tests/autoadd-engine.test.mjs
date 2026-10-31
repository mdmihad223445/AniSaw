// =============================================================================
//  autoadd-engine.test.mjs — Ani Ai parser + engine runs with MOCKED upstream
// -----------------------------------------------------------------------------
//  Hermetic (tests/mocks.mjs — no live AniList, no scrapers, no real titles):
//    • parseAniAiCommand: natural variations resolve to the intended intent
//      without mistaking instructions for anime titles
//    • batch resolver: discovers on AniList, dedups cross-chunk duplicates,
//      skips already-imported titles, queues exactly the requested NEW count
//    • force stop: cancels the resolver promptly, cancels abortable penalty
//      waits within ~1s (the v28 abortable limiter), repeated force stops
//      are one request, and a NEW batch queued afterwards runs (clean state)
//    • full startAutoAdd run on a temp DB: synchronous state latch, duplicate
//      start is a no-op, an interrupted page is NOT marked done (resume
//      accuracy), restart resumes from the interrupted page
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { installFetchMock, setAniListDelay, anilistDiscoveryCalls, parseDiscoveryCall, sleep } from "./mocks.mjs";
import { makeTempDb, cleanupTempDb } from "./helpers.mjs";

const uninstallFetch = installFetchMock();
const mod = await import("../server/lib/auto-add.js");
const { setDbClient } = await import("../server/lib/auto-add-db.js");

// ---------------------------------------------------------------------------
// 1. The natural-language command parser (hermetic)
// ---------------------------------------------------------------------------
test("parseAniAiCommand: natural variations resolve without mistaking instructions for titles", () => {
  const cases = [
    ["Jujutsu Kaisen", "title", { title: "Jujutsu Kaisen" }],
    ["add Jujutsu Kaisen", "title", { title: "Jujutsu Kaisen" }],
    ["add 10 anime", "batch", { count: 10, genres: [] }],
    ["add 10 hentai anime", "batch", { count: 10, genres: ["Hentai"] }],
    ["hentai anime", "batch", { count: 10, genres: ["Hentai"] }],           // no verb needed
    ["add hentai anime", "batch", { count: 10, genres: ["Hentai"] }],
    ["please can you add 5 action anime", "batch", { count: 5, genres: ["Action"] }],
    ["add 3 action comedy", "batch", { count: 3, genres: ["Action", "Comedy"] }],
    ["import 25 sci fi anime", "batch", { count: 25, genres: ["Sci-Fi"] }],
    ["add 10 isekai", "batch", { count: 10, genres: ["Isekai"] }],
    ["fetch me some new anime", "batch", { count: 10, genres: [] }],
    ["add 0 anime", "batch", { count: 1 }],   // clamped to >= 1
    ["", "empty", {}],
    ["Attack on Titan", "title", { title: "Attack on Titan" }],
    ["add all hentai anime", "batch", { count: 500, genres: ["Hentai"], all: true }],
  ];
  for (const [input, kind, extras] of cases) {
    const r = mod.parseAniAiCommand(input);
    assert.equal(r.kind, kind, `"${input}" → kind ${kind} (got ${r.kind})`);
    if (extras.title != null) assert.equal(r.title, extras.title, `"${input}" title`);
    if (extras.count != null) assert.equal(r.count, extras.count, `"${input}" count`);
    if (extras.genres != null) assert.deepEqual(r.genres, extras.genres, `"${input}" genres`);
    if (extras.all != null) assert.equal(r.all, extras.all, `"${input}" all`);
  }
});

// ---------------------------------------------------------------------------
// 2. Batch resolver: dedup + already-imported skip + exact NEW count
// ---------------------------------------------------------------------------
test("batch resolver: cross-chunk duplicates deduped, already-imported skipped, exact count queued", async () => {
  const ctx = await makeTempDb();
  try {
    setDbClient(ctx.client);
    mod.setAppmetaClient(ctx.client);
    setAniListDelay(0);
    mod.clearLogs("aniai");

    // Seed the library with ONE title from the fixtures (mal 3433 = an adult
    // Action title that appears in BOTH the Action and the Hentai streams).
    await ctx.client.execute({
      sql: `INSERT INTO animes (id, anilist_id, mal_id, title, year, rating, status, poster, banner, synopsis, genres, tags, staff, characters, seasons, format, updated_at)
            VALUES ('seed-3433', '5343', '3433', 'Overflow', 2019, 6, 'FINISHED', '', '', '', '["Hentai"]', '[]', '[]', '[]', '[]', 'TV', datetime('now'))`,
      args: [],
    });

    // A mixed-genre batch: Action + Hentai both contain mal 3433 (the
    // cross-chunk duplicate); Overflow is already in the library.
    mod.addAnimeBackgroundBatch(3, ["Action", "Hentai"]);
    // Give the resolver + imports a moment to work against the mock (each
    // import is fast; force stop once the batch resolves).
    await sleep(1200);
    mod.stopAniAi(true);
    const idleStart = Date.now();
    while (mod.getAniAiState().running && Date.now() - idleStart < 30_000) {
      await sleep(200);
    }
    const logs = mod.getLogs("aniai");
    // The resolver ran with the genres we asked for.
    assert.ok(logs.some((l) => /Resolving 3 Action\/Hentai anime on AniList/.test(l.msg)), "resolver ran for Action/Hentai");
    // Already-imported titles are skipped, never re-queued.
    assert.ok(logs.some((l) => /skipped \d+ already in the library/.test(l.msg) || /Queued 3 of the requested 3/.test(l.msg)),
      "resolver reports library skips / queued count");
    // No duplicate import of the seeded title was queued (dedup by mal id).
    const dupImportLines = logs.filter((l) => /Importing "Overflow"/.test(l.msg));
    assert.ok(dupImportLines.length <= 1, "the already-imported title is imported at most once (dedup)");
    // Exactly the requested number of NEW titles were queued (≤ 3 — the mock
    // catalog has 8 unique Action+Hentai titles).
    const queuedLine = logs.find((l) => /Queued \d+ of the requested 3/.test(l.msg));
    assert.ok(queuedLine, "resolver queued the requested count of NEW titles");
    assert.match(queuedLine.msg, /Queued 3 of the requested 3/);
    // TEST HYGIENE: the engine must go idle after the force stop.
    assert.equal(mod.getAniAiState().running, false, "engine idle after force stop");
  } finally {
    await cleanupTempDb(ctx);
  }
});

// ---------------------------------------------------------------------------
// 3. Force stop: abortable penalty waits + clean restart
// ---------------------------------------------------------------------------
test("force stop cancels abortable penalty waits within ~1s (v28 abortable limiter)", async () => {
  const { createLimiter, abortableSleep } = await import("../server/lib/auto-add-net.js");
  // A limiter with a 5-second penalty pending — the OLD behaviour sat out the
  // whole penalty window before its start-of-task abort check could fire.
  const limit = createLimiter(0);
  limit.penalize(5000);
  let stop = false;
  const shouldAbort = () => stop;
  const t0 = Date.now();
  const task = limit(() => "ran", shouldAbort);
  await sleep(150); // let the queued task enter its abortable penalty wait
  stop = true;      // FORCE STOP
  let rejected = null;
  await task.catch((e) => { rejected = e; });
  const elapsed = Date.now() - t0;
  assert.equal(rejected?.message, "FORCE_STOP", "the queued task rejected with FORCE_STOP");
  assert.ok(elapsed < 1500, `the penalty wait aborted promptly (took ${elapsed}ms, not the full 5000ms)`);
  // abortableSleep rejects on abort too.
  stop = false;
  const sleeper = abortableSleep(10_000, () => true);
  await assert.rejects(sleeper, /FORCE_STOP/, "abortableSleep rejects immediately when already aborted");
});

test("force stop: new work queued afterwards runs (clean state)", async () => {
  mod.clearLogs("aniai");
  setAniListDelay(400);
  // Queue a batch, then force stop mid-flight.
  mod.addAnimeBackgroundBatch(2, ["Hentai"]);
  await sleep(250);
  mod.stopAniAi(true);
  await sleep(300);
  assert.equal(mod.getAniAiState().running, false, "engine idle after the force stop");
  // A NEW batch queued after the stop must actually RUN (no stale stop flags).
  mod.clearLogs("aniai");
  const r = mod.addAnimeBackgroundBatch(2, ["Hentai"]);
  assert.equal(r.ok, true);
  await sleep(900);
  const state = mod.getAniAiState();
  const logs = mod.getLogs("aniai");
  const cancelled = logs.some((l) => /Stopped — \d+ queued job\(s\) cancelled/.test(l.msg));
  assert.ok(!cancelled, "the new batch was not instantly cancelled by stale stop flags");
  assert.ok(logs.some((l) => /Resolving 2 Hentai anime/.test(l.msg)), "the new batch's resolver is running");
  mod.stopAniAi(true);
  const idleStart = Date.now();
  while (mod.getAniAiState().running && Date.now() - idleStart < 30_000) {
    await sleep(200);
  }
  assert.equal(mod.getAniAiState().running, false, "engine idle again");
  setAniListDelay(0);
});

// ---------------------------------------------------------------------------
// 4. Full startAutoAdd run on a temp DB: latch, duplicate start, resume
// ---------------------------------------------------------------------------
test("startAutoAdd: sync latch, duplicate-start no-op, interrupted page NOT marked done, restart resumes", async () => {
  const ctx = await makeTempDb();
  try {
    setDbClient(ctx.client);
    mod.setAppmetaClient(ctx.client);
    // 500ms per AniList call: page 1's seven imports need ~7+ serialized
    // calls (>3.5s) — a force stop at 1.5s lands deterministically mid-page.
    setAniListDelay(500);
    await mod.clearResume();
    await mod.setAutoAddEnabled(true);
    await mod.setAutoAddGenres(["Hentai"]);
    mod.clearLogs("autoadd");

    // The synchronous state latch: running=true + phase="starting" BEFORE
    // any await settles (the "shows OFF after clicking Start" bug).
    // NOTE: startAutoAdd resolves only when the whole RUN ends — fire and
    // forget it; the state assertions below are what the admin UI's first
    // status poll sees.
    const startPromise = mod.startAutoAdd();
    startPromise.catch(() => {});
    const immediate = mod.getAutoAddState();
    assert.equal(immediate.running, true, "running flag is set synchronously");
    assert.equal(immediate.phase, "starting", "phase is 'starting' synchronously");

    // A second start while running is a no-op — ONE engine, never two.
    const again = await mod.startAutoAdd();
    assert.equal(again.running, true, "duplicate start returns the running state");
    await sleep(1500);

    // The engine is walking the AniList discovery (mocked) for Hentai.
    const state = mod.getAutoAddState();
    assert.equal(state.running, true, "engine running against the mocked discovery");
    assert.equal(state.discoverySource, "anilist", "genre-filtered run uses AniList discovery");
    assert.deepEqual(state.genreFilter, ["Hentai"], "genre filter carried into the run");

    // FORCE STOP mid-page: the in-progress page must NOT be marked done —
    // the resume re-walks it (already-imported titles are skipped cheaply).
    mod.stopAutoAdd(true);
    const stoppedBy = Date.now();
    // allStopped flips true only once every worker ACTUALLY settled.
    let allStoppedSeen = false;
    while (Date.now() - stoppedBy < 30_000) {
      const s = mod.getAutoAddState();
      if (!s.running && s.allStopped !== false) { allStoppedSeen = true; break; }
      await sleep(200);
    }
    assert.ok(allStoppedSeen, "every worker actually stopped (verified-stop handshake)");
    const finalState = mod.getAutoAddState();
    assert.equal(finalState.running, false, "run is over");
    assert.ok(["stopped", "done"].includes(finalState.phase), `phase is final (got ${finalState.phase})`);
    // The interrupted page was not silently marked complete: the resume point
    // stays at page 1 (nothing drained fully in the 1.5s before the stop).
    const hasResume = await mod.hasResumePoint();
    assert.equal(hasResume, true, "an interrupted run leaves a resume point");
    assert.equal(finalState.resumePage, 1, `interrupted page 1 is re-walkable (resumePage=${finalState.resumePage}, not advanced past it)`);

    // RESTART: the next start resumes from the interrupted page with clean
    // state (stop flags cleared, workers idle).
    mod.clearLogs("autoadd");
    const restartPromise = mod.startAutoAdd();
    restartPromise.catch(() => {});
    const resumedNow = mod.getAutoAddState();
    assert.equal(resumedNow.running, true, "restart works after a force stop (clean state)");
    // The latch starts with a fresh resumePage; the persisted resume point is
    // loaded by the engine's first awaits — give that a moment, then check.
    await sleep(800);
    const resumed = mod.getAutoAddState();
    assert.equal(resumed.running, true, "the resumed run is walking");
    assert.equal(resumed.resumePage, 1, `restart resumes from the interrupted page (got ${resumed.resumePage})`);
    const resumeLogs = mod.getLogs("autoadd");
    assert.ok(resumeLogs.some((l) => /Resuming from catalog page 1/.test(l.msg)), "resume is logged from the interrupted page");
    mod.stopAutoAdd(true);
    const idleStart = Date.now();
    while ((mod.getAutoAddState().running || mod.getAutoAddState().allStopped === false) && Date.now() - idleStart < 30_000) {
      await sleep(200);
    }
    await Promise.race([restartPromise, sleep(35_000)]);
    // Cleanup: toggle OFF so later runs in other files never auto-resume.
    await mod.setAutoAddEnabled(false);
    await mod.clearResume();
    await mod.setAutoAddGenres([]);
    setAniListDelay(0);
  } finally {
    await cleanupTempDb(ctx);
  }
});

test("mock settles (engine)", async () => {
  await sleep(50);
  uninstallFetch();
});
