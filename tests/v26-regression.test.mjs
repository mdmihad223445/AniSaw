// =============================================================================
//  v26-regression.test.mjs — regression tests for the v26/v28 fix wave
//  (updated in v27.1 for the ported v28 engine API)
// -----------------------------------------------------------------------------
//  Covers:
//    • Hentai genre matching: Anikoto Rx rating + genre terms (the
//      "Hentai-only imports nothing" root cause)
//    • filterQueueByGenres: Rx + isAdult entries survive the filter; fail-open
//      for unresolvable entries is preserved
//    • cleanTitleForSearch: "(Uncensored)" decorations stripped for the
//      title-search seed fallback
//    • Worker state shape: six workers with live stats blocks
//      (completed / failed / retries / items — the v28 engine telemetry)
//    • stopAutoAdd / stopAniAi dedup: repeated clicks produce exactly ONE
//      stop request log (no duplicate "FORCE STOP requested")
//    • Per-worker logs: six separate ring buffers, entries carry the worker
//      field, mirrored into the main stream with the [W#] prefix
//  Hermetic: the Ani Ai upstream fetch is mocked (tests/mocks.mjs) — NO
//  network, no real titles imported.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { installFetchMock, sleep } from "./mocks.mjs";

const uninstallFetch = installFetchMock();
const mod = await import("../server/lib/auto-add.js");

// ---------------------------------------------------------------------------
// 1. Genre matching (hermetic, no network)
// ---------------------------------------------------------------------------
test("Hentai genre matching: Rx rating and genre terms both match", async () => {
  // Rx-rated adult entry WITHOUT the word "Hentai" in its terms —
  // e.g. "Kite" (rated Rx, genres Action/Drama/Police). This was the exact
  // "Hentai-only mode imports no Hentai" bug: only 1 of 9 adult catalog
  // titles carried the literal "Hentai" genre term.
  const rxEntry = { rating: "Rx", genres: ["Action", "Drama", "Police"] };
  assert.equal(mod.anikotoMatchesGenres(rxEntry, ["Hentai"]), true, "Rx rating matches the Hentai filter");

  // Explicit "Hentai" genre term still matches (case-insensitive).
  const hentaiGenre = { rating: "R+", genres: ["Fantasy", "Hentai"] };
  assert.equal(mod.anikotoMatchesGenres(hentaiGenre, ["Hentai"]), true, "literal Hentai genre matches");

  // R+ (mild nudity, e.g. High School DxD) alone does NOT count as Hentai.
  const rPlusOnly = { rating: "R+", genres: ["Action", "Fantasy", "Ecchi"] };
  assert.equal(mod.anikotoMatchesGenres(rPlusOnly, ["Hentai"]), false, "R+ without Hentai terms does not match");

  // Ordinary genre matching still works.
  assert.equal(mod.anikotoMatchesGenres({ rating: "PG-13", genres: ["Action", "Comedy"] }, ["Action"]), true);
  assert.equal(mod.anikotoMatchesGenres({ rating: "PG-13", genres: ["Comedy"] }, ["Action"]), false);

  // Empty filter never matches (used by the queue builder to keep ID-less
  // entries only when a filter is active).
  assert.equal(mod.anikotoMatchesGenres(rxEntry, []), false, "no filter → no match (ID-less entries stay out)");
});

test("filterQueueByGenres keeps Rx-rated ID-less adult entries", async () => {
  const queue = [
    { label: "Kite", title: "Kite", mal_id: null, anilist_id: null, anikoto: { rating: "Rx", genres: ["Action", "Drama"] } },
    { label: "Some TV show", title: "Some TV show", mal_id: null, anilist_id: null, anikoto: { rating: "PG-13", genres: ["Comedy"] } },
  ];
  const { keep, dropped } = await mod.filterQueueByGenres(queue, ["Hentai"]);
  // The Rx entry matches directly by its rating.
  assert.ok(keep.some((q) => q.label === "Kite"), "Rx-rated ID-less entry is kept by the Hentai filter");
  // The comedy entry has no IDs to resolve → documented fail-open (kept).
  assert.ok(keep.some((q) => q.label === "Some TV show"), "unresolvable entries fail OPEN (never silently dropped)");
  assert.equal(dropped.length, 0);
});

test("filterQueueByGenres: AniList isAdult flag matches a Hentai filter (Rx-less path)", async () => {
  // An adult title AniList flags with isAdult but whose genres are ordinary
  // (Action/Drama) and whose catalog rating is unknown — the v26 fix that
  // v28 dropped and v27.1 restored.
  const queue = [
    { label: "Adult Action", title: "Adult Action", mal_id: 3433, anilist_id: null, anikoto: { rating: "", genres: [] } },
    { label: "Ordinary Action", title: "Ordinary Action", mal_id: 21, anilist_id: null, anikoto: { rating: "", genres: [] } },
  ];
  const { keep, dropped } = await mod.filterQueueByGenres(queue, ["Hentai"]);
  assert.ok(keep.some((q) => q.label === "Adult Action"), "isAdult=true matches a Hentai filter");
  assert.ok(dropped.some((d) => d.item.label === "Ordinary Action"), "non-adult Action title is filtered out");
});

