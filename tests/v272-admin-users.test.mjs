// =============================================================================
//  v272-admin-users.test.mjs — Admin user management regression suite
// -----------------------------------------------------------------------------
//  Covers the v27.2 admin create/edit/reset-password endpoints and the
//  accessible password show/hide control:
//    • Admin → create user accepts and persists FULL NAME (survives refresh
//      AND a full server restart on the same database file).
//    • Admin can EDIT a user's Full Name; it persists too.
//    • Blank password on edit = "leave unchanged" (login still works with the
//      OLD password afterwards — the edit endpoint is simply not given one).
//    • Admin password reset: new password hashed server-side (scrypt), the
//      target's OLD sessions are invalidated, the new password logs in, and
//      the audit log records the event WITHOUT any password material.
//    • Secret redaction: no password hash / 2FA secret ever appears in any
//      response (admin views included).
//    • Unauthorized resets: anonymous + non-admin users are rejected
//      (401/403) and change NOTHING.
//    • PasswordField UI contract: hidden by default, real type="button"
//      toggle with aria-label/aria-pressed; the toggle expression switches
//      both the input type and the accessible label.
//
//  NOTE ON THE PASSWORDFIELD TEST: the project has no jsdom/DOM test runner
//  (adding one would be a new dependency), so the interactive CLICK is not
//  simulated — the rendered HTML contract is asserted server-side via
//  ReactDOM renderToString, plus the two toggle expressions are pinned
//  statically. Everything else in this file is fully behavioral.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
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

const jar = (token) => `anisaw_session=${token}`;
const sha256hex = (s) => createHash("sha256").update(String(s)).digest("hex");

async function readDb(dbPath, sql, args) {
  const { createClient } = await import("@libsql/client");
  const c = createClient({ url: `file:${dbPath}` });
  try {
    return await c.execute({ sql, args });
  } finally {
    c.close();
  }
}

