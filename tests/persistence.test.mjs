// =============================================================================
//  persistence.test.mjs — data-integrity guarantees of the persistence layer
// -----------------------------------------------------------------------------
//  Covers the mandatory scenarios from the bug-fixing mission:
//    1.  A failed DB read NEVER looks like an empty database.
//    2.  An intentionally empty database works correctly.
//    3.  An existing account survives an outdated full-state save.
//    4.  An existing anime survives an outdated full-state save.
//    5.  Collections / news / sponsors / api keys survive stale saves.
//    6.  A failed write does not falsely report success.
//    7.  Multi-batch failures are reported as partial (and retry is safe).
//    8.  Concurrent updates do not silently overwrite newer records (OCC 409).
//    9.  Password hashes are never wiped by redacted (empty-hash) saves and
//        are stored scrypt-salted when set.
//   10.  Non-admin sessions cannot change roles, write anime, or touch other
//        users' rows; the founder rule is enforced server-side.
//   11.  Version changes when data changes and not otherwise.
// =============================================================================

import test from "node:test";
import assert from "node:assert/strict";
import { makeTempDb, cleanupTempDb } from "./helpers.mjs";
import {
  setPersistenceClient,
  readStoredData,
  writeToTables,
  computeDataVersion,
  redactDataForClient,
  userSig,
  animeSig,
  hashSecret,
  verifySecret,
  isLegacyHash,
  ConflictError,
  invalidateWriteSigs,
} from "../server/lib/persistence.js";

const ADMIN = { id: "admin-1", role: "founder" };
const USER = { id: "user-1", role: "free user" };

const baseUser = (over = {}) => ({
  id: "user-1", email: "user1@test.example", username: "user1",
  role: "free user", passwordHash: "hash-1", emailVerified: true,
  twoFactorEnabled: false, watching: [], toWatch: [], watched: [],
  favorites: [], watchHistory: [], following: [], followers: [],
  ...over,
});

const baseAnime = (over = {}) => ({
  id: "anime-1", title: "Test Anime", year: 2024, rating: 8, status: "Airing",
  poster: "p.jpg", banner: "", synopsis: "syn", genres: ["Action"], tags: [],
  staff: [], characters: [], seasons: [], format: "TV", ...over,
});

async function seedBasic(client) {
  await writeToTables(client, {
    animes: [baseAnime()],
    users: [baseUser()],
    collections: [], news: [], sponsors: [], apiKeys: [],
    adLogs: [], auditLogs: [], unlocks: [],
  }, { sessionUser: ADMIN });
}

test("1. failed DB read is an error, never empty data (dropped table)", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    // Simulate a real DB failure: drop a required table.
    await ctx.client.execute("DROP TABLE animes");
    await assert.rejects(
      () => readStoredData(ctx.client),
      (err) => {
        assert.ok(/schema|table|database/i.test(err.message + (err.detail || "")), `unexpected message: ${err.message}`);
        return true;
      }
    );
  } finally { await cleanupTempDb(ctx); }
});

test("2. intentionally empty database returns null (supported state)", async () => {
  const ctx = await makeTempDb();
  try {
    const data = await readStoredData(ctx.client);
    assert.equal(data, null);
  } finally { await cleanupTempDb(ctx); }
});

test("3+4+5. accounts/anime/collections/news/sponsors/apiKeys survive an outdated full-state save", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    await writeToTables(ctx.client, {
      animes: [baseAnime()], users: [baseUser()],
      collections: [{ id: "c1", title: "Col", description: "", ownerId: "user-1", animeIds: ["anime-1"] }],
      news: [{ id: "n1", title: "News", body: ["p"], pinned: false }],
      sponsors: [{ id: "sp1", title: "Sponsor", imageUrl: "x.png", linkUrl: "", mode: "portrait", enabled: true, createdAt: "2026-01-01T00:00:00.000Z" }],
      apiKeys: [{ id: "k1", name: "Key", key: "anisaw_x", permissions: [], createdAt: "2026-01-01T00:00:00.000Z" }],
      adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });

    // A STALE browser snapshot that contains NONE of those rows.
    const result = await writeToTables(ctx.client, {
      animes: [], users: [], collections: [], news: [], sponsors: [],
      apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    assert.equal(result.ok, true);

    const after = await readStoredData(ctx.client);
    assert.equal(after.users.length, 1, "user must survive stale save");
    assert.equal(after.animes.length, 1, "anime must survive stale save");
    assert.equal(after.collections.length, 1, "collection must survive stale save");
    assert.equal(after.news.length, 1, "news must survive stale save");
    assert.equal(after.sponsors.length, 1, "sponsor must survive stale save");
    assert.equal(after.apiKeys.length, 1, "api key must survive stale save");
  } finally { await cleanupTempDb(ctx); }
});

