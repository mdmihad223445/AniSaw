// =============================================================================
//  v272-count-consistency.test.mjs — the 200/1000 scenario + DB identity
// -----------------------------------------------------------------------------
//  Reproduces the reported behavior at the API level (the server side of it —
//  the browser half is covered by the version fast-path checks below plus the
//  storage.ts convergence logic, which is exercised through the same
//  endpoints):
//    1. Seed a library ("200" state). The DASHBOARD view (/api/data animes
//       count) and the AUTO ADD view (/api/auto-add/status libraryCount) must
//       show the SAME number.
//    2. Grow the library to the "1000" state (as the background importer
//       does — direct rows, outside the full-state save path). BOTH views
//       must agree on the new count, including through the version fast-path
//       (?v=<stale-version>) — an older/cached answer may never mask newer
//       data.
//    3. Repeated refreshes + out-of-order/stale version queries stay stable.
//    4. A full server RESTART against the same database file: the count AND
//       the database identity UUID remain EXACTLY the same (this is what
//       "after restart it returns to 200" would violate — data cannot
//       evaporate across a restart against one file).
//    5. A failed DB read is a 503 error — never an empty library / account
//       deletion signal.
//    6. Database guard: first run without ANISAW_ALLOW_NEW_DB refuses; with
//       the flag it creates the DB + marker; a later start with the marker
//       present but the DB file missing REFUSES TO START (exit 1) even when
//       ANISAW_ALLOW_NEW_DB=1 is (re)supplied — the permanent-permission hole.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { installFetchMock } from "./mocks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const uninstallFetch = installFetchMock();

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

async function insertAnimeBulk(client, startIdx, count) {
  const batch = [];
  for (let i = 0; i < count; i++) {
    const idx = startIdx + i;
    batch.push({
      sql: `INSERT INTO animes (id, anilist_id, mal_id, format, season, season_year, parent_series_id, title, year, studio, genre, genres, tags, rating, status, poster, banner, synopsis, staff, characters, seasons, franchise_key, updated_at)
            VALUES (?, '', '', 'TV', 'FALL', 2024, '', ?, 2024, 'Studio X', 'Action', '["Action"]', '[]', 7, 'Finished', '', '', '', '[]', '[]', '[]', ?, datetime('now'))`,
      args: [`bulk-${idx}`, `Bulk Anime ${idx}`, `fk-bulk-${idx % 50}`],
    });
  }
  await client.batch(batch, "write");
}

