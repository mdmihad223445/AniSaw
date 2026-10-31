// =============================================================================
//  v26-api.test.mjs — /api/ani-ai/add-batch endpoint regression test
// -----------------------------------------------------------------------------
//  Runs in its OWN test file (node --test gives each file a separate
//  process) so the shared auto-add module state from the hermetic tests
//  cannot leak into this server-boot test.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installFetchMock, setAniListDelay, sleep } from "./mocks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// v27.1: the upstream fetch is MOCKED — this test is fully offline (it never
// resolves real titles from live AniList / scrapers). A small artificial
// latency keeps the engine deterministically in flight for the
// "reports running" assertion.
const uninstallFetch = installFetchMock();
setAniListDelay(400);

test("POST /api/ani-ai/add-batch: instant ack + server-side engine + force stop", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-v26-"));
  const dbPath = path.join(dir, "data.db");
  process.env.DB_PATH = dbPath;
  process.env.ANISAW_ALLOW_NEW_DB = "1";
  delete process.env.PORT;

  const serverModule = await import(`../server/index.js?boot=${Date.now()}-${Math.random()}`);
  const server = serverModule.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await serverModule.bootstrapApp();

  try {
    const req = async (method, pathname, body, cookie) => {
      const res = await fetch(baseUrl + pathname, {
        method,
        headers: {
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const setCookie = res.headers.get("set-cookie");
      return { status: res.status, json: await res.json().catch(() => null), cookie: setCookie ? setCookie.split(";")[0] : null };
    };

    // Founder signup FIRST (auto-session cookie). While the database has
    // no users the server runs in first-deployment bootstrap mode, where
    // anonymous admin calls are intentionally allowed — the 401 guard is
    // only meaningful once accounts exist.
    const signup = await req("POST", "/api/auth/signup", {
      email: "v26@t.example", username: "v26founder", passwordHash: "x".repeat(64), fingerprint: "fp-v26",
    });
    assert.equal(signup.json.ok, true);
    const cookie = signup.cookie;

    // Anonymous callers are rejected (accounts now exist).
    const anon = await req("POST", "/api/ani-ai/add-batch", { count: 5, genres: [] });
    assert.equal(anon.status, 401, "anonymous cannot start a batch");

    // The batch endpoint answers INSTANTLY (it only queues the job) —
    // measured: must return well under 2 seconds even on a cold start.
    const t0 = Date.now();
    const batch = await req("POST", "/api/ani-ai/add-batch", { count: 5, genres: ["Hentai"] }, cookie);
    const elapsed = Date.now() - t0;
    assert.equal(batch.json.ok, true, "batch accepted");
    assert.equal(batch.json.count, 5, "count echoed back");
    assert.deepEqual(batch.json.genres, ["Hentai"], "genres echoed back (validated against the genre list)");
    assert.ok(elapsed < 2000, `batch ack is instant (took ${elapsed}ms)`);

    // The engine reports running via the status endpoint (server-side work).
    const status = await req("GET", "/api/ani-ai/status", undefined, cookie);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.state.running, true, "Ani Ai engine reports running after the batch was queued");

    // Invalid genre names are dropped.
    const badGenre = await req("POST", "/api/ani-ai/add-batch", { count: 3, genres: ["Not A Genre", "Hentai"] }, cookie);
    assert.equal(badGenre.json.ok, true);
    assert.deepEqual(badGenre.json.genres, ["Hentai"], "invalid genre names are filtered out server-side");

    // Force stop — repeated force stops produce exactly ONE log line.
    await req("POST", "/api/ani-ai/stop", { force: true }, cookie);
    await req("POST", "/api/ani-ai/stop", { force: true }, cookie);
    await req("POST", "/api/ani-ai/stop", { force: true }, cookie);
    await new Promise((r) => setTimeout(r, 400));
    const logs = await req("GET", "/api/auto-add/logs?source=aniai", undefined, cookie);
    const forceLines = (logs.json.logs || []).filter((l) => /FORCE STOP requested/i.test(l.msg));
    assert.equal(forceLines.length, 1, `exactly one "FORCE STOP requested" log (got ${forceLines.length})`);

    // Missing count → 400.
    const noCount = await req("POST", "/api/ani-ai/add-batch", {}, cookie);
    assert.equal(noCount.status, 400, "count is required");
    // v27.1: the natural-language command endpoint — the backend parser is
    // the single source of truth for what a chat message means.
    const cmdBatch = await req("POST", "/api/ani-ai/command", { text: "please can you add 5 hentai anime" }, cookie);
    assert.equal(cmdBatch.json.ok, true, "natural-language batch accepted");
    assert.equal(cmdBatch.json.kind, "batch");
    assert.equal(cmdBatch.json.count, 5, "parser extracted count=5");
    assert.deepEqual(cmdBatch.json.genres, ["Hentai"], "parser extracted the Hentai genre");
    const cmdTitle = await req("POST", "/api/ani-ai/command", { text: "add Jujutsu Kaisen" }, cookie);
    assert.equal(cmdTitle.json.ok, true, "title command accepted");
    assert.equal(cmdTitle.json.kind, "title");
    assert.equal(cmdTitle.json.title, "Jujutsu Kaisen");
    const anonCmd = await req("POST", "/api/ani-ai/command", { text: "add 5 anime" });
    assert.equal(anonCmd.status, 401, "anonymous cannot use the command endpoint");
    await req("POST", "/api/ani-ai/stop", { force: true }, cookie);
  } finally {
    // v26 TEST HYGIENE: a queued batch keeps running (real network) until
    // it is stopped — force-stop again (the earlier stop only halted the
    // FIRST batch; the genre-validation batch may still be running) and
    // WAIT for the engine to actually go idle so the test process can exit.
    try { await req("POST", "/api/ani-ai/stop", { force: true }, cookie); } catch {}
    const idleStart = Date.now();
    while (Date.now() - idleStart < 60_000) {
      try {
        const st = await req("GET", "/api/ani-ai/status", undefined, cookie);
        if (st.json?.state && st.json.state.running !== true) break;
      } catch { break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    uninstallFetch();
  }
});