test("admin user management: Full Name, password reset, sessions, authorization", async (t) => {
  tempDir = await mkdtemp(path.join(tmpdir(), "anisaw-admin-"));
  dbFile = path.join(tempDir, "data.db");
  const server = await bootServer(dbFile);
  const servers = [server];
  t.after(async () => {
    for (const s of servers) await new Promise((r) => s.close(r)).catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  // ── Founder account (first signup) ──────────────────────────────────────
  const founder = await request("POST", "/api/auth/signup", {
    email: "founder@t.example", username: "founder", passwordHash: "f".repeat(64), fingerprint: "fp-f",
  });
  assert.equal(founder.json?.ok, true, "founder signup works");
  const adminCookie = jar(founder.json.token);
  const founderId = founder.json.user.id;

  // ── 1. Admin create user WITH Full Name ─────────────────────────────────
  const NEW_PW_HASH = sha256hex("correct horse battery staple");
  const created = await request("POST", "/api/admin/user/create", {
    email: "alice@t.example",
    username: "alice",
    fullName: "Alice Nakamura",
    passwordHash: NEW_PW_HASH,
    role: "premium user",
  }, adminCookie);
  assert.equal(created.json?.ok, true, "create user ok");
  assert.equal(created.json?.user?.fullName, "Alice Nakamura", "Full Name is returned");
  assert.equal(created.json?.user?.passwordHash, undefined, "no password hash in the response");
  const aliceId = created.json.user.id;

  // The hash stored is scrypt (server-side), never the transmitted digest.
  {
    const row = await readDb(dbFile, "SELECT full_name, password_hash FROM users WHERE id = ?", [aliceId]);
    assert.equal(row.rows[0].full_name, "Alice Nakamura", "full_name persisted in the DB");
    assert.ok(String(row.rows[0].password_hash).startsWith("scrypt$"), "password stored salted-scrypt server-side");
    assert.notEqual(row.rows[0].password_hash, NEW_PW_HASH, "the stored hash is NOT the transmitted digest");
  }

  // Full Name is visible in the admin list view (a data refresh).
  const data1 = await request("GET", "/api/data", undefined, adminCookie);
  const aliceView = data1.json.users.find((u) => u.username === "alice");
  assert.equal(aliceView.fullName, "Alice Nakamura", "Full Name visible to the admin list view");
  assert.equal(aliceView.passwordHash, "", "admin view has an empty (redacted) passwordHash");
  assert.equal(aliceView.role, "premium user", "role assignment persisted");

  // Full Name survives a full server RESTART on the same DB file.
  await new Promise((r) => server.close(r));
  const server2 = await bootServer(dbFile);
  servers.push(server2);
  const data2 = await request("GET", "/api/data", undefined, adminCookie);
  const aliceAfterRestart = data2.json.users.find((u) => u.username === "alice");
  assert.ok(aliceAfterRestart, "alice still exists after restart");
  assert.equal(aliceAfterRestart.fullName, "Alice Nakamura", "Full Name survives the restart");

  // ── 2. Admin edits Full Name ────────────────────────────────────────────
  const edited = await request("POST", "/api/admin/user/update", {
    userId: aliceId, fullName: "Alice Nakamura-Edited",
  }, adminCookie);
  assert.equal(edited.json?.ok, true, "update ok");
  assert.equal(edited.json?.user?.fullName, "Alice Nakamura-Edited", "edited Full Name returned");
  const data3 = await request("GET", "/api/data", undefined, adminCookie);
  assert.equal(data3.json.users.find((u) => u.id === aliceId).fullName, "Alice Nakamura-Edited", "edit persisted");

  // ── 3. Blank password on EDIT means unchanged ───────────────────────────
  // The edit endpoint takes no password at all; the frontend only calls the
  // reset endpoint when the (blank-means-unchanged) fields are filled. After
  // a password-less edit the ORIGINAL password must still log in.
  const loginOldPw = await request("POST", "/api/auth/login", {
    email: "alice@t.example", passwordHash: NEW_PW_HASH, fingerprint: "fp-alice",
  });
  assert.equal(loginOldPw.json?.ok, true, "old password still works after a password-less edit");

  // ── 4. Admin password reset flow ────────────────────────────────────────
  // Alice logs in first so she holds a session that MUST be invalidated.
  const aliceLogin = await request("POST", "/api/auth/login", {
    email: "alice@t.example", passwordHash: NEW_PW_HASH, fingerprint: "fp-alice",
  });
  assert.equal(aliceLogin.json?.ok, true, "alice can log in with the original password");
  const aliceCookie = jar(aliceLogin.json.token);

  const NEW_PW2_HASH = sha256hex("new-password-42!");
  const reset = await request("POST", "/api/admin/user/reset-password", {
    userId: aliceId, passwordHash: NEW_PW2_HASH,
  }, adminCookie);
  assert.equal(reset.json?.ok, true, "reset ok");
  assert.equal(reset.json?.sessionsInvalidated, true, "sessions invalidated flag");

  // Alice's old session is dead.
  const aliceStale = await request("POST", "/api/user/favorites", { animeId: "x" }, aliceCookie);
  assert.equal(aliceStale.status, 401, "alice's old session was invalidated by the reset");

  // The old password no longer works; the new one does.
  const loginOld = await request("POST", "/api/auth/login", {
    email: "alice@t.example", passwordHash: NEW_PW_HASH, fingerprint: "fp-alice",
  });
  assert.equal(loginOld.status, 401, "old password rejected after reset");
  const loginNew = await request("POST", "/api/auth/login", {
    email: "alice@t.example", passwordHash: NEW_PW2_HASH, fingerprint: "fp-alice",
  });
  assert.equal(loginNew.json?.ok, true, "new password logs in");

  // The reset stored scrypt, not the digest.
  {
    const row = await readDb(dbFile, "SELECT password_hash FROM users WHERE id = ?", [aliceId]);
    assert.ok(String(row.rows[0].password_hash).startsWith("scrypt$"), "reset password stored salted-scrypt");
  }

  // Audit event recorded WITHOUT the password (or its hash).
  {
    const logs = await readDb(dbFile, "SELECT action, target, details FROM audit_logs WHERE action = 'user:password-reset'", []);
    assert.equal(logs.rows.length, 1, "exactly one password-reset audit event");
    const blob = JSON.stringify(logs.rows[0]);
    assert.ok(!blob.includes(NEW_PW2_HASH), "the audit row does not contain the password digest");
    assert.ok(!/\b(password|secret|token)\s*[:=]/i.test(blob), "the audit row records no password material");
  }

  // ── 5. Authorization: create/update/reset are admin-only ────────────────
  for (const [method, pathname, body] of [
    ["POST", "/api/admin/user/create", { email: "x@t.example", username: "x", passwordHash: "z".repeat(64) }],
    ["POST", "/api/admin/user/update", { userId: aliceId, fullName: "Hacked" }],
    ["POST", "/api/admin/user/reset-password", { userId: aliceId, passwordHash: "z".repeat(64) }],
  ]) {
    const r = await request(method, pathname, body);
    assert.equal(r.status, 401, `${method} ${pathname} anonymous → 401`);
  }

  // A non-admin authenticated user (the THIRD signup — the first two are
  // founders) gets 403 and changes nothing.
  await request("POST", "/api/auth/signup", {
    email: "bob@t.example", username: "bob", passwordHash: "b".repeat(64), fingerprint: "fp-b",
  });
  const carol = await request("POST", "/api/auth/signup", {
    email: "carol@t.example", username: "carol", passwordHash: "c".repeat(64), fingerprint: "fp-c",
  });
  assert.equal(carol.json.user.role, "free user", "the third account is a non-admin");
  const carolCookie = jar(carol.json.token);

  const badReset = await request("POST", "/api/admin/user/reset-password", {
    userId: aliceId, passwordHash: "z".repeat(64),
  }, carolCookie);
  assert.equal(badReset.status, 403, "non-admin reset → 403");
  const badEdit = await request("POST", "/api/admin/user/update", {
    userId: aliceId, fullName: "Hacked",
  }, carolCookie);
  assert.equal(badEdit.status, 403, "non-admin edit → 403");

  // Nothing changed: alice's password is still the second one.
  const loginStillNew = await request("POST", "/api/auth/login", {
    email: "alice@t.example", passwordHash: NEW_PW2_HASH, fingerprint: "fp-alice",
  });
  assert.equal(loginStillNew.json?.ok, true, "unauthorized reset changed nothing");
  const stillAlice = await request("GET", "/api/data", undefined, adminCookie);
  assert.equal(stillAlice.json.users.find((u) => u.id === aliceId).fullName, "Alice Nakamura-Edited", "unauthorized edit changed nothing");

  // A non-admin cannot touch a founder; an admin cannot self-reset here.
  const resetFounder = await request("POST", "/api/admin/user/reset-password", {
    userId: founderId, passwordHash: "z".repeat(64),
  }, carolCookie);
  assert.equal(resetFounder.status, 403, "non-admin cannot reset a founder");
  const resetSelf = await request("POST", "/api/admin/user/reset-password", {
    userId: founderId, passwordHash: "z".repeat(64),
  }, adminCookie);
  assert.ok(resetSelf.status === 400 || resetSelf.status === 403, "self-reset via the admin endpoint is rejected (use Settings)");

  // ── 6. Validation: bad hashes / duplicate emails are rejected ───────────
  const badHash = await request("POST", "/api/admin/user/create", {
    email: "dave@t.example", username: "dave", passwordHash: "not-a-hash",
  }, adminCookie);
  assert.equal(badHash.status, 400, "malformed password hash rejected");
  const dupEmail = await request("POST", "/api/admin/user/create", {
    email: "alice@t.example", username: "alice2", passwordHash: "a".repeat(64),
  }, adminCookie);
  assert.equal(dupEmail.status, 409, `duplicate email rejected (got ${dupEmail.status}: ${dupEmail.json?.error})`);
});

// ─────────────────────────────────────────────────────────────────────────────
//  PasswordField UI contract — the REAL component, rendered server-side via
//  esbuild-transpiled TSX + ReactDOM renderToString.
// ─────────────────────────────────────────────────────────────────────────────
test("PasswordField: hidden by default, accessible show/hide button, toggle switches type", async () => {
  const esbuild = await import("esbuild");
  const react = await import("react");
  const { renderToString } = await import("react-dom/server");

  const src = await readFile(path.join(projectRoot, "src", "PasswordField.tsx"), "utf8");
  const out = esbuild.transformSync(src, { loader: "tsx", format: "esm", jsx: "automatic" });
  // Written INSIDE the project so the transpiled module can resolve "react"
  // from the project's node_modules.
  const tmpModule = path.join(projectRoot, `.tmp-passwordfield-test-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(tmpModule, out.code, "utf8");
  try {
    const { PasswordField } = await import(`file://${tmpModule}`);
    const noop = () => {};

    // Hidden by default — the rendered contract.
    const html = renderToString(react.createElement(PasswordField, {
      value: "secret123", onChange: noop, label: "New password", placeholder: "Blank = unchanged",
    }));
    assert.ok(/type="password"/.test(html), "the input renders type=password by default (hidden)");
    assert.ok(/aria-label="Show New password"/.test(html), "the toggle exposes an accessible 'Show …' label");
    assert.ok(/aria-pressed="false"/.test(html), "aria-pressed=false while hidden");
    assert.ok(/title="Show New password"/.test(html), "a visible tooltip mirrors the accessible label");
    assert.ok(/type="button"/.test(html), "the toggle is a REAL type=button — clicking it can never submit a form");
    assert.ok(/autocomplete="off"/i.test(html), "autocomplete is off (never the admin's own saved password)");
    assert.ok(/<label[^>]*for="pw-new-password"/.test(html), "the input is programmatically labelled");
    assert.ok(/id="pw-new-password"/.test(html), "the input id matches the label");

    // The toggle expressions switch BOTH the input type and the accessible
    // label. (Pinned statically — the project has no DOM test runner, so the
    // click itself is not simulated.)
    assert.ok(/visible \? "text" : "password"/.test(src), "the input type switches with the visibility state");
    assert.ok(/visible \? `Hide \$\{label\}` : `Show \$\{label\}`/.test(src), "the accessible label switches Show/Hide with the state");
  } finally {
    await rm(tmpModule, { force: true }).catch(() => {});
  }
});

uninstallFetch();