test("count consistency: dashboard vs Auto Add vs refresh vs restart vs DB identity", async (t) => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-count-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  const servers = [server];
  t.after(async () => {
    for (const s of servers) await new Promise((r) => s.close(r)).catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  const { createClient } = await import("@libsql/client");
  const writer = createClient({ url: `file:${dbFile}` });

  // A user account exists (the "account" side of the data).
  const signup = await request("POST", "/api/auth/signup", {
    email: "counter@t.example", username: "counter", passwordHash: "a".repeat(64), fingerprint: "fp-c",
  });
  assert.equal(signup.json?.ok, true, "an account exists");
  const cookie = `anisaw_session=${signup.json.token}`;

  // ── Phase 1: the "200" state ─────────────────────────────────────────────
  await insertAnimeBulk(writer, 0, 200);
  const data200 = await request("GET", "/api/data", undefined, cookie);
  const status200 = await request("GET", "/api/auto-add/status");
  assert.equal(data200.json.animes.length, 200, "dashboard (/api/data) shows 200");
  assert.equal(status200.json.libraryCount, 200, "Auto Add (/api/auto-add/status) ALSO shows 200");
  assert.equal(status200.json.version, data200.json.__v, "the status endpoint reports the SAME data version as /api/data");
  const identity1 = (await request("GET", "/api/health")).json.db.identity;
  assert.ok(identity1, "the database identity UUID is exposed");
  const accountCount1 = data200.json.users.length;
  assert.equal(accountCount1, 1, "the account is visible");

  // ── Phase 2: grow to the "1000" state (importer-style direct rows) ───────
  await insertAnimeBulk(writer, 200, 800);

  // The Auto Add screen's counter updates immediately:
  const status1000 = await request("GET", "/api/auto-add/status");
  assert.equal(status1000.json.libraryCount, 1000, "Auto Add now shows 1000");

  // A STALE version fast-path (the classic browser cache/two-tab situation):
  // the client asks "anything changed since version V200?" — the server must
  // answer "yes" (NOT unchanged) so the dashboard converges to 1000 too.
  const v200 = data200.json.__v;
  const staleFastPath = await request("GET", `/api/data?v=${encodeURIComponent(v200)}`, undefined, cookie);
  assert.equal(staleFastPath.status, 200);
  assert.notEqual(staleFastPath.json.unchanged, true, "the stale version fast-path does NOT report 'unchanged' after the library grew");

  const data1000 = await request("GET", "/api/data", undefined, cookie);
  assert.equal(data1000.json.animes.length, 1000, "the dashboard view now ALSO shows 1000");
  assert.equal(data1000.json.users.length, accountCount1, "the account did NOT vanish when the library grew");

  // ── Phase 3: repeated refreshes + out-of-order versions stay stable ─────
  const currentVersion = data1000.json.__v;
  for (let i = 0; i < 5; i++) {
    const again = await request("GET", `/api/data?v=${encodeURIComponent(currentVersion)}`, undefined, cookie);
    assert.equal(again.json.unchanged, true, "the CURRENT version fast-path is 'unchanged'");
    const statusAgain = await request("GET", "/api/auto-add/status");
    assert.equal(statusAgain.json.libraryCount, 1000, "the Auto Add count stays 1000 across refreshes");
  }
  // An out-of-order OLD version arriving late must not resurrect old data:
  const lateOld = await request("GET", `/api/data?v=${encodeURIComponent(v200)}`, undefined, cookie);
  assert.notEqual(lateOld.json.unchanged, true, "a late-arriving old version is still told the data changed");
  const afterLate = await request("GET", "/api/data", undefined, cookie);
  assert.equal(afterLate.json.animes.length, 1000, "the dashboard still shows 1000 after the late old version");

  // ── Phase 4: full RESTART against the same database file ────────────────
  await new Promise((r) => server.close(r));
  writer.close();
  const server2 = await bootServer(dbFile);
  servers.push(server2);

  const dataAfterRestart = await request("GET", "/api/data", undefined, cookie);
  const statusAfterRestart = await request("GET", "/api/auto-add/status");
  assert.equal(dataAfterRestart.json.animes.length, 1000, "the dashboard still shows 1000 after the restart");
  assert.equal(statusAfterRestart.json.libraryCount, 1000, "Auto Add still shows 1000 after the restart");
  assert.equal(dataAfterRestart.json.users.length, accountCount1, "the account still exists after the restart");
  const identity2 = (await request("GET", "/api/health")).json.db.identity;
  assert.equal(identity2, identity1, "the database identity UUID is IDENTICAL across the restart");
  assert.equal(statusAfterRestart.json.version, dataAfterRestart.json.__v, "both screens agree on the data version after the restart");
  // The configured path is reported so an operator can verify the volume.
  const cfg = (await request("GET", "/api/db/config")).json;
  assert.equal(cfg.dbPath, dbFile, "the configured database path is reported");
  assert.equal(cfg.identity, identity1, "the config endpoint reports the same identity");

  // ── Phase 5: a failed DB read is an ERROR, never empty data ─────────────
  // Drop the animes table (simulating catastrophic corruption) — /api/data
  // must answer 503 with a classified error, NOT an empty library, and the
  // account must never look deleted.
  const breaker = createClient({ url: `file:${dbFile}` });
  await breaker.execute("DROP TABLE animes");
  breaker.close();
  const broken = await request("GET", "/api/data", undefined, cookie);
  assert.equal(broken.status, 503, "a failed read is a 503 error");
  assert.equal(broken.json.ok, false);
  assert.ok(broken.json.code, "the error is classified");
  assert.ok(!Array.isArray(broken.json.animes), "the failed read is NOT interpreted as an empty library");
  const statusBroken = await request("GET", "/api/auto-add/status");
  assert.notEqual(statusBroken.json.libraryCount, 0, "the status count is unknown (null) — never a fake 0 — when the read fails");
});

// ─────────────────────────────────────────────────────────────────────────────
//  Database guard: one-time creation, marker protection, refusal to replace
//  (child processes — process.exit(1) must never kill the test runner)
// ─────────────────────────────────────────────────────────────────────────────
function runServerProcess(env, { successSentinel = null, timeoutMs = 15000 } = {}) {
  // Resolves when the process EXITS, or — when a successSentinel is given —
  // as soon as that string appears in the output (the server boots and then
  // listens forever; a successful start must not wait for an exit).
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(projectRoot, "server", "index.js")], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const onData = (d) => {
      out += d.toString();
      if (successSentinel && out.includes(successSentinel)) {
        child.kill("SIGKILL");
        finish({ code: 0, out, sentinelHit: true });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, out, timedOut: true });
    }, timeoutMs);
    child.on("exit", (code) => finish({ code, out, timedOut: false }));
  });
}

