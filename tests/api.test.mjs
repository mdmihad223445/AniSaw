// =============================================================================
//  api.test.mjs — end-to-end HTTP tests against the REAL server
// -----------------------------------------------------------------------------
//  Boots server/index.js (without its default listener) on an ephemeral port
//  with a DISPOSABLE temp database, then covers:
//    • registration races → no duplicates, exactly two founders
//    • login (incl. legacy-hash transparent scrypt upgrade)
//    • anonymous vs authenticated vs admin views of /api/data (redaction)
//    • stale full-state saves cannot delete anything (the accounts-wiped bug)
//    • 409 conflict on declared concurrent edits
//    • explicit deletion endpoints + auth guards (401/403)
//    • deleted accounts' sessions are invalid
//    • version-gated GET /api/data fast path
//    • targeted /api/user/progress + /api/user/favorites
//    • /api/anime pagination + detail
//    • /api/health
//    • auto-add: instant "starting" state, duplicate start rejected
//    • data survives a simulated server restart (new process, same DB file)
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
//  Server harness
// ---------------------------------------------------------------------------
let serverModule = null;
let baseUrl = "";
let dbFile = "";
let tempDir = "";

async function bootServer(dbPath) {
  // Configure BEFORE importing index.js (it resolves DB_PATH/PORT at import).
  process.env.DB_PATH = dbPath;
  process.env.ANISAW_ALLOW_NEW_DB = "1";
  delete process.env.PORT;
  serverModule = await import(`../server/index.js?boot=${Date.now()}-${Math.random()}`);
  const server = serverModule.server;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
  await serverModule.bootstrapApp();
  return server;
}

async function request(method, pathname, body, cookie, extraHeaders = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json, headers: res.headers };
}

const jar = (token) => `anisaw_session=${token}`;

// ---------------------------------------------------------------------------
//  The suite
// ---------------------------------------------------------------------------