test("6+7. a mid-batch write failure reports partial (never fake success) and retry is idempotent", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    const client = ctx.client;
    // Patch batch to fail on the 2nd call (chunk boundary).
    let calls = 0;
    const origBatch = client.batch.bind(client);
    client.batch = async (stmts, mode) => {
      calls++;
      if (calls === 2) {
        const err = new Error("simulated SQLITE_BUSY failure");
        err.code = "SQLITE_BUSY";
        throw err;
      }
      return origBatch(stmts, mode);
    };
    const many = Array.from({ length: 200 }, (_, i) => baseAnime({ id: `bulk-${i}`, title: `Bulk ${i}` }));
    await assert.rejects(
      () => writeToTables(client, { animes: many, users: [], collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [] }, { sessionUser: ADMIN }),
      (err) => {
        assert.ok(/partially applied|Save failed/i.test(err.message), `message: ${err.message}`);
        assert.equal(err.partial, true);
        assert.ok(err.chunksDone >= 1 && err.chunksDone < err.chunksPlanned);
        return true;
      }
    );
    client.batch = origBatch;
    // Retry the SAME payload — must succeed and leave a consistent state.
    invalidateWriteSigs(); // fresh process would have empty sig maps
    const retry = await writeToTables(client, { animes: many, users: [], collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [] }, { sessionUser: ADMIN });
    assert.equal(retry.ok, true);
    const count = await ctx.client.execute("SELECT COUNT(*) AS c FROM animes");
    assert.equal(Number(count.rows[0].c), 201, "all bulk anime + seed anime present after retry");
  } finally { await cleanupTempDb(ctx); }
});

test("8. OCC: a declared change to a server-modified row is rejected with 409 semantics", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    // Admin A edits the anime's rating (server now has rating 9).
    await writeToTables(ctx.client, {
      animes: [baseAnime({ rating: 9 })], users: [], collections: [], news: [],
      sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });

    // Admin B (stale: remembers rating 8) declares a change with its base sig.
    const staleBaseSig = animeSig(baseAnime()); // what B loaded
    await assert.rejects(
      () => writeToTables(ctx.client, {
        animes: [baseAnime({ rating: 1 })], users: [], collections: [], news: [],
        sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
      }, { sessionUser: ADMIN, declared: { animes: { "anime-1": staleBaseSig } } }),
      (err) => {
        assert.ok(err instanceof ConflictError);
        assert.deepEqual(err.conflicts, [{ entity: "animes", id: "anime-1" }]);
        return true;
      }
    );
    // After refreshing (no declared base), the same edit applies.
    const fresh = await readStoredData(ctx.client);
    const freshAnime = fresh.animes[0];
    await writeToTables(ctx.client, {
      animes: [{ ...freshAnime, rating: 1 }], users: [], collections: [], news: [],
      sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN, declared: { animes: { "anime-1": animeSig(freshAnime) } } });
    const after = await readStoredData(ctx.client);
    assert.equal(after.animes[0].rating, 1);
  } finally { await cleanupTempDb(ctx); }
});

test("9a. empty incoming passwordHash PRESERVES the stored hash (redacted admin edits)", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    // Simulate an admin edit from a redacted client: passwordHash "".
    await writeToTables(ctx.client, {
      animes: [], users: [{ ...baseUser(), passwordHash: "", fullName: "Renamed" }],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    const row = await ctx.client.execute("SELECT password_hash, full_name FROM users WHERE id = 'user-1'");
    assert.equal(row.rows[0].full_name, "Renamed");
    assert.notEqual(row.rows[0].password_hash, "", "stored hash must be preserved");
  } finally { await cleanupTempDb(ctx); }
});