test("database guard: explicit one-time creation; missing DB with marker refuses to start", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-guard-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }).catch(() => {}); });
  const dbPath = path.join(dir, "data", "data.db");
  const markerPath = path.join(dir, "data", ".anisaw-db-initialized");

  // 1. No DB, no marker, NO ANISAW_ALLOW_NEW_DB → refuses (exit 1).
  const refused = await runServerProcess({ DB_PATH: dbPath, ANISAW_ALLOW_NEW_DB: "" });
  assert.equal(refused.code, 1, "first start without ANISAW_ALLOW_NEW_DB exits 1");
  assert.ok(/Refusing to start/i.test(refused.out), "the refusal explains itself");

  // 2. With ANISAW_ALLOW_NEW_DB=1 → creates the DB + the marker. The boot
  //    banner prints BEFORE bootstrap() runs, so the sentinel is the
  //    bootstrap-completion log line (the DB + marker exist by then).
  const created = await runServerProcess({ DB_PATH: dbPath, ANISAW_ALLOW_NEW_DB: "1" }, {
    successSentinel: "data.db ready",
  });
  assert.equal(created.sentinelHit, true, "the one-time allowed start boots successfully");
  const marker = JSON.parse(await readFile(markerPath, "utf8"));
  assert.ok(marker.identityId, "the marker records the database identity");
  assert.equal(marker.dbPath, dbPath, "the marker records the database path");

  // 3. Normal restart (DB present, marker present, no flag) → boots fine and
  //    reports the SAME identity as the marker.
  const restarted = await runServerProcess({ DB_PATH: dbPath, ANISAW_ALLOW_NEW_DB: "" }, {
    successSentinel: "data.db ready",
  });
  assert.equal(restarted.sentinelHit, true, "a normal restart with the existing DB boots");
  assert.ok(/DB identity/.test(restarted.out), "the identity is logged at boot");
  const identityInLog = /DB identity ([0-9a-f-]{36})/.exec(restarted.out)?.[1];
  assert.equal(identityInLog, marker.identityId, "the restarted server reads the SAME database identity");

  // 4. THE HOLE THAT STARTED THIS: DB file missing + marker present → the
  //    server REFUSES to start — even with ANISAW_ALLOW_NEW_DB=1 permanently
  //    re-supplied. It must never mint an empty replacement database.
  await rm(dbPath, { force: true });
  const missingWithFlag = await runServerProcess({ DB_PATH: dbPath, ANISAW_ALLOW_NEW_DB: "1" });
  assert.equal(missingWithFlag.code, 1, "missing DB + marker + ALLOW_NEW_DB=1 still exits 1");
  assert.ok(/previously/.test(missingWithFlag.out) && /Refusing to start/i.test(missingWithFlag.out), "the refusal names the marker");

  const missingNoFlag = await runServerProcess({ DB_PATH: dbPath, ANISAW_ALLOW_NEW_DB: "" });
  assert.equal(missingNoFlag.code, 1, "missing DB + marker (no flag) exits 1 too");
});

uninstallFetch();