test("HTTP end-to-end: full integrity flow", async (t) => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-api-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    await rm(tempDir + "-restarted", { recursive: true, force: true }).catch(() => {});
  });

  // ── Registration races ─────────────────────────────────────────────────
  // v26 FIX: the original version fired all three signups at once and
  // asserted "exactly one succeeds" — but Node commits them in arbitrary
  // order, and the two CONFLICTING bodies (#2 same email, #3 same username)
  // do not conflict with EACH OTHER. When the winner committed last, both
  // duplicates succeeded with no DB invariant broken. The race coverage is
  // kept but made deterministic: commit the winner FIRST, then fire both
  // conflicting signups concurrently — both must lose with 409.
  const EMAIL = "founder1@t.example";
  const PW = "a".repeat(64);
  const winner = await request("POST", "/api/auth/signup", { email: EMAIL, username: "founder1", passwordHash: PW, fingerprint: "fp-1" });
  assert.equal(winner.json?.ok, true, "the first signup succeeds");
  const raced = await Promise.all([
    request("POST", "/api/auth/signup", { email: EMAIL, username: "founder1b", passwordHash: PW, fingerprint: "fp-1" }), // same email
    request("POST", "/api/auth/signup", { email: "other@t.example", username: "founder1", passwordHash: PW, fingerprint: "fp-1" }), // same username
  ]);
  const okCount = raced.filter((r) => r.json?.ok).length;
  assert.equal(okCount, 0, `neither conflicting signup may succeed (got ${okCount})`);
  const dupEmail = raced[0];
  assert.equal(dupEmail.status, 409);
  assert.match(dupEmail.json.error, /already used/i);

  // Second founder + third user.
  const second = await request("POST", "/api/auth/signup", { email: "founder2@t.example", username: "founder2", passwordHash: "b".repeat(64), fingerprint: "fp-2" });
  const third = await request("POST", "/api/auth/signup", { email: "user3@t.example", username: "user3", passwordHash: "c".repeat(64), fingerprint: "fp-3" });
  assert.equal(second.json.user.role, "founder");
  assert.equal(third.json.user.role, "free user");

  // ── Login + legacy hash upgrade ────────────────────────────────────────
  // Insert a user with a LEGACY unsalted sha256 hash directly, then log in.
  const { execSync } = await import("node:child_process");
  const legacyHash = execSync(`node -e "console.log(require('crypto').createHash('sha256').update('legacypw').digest('hex'))"`).toString().trim();
  await serverModule.__insertLegacyUser?.(legacyHash); // optional helper if present
  // (direct SQL via a fresh client instead — keeps index.js unmodified)
  const { createClient } = await import("@libsql/client");
  {
    const c = createClient({ url: `file:${dbFile}` });
    await c.execute({
      sql: `INSERT INTO users (id, email, username, role, password_hash, email_verified, watching, to_watch, watched, favorites, watch_history, following, followers, updated_at)
            VALUES ('legacy-1', 'legacy@t.example', 'legacy', 'free user', ?, 1, '[]','[]','[]','[]','[]','[]','[]', datetime('now'))`,
      args: [legacyHash],
    });
    c.close();
  }
  const legacyLogin = await request("POST", "/api/auth/login", { email: "legacy@t.example", passwordHash: legacyHash, fingerprint: "fp-legacy" });
  assert.equal(legacyLogin.json.ok, true, "legacy unsalted hash must still log in");
  {
    const c = createClient({ url: `file:${dbFile}` });
    const r = await c.execute("SELECT password_hash FROM users WHERE id = 'legacy-1'");
    assert.ok(String(r.rows[0].password_hash).startsWith("scrypt$"), "hash transparently upgraded to scrypt on login");
    c.close();
  }
  const wrongPw = await request("POST", "/api/auth/login", { email: EMAIL, passwordHash: "f".repeat(64), fingerprint: "fp-x" });
  assert.equal(wrongPw.status, 401);

  // ── Redaction: anonymous vs user vs admin views ────────────────────────
  const adminCookie = jar((await request("POST", "/api/auth/login", { email: EMAIL, passwordHash: PW, fingerprint: "fp-admin" })).json.token);
  const userCookie = jar(third.json.token);
  const anonData = await request("GET", "/api/data");
  assert.equal(anonData.status, 200);
  assert.equal(anonData.json.users.every((u) => !u.passwordHash && u.twoFactorSecret === undefined), true, "no secrets for anonymous");
  assert.equal("apiKeys" in anonData.json, false, "apiKeys hidden for anonymous");
  const userData = await request("GET", "/api/data", undefined, userCookie);
  assert.equal("apiKeys" in userData.json, false, "apiKeys hidden for non-admin");
  const adminData = await request("GET", "/api/data", undefined, adminCookie);
  assert.ok(Array.isArray(adminData.json.apiKeys), "apiKeys visible to admin");
  assert.ok(typeof adminData.json.__v === "string", "version attached");

  // ── Stale full-state save cannot delete (accounts-wiped regression) ────
  const before = adminData.json.users.length;
  const staleSave = await request("POST", "/api/data", {
    users: [], animes: [], collections: [], news: [], sponsors: [],
    apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
  }, adminCookie);
  assert.equal(staleSave.json.ok, true);
  const afterStale = await request("GET", "/api/data", undefined, adminCookie);
  assert.equal(afterStale.json.users.length, before, "stale save must NOT delete users");

  // Anonymous full-state save is rejected (auth required).
  const anonSave = await request("POST", "/api/data", { users: [], animes: [] });
  assert.equal(anonSave.status, 401);
  assert.equal(anonSave.json.authRequired, true);

  // ── Admin adds anime; 409 on conflicting concurrent edit ───────────────
  const anime = { id: "a1", title: "Api Test Anime", year: 2024, rating: 7, status: "Airing", poster: "", banner: "", synopsis: "", genres: [], tags: [], staff: [], characters: [], seasons: [], format: "TV" };
  const addAnime = await request("POST", "/api/data", { animes: [anime], users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [] }, adminCookie);
  assert.equal(addAnime.json.ok, true);
  // Second admin session edits the row behind the first one's back.
  const admin2Cookie = jar((await request("POST", "/api/auth/login", { email: "founder2@t.example", passwordHash: "b".repeat(64), fingerprint: "fp-admin2" })).json.token);
  await request("POST", "/api/data", { animes: [{ ...anime, title: "Changed meanwhile" }], users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [] }, admin2Cookie);
  // First admin saves with a DECLARED change based on the stale base.
  const conflict = await request("POST", "/api/data", {
    animes: [{ ...anime, rating: 3 }], users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [],
    __changes: { animes: { a1: "stale-base" } },
  }, adminCookie);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.conflict, true);
  assert.deepEqual(conflict.json.conflicts, [{ entity: "animes", id: "a1" }]);

  // ── Version-gated GET fast path ────────────────────────────────────────
  const version = afterStale.json.__v;
  const changed = await request("GET", "/api/data"); // no version → full
  assert.ok(changed.json.animes);
  const freshVersion = changed.json.__v;
  const unchanged = await request("GET", `/api/data?v=${encodeURIComponent(freshVersion)}`, undefined, adminCookie);
  assert.equal(unchanged.json.unchanged, true, "same version → tiny unchanged response");
  assert.equal("animes" in unchanged.json, false);

  // ── Targeted user endpoints ────────────────────────────────────────────
  const progress = await request("POST", "/api/user/progress", { animeId: "a1", episodeId: "ep-1", progress: 42 }, userCookie);
  assert.equal(progress.json.ok, true);
  const favs = await request("POST", "/api/user/favorites", { animeId: "a1" }, userCookie);
  assert.deepEqual(favs.json.favorites, ["a1"]);
  const noAuthProgress = await request("POST", "/api/user/progress", { animeId: "a1", episodeId: "ep-1" });
  assert.equal(noAuthProgress.status, 401);

  // ── Pagination + detail ────────────────────────────────────────────────
  const page = await request("GET", "/api/anime?page=1&limit=5");
  assert.equal(page.json.ok, true);
  assert.equal(page.json.total >= 1, true);
  assert.equal(page.json.items[0].title, "Changed meanwhile");
  assert.equal("seasons" in page.json.items[0], false, "list items are slim (no seasons)");
  const detail = await request("GET", "/api/anime/a1");
  assert.equal(detail.json.anime.title, "Changed meanwhile");
  assert.ok(Array.isArray(detail.json.anime.seasons), "detail includes seasons");

  // ── Explicit deletions + guards ────────────────────────────────────────
  const anonDelete = await request("POST", "/api/anime/delete", { animeId: "a1" });
  assert.equal(anonDelete.status, 401, "anonymous cannot delete anime");
  const userDelete = await request("POST", "/api/anime/delete", { animeId: "a1" }, userCookie);
  assert.equal(userDelete.status, 403, "non-admin cannot delete anime");
  const adminDelete = await request("POST", "/api/anime/delete", { animeId: "a1" }, adminCookie);
  assert.equal(adminDelete.json.ok, true);
  const gone = await request("GET", "/api/anime/a1");
  assert.equal(gone.status, 404);

  // User deletion invalidates their sessions.
  const victimSignup = await request("POST", "/api/auth/signup", { email: "victim@t.example", username: "victim", passwordHash: "d".repeat(64), fingerprint: "fp-victim" });
  const victimCookie = jar(victimSignup.json.token);
  const victimVerify = await request("POST", "/api/auth/verify", {}, victimCookie);
  assert.equal(victimVerify.json.ok, true);
  const delUser = await request("POST", "/api/user/delete", { userId: victimSignup.json.user.id }, adminCookie);
  assert.equal(delUser.json.ok, true);
  const victimVerify2 = await request("POST", "/api/auth/verify", {}, victimCookie);
  assert.equal(victimVerify2.json.ok, false, "deleted account's session must be invalid");

  // ── Health ─────────────────────────────────────────────────────────────
  const health = await request("GET", "/api/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.db.reachable, true);
  assert.ok(health.json.db.identity, "DB identity present");
  assert.equal(health.json.db.writeJournal.interrupted, false);

  // ── Auto Add: instant state + duplicate-start guard ────────────────────
  const statusBefore = await request("GET", "/api/auto-add/status");
  assert.equal(statusBefore.json.state.running, false);
  assert.equal(statusBefore.json.state.phase, "idle");
  const anonStart = await request("POST", "/api/auto-add/start");
  assert.equal(anonStart.status, 401, "anonymous cannot start the importer");
  const startNoToggle = await request("POST", "/api/auto-add/start", {}, adminCookie);
  assert.equal(startNoToggle.json.ok, false, "refuses while toggle OFF");
  await request("POST", "/api/auto-add/toggle", { enabled: true }, adminCookie);
  const start = await request("POST", "/api/auto-add/start", {}, adminCookie);
  assert.equal(start.json.ok, true);
  assert.equal(start.json.state.running, true, "running flag is set synchronously in the response");
  assert.equal(start.json.state.phase, "starting", "phase is 'starting' immediately (no OFF delay)");
  // An immediate status poll must ALSO see running (the reported bug). By
  // the time this poll lands the engine may legitimately have advanced
  // from "starting" to "fetching" — what must NEVER happen is idle/OFF.
  const statusNow = await request("GET", "/api/auto-add/status");
  assert.equal(statusNow.json.state.running, true);
  assert.ok(["starting", "fetching", "importing", "verifying", "enriching"].includes(statusNow.json.state.phase),
    `immediate poll shows an ACTIVE phase (got ${statusNow.json.state.phase})`);
  // Duplicate start is rejected (no second engine) — it is a no-op that
  // returns the CURRENT (already-running) state, whose phase has advanced.
  const startAgain = await request("POST", "/api/auto-add/start", {}, adminCookie);
  assert.equal(startAgain.json.ok, true);
  assert.equal(startAgain.json.state.running, true, "second start is a no-op — same single engine");
  // Stop it (force) — no network access happens before the first catalog probe.
  await request("POST", "/api/auto-add/stop", { force: true }, adminCookie);
  await request("POST", "/api/auto-add/toggle", { enabled: false }, adminCookie);

  // ── Restart persistence: data survives a new process on the same DB ────
  const finalCount = (await request("GET", "/api/data", undefined, adminCookie)).json.users.length;
  await new Promise((r) => server.close(r));
  // Copy DB to a stable path (WAL sidecars flush on close) and reboot.
  // v26 FIX: the copy target used to be tempDir/restarted — a SUBDIRECTORY
  // of the source, which node:fs cp refuses (ERR_FS_CP_EINVAL). Use a
  // sibling directory instead.
  const stableDir = tempDir + "-restarted";
  const { cp } = await import("node:fs/promises");
  await cp(tempDir, stableDir, { recursive: true });
  const server2module = await import(`../server/index.js?reboot=${Date.now()}-${Math.random()}`);
  // NOTE: same process → DB_PATH already set; re-listen on a new port.
  const server2 = server2module.server;
  await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server2.address().port}`;
  const rebootAdmin = await request("POST", "/api/auth/login", { email: EMAIL, passwordHash: PW, fingerprint: "fp-admin" });
  assert.equal(rebootAdmin.json.ok, true, "founder can log in after restart");
  const rebootData = await request("GET", "/api/data", undefined, jar(rebootAdmin.json.token));
  assert.equal(rebootData.json.users.length, finalCount, "all users survive the restart");
  const rebootAnime = await request("GET", "/api/anime?page=1&limit=50");
  assert.equal(rebootAnime.json.total, 0, "deleted anime stays deleted (no resurrection)");
  await new Promise((r) => server2.close(r));
});