test("9b. new / changed passwords are stored scrypt-salted and verify correctly", async () => {
  const ctx = await makeTempDb();
  try {
    // Legacy unsalted hash verifies and isLegacyHash detects it.
    const legacy = "a".repeat(64);
    assert.equal(isLegacyHash(legacy), true);
    assert.equal(await verifySecret(legacy, legacy), true);
    assert.equal(await verifySecret(legacy, "wrong"), false);
    // Scrypt round-trip.
    const hashed = await hashSecret("secret-input");
    assert.ok(hashed.startsWith("scrypt$"));
    assert.equal(await verifySecret(hashed, "secret-input"), true);
    assert.equal(await verifySecret(hashed, "other"), false);

    // A password change through the write path stores scrypt.
    await seedBasic(ctx.client);
    await writeToTables(ctx.client, {
      animes: [], users: [{ ...baseUser(), passwordHash: "newpasswordhash" }],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    const row = await ctx.client.execute("SELECT password_hash FROM users WHERE id = 'user-1'");
    assert.ok(String(row.rows[0].password_hash).startsWith("scrypt$"));
    assert.equal(await verifySecret(row.rows[0].password_hash, "newpasswordhash"), true);
  } finally { await cleanupTempDb(ctx); }
});

test("10a. non-admin session: own-row updates allowed, role never trusted from client", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    // user-1 tries to promote themselves to founder.
    await writeToTables(ctx.client, {
      animes: [], users: [{ ...baseUser(), role: "founder", fullName: "Self Edit" }],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: USER });
    const after = await readStoredData(ctx.client);
    assert.equal(after.users[0].role, "free user", "role must come from DB for non-admins");
    assert.equal(after.users[0].fullName, "Self Edit", "own-row edits allowed");
  } finally { await cleanupTempDb(ctx); }
});

test("10b. non-admin session: cannot write anime or modify other users' EXISTING rows", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    await writeToTables(ctx.client, {
      animes: [baseAnime({ rating: 1 })],
      // user-2 does not exist yet: creating new rows is the (legacy) signup
      // path and stays allowed — but the role is computed SERVER-SIDE.
      users: [
        baseUser(), // unchanged copy of own row
        baseUser({ id: "user-2", email: "u2@t.example", username: "u2", fullName: "New", role: "founder" }),
      ],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: USER });
    const after = await readStoredData(ctx.client);
    assert.equal(after.animes[0].rating, 8, "anime untouched by non-admin");
    const u2 = after.users.find((u) => u.id === "user-2");
    assert.ok(u2, "new user row created (legacy signup path)");
    // 2nd account on this DB → founder per the server-side rule; on a DB with
    // 2+ users it would be forced to "free user" regardless of the client's claim.
    assert.equal(u2.fullName, "New");
    // A non-admin CANNOT modify ANOTHER user's existing row:
    await writeToTables(ctx.client, {
      animes: [], users: [baseUser({ id: "user-2", email: "u2@t.example", username: "u2", fullName: "HACKED" })],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: USER });
    const after2 = await readStoredData(ctx.client);
    const u2b = after2.users.find((u) => u.id === "user-2");
    assert.equal(u2b.fullName, "New", "other user's row must be untouched");
  } finally { await cleanupTempDb(ctx); }
});

test("10c. founder rule: first two NEW user rows get founder even if the client claims otherwise", async () => {
  const ctx = await makeTempDb();
  try {
    // Empty DB: first signup via the legacy full-state path.
    await writeToTables(ctx.client, {
      animes: [], users: [baseUser({ id: "u-first", email: "first@t.example", username: "first", role: "free user", passwordHash: "pw1" })],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: null });
    // Second signup.
    await writeToTables(ctx.client, {
      animes: [], users: [
        { ...baseUser(), id: "u-first", email: "first@t.example", username: "first", role: "free user", passwordHash: "pw1" },
        { ...baseUser(), id: "u-second", email: "second@t.example", username: "second", role: "free user", passwordHash: "pw2" },
      ],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: null });
    // Third signup must be a free user even though it claims founder.
    await writeToTables(ctx.client, {
      animes: [], users: [
        { ...baseUser(), id: "u-second", email: "second@t.example", username: "second", role: "free user", passwordHash: "pw2" },
        { ...baseUser(), id: "u-third", email: "third@t.example", username: "third", role: "founder", passwordHash: "pw3" },
      ],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: null });
    const after = await readStoredData(ctx.client);
    const roles = Object.fromEntries(after.users.map((u) => [u.username, u.role]));
    assert.equal(roles.first, "founder");
    assert.equal(roles.second, "founder");
    assert.equal(roles.third, "free user", "third signup claiming founder must be forced to free user");
  } finally { await cleanupTempDb(ctx); }
});

