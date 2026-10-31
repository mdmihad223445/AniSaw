// =============================================================================
//  security-v271.test.mjs — v27.1 security + data-integrity regression suite
// -----------------------------------------------------------------------------
//  Covers the remaining required areas (hermetic — disposable temp DB, the
//  real server on an ephemeral port, offline upstreams only):
//    • A confirmed empty library is never repopulated: after explicit
//      deletion, every read path reports the truth (animes: []) — the server
//      NEVER substitutes cached data (the v28 seedData regression lived in
//      the browser; this pins the server contract the frontend must trust)
//    • A missing explicitly-configured database fails safely at startup
//      (DB_PATH set, file absent, no ANISAW_ALLOW_NEW_DB → exit 1, never a
//      silent new empty database) — tested in a CHILD PROCESS so the
//      process.exit never kills the test runner
//    • Anonymous reads across EVERY public GET endpoint never expose
//      password hashes, 2FA secrets, sessions, or admin-only entities
//    • Anonymous writes are rejected on every mutating endpoint
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { installFetchMock } from "./mocks.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const uninstallFetch = installFetchMock();

// ---------------------------------------------------------------------------
//  Helpers
// ---------------------------------------------------------------------------
let serverModule = null;
let baseUrl = "";
let tempDir = "";
let dbFile = "";

async function bootServer(dbPath, env = {}) {
  process.env.DB_PATH = dbPath;
  process.env.ANISAW_ALLOW_NEW_DB = "1";
  delete process.env.PORT;
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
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
  return { status: res.status, json, headers: res.headers, text: await res.text().catch(() => "") };
}

const jar = (token) => `anisaw_session=${token}`;

// A secret-looking value that must never appear in any client-visible response.
const SECRET_MARKERS = ["password_hash", "passwordHash", "twoFactorSecret", "two_factor_secret", "scrypt$", "anisaw_session="];