test("cleanTitleForSearch strips (Uncensored)/(TV)-style decorations", async () => {
  assert.equal(mod.cleanTitleForSearch("Redo of Healer (Uncensored)"), "Redo of Healer");
  assert.equal(mod.cleanTitleForSearch("Overflow (Uncensored)"), "Overflow");
  assert.equal(mod.cleanTitleForSearch("Some Show (TV)"), "Some Show");
  assert.equal(mod.cleanTitleForSearch("Movie: B [BD]"), "Movie: B");
  assert.equal(mod.cleanTitleForSearch("Plain Title"), "Plain Title");
  assert.equal(mod.cleanTitleForSearch(""), "");
});

// ---------------------------------------------------------------------------
// 2. Worker state shape (hermetic) — the v28 engine telemetry
// ---------------------------------------------------------------------------
test("six workers exist with live stats blocks", async () => {
  const state = mod.getAutoAddState();
  assert.equal(state.workers.length, 6, "exactly six workers");
  for (const w of state.workers) {
    // v28 engine: the per-worker counters live in w.stats (completed /
    // failed / retries / items / msTotal / lastError).
    assert.ok(w.stats, `worker ${w.id} carries a stats block`);
    assert.equal(w.stats.completed, 0, `worker ${w.id} completed counter starts at 0`);
    assert.equal(w.stats.failed, 0, `worker ${w.id} failed counter starts at 0`);
    assert.equal(w.stats.retries, 0, `worker ${w.id} retries counter starts at 0`);
    assert.ok("lastError" in w.stats && "startedAt" in w.stats, `worker ${w.id} stats carry timing + lastError fields`);
  }
  // v26 VERIFIED STOP: the state exposes the backend-verified allStopped flag.
  assert.equal(typeof state.allStopped, "boolean", "allStopped flag present");
  assert.equal(typeof state.discoverySource, "string", "discoverySource field present");
});

test("stopAniAi dedup: repeated clicks log exactly one stop request", async () => {
  // (Runs BEFORE the stopAutoAdd test — a force stop of the main engine also
  // stops the Ani Ai engine, so order matters for shared module state.)
  mod.clearLogs("aniai");
  mod.stopAniAi(false);
  mod.stopAniAi(false);
  mod.stopAniAi(true);
  mod.stopAniAi(true);
  mod.stopAniAi(true);
  const logs = mod.getLogs("aniai");
  assert.equal(logs.filter((l) => /Stop requested/.test(l.msg)).length, 1, "one graceful Ani Ai stop log");
  assert.equal(logs.filter((l) => /FORCE STOP requested/.test(l.msg)).length, 1, "one force Ani Ai stop log");
});

test("stopAutoAdd dedup: repeated clicks log exactly one stop request", async () => {
  mod.clearLogs("autoadd");
  // First graceful click → logged. Repeated graceful clicks → silent.
  mod.stopAutoAdd(false);
  mod.stopAutoAdd(false);
  mod.stopAutoAdd(false);
  const logs1 = mod.getLogs("autoadd");
  const graceful = logs1.filter((l) => /Stop requested/.test(l.msg));
  assert.equal(graceful.length, 1, "exactly one graceful stop log despite three clicks");
  // First force click → logged. Repeated force clicks → silent.
  mod.stopAutoAdd(true);
  mod.stopAutoAdd(true);
  const logs2 = mod.getLogs("autoadd");
  const forced = logs2.filter((l) => /FORCE STOP requested/.test(l.msg));
  assert.equal(forced.length, 1, "exactly one force stop log despite repeat clicks");
  // The force stop also cancels the Ani Ai engine (v27: one click stops all).
  assert.equal(mod.getAniAiState().forceStopRequested, true, "force stop halts the Ani Ai engine too");
});

// ---------------------------------------------------------------------------
// 3. Batch queue + per-worker logs (hermetic — mocked upstream)
// ---------------------------------------------------------------------------
test("batch queue logs, per-worker log buffers carry the worker field", async () => {
  mod.clearLogs("autoadd");
  mod.clearLogs("aniai");
  // addAnimeBatchBackground queues a batch + logs it through the ANI-AI
  // source; the ani-ai pump starts scanning against the MOCKED upstream.
  const r = mod.addAnimeBatchBackground({ count: 1, genres: [] });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1, "count echoed back");
  assert.deepEqual(r.genres, [], "genres echoed back");
  mod.stopAniAi(true);
  const logs = mod.getLogs("aniai");
  assert.ok(logs.length > 0, "batch queue produced log lines");
  assert.ok(logs.some((l) => /Queued a batch import of 1 anime/.test(l.msg)), "queue log line present");
  // Per-worker log buffers: six separate ring buffers exist and any entry
  // written by a worker carries its worker id.
  const workerLogs = mod.getWorkerLogs();
  for (let id = 1; id <= 6; id++) {
    assert.ok(Array.isArray(workerLogs[id]), `worker ${id} has its own log buffer`);
    for (const entry of workerLogs[id] ?? []) {
      assert.equal(entry.worker, id, `entry in buffer ${id} carries worker=${id}`);
    }
  }
  // TEST HYGIENE: wait for the engine to wind down so the process can exit.
  const idleStart = Date.now();
  while (mod.getAniAiState().running && Date.now() - idleStart < 60_000) {
    await sleep(400);
  }
  assert.equal(mod.getAniAiState().running, false, "engine is idle again after the force stop");
  uninstallFetch();
});