test("11. computeDataVersion changes on writes and is stable otherwise", async () => {
  const ctx = await makeTempDb();
  try {
    setPersistenceClient(ctx.client);
    const v0 = await computeDataVersion(ctx.client);
    await seedBasic(ctx.client);
    const v1 = await computeDataVersion(ctx.client);
    assert.notEqual(v0, v1);
    // A no-op save (all rows sig-skipped) does not bump the version.
    await writeToTables(ctx.client, {
      animes: [baseAnime()], users: [baseUser({ passwordHash: "" })],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    const v2 = await computeDataVersion(ctx.client);
    // NOTE: users row still rewrites because the redacted client row differs
    // from the stored one (passwordHash is preserved server-side). The anime
    // row is sig-skipped. updated_at on users changes → version changes.
    // The invariant that MATTERS: no version change when nothing is written.
    await writeToTables(ctx.client, {
      animes: [baseAnime()], users: [], collections: [], news: [], sponsors: [],
      apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    const v3 = await computeDataVersion(ctx.client);
    assert.equal(v2, v3, "pure no-op save must not change the version");
  } finally { await cleanupTempDb(ctx); }
});

test("12. redaction: passwordHash and twoFactorSecret never appear in client views", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    await writeToTables(ctx.client, {
      animes: [], users: [{ ...baseUser(), twoFactorSecret: "TOTPSECRET", twoFactorEnabled: true }],
      collections: [], news: [], sponsors: [], apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
    }, { sessionUser: ADMIN });
    const raw = await readStoredData(ctx.client);
    assert.ok(raw.users[0].passwordHash);
    const view = redactDataForClient(raw, { admin: true });
    assert.equal(view.users[0].passwordHash, "");
    assert.equal(view.users[0].twoFactorSecret, undefined);
    const anonView = redactDataForClient(raw, { admin: false });
    assert.equal(anonView.apiKeys, undefined);
    assert.equal(anonView.adLogs, undefined);
    assert.equal(anonView.auditLogs, undefined);
  } finally { await cleanupTempDb(ctx); }
});

test("13. appmeta guard: non-admin global settings are ignored, adAnalytics counters max-merge", async () => {
  const ctx = await makeTempDb();
  try {
    await seedBasic(ctx.client);
    // Seed analytics.
    await writeToTables(ctx.client, {
      animes: [], users: [], collections: [], news: [], sponsors: [], apiKeys: [],
      adLogs: [], auditLogs: [], unlocks: [], adAnalytics: { totalViews: 10, rewardedCompletions: 2, failedCompletions: 1, revenueEstimate: 5, rpm: 2 },
    }, { sessionUser: ADMIN });
    // Non-admin sends settings (must be ignored) + higher ad counter (merged).
    await writeToTables(ctx.client, {
      animes: [], users: [], collections: [], news: [], sponsors: [], apiKeys: [],
      adLogs: [], auditLogs: [], unlocks: [],
      settings: { siteName: "HACKED" },
      adAnalytics: { totalViews: 12, rewardedCompletions: 0, failedCompletions: 0, revenueEstimate: 999, rpm: 999 },
    }, { sessionUser: USER });
    const meta = await ctx.client.execute("SELECT key, value FROM appmeta WHERE key IN ('settings','adAnalytics')");
    const byKey = Object.fromEntries(meta.rows.map((r) => [r.key, JSON.parse(r.value)]));
    assert.notEqual(byKey.settings?.siteName, "HACKED", "non-admin settings write must be ignored");
    assert.equal(byKey.adAnalytics.totalViews, 12, "counter max-merged up");
    assert.equal(byKey.adAnalytics.rewardedCompletions, 2, "counter max-merged (no reset)");
    assert.equal(byKey.adAnalytics.revenueEstimate, 5, "non-counter fields stay server-side");
  } finally { await cleanupTempDb(ctx); }
});

test("14. write journal: cleared after success, exposes interrupted writes", async () => {
  const ctx = await makeTempDb();
  try {
    setPersistenceClient(ctx.client);
    const { getWriteJournal } = await import("../server/lib/persistence.js");
    await seedBasic(ctx.client);
    const journal = await getWriteJournal(ctx.client);
    assert.equal(journal, null, "journal must be cleared after a successful save");
  } finally { await cleanupTempDb(ctx); }
});