function scanForSecrets(obj, depth = 0) {
  const hits = [];
  if (depth > 8 || obj == null) return hits;
  if (typeof obj === "string") {
    for (const marker of SECRET_MARKERS) {
      if (marker === "passwordHash") continue; // key check below; value check: empty string is the redacted form
      if (obj.includes(marker)) hits.push(marker);
    }
    return hits;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) hits.push(...scanForSecrets(item, depth + 1));
    return hits;
  }
  if (typeof obj === "object") {
    for (const [key, value] of Object.entries(obj)) {
      if ((key === "passwordHash" && String(value ?? "") !== "") || key === "password_hash") hits.push(`nonempty ${key}`);
      if (key === "twoFactorSecret" && value != null) hits.push("twoFactorSecret present");
      hits.push(...scanForSecrets(value, depth + 1));
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
//  The suite
// ---------------------------------------------------------------------------
test("empty library stays empty on every read path (no cache resurrection)", async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-sec-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  try {
    // Founder + a user.
    const EMAIL = "sec@t.example";
    const PW = "s".repeat(64);
    const founder = await request("POST", "/api/auth/signup", { email: EMAIL, username: "secfounder", passwordHash: PW, fingerprint: "fp-sec" });
    assert.equal(founder.json.ok, true);
    const adminCookie = jar((await request("POST", "/api/auth/login", { email: EMAIL, passwordHash: PW, fingerprint: "fp-sec" })).json.token);
    const signup2 = await request("POST", "/api/auth/signup", { email: "sec2@t.example", username: "secuser", passwordHash: "t".repeat(64), fingerprint: "fp-sec2" });
    const userCookie = jar(signup2.json.token);

    // Admin adds two anime (the "populated" state the browser caches).
    const add = await request("POST", "/api/data", {
      animes: [
        { id: "a1", title: "Cache Bait Alpha", year: 2024, rating: 7, status: "Finished", poster: "", banner: "", synopsis: "", genres: [], tags: [], staff: [], characters: [], seasons: [], format: "TV" },
        { id: "a2", title: "Cache Bait Beta", year: 2023, rating: 8, status: "Finished", poster: "", banner: "", synopsis: "", genres: [], tags: [], staff: [], characters: [], seasons: [], format: "TV" },
      ],
      users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [],
    }, adminCookie);
    assert.equal(add.json.ok, true);
    const populated = await request("GET", "/api/data");
    assert.equal(populated.json.animes.length, 2, "library populated");

    // Explicit, authorized deletion of BOTH titles (the confirmed-empty state).
    const del = await request("POST", "/api/anime/delete-bulk", { animeIds: ["a1", "a2"] }, adminCookie);
    assert.equal(del.json.ok, true, "bulk delete accepted");

    // EVERY read path must now report the truth: zero anime. If the server
    // ever substituted cached data (the v28 browser regression), the deleted
    // titles would reappear here and feed back into the DB on the next save.
    const data = await request("GET", "/api/data");
    assert.equal(data.status, 200);
    assert.deepEqual(data.json.animes.map((a) => a.id), [], "GET /api/data reports the empty library");
    const list = await request("GET", "/api/anime?page=1&limit=50");
    assert.equal(list.json.ok, true);
    assert.equal(list.json.total, 0, "GET /api/anime reports total 0");
    assert.deepEqual(list.json.items, [], "GET /api/anime lists nothing");
    const gone1 = await request("GET", "/api/anime/a1");
    assert.equal(gone1.status, 404, "deleted title is gone (a1)");
    const gone2 = await request("GET", "/api/anime/a2");
    assert.equal(gone2.status, 404, "deleted title is gone (a2)");
    const nonAdmin = await request("GET", "/api/data", undefined, userCookie);
    assert.deepEqual(nonAdmin.json.animes, [], "non-admin view also empty");
    // A STALE full-state save from the old cached library (both titles back,
    // no declarations) must not resurrect them either — upsert-only semantics
    // cannot delete, but the deleted rows must not come back via the client.
    const stale = await request("POST", "/api/data", {
      animes: [
        { id: "a1", title: "Cache Bait Alpha", year: 2024, rating: 7, status: "Finished", poster: "", banner: "", synopsis: "", genres: [], tags: [], staff: [], characters: [], seasons: [], format: "TV" },
      ],
      users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [],
    }, adminCookie);
    assert.equal(stale.json.ok, true, "an upsert of a previously deleted title is allowed (admin re-add)");
    const after = await request("GET", "/api/anime?page=1&limit=50");
    assert.equal(after.json.total, 1, "only the explicitly re-added title exists");
    assert.equal(after.json.items[0].id, "a1");
  } finally {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("anonymous reads across every public GET endpoint expose no secrets", async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-sec2-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  try {
    // Seed a user WITH a 2FA secret + password hash directly (worst case).
    const { createClient } = await import("@libsql/client");
    {
      const c = createClient({ url: `file:${dbFile}` });
      await c.execute({
        sql: `INSERT INTO users (id, email, username, role, password_hash, two_factor_enabled, two_factor_secret, email_verified, watching, to_watch, watched, favorites, watch_history, following, followers, updated_at)
              VALUES ('sec-1', 'anon@t.example', 'anonuser', 'founder', 'scrypt$16384$8$1$deadbeef$cafe', 1, 'JBSWY3DPEHPK3PXPSECRET', 1, '[]','[]','[]','[]','[]','[]','[]', datetime('now'))`,
        args: [],
      });
      await c.execute({
        sql: `INSERT INTO user_sessions (token, user_id, expires_at) VALUES ('session-secret-token-xyz', 'sec-1', datetime('now', '+30 days'))`,
        args: [],
      });
      c.close();
    }

    const publicGets = [
      "/api/data",
      "/api/data?v=whatever",
      "/api/anime?page=1&limit=10",
      "/api/health",
      "/api/auto-add/status",
      "/api/site/manifest.json",
    ];
    for (const pathname of publicGets) {
      const res = await request("GET", pathname);
      // Some endpoints may 404/401 legitimately — but whatever they return
      // must never contain a secret.
      const body = res.text || "";
      for (const marker of SECRET_MARKERS) {
        if (marker === "passwordHash" || marker === "scrypt$") {
          assert.ok(!body.includes(marker), `${pathname} must not leak ${marker}`);
        } else {
          assert.ok(!body.includes(marker), `${pathname} must not leak ${marker}`);
        }
      }
      if (res.json) {
        const hits = scanForSecrets(res.json);
        assert.deepEqual(hits, [], `${pathname} response carries no secret fields (found ${hits.join(", ")})`);
      }
    }

    // The data view for anonymous visitors: users visible but redacted, and
    // no admin-only entities.
    // v27.2 PRIVACY: other users' EMAILS are no longer exposed to anonymous
    // (or non-admin, non-self) viewers — the row carries a stable placeholder
    // instead. Find the row by its PUBLIC field (username) and verify the
    // private fields are gone.
    const data = await request("GET", "/api/data");
    assert.equal(data.status, 200);
    const user = data.json.users.find((u) => u.username === "anonuser");
    assert.ok(user, "the user row itself is public profile data");
    assert.ok(!String(user.email || "").includes("anon@t.example"), "v27.2: the real email is NOT exposed to anonymous viewers");
    assert.ok(/^anon-[0-9a-f]+@users\.anisaw\.local$/.test(String(user.email || "")), "the redacted email is a stable per-user placeholder");
    assert.equal(user.passwordHash, "", "passwordHash is empty string (redacted), never the stored hash");
    assert.equal(user.twoFactorSecret, undefined, "twoFactorSecret is stripped entirely");
    assert.deepEqual(user.watchHistory ?? [], [], "v27.2: watch history is not exposed for other users");
    assert.equal("apiKeys" in data.json, false, "apiKeys hidden from anonymous");
    assert.equal("adLogs" in data.json, false, "adLogs hidden from anonymous");
    assert.equal("auditLogs" in data.json, false, "auditLogs hidden from anonymous");

    // Admin sessions are never exposed to anonymous callers.
    const body = data.text;
    assert.ok(!body.includes("session-secret-token-xyz"), "session tokens never appear in responses");

    // The 2FA secret never appears anywhere.
    assert.ok(!body.includes("JBSWY3DPEHPK3PXPSECRET"), "the raw 2FA secret never appears");
  } finally {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("anonymous writes are rejected on every mutating endpoint (accounts exist)", async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-sec3-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  try {
    const EMAIL = "sec3@t.example";
    const PW = "z".repeat(64);
    await request("POST", "/api/auth/signup", { email: EMAIL, username: "sec3founder", passwordHash: PW, fingerprint: "fp-3" });

    const mutations = [
      ["POST", "/api/data", { animes: [{ id: "evil", title: "Evil", genres: [], tags: [], staff: [], characters: [], seasons: [] }], users: [] }],
      ["POST", "/api/anime/delete", { animeId: "x" }],
      ["POST", "/api/anime/delete-bulk", { animeIds: ["x"] }],
      ["POST", "/api/anime/delete-all", {}],
      ["POST", "/api/auto-add/toggle", { enabled: true }],
      ["POST", "/api/auto-add/genres", { genres: ["Hentai"] }],
      ["POST", "/api/auto-add/start", {}],
      ["POST", "/api/auto-add/stop", { force: true }],
      ["POST", "/api/auto-add/clear-resume", {}],
      ["POST", "/api/auto-add/clear-library", {}],
      ["POST", "/api/auto-add/logs/clear", {}],
      ["POST", "/api/ani-ai/add-batch", { count: 5 }],
      ["POST", "/api/ani-ai/command", { text: "add 10 anime" }],
      ["POST", "/api/ani-ai/stop", { force: true }],
      ["POST", "/api/ani-ai/chat/clear", {}],
      ["POST", "/api/auto-add/manual", { title: "Evil Title" }],
      ["POST", "/api/user/progress", { animeId: "a", episodeId: "e1", progress: 10 }],
      ["POST", "/api/user/favorites", { animeId: "a" }],
      // v27.1 SECURITY FIX regression coverage: the device/session endpoints
      // used to trust the body's userId with no session check.
      ["POST", "/api/user/device/mac", { userId: "sec3founder-not-this-id", fingerprint: "fp", mac: "00:00:00:00:00:00" }],
      ["POST", "/api/user/devices/logout-others", { userId: "sec3founder-not-this-id", fingerprint: "fp" }],
      // v27.1: upstream proxies + probes are admin-gated now.
      ["POST", "/api/anilist", { query: "query { __typename }" }],
      ["POST", "/api/jikan", { path: "/anime" }],
      ["POST", "/api/anime/validate", { animeId: "x" }],
      ["GET", "/api/megaplay/probe?malId=20&ep=1&lang=sub", undefined],
      ["GET", "/api/megaplay/count?malId=20&lang=sub", undefined],
    ];
    for (const [method, pathname, body] of mutations) {
      const res = await request(method, pathname, body);
      assert.ok(res.status === 401 || res.status === 403,
        `${method} ${pathname} anonymous → 401/403 (got ${res.status})`);
      assert.equal(res.json?.ok !== true, true, `${method} ${pathname} anonymous → not ok`);
    }

    // A permitted (non-admin) user cannot touch other users' protected rows
    // or start engine work. NOTE: the first TWO signups become FOUNDERS
    // (admins) — the non-admin tester must be the THIRD account.
    await request("POST", "/api/auth/signup", { email: "sec3founder2@t.example", username: "sec3founder2", passwordHash: "w".repeat(64), fingerprint: "fp-2" });
    const thirdSignup = await request("POST", "/api/auth/signup", { email: "sec3user@t.example", username: "sec3user", passwordHash: "y".repeat(64), fingerprint: "fp-u" });
    assert.equal(thirdSignup.json.user.role, "free user", "the third account is a non-admin (the first two are founders)");
    const userCookie = jar(thirdSignup.json.token);
    const founderLogin = await request("POST", "/api/auth/login", { email: EMAIL, passwordHash: PW, fingerprint: "fp-3" });
    const founderId = founderLogin.json.user.id;
    const asUser = await request("POST", "/api/data", {
      users: [{ id: founderId, email: "hax@t.example", username: "hax", passwordHash: "newhash" }],
      animes: [{ id: "evil2", title: "Evil 2", genres: [], tags: [], staff: [], characters: [], seasons: [] }],
    }, userCookie);
    assert.equal(asUser.json.ok, true, "the save itself succeeds (guarded rows are simply ignored)");
    assert.ok(Array.isArray(asUser.json.guarded) && asUser.json.guarded.length > 0, "the protected rows are reported as guarded");
    assert.ok(asUser.json.guarded.some((g) => g.entity === "users" && g.id === founderId), "the founder's row is guarded");
    assert.ok(asUser.json.guarded.some((g) => g.entity === "animes"), "the anime write is guarded");
    const dataAfter = await request("GET", "/api/data");
    assert.ok(!dataAfter.json.animes.some((a) => a.id === "evil2"), "non-admin anime write was guarded (not persisted)");
    const founderStill = dataAfter.json.users.find((u) => u.id === founderId);
    assert.equal(founderStill.username, "sec3founder", "the founder's username was NOT overwritten by another user's save");
    const userStart = await request("POST", "/api/auto-add/start", {}, userCookie);
    assert.equal(userStart.status, 403, "non-admin cannot start the importer");

    // v27.1: a logged-in user may update their OWN device MAC and revoke
    // their OWN sessions — but never another user's (the 403 path).
    const myMac = await request("POST", "/api/user/device/mac", { userId: thirdSignup.json.user.id, fingerprint: "fp-u", mac: "AA:BB:CC:DD:EE:FF" }, userCookie);
    assert.equal(myMac.json.ok, true, "own-device MAC update allowed for the session user");
    const otherMac = await request("POST", "/api/user/device/mac", { userId: "sec3founder-not-this-id", fingerprint: "fp", mac: "00:00:00:00:00:00" }, userCookie);
    assert.equal(otherMac.status, 403, "another user's device cannot be touched (403)");
    const otherLogout = await request("POST", "/api/user/devices/logout-others", { userId: "sec3founder-not-this-id", fingerprint: "fp" }, userCookie);
    assert.equal(otherLogout.status, 403, "another user's sessions cannot be revoked (403)");
  } finally {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("first-install bootstrap: anonymous save WRITES when zero users exist, 401s afterwards", async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-sec4-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  try {
    // v27.1 FIX regression: the documented first-install anonymous save used
    // to guard every row yet answer ok:true (it silently wrote NOTHING).
    const bootstrap = await request("POST", "/api/data", {
      animes: [{ id: "first-1", title: "First Install Anime", year: 2024, rating: 7, status: "Finished", poster: "", banner: "", synopsis: "", genres: [], tags: [], staff: [], characters: [], seasons: [], format: "TV" }],
      users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [],
    });
    assert.equal(bootstrap.json.ok, true, "bootstrap save accepted");
    assert.equal(bootstrap.json.animeWritten, 1, "the first-install save actually WROTE the anime row (v27.1 fix)");
    const data = await request("GET", "/api/data");
    assert.equal(data.json.animes.length, 1, "the row is readable afterwards");
    // The founder rule still applies server-side in bootstrap mode: a
    // bootstrap save with user rows gets server-computed roles + hashed
    // passwords (client roles are never trusted).
    const withUsers = await request("POST", "/api/data", {
      users: [{ id: "boot-1", email: "boot@t.example", username: "boot", role: "owner", passwordHash: "boot".repeat(8) }],
      animes: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [],
    });
    assert.equal(withUsers.json.ok, true);
    const afterUsers = await request("GET", "/api/data");
    // v27.2 PRIVACY: an ANONYMOUS viewer sees the public profile only — find
    // the row by username (emails are redacted to placeholders now).
    const bootUser = afterUsers.json.users.find((u) => u.username === "boot");
    assert.ok(bootUser, "the bootstrap user row was written");
    assert.equal(bootUser.role, "founder", "the client's claimed 'owner' role was overridden by the server founder rule");
    assert.equal(bootUser.passwordHash, "", "the response is redacted");
    // Once ANY user exists, anonymous saves are locked out again.
    const locked = await request("POST", "/api/data", { animes: [{ id: "second", title: "Nope" }], users: [] });
    assert.equal(locked.status, 401, "anonymous saves locked once accounts exist");
    assert.equal(locked.json.authRequired, true);
  } finally {
    await new Promise((r) => server.close(r));
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
//  Missing explicitly-configured DB → refuses to start (child process — the
//  guard calls process.exit(1), which must never kill the test runner).
// ---------------------------------------------------------------------------
test("a missing explicitly-configured database fails safely at startup", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-missing-"));
  const missingDb = path.join(dir, "does-not-exist", "data.db");
  const child = spawn(process.execPath, [path.join(projectRoot, "server", "index.js")], {
    env: {
      ...process.env,
      DB_PATH: missingDb,
      ANISAW_ALLOW_NEW_DB: "",
      PORT: "0",
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve("timeout"); }, 20000);
    child.on("exit", (c) => { clearTimeout(timer); resolve(c); });
  });
  try {
    assert.notEqual(code, "timeout", "the server exits promptly instead of hanging");
    assert.equal(code, 1, `exit code 1 (got ${code})`);
    assert.match(out, /FATAL: DB_PATH is configured but the database file does not exist/, "the FATAL guard fired");
    assert.match(out, /Refusing to start with a new empty database/, "the refusal reason is logged");
    // And it did NOT create the file (no silent empty database).
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(missingDb), false, "no new empty database was silently created");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    uninstallFetch();
  }
});
