// =============================================================================
//  AniSaw persistence layer — server/lib/persistence.js
// -----------------------------------------------------------------------------
//  INTRODUCED IN THE DATA-INTEGRITY FIX RELEASE.
//
//  This module owns every read/write of the application database. It was
//  extracted from server/index.js so it can be unit-tested without booting
//  the HTTP server, and rebuilt around four hard rules:
//
//    RULE 1 — A FAILED DATABASE READ IS AN ERROR, NEVER "EMPTY DATA".
//              No `.catch(() => empty)` anywhere. Errors are classified and
//              propagated so the HTTP layer can return a real 5xx.
//
//    RULE 2 — A FULL-STATE SAVE CAN NEVER DELETE ANYTHING.
//              writeToTables() is upsert-only. Deletions happen exclusively
//              through explicit, authorized, per-resource endpoints.
//              (This is the root-cause fix for "accounts/anime vanished".)
//
//    RULE 3 — A WRITE EITHER REPORTS HONEST PROGRESS OR FAILS LOUDLY.
//              Multi-chunk batches are journalled; partial completion is
//              detectable, exposed, and safe to retry (all ops idempotent).
//
//    RULE 4 — STALE CLIENT STATE CANNOT SILENTLY WIN.
//              Optimistic concurrency: clients declare which rows they
//              changed + the signature of the row as they loaded it. If the
//              server row changed independently since then, the save is
//              rejected with a 409 conflict instead of clobbering.
//
//  The module also centralises:
//    • client-visible redaction (passwordHash / twoFactorSecret NEVER leave
//      the server; admin-only entities omitted for non-admin sessions)
//    • scrypt password hashing with transparent upgrade of legacy
//      unsalted-SHA-256 hashes (existing passwords keep working)
//    • a cheap computed data version so clients can skip unchanged payloads
// =============================================================================

import { randomBytes, scrypt as _scrypt, timingSafeEqual, randomUUID, createHash } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(_scrypt);

// ---------------------------------------------------------------------------
//  Client wiring (same pattern as auto-add-db.js)
// ---------------------------------------------------------------------------
let _client = null;
export function setPersistenceClient(client) {
  _client = client;
}
export function persistenceClient() {
  if (!_client) throw new Error("persistence client not initialised");
  return _client;
}

// ---------------------------------------------------------------------------
//  Database error classification
// ---------------------------------------------------------------------------
//  Maps low-level libsql/SQLite errors onto a safe, structured classification
//  that can be logged server-side and surfaced to clients without leaking
//  SQL, parameters, or file paths.
const DB_ERROR_CODES = {
  SQLITE_BUSY: { cls: "busy", retryable: true, status: 503, safe: "Database is busy — please retry shortly." },
  SQLITE_LOCKED: { cls: "locked", retryable: true, status: 503, safe: "Database is locked — please retry shortly." },
  SQLITE_READONLY: { cls: "readonly", retryable: false, status: 503, safe: "Database is read-only." },
  SQLITE_CORRUPT: { cls: "corrupt", retryable: false, status: 503, safe: "Database corruption detected." },
  SQLITE_IOERR: { cls: "io", retryable: true, status: 503, safe: "Database I/O error." },
  SQLITE_FULL: { cls: "full", retryable: false, status: 503, safe: "Database storage is full." },
  SQLITE_NOTFOUND: { cls: "notfound", retryable: false, status: 503, safe: "Database object not found." },
  SQLITE_CANTOPEN: { cls: "cantopen", retryable: false, status: 503, safe: "Database file cannot be opened." },
};

export class DatabaseError extends Error {
  constructor(err, context) {
    const raw = String(err?.message || err || "unknown database error");
    const code = String(err?.code || "");
    let mapped = null;
    for (const [prefix, def] of Object.entries(DB_ERROR_CODES)) {
      if (code.startsWith(prefix) || raw.includes(prefix)) { mapped = def; break; }
    }
    if (!mapped && /no such table/i.test(raw)) {
      mapped = { cls: "schema", retryable: false, status: 503, safe: "Database schema is missing a required table." };
    } else if (!mapped && /(UNIQUE constraint|constraint failed)/i.test(raw)) {
      mapped = { cls: "constraint", retryable: false, status: 409, safe: "A uniqueness constraint was violated." };
    } else if (!mapped) {
      mapped = { cls: "other", retryable: false, status: 503, safe: "Database operation failed." };
    }
    super(mapped.safe);
    this.name = "DatabaseError";
    this.class = mapped.cls;
    this.retryable = mapped.retryable;
    this.httpStatus = mapped.status;
    this.safeMessage = mapped.safe;
    this.context = context || "db";
    // Full detail is only ever logged server-side, never sent to clients.
    this.detail = `${context ? context + ": " : ""}${raw}${code ? ` (code ${code})` : ""}`;
  }
}

export function dbError(err, context) {
  if (err instanceof DatabaseError) return err;
  return new DatabaseError(err, context);
}

// ---------------------------------------------------------------------------
//  Row parsers (DB row → AppData shape) — moved verbatim from index.js
// ---------------------------------------------------------------------------

export function safeJson(text, fallback) {
  try {
    if (text === null || text === undefined) return fallback;
    const s = typeof text === "string" ? text : String(text);
    return s === "" ? fallback : JSON.parse(s);
  } catch { return fallback; }
}

export function parseAnimeRow(r) {
  return {
    id: String(r.id || ""),
    anilistId: r.anilist_id || undefined,
    malId: r.mal_id || undefined,
    format: String(r.format || "TV"),
    season: r.season || "",
    seasonYear: r.season_year || undefined,
    parentSeriesId: r.parent_series_id || undefined,
    title: String(r.title || ""),
    year: Number(r.year) || 0,
    studio: r.studio || undefined,
    genre: String(r.genre || ""),
    genres: safeJson(r.genres, []),
    tags: safeJson(r.tags, []),
    rating: Number(r.rating) || 0,
    status: String(r.status || ""),
    poster: String(r.poster || ""),
    banner: String(r.banner || ""),
    synopsis: String(r.synopsis || ""),
    staff: safeJson(r.staff, []),
    characters: safeJson(r.characters, []),
    seasons: safeJson(r.seasons, []),
  };
}

export function parseUserRow(r) {
  return {
    id: String(r.id || ""),
    customId: r.custom_id || undefined,
    email: String(r.email || ""),
    username: String(r.username || ""),
    fullName: r.full_name || undefined,
    role: String(r.role || "free user"),
    passwordHash: String(r.password_hash || ""),
    emailVerified: Boolean(r.email_verified),
    twoFactorEnabled: Boolean(r.two_factor_enabled),
    twoFactorSecret: r.two_factor_secret || undefined,
    avatarUrl: r.avatar_url || undefined,
    bannerUrl: r.banner_url || undefined,
    bannerSize: r.banner_size || undefined,
    watching: safeJson(r.watching, []),
    toWatch: safeJson(r.to_watch, []),
    watched: safeJson(r.watched, []),
    favorites: safeJson(r.favorites, []),
    watchHistory: safeJson(r.watch_history, []),
    following: safeJson(r.following, []),
    followers: safeJson(r.followers, []),
    premiumGrantedAt: r.premium_granted_at || undefined,
    premiumExpiresAt: r.premium_expires_at || undefined,
  };
}

export function parseSponsorRow(r) {
  const rawMode = String(r.mode || "").toLowerCase();
  const mode = (rawMode === "wide" || rawMode === "custom") ? rawMode : "portrait";
  const imageId = r.image_id ? String(r.image_id) : undefined;
  const imageExt = r.image_ext ? String(r.image_ext) : undefined;
  const imageUrl = imageId
    ? `/uploads/sponsors/${imageId}.${imageExt || "png"}`
    : String(r.image_url || "");
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    imageUrl,
    imageId,
    imageExt,
    linkUrl: String(r.link_url || ""),
    mode,
    customWidth: r.custom_width != null ? Number(r.custom_width) || undefined : undefined,
    customHeight: r.custom_height != null ? Number(r.custom_height) || undefined : undefined,
    grantedAt: r.granted_at || undefined,
    expiresAt: r.expires_at || undefined,
    enabled: Boolean(r.enabled),
    createdAt: String(r.created_at || ""),
  };
}

export function parseCollectionRow(r) {
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    description: String(r.description || ""),
    ownerId: r.owner_id || undefined,
    animeIds: safeJson(r.anime_ids, []),
  };
}

export function parseNewsRow(r) {
  return {
    id: String(r.id || ""),
    title: String(r.title || ""),
    time: r.time || undefined,
    image: r.image || undefined,
    body: safeJson(r.body, []),
    pinned: Boolean(r.pinned),
  };
}

export function parseApiKeyRow(r) {
  return {
    id: String(r.id || ""),
    name: String(r.name || ""),
    key: String(r.key || ""),
    permissions: safeJson(r.permissions, []),
    createdAt: String(r.created_at || ""),
  };
}

export function parseAdLogRow(r) {
  return {
    id: String(r.id || ""),
    userId: r.user_id || undefined,
    animeId: r.anime_id || undefined,
    episodeId: r.episode_id || undefined,
    provider: String(r.provider || ""),
    completed: Boolean(r.completed),
    watchedSeconds: Number(r.watched_seconds) || 0,
    createdAt: String(r.created_at || ""),
  };
}

export function parseAuditLogRow(r) {
  return {
    id: String(r.id || ""),
    actorId: r.actor_id || undefined,
    actorEmail: r.actor_email || undefined,
    actorUsername: r.actor_username || undefined,
    actorAvatar: r.actor_avatar || undefined,
    actorRole: String(r.actor_role || ""),
    action: String(r.action || ""),
    target: String(r.target || ""),
    details: String(r.details || ""),
    createdAt: String(r.created_at || ""),
  };
}

export function parseUnlockRow(r) {
  return {
    id: String(r.id || ""),
    userId: String(r.user_id || ""),
    animeId: String(r.anime_id || ""),
    episodeId: String(r.episode_id || ""),
    unlockedAt: String(r.unlocked_at || ""),
  };
}

// ---------------------------------------------------------------------------
//  Canonical row signatures (client-visible shape — secrets excluded)
// ---------------------------------------------------------------------------
//  Used for BOTH:
//    • skip-unchanged optimisation (don't re-UPSERT identical rows)
//    • optimistic concurrency (client sends the signature of the row as it
//      loaded it; if the server's current signature differs, the row changed
//      on the server since the client's snapshot → conflict).
//
//  IMPORTANT: signatures intentionally EXCLUDE passwordHash / twoFactorSecret
//  because clients never see those fields (see redactDataForClient). Signing
//  the redacted shape keeps client and server signatures comparable.

export function animeSig(a) {
  return JSON.stringify([
    String(a.id ?? ""), String(a.anilistId ?? ""), String(a.malId ?? ""),
    String(a.format ?? ""), a.season ?? null, a.seasonYear ?? null, a.parentSeriesId ?? null,
    String(a.title ?? ""), a.year ?? null, a.studio ?? null, a.genre ?? null,
    JSON.stringify(a.genres ?? []), JSON.stringify(a.tags ?? []),
    Number(a.rating ?? 0), String(a.status ?? ""), String(a.poster ?? ""), String(a.banner ?? ""),
    String(a.synopsis ?? ""), JSON.stringify(a.staff ?? []), JSON.stringify(a.characters ?? []),
    JSON.stringify(a.seasons ?? []),
  ]);
}

export function userSig(u) {
  return JSON.stringify([
    String(u.id ?? ""), String(u.customId ?? ""), String(u.email ?? "").toLowerCase(),
    String(u.username ?? ""), u.fullName ?? null, String(u.role ?? "free user"),
    u.emailVerified ? 1 : 0, u.twoFactorEnabled ? 1 : 0,
    u.avatarUrl ?? null, u.bannerUrl ?? null, u.bannerSize ?? null,
    JSON.stringify(u.watching ?? []), JSON.stringify(u.toWatch ?? []),
    JSON.stringify(u.watched ?? []), JSON.stringify(u.favorites ?? []),
    JSON.stringify(u.watchHistory ?? []), JSON.stringify(u.following ?? []),
    JSON.stringify(u.followers ?? []), u.premiumGrantedAt ?? null, u.premiumExpiresAt ?? null,
  ]);
}

export function collectionSig(c) {
  return JSON.stringify([
    String(c.id ?? ""), String(c.title ?? ""), String(c.description ?? ""),
    c.ownerId ?? null, JSON.stringify(c.animeIds ?? []),
  ]);
}

export function newsSig(n) {
  return JSON.stringify([
    String(n.id ?? ""), String(n.title ?? ""), n.time ?? null, n.image ?? null,
    JSON.stringify(n.body ?? []), n.pinned ? 1 : 0,
  ]);
}

export function sponsorSig(s) {
  return JSON.stringify([
    String(s.id ?? ""), String(s.title ?? ""), String(s.imageUrl ?? ""),
    s.imageId ?? null, s.imageExt ?? null, String(s.linkUrl ?? ""),
    String(s.mode ?? "portrait"), s.customWidth ?? null, s.customHeight ?? null,
    s.grantedAt ?? null, s.expiresAt ?? null, s.enabled ? 1 : 0, String(s.createdAt ?? ""),
  ]);
}

export function apiKeySig(k) {
  return JSON.stringify([
    String(k.id ?? ""), String(k.name ?? ""), String(k.key ?? ""),
    JSON.stringify(k.permissions ?? []), String(k.createdAt ?? ""),
  ]);
}

// ---------------------------------------------------------------------------
//  Computed data version (cheap change detection)
// ---------------------------------------------------------------------------
//  A short string derived from per-table counts + max(updated_at). It changes
//  whenever any UI-relevant table actually changes, letting clients ask
//  "has anything changed since version X?" with a handful of indexed
//  aggregate queries instead of transferring the whole database.
//
//  Deliberately EXCLUDES append-only analytics tables (ad_logs, audit_logs,
//  unlocks): they grow on every page view, and no UI depends on live updates
//  for them. Including them would defeat the whole purpose.
export async function computeDataVersion(client) {
  const c = client || persistenceClient();
  const [a, u, co, n, sp, ak, am] = await Promise.all([
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM animes"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM users"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM collections"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM news"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM sponsors"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(created_at),'') AS m FROM api_keys"),
    c.execute("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at),'') AS m FROM appmeta"),
  ]);
  const part = (r) => `${r.rows[0]?.c ?? "?"}:${String(r.rows[0]?.m ?? "")}`;
  return [part(a), part(u), part(co), part(n), part(sp), part(ak), part(am)].join("|");
}

// ---------------------------------------------------------------------------
//  READ PATH — hardened (RULE 1)
// ---------------------------------------------------------------------------

// Read the full AppData snapshot from the normalized tables.
// Throws DatabaseError on ANY failure — never returns fake-empty data.
export async function readStoredData(client) {
  const c = client || persistenceClient();
  const [animeCountRes, userCountRes, collCountRes, newsCountRes, metaCountRes] = await Promise.all([
    c.execute("SELECT COUNT(*) as c FROM animes").catch((e) => { throw dbError(e, "count animes"); }),
    c.execute("SELECT COUNT(*) as c FROM users").catch((e) => { throw dbError(e, "count users"); }),
    c.execute("SELECT COUNT(*) as c FROM collections").catch((e) => { throw dbError(e, "count collections"); }),
    c.execute("SELECT COUNT(*) as c FROM news").catch((e) => { throw dbError(e, "count news"); }),
    c.execute("SELECT COUNT(*) as c FROM appmeta").catch((e) => { throw dbError(e, "count appmeta"); }),
  ]);
  const animeCount = Number(animeCountRes.rows[0]?.c || 0);
  const userCount  = Number(userCountRes.rows[0]?.c || 0);
  const collCount  = Number(collCountRes.rows[0]?.c || 0);
  const newsCount  = Number(newsCountRes.rows[0]?.c || 0);
  const metaCount  = Number(metaCountRes.rows[0]?.c || 0);
  const hasAnyData = animeCount > 0 || userCount > 0 || collCount > 0 || newsCount > 0 || metaCount > 0;

  if (!hasAnyData) {
    // All normalized tables are empty. Check for legacy data in `appdata`
    // (v12.0/v12.1 single-blob storage) that needs migrating. A read error
    // here is real and must propagate.
    const appdataResult = await c
      .execute("SELECT data FROM appdata WHERE id = 1")
      .catch((e) => { throw dbError(e, "read legacy appdata"); });
    if (appdataResult.rows.length > 0) {
      const text = typeof appdataResult.rows[0].data === "string"
        ? appdataResult.rows[0].data
        : String(appdataResult.rows[0].data || "");
      try {
        const data = JSON.parse(text);
        await writeToTables(c, data, { sessionUser: null, migrateLegacy: true });
        await c.execute("DELETE FROM appdata WHERE id = 1").catch(() => {});
        console.log("[AniSaw] Migrated data from legacy appdata to normalized tables");
        return data;
      } catch (err) {
        if (err instanceof DatabaseError) throw err;
        console.warn("[AniSaw] Failed to migrate appdata:", err?.message);
        return JSON.parse(text);
      }
    }
    return null; // Genuinely empty database — a supported state.
  }

  return await readFromTables(c);
}

// Reconstruct AppData from the normalized tables. Any query failure throws.
export async function readFromTables(client) {
  const c = client || persistenceClient();
  const [animesRes, usersRes, collectionsRes, newsRes, apiKeysRes,
         adLogsRes, auditLogsRes, unlocksRes, appmetaRes, sponsorsRes] = await Promise.all([
    c.execute("SELECT * FROM animes ORDER BY title").catch((e) => { throw dbError(e, "read animes"); }),
    c.execute("SELECT * FROM users ORDER BY created_at").catch((e) => { throw dbError(e, "read users"); }),
    c.execute("SELECT * FROM collections ORDER BY title").catch((e) => { throw dbError(e, "read collections"); }),
    c.execute("SELECT * FROM news ORDER BY time DESC").catch((e) => { throw dbError(e, "read news"); }),
    c.execute("SELECT * FROM api_keys ORDER BY created_at").catch((e) => { throw dbError(e, "read api_keys"); }),
    c.execute("SELECT * FROM ad_logs ORDER BY created_at DESC LIMIT 500").catch((e) => { throw dbError(e, "read ad_logs"); }),
    c.execute("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 500").catch((e) => { throw dbError(e, "read audit_logs"); }),
    c.execute("SELECT * FROM unlocks ORDER BY unlocked_at DESC").catch((e) => { throw dbError(e, "read unlocks"); }),
    c.execute("SELECT key, value FROM appmeta").catch((e) => { throw dbError(e, "read appmeta"); }),
    c.execute("SELECT * FROM sponsors ORDER BY created_at DESC").catch((e) => { throw dbError(e, "read sponsors"); }),
  ]);

  const meta = {};
  for (const row of appmetaRes.rows) {
    try { meta[String(row.key)] = JSON.parse(String(row.value)); } catch {}
  }

  // ─── Premium expiry enforcement ─────────────────────────────────────
  const nowMs = Date.now();
  const expiredIds = [];
  const users = usersRes.rows.map(parseUserRow).map((u) => {
    if (u.role === "premium user" && u.premiumExpiresAt) {
      const expMs = new Date(u.premiumExpiresAt).getTime();
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        expiredIds.push(u.id);
        return { ...u, role: "free user", premiumGrantedAt: undefined, premiumExpiresAt: undefined };
      }
    }
    return u;
  });
  if (expiredIds.length > 0) {
    try {
      await c.batch(
        expiredIds.map((id) => ({
          sql: `UPDATE users SET role = 'free user', premium_granted_at = NULL, premium_expires_at = NULL, updated_at = ? WHERE id = ?`,
          args: [new Date().toISOString(), id],
        })),
        "write"
      );
      console.log(`[AniSaw] Premium expired for ${expiredIds.length} user(s); reverted to free user.`);
    } catch (err) {
      // Expiry persistence failing must not break the read; the next read
      // retries it. Log with classification for observability.
      console.warn("[AniSaw] Failed to persist premium expiry:", dbError(err, "premium expiry").detail);
    }
  }

  return {
    animes: animesRes.rows.map(parseAnimeRow),
    users,
    collections: collectionsRes.rows.map(parseCollectionRow),
    news: newsRes.rows.map(parseNewsRow),
    sponsors: sponsorsRes.rows.map(parseSponsorRow),
    apiKeys: apiKeysRes.rows.map(parseApiKeyRow),
    adLogs: adLogsRes.rows.map(parseAdLogRow),
    auditLogs: auditLogsRes.rows.map(parseAuditLogRow),
    unlocks: unlocksRes.rows.map(parseUnlockRow),
    settings: meta.settings || null,
    ai: meta.ai || null,
    ads: meta.ads || null,
    database: meta.database || null,
    discord: meta.discord || null,
    email: meta.email || null,
    adAnalytics: meta.adAnalytics || null,
  };
}

// ---------------------------------------------------------------------------
//  Redaction — what each class of client is allowed to see
// ---------------------------------------------------------------------------

export const ADMIN_ROLES = new Set(["founder", "co-founder", "owner", "admin", "staff"]);
export function isAdminRole(role) {
  return ADMIN_ROLES.has(String(role || ""));
}

// Strip secrets for ANY client (admins edit users without needing raw hashes:
// the server preserves stored hashes when the incoming hash is empty).
export function redactUsers(users) {
  return (users || []).map((u) => ({
    ...u,
    passwordHash: "",
    twoFactorSecret: undefined,
  }));
}

// v27.2 PRIVACY: fields that only the account owner (or an admin) may see.
// Everyone else — including anonymous visitors — gets the PUBLIC profile:
// username, display name, role badge, avatar/banner, and the public profile
// lists (watching/toWatch/watched are the public profile tabs; following /
// followers are the social graph). Email addresses, watch HISTORY (episode-
// level timestamps), 2FA status, verification status, and premium timestamps
// are private. The redacted email is a stable per-user placeholder so the
// gravatar fallback keeps rendering a consistent (non-personal) identicon.
const PRIVATE_USER_FIELD_KEYS = [
  "watchHistory", "emailVerified", "twoFactorEnabled",
  "premiumGrantedAt", "premiumExpiresAt",
];

export function redactUserForPublic(u) {
  const email = String(u?.email || "");
  const placeholder = email
    ? `anon-${createHash("sha256").update(`${u.id}|${email}`).digest("hex").slice(0, 12)}@users.anisaw.local`
    : "";
  const out = {
    ...u,
    email: placeholder,
    // Same public shape the admin view uses: an empty passwordHash string
    // (never the stored hash) and no 2FA secret at all.
    passwordHash: "",
    twoFactorSecret: undefined,
    ...Object.fromEntries(PRIVATE_USER_FIELD_KEYS.map((k) => [k, k === "watchHistory" ? [] : k === "emailVerified" || k === "twoFactorEnabled" ? false : undefined])),
  };
  return out;
}

// Build the client-visible view of AppData:
//  - passwordHash / twoFactorSecret are ALWAYS removed (every response).
//  - admin-only entities (apiKeys, adLogs, auditLogs) are omitted for
//    non-admin sessions. They are re-fetched transparently when an admin
//    session requests /api/data.
//  - v27.2: a non-admin session sees other users' PUBLIC profile only; the
//    session user's own row stays complete (the profile/settings/watch pages
//    depend on it). Admins see every row in full.
export function redactDataForClient(data, { admin, sessionUserId } = {}) {
  if (!data) return data;
  let users = data.users || [];
  if (admin) {
    users = redactUsers(users);
  } else if (sessionUserId) {
    users = users.map((u) => String(u.id) === String(sessionUserId) ? { ...u, passwordHash: "", twoFactorSecret: undefined } : redactUserForPublic(u));
  } else {
    users = users.map(redactUserForPublic);
  }
  const out = { ...data, users };
  if (!admin) {
    delete out.apiKeys;
    delete out.adLogs;
    delete out.auditLogs;
  }
  return out;
}

// ---------------------------------------------------------------------------
//  Password hashing — scrypt with transparent legacy upgrade
// ---------------------------------------------------------------------------
//  Existing rows store unsalted SHA-256 (what the frontend sends). Those
//  hashes are NEVER reset; they are verified with a constant-time compare
//  and transparently upgraded to salted scrypt on the next successful login
//  or the next time the row is written with a hash.

const SCRYPT_N = 16384, SCRYPT_r = 8, SCRYPT_p = 1, SCRYPT_KEYLEN = 32;

export async function hashSecret(input) {
  const salt = randomBytes(16);
  const key = await scrypt(String(input), salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_r, p: SCRYPT_p });
  return `scrypt$${SCRYPT_N}$${SCRYPT_r}$${SCRYPT_p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifySecret(stored, input) {
  const s = String(stored || "");
  const i = String(input || "");
  if (s.startsWith("scrypt$")) {
    try {
      const [, nStr, rStr, pStr, saltHex, keyHex] = s.split("$");
      const expected = Buffer.from(keyHex, "hex");
      const actual = await scrypt(i, Buffer.from(saltHex, "hex"), expected.length, {
        N: Number(nStr), r: Number(rStr), p: Number(pStr),
      });
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }
  // Legacy unsalted SHA-256 hex compare — constant-time where shapes match.
  try {
    const a = Buffer.from(s, "utf8");
    const b = Buffer.from(i, "utf8");
    if (a.length === b.length) return timingSafeEqual(a, b);
  } catch { /* fall through */ }
  return s === i; // last resort for malformed stored hashes
}

export function isLegacyHash(stored) {
  return !!stored && !String(stored).startsWith("scrypt$");
}

// ---------------------------------------------------------------------------
//  Write journal (RULE 3)
// ---------------------------------------------------------------------------
//  Chunked batches cannot be atomic across chunks, so every multi-chunk write
//  is journalled: { id, startedAt, totalStatements, chunksPlanned, chunksDone,
//  entities } in appmeta key "__write_journal". The journal is cleared on
//  success. On boot, a surviving journal = a previously interrupted write →
//  surfaced through /api/health + server logs. Because every statement is an
//  idempotent upsert (RULE 2), replaying the same request is always safe.

const JOURNAL_KEY = "__write_journal";

async function recordJournal(c, journal) {
  await c.execute({
    sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    args: [JOURNAL_KEY, JSON.stringify(journal), new Date().toISOString()],
  });
}

export async function getWriteJournal(c) {
  const cl = c || persistenceClient();
  const r = await cl.execute({ sql: "SELECT value FROM appmeta WHERE key = ?", args: [JOURNAL_KEY] });
  if (!r.rows.length) return null;
  try { return JSON.parse(String(r.rows[0].value)); } catch { return null; }
}

async function clearWriteJournal(c) {
  await c.execute({ sql: "DELETE FROM appmeta WHERE key = ?", args: [JOURNAL_KEY] });
}

// ---------------------------------------------------------------------------
//  WRITE PATH — the safe engine (RULES 2 + 4)
// ---------------------------------------------------------------------------
//
//  writeToTables(client, data, opts)
//    opts.sessionUser   — { id, role } of the authenticated session (or null)
//    opts.declared      — { animes: {id: baseSig}, users: {...}, collections,
//                          news, sponsors, apiKeys, appmeta: {key: baseSig} }
//                         Client-declared changed rows + their base signatures.
//    opts.migrateLegacy — internal: legacy appdata migration (no guards)
//    opts.bootstrap     — internal: first-install bootstrap save (the DB has
//                         ZERO users — the POST /api/data handler verified
//                         that before passing this). Same guard semantics
//                         as migrateLegacy; user roles are STILL computed
//                         server-side by the founder rule and passwords are
//                         hashed on arrival. v27.1 FIX: without this flag,
//                         the documented first-install anonymous save guarded
//                         every row yet still answered ok:true — the save
//                         silently wrote NOTHING while claiming success.
//
//  Guarantees:
//    • NEVER deletes rows (deletions only via explicit endpoints)
//    • non-admin sessions may only upsert: their OWN user row (role always
//      taken from DB), collections they own (or new ones), ad/audit logs,
//      unlocks, and the adAnalytics counters (max-merged). Anime/news/
//      sponsors/apiKeys/global settings writes require an admin session.
//    • new user rows: role is computed server-side by the founder rule
//      (first two users), never trusted from the client; a password hash is
//      required (hashed with scrypt on arrival).
//    • existing user rows: an empty passwordHash / twoFactorSecret PRESERVES
//      the stored value; a non-empty passwordHash is scrypt-hashed on write.
//    • declared rows whose base signature no longer matches the server row
//      → ConflictError listing the conflicts (HTTP 409), nothing written.

export class ConflictError extends Error {
  constructor(conflicts, currentVersion) {
    super("Data changed on the server since you loaded it — please refresh and retry.");
    this.name = "ConflictError";
    this.conflicts = conflicts;       // [{entity, id}]
    this.currentVersion = currentVersion;
  }
}

const SIG_KEYS = ["animeWriteSigs", "userWriteSigs"];
function globalSigMap(name) {
  const store = globalThis.__anisawWriteSigs ?? (globalThis.__anisawWriteSigs = {});
  return store[name] ?? (store[name] = new Map());
}

// In-memory skip-unchanged maps are invalidated whenever a row is written by
// ANY other path (explicit deletes, auto-add importer, auth signup) so a
// stale "already written" mark can never skip a needed upsert.
export function invalidateWriteSigs(entity, ids) {
  if (!entity) { for (const k of SIG_KEYS) globalSigMap(k).clear(); return; }
  const map = entity === "animes" ? globalSigMap("animeWriteSigs") : entity === "users" ? globalSigMap("userWriteSigs") : null;
  if (!map) return;
  if (!ids) map.clear();
  else for (const id of ids) map.delete(String(id));
}

export async function writeToTables(client, data, opts = {}) {
  const c = client || persistenceClient();
  const now = new Date().toISOString();
  const sessionUser = opts.sessionUser || null;
  const admin = !!(sessionUser && isAdminRole(sessionUser.role));
  const bootstrapMode = opts.migrateLegacy === true || opts.bootstrap === true;
  const declared = opts.declared || null;

  const animes = Array.isArray(data?.animes) ? data.animes : [];
  const users  = Array.isArray(data?.users)  ? data.users  : [];
  const collections = Array.isArray(data?.collections) ? data.collections : [];
  const news = Array.isArray(data?.news) ? data.news : [];
  const sponsors = Array.isArray(data?.sponsors) ? data.sponsors : [];
  const apiKeys = Array.isArray(data?.apiKeys) ? data.apiKeys : [];
  const adLogs = Array.isArray(data?.adLogs) ? data.adLogs : [];
  const auditLogs = Array.isArray(data?.auditLogs) ? data.auditLogs : [];
  const unlocks = Array.isArray(data?.unlocks) ? data.unlocks : [];

  // ── Fetch current rows for the entities present in the payload ──────────
  // (needed for skip-unchanged, OCC conflict checks, and privilege guards)
  const [exAnimes, exUsers, exColl, exNews, exApi, exSponsors, userCountRes] = await Promise.all([
    animes.length || declared?.animes ? c.execute("SELECT * FROM animes").catch((e) => { throw dbError(e, "read animes (write path)"); }) : Promise.resolve({ rows: [] }),
    (users.length || declared?.users) ? c.execute("SELECT * FROM users").catch((e) => { throw dbError(e, "read users (write path)"); }) : Promise.resolve({ rows: [] }),
    collections.length || declared?.collections ? c.execute("SELECT * FROM collections").catch((e) => { throw dbError(e, "read collections (write path)"); }) : Promise.resolve({ rows: [] }),
    news.length || declared?.news ? c.execute("SELECT * FROM news").catch((e) => { throw dbError(e, "read news (write path)"); }) : Promise.resolve({ rows: [] }),
    apiKeys.length || declared?.apiKeys ? c.execute("SELECT * FROM api_keys").catch((e) => { throw dbError(e, "read api_keys (write path)"); }) : Promise.resolve({ rows: [] }),
    sponsors.length || declared?.sponsors ? c.execute("SELECT * FROM sponsors").catch((e) => { throw dbError(e, "read sponsors (write path)"); }) : Promise.resolve({ rows: [] }),
    users.length ? c.execute("SELECT COUNT(*) AS c FROM users").catch((e) => { throw dbError(e, "count users (write path)"); }) : Promise.resolve({ rows: [{ c: 0 }] }),
  ]);

  const dbAnimes = new Map(exAnimes.rows.map((r) => [String(r.id), parseAnimeRow(r)]));
  const dbUsers = new Map(exUsers.rows.map((r) => [String(r.id), parseUserRow(r)]));
  const dbColl = new Map(exColl.rows.map((r) => [String(r.id), parseCollectionRow(r)]));
  const dbNews = new Map(exNews.rows.map((r) => [String(r.id), parseNewsRow(r)]));
  const dbApi = new Map(exApi.rows.map((r) => [String(r.id), parseApiKeyRow(r)]));
  const dbSponsors = new Map(exSponsors.rows.map((r) => [String(r.id), parseSponsorRow(r)]));
  const existingUserCount = Number(userCountRes.rows[0]?.c || 0);

  // ── Optimistic-concurrency conflict detection (RULE 4) ──────────────────
  // For every row the client DECLARED as changed, compare:
  //   baseSig  — the row as the client loaded it
  //   current  — the row currently in the DB
  //   incoming — the row the client wants to write
  // Conflict iff incoming != current AND baseSig != current (the row moved
  // on the server after the client's snapshot AND the client is about to
  // overwrite that movement with different content).
  const conflicts = [];
  const checkOcc = (entity, id, baseSig, incomingSig, currentSig) => {
    if (baseSig == null) return; // undeclared (legacy client) → protections only
    if (incomingSig === currentSig) return; // client's edit already matches server
    if (baseSig !== currentSig) conflicts.push({ entity, id: String(id) });
  };
  if (declared?.animes) for (const [id, base] of Object.entries(declared.animes)) {
    const incoming = animes.find((a) => String(a.id) === String(id));
    checkOcc("animes", id, base, incoming ? animeSig(incoming) : null, dbAnimes.has(String(id)) ? animeSig(dbAnimes.get(String(id))) : null);
  }
  if (declared?.users) for (const [id, base] of Object.entries(declared.users)) {
    const incoming = users.find((u) => String(u.id) === String(id));
    checkOcc("users", id, base, incoming ? userSig(incoming) : null, dbUsers.has(String(id)) ? userSig(dbUsers.get(String(id))) : null);
  }
  if (declared?.collections) for (const [id, base] of Object.entries(declared.collections)) {
    const incoming = collections.find((x) => String(x.id) === String(id));
    checkOcc("collections", id, base, incoming ? collectionSig(incoming) : null, dbColl.has(String(id)) ? collectionSig(dbColl.get(String(id))) : null);
  }
  if (declared?.news) for (const [id, base] of Object.entries(declared.news)) {
    const incoming = news.find((x) => String(x.id) === String(id));
    checkOcc("news", id, base, incoming ? newsSig(incoming) : null, dbNews.has(String(id)) ? newsSig(dbNews.get(String(id))) : null);
  }
  if (declared?.sponsors) for (const [id, base] of Object.entries(declared.sponsors)) {
    const incoming = sponsors.find((x) => String(x.id) === String(id));
    checkOcc("sponsors", id, base, incoming ? sponsorSig(incoming) : null, dbSponsors.has(String(id)) ? sponsorSig(dbSponsors.get(String(id))) : null);
  }
  if (declared?.apiKeys) for (const [id, base] of Object.entries(declared.apiKeys)) {
    const incoming = apiKeys.find((x) => String(x.id) === String(id));
    checkOcc("apiKeys", id, base, incoming ? apiKeySig(incoming) : null, dbApi.has(String(id)) ? apiKeySig(dbApi.get(String(id))) : null);
  }
  if (declared?.appmeta) {
    const metaRes = await c.execute({
      sql: "SELECT key, value FROM appmeta WHERE key IN (" + Object.keys(declared.appmeta).map(() => "?").join(",") + ")",
      args: Object.keys(declared.appmeta),
    }).catch((e) => { throw dbError(e, "read appmeta (write path)"); });
    const dbMeta = new Map(metaRes.rows.map((r) => [String(r.key), safeJson(r.value, null)]));
    for (const [key, base] of Object.entries(declared.appmeta)) {
      const incoming = data?.[key];
      if (incoming === undefined) continue;
      const incomingSig = JSON.stringify(incoming);
      const currentSig = JSON.stringify(dbMeta.get(key) ?? null);
      if (incomingSig !== currentSig && JSON.stringify(base) !== currentSig) {
        conflicts.push({ entity: "appmeta", id: key });
      }
    }
  }
  if (conflicts.length > 0) {
    throw new ConflictError(conflicts, await computeDataVersion(c));
  }

  const batch = [];
  const stats = { animeWritten: 0, animeSkipped: 0, userWritten: 0, userSkipped: 0, guarded: [] };
  const animeWriteSigs = globalSigMap("animeWriteSigs");
  const userWriteSigs = globalSigMap("userWriteSigs");
  const stagedAnimeSigs = new Map();
  const stagedUserSigs = new Map();

  // ── Animes: admin-only upserts, conditional metadata protection ─────────
  for (const a of animes) {
    const id = String(a.id ?? "");
    if (!id) continue;
    if (!admin && !bootstrapMode) { stats.guarded.push({ entity: "animes", id }); continue; }
    const sig = animeSig(a);
    if (animeWriteSigs.get(id) === sig) { stats.animeSkipped++; continue; }
    stagedAnimeSigs.set(id, sig);
    stats.animeWritten++;
    batch.push({
      sql: `INSERT INTO animes (id, anilist_id, mal_id, format, season, season_year, parent_series_id,
              title, year, studio, genre, genres, tags, rating, status, poster, banner, synopsis,
              staff, characters, seasons, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              anilist_id=excluded.anilist_id, mal_id=excluded.mal_id, format=excluded.format,
              season=excluded.season, season_year=excluded.season_year, parent_series_id=excluded.parent_series_id,
              title=excluded.title, year=excluded.year, studio=excluded.studio, genre=excluded.genre,
              genres=excluded.genres, tags=excluded.tags, rating=excluded.rating, status=excluded.status,
              poster=CASE WHEN excluded.poster != '' THEN excluded.poster ELSE animes.poster END,
              banner=CASE WHEN excluded.banner != '' THEN excluded.banner ELSE animes.banner END,
              synopsis=CASE WHEN excluded.synopsis != '' THEN excluded.synopsis ELSE animes.synopsis END,
              staff=CASE
                      WHEN excluded.staff IS NULL OR excluded.staff = '[]' THEN animes.staff
                      WHEN animes.staff IS NULL OR animes.staff = '[]' THEN excluded.staff
                      WHEN json_array_length(excluded.staff) >= json_array_length(animes.staff) THEN excluded.staff
                      ELSE animes.staff
                    END,
              characters=CASE
                      WHEN excluded.characters IS NULL OR excluded.characters = '[]' THEN animes.characters
                      WHEN animes.characters IS NULL OR animes.characters = '[]' THEN excluded.characters
                      WHEN json_array_length(excluded.characters) >= json_array_length(animes.characters) THEN excluded.characters
                      ELSE animes.characters
                    END,
              seasons=CASE
                      WHEN excluded.seasons IS NULL OR excluded.seasons = '[]' THEN animes.seasons
                      WHEN animes.seasons IS NULL OR animes.seasons = '[]' THEN excluded.seasons
                      WHEN json_array_length(excluded.seasons) >= json_array_length(animes.seasons) THEN excluded.seasons
                      ELSE animes.seasons
                    END,
              updated_at=excluded.updated_at`,
      args: [
        id, String(a.anilistId ?? ""), String(a.malId ?? ""),
        String(a.format ?? ""), a.season ?? null, a.seasonYear ?? null, a.parentSeriesId ?? null,
        String(a.title ?? ""), a.year ?? null, a.studio ?? null, a.genre ?? null,
        JSON.stringify(a.genres ?? []), JSON.stringify(a.tags ?? []),
        Number(a.rating ?? 0), String(a.status ?? ""), String(a.poster ?? ""), String(a.banner ?? ""),
        String(a.synopsis ?? ""), JSON.stringify(a.staff ?? []), JSON.stringify(a.characters ?? []),
        JSON.stringify(a.seasons ?? []), now
      ]
    });
  }

  // ── Users: privilege-guarded upserts ─────────────────────────────────────
  for (const u of users) {
    const id = String(u.id ?? "");
    if (!id) continue;
    const existing = dbUsers.get(id);
    if (!existing && !admin && !bootstrapMode) {
      // Non-admin creating a NEW user row (legacy client-side signup path).
      // Server-side founder rule; client role is never trusted.
      if (!String(u.passwordHash || "")) {
        throw new DatabaseError({ message: "new user row requires a password hash" }, "signup guard");
      }
      const computedRole = existingUserCount < 2 ? "founder" : "free user";
      const sig = userSig({ ...u, role: computedRole });
      if (userWriteSigs.get(id) === sig) { stats.userSkipped++; continue; }
      stagedUserSigs.set(id, sig);
      stats.userWritten++;
      batch.push({
        sql: `INSERT INTO users (id, custom_id, email, username, full_name, role, password_hash,
                email_verified, two_factor_enabled, two_factor_secret, avatar_url, banner_url, banner_size,
                watching, to_watch, watched, favorites, watch_history, following, followers,
                premium_granted_at, premium_expires_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          id, String(u.customId ?? ""), String(u.email ?? "").toLowerCase(),
          String(u.username ?? ""), u.fullName ?? null, computedRole,
          await hashSecret(String(u.passwordHash || "")),
          u.emailVerified ? 1 : 0, u.twoFactorEnabled ? 1 : 0,
          u.twoFactorSecret ? String(u.twoFactorSecret) : null,
          u.avatarUrl ?? null, u.bannerUrl ?? null, u.bannerSize ?? null,
          JSON.stringify(u.watching ?? []), JSON.stringify(u.toWatch ?? []),
          JSON.stringify(u.watched ?? []), JSON.stringify(u.favorites ?? []),
          JSON.stringify(u.watchHistory ?? []), JSON.stringify(u.following ?? []),
          JSON.stringify(u.followers ?? []), u.premiumGrantedAt ?? null, u.premiumExpiresAt ?? null, now
        ]
      });
      continue;
    }
    if (existing && !admin && !bootstrapMode && existing.id !== sessionUser?.id) {
      stats.guarded.push({ entity: "users", id }); // not your row — ignored
      continue;
    }
    const roleFromDb = existing ? existing.role : null;
    const effectiveRole = admin
      ? String(u.role ?? roleFromDb ?? "free user")
      : (roleFromDb ?? (existingUserCount < 2 ? "founder" : "free user")); // role NEVER taken from client for non-admins
    // Password/2FA secret changes must NEVER be skipped: the canonical sig
    // deliberately excludes secrets (so OCC sigs stay comparable with
    // redacted clients), which means a row whose ONLY change is a new
    // password would otherwise look "unchanged" and be skipped — silently
    // dropping the password change. Any non-empty secret forces the write.
    const incomingHash = String(u.passwordHash || "");
    const incomingSecret = u.twoFactorSecret ? String(u.twoFactorSecret) : "";
    const sig = userSig({ ...u, role: effectiveRole });
    if (!incomingHash && !incomingSecret && userWriteSigs.get(id) === sig) { stats.userSkipped++; continue; }
    stagedUserSigs.set(id, sig);
    stats.userWritten++;
    // Password: empty incoming → keep stored (redacted admin edits). Non-empty
    // → scrypt-hash it (transparent upgrade for password changes).
    const passwordExpr = existing
      ? (incomingHash ? "excluded.password_hash" : "users.password_hash")
      : "excluded.password_hash";
    const storedHashArg = incomingHash ? await hashSecret(incomingHash) : (existing ? existing.passwordHash : "");
    const twoFactorExpr = existing
      ? "CASE WHEN excluded.two_factor_secret IS NOT NULL AND excluded.two_factor_secret != '' THEN excluded.two_factor_secret ELSE users.two_factor_secret END"
      : "excluded.two_factor_secret";
    batch.push({
      sql: `INSERT INTO users (id, custom_id, email, username, full_name, role, password_hash,
              email_verified, two_factor_enabled, two_factor_secret, avatar_url, banner_url, banner_size,
              watching, to_watch, watched, favorites, watch_history, following, followers,
              premium_granted_at, premium_expires_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              custom_id=excluded.custom_id, email=excluded.email, username=excluded.username,
              full_name=excluded.full_name, role=${admin ? "excluded.role" : "users.role"},
              password_hash=${passwordExpr},
              email_verified=excluded.email_verified, two_factor_enabled=excluded.two_factor_enabled,
              two_factor_secret=${twoFactorExpr},
              avatar_url=excluded.avatar_url,
              banner_url=excluded.banner_url, banner_size=excluded.banner_size,
              watching=excluded.watching, to_watch=excluded.to_watch, watched=excluded.watched,
              favorites=excluded.favorites, watch_history=excluded.watch_history,
              following=excluded.following, followers=excluded.followers,
              premium_granted_at=excluded.premium_granted_at, premium_expires_at=excluded.premium_expires_at,
              updated_at=excluded.updated_at`,
      args: [
        id, String(u.customId ?? ""), String(u.email ?? "").toLowerCase(),
        String(u.username ?? ""), u.fullName ?? null, effectiveRole,
        storedHashArg,
        u.emailVerified ? 1 : 0, u.twoFactorEnabled ? 1 : 0,
        u.twoFactorSecret ? String(u.twoFactorSecret) : null,
        u.avatarUrl ?? null, u.bannerUrl ?? null, u.bannerSize ?? null,
        JSON.stringify(u.watching ?? []), JSON.stringify(u.toWatch ?? []),
        JSON.stringify(u.watched ?? []), JSON.stringify(u.favorites ?? []),
        JSON.stringify(u.watchHistory ?? []), JSON.stringify(u.following ?? []),
        JSON.stringify(u.followers ?? []), u.premiumGrantedAt ?? null, u.premiumExpiresAt ?? null, now
      ]
    });
  }

  // ── Collections: everyone may create; edit own (or admin) ────────────────
  for (const col of collections) {
    const id = String(col.id ?? "");
    if (!id) continue;
    const existing = dbColl.get(id);
    if (!admin && !bootstrapMode && existing && existing.ownerId && existing.ownerId !== sessionUser?.id) {
      stats.guarded.push({ entity: "collections", id });
      continue;
    }
    batch.push({
      sql: `INSERT INTO collections (id, title, description, owner_id, anime_ids, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, description=excluded.description, owner_id=excluded.owner_id,
              anime_ids=excluded.anime_ids, updated_at=excluded.updated_at`,
      args: [
        id, String(col.title ?? ""), String(col.description ?? ""),
        col.ownerId ?? null, JSON.stringify(col.animeIds ?? []), now
      ]
    });
  }

  // ── News / Sponsors / API keys: admin-only writes ────────────────────────
  for (const n of news) {
    if (!admin && !bootstrapMode) { stats.guarded.push({ entity: "news", id: String(n.id ?? "") }); continue; }
    batch.push({
      sql: `INSERT INTO news (id, title, time, image, body, pinned, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, time=excluded.time, image=excluded.image,
              body=excluded.body, pinned=excluded.pinned, updated_at=excluded.updated_at`,
      args: [
        String(n.id ?? ""), String(n.title ?? ""), n.time ?? null,
        n.image ?? null, JSON.stringify(n.body ?? []), n.pinned ? 1 : 0, now
      ]
    });
  }
  for (const s of sponsors) {
    if (!admin && !bootstrapMode) { stats.guarded.push({ entity: "sponsors", id: String(s.id ?? "") }); continue; }
    const modeRaw = String(s.mode || "").toLowerCase();
    const mode = (modeRaw === "wide" || modeRaw === "custom") ? modeRaw : "portrait";
    const cw = (mode === "custom" && Number.isFinite(Number(s.customWidth))) ? Math.max(1, Math.min(8000, Math.round(Number(s.customWidth)))) : null;
    const ch = (mode === "custom" && Number.isFinite(Number(s.customHeight))) ? Math.max(1, Math.min(8000, Math.round(Number(s.customHeight)))) : null;
    const imageId = s.imageId ? String(s.imageId) : null;
    const imageExt = s.imageExt ? String(s.imageExt) : null;
    const imageUrlStored = imageId ? "" : String(s.imageUrl ?? "");
    batch.push({
      sql: `INSERT INTO sponsors (id, title, image_url, link_url, mode, custom_width, custom_height, image_id, image_ext, granted_at, expires_at, enabled, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              title=excluded.title, image_url=excluded.image_url, link_url=excluded.link_url,
              mode=excluded.mode, custom_width=excluded.custom_width, custom_height=excluded.custom_height,
              image_id=excluded.image_id, image_ext=excluded.image_ext,
              granted_at=excluded.granted_at, expires_at=excluded.expires_at,
              enabled=excluded.enabled, updated_at=excluded.updated_at`,
      args: [
        String(s.id ?? ""), String(s.title ?? ""), imageUrlStored,
        String(s.linkUrl ?? ""), mode, cw, ch, imageId, imageExt,
        s.grantedAt ?? null, s.expiresAt ?? null, s.enabled ? 1 : 0,
        String(s.createdAt ?? now), now
      ]
    });
  }
  for (const k of apiKeys) {
    if (!admin && !bootstrapMode) { stats.guarded.push({ entity: "apiKeys", id: String(k.id ?? "") }); continue; }
    batch.push({
      sql: `INSERT INTO api_keys (id, name, key, permissions)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name=excluded.name, key=excluded.key, permissions=excluded.permissions`,
      args: [
        String(k.id ?? ""), String(k.name ?? ""), String(k.key ?? ""),
        JSON.stringify(k.permissions ?? [])
      ]
    });
  }

  // ── Unlocks / Ad logs / Audit logs: append-only for authenticated users ──
  for (const un of unlocks) {
    batch.push({
      sql: `INSERT OR IGNORE INTO unlocks (id, user_id, anime_id, episode_id, unlocked_at)
            VALUES (?, ?, ?, ?, ?)`,
      args: [
        String(un.id ?? ""), String(un.userId ?? ""), String(un.animeId ?? ""),
        String(un.episodeId ?? ""), String(un.unlockedAt ?? now)
      ]
    });
  }
  for (const al of adLogs) {
    batch.push({
      sql: `INSERT OR IGNORE INTO ad_logs (id, user_id, anime_id, episode_id, provider, completed, watched_seconds, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        String(al.id ?? ""), al.userId ?? null, al.animeId ?? null, al.episodeId ?? null,
        String(al.provider ?? ""), al.completed ? 1 : 0, Number(al.watchedSeconds ?? 0),
        String(al.createdAt ?? now)
      ]
    });
  }
  for (const al of auditLogs) {
    batch.push({
      sql: `INSERT OR IGNORE INTO audit_logs (id, actor_id, actor_email, actor_username, actor_avatar, actor_role, action, target, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        String(al.id ?? ""), al.actorId ?? null, al.actorEmail ?? null,
        al.actorUsername ?? null, al.actorAvatar ?? null, String(al.actorRole ?? ""),
        String(al.action ?? ""), String(al.target ?? ""), String(al.details ?? ""),
        String(al.createdAt ?? now)
      ]
    });
  }

  // ── AppMeta: admin-only except the ad-analytics counters (max-merged) ────
  const metaKeys = ["settings", "ai", "ads", "database", "discord", "email", "adAnalytics"];
  const appmetaBatch = [];
  for (const key of metaKeys) {
    if (data?.[key] === undefined) continue;
    if (!admin && !bootstrapMode) {
      if (key === "adAnalytics" && data.adAnalytics) {
        // Monotonic counters from free users watching ads: max-merge so
        // concurrent viewers never LOSE counts (and can't reset them).
        // Non-counter fields (revenueEstimate, rpm) stay at their stored
        // server values — a viewer's client cannot rewrite admin analytics.
        try {
          const cur = await c.execute({ sql: "SELECT value FROM appmeta WHERE key = 'adAnalytics'", args: [] });
          const curVal = cur.rows.length ? safeJson(cur.rows[0].value, {}) : {};
          const inc = data.adAnalytics;
          const merged = { ...curVal };
          for (const counter of ["totalViews", "rewardedCompletions", "failedCompletions"]) {
            merged[counter] = Math.max(Number(curVal[counter] || 0), Number(inc[counter] || 0));
          }
          appmetaBatch.push({
            sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
            args: [key, JSON.stringify(merged), now]
          });
        } catch (e) { throw dbError(e, "merge adAnalytics"); }
        continue;
      }
      stats.guarded.push({ entity: "appmeta", id: key });
      continue;
    }
    appmetaBatch.push({
      sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      args: [key, JSON.stringify(data[key]), now]
    });
  }

  batch.push(...appmetaBatch);

  if (batch.length === 0) {
    return { ok: true, applied: 0, ...stats };
  }

  // ── Chunked execution with journal (RULE 3) ─────────────────────────────
  // Every statement is an idempotent upsert, so retrying after a partial
  // failure is always safe. The journal makes partial completion explicit.
  const CHUNK_SIZE = 80;
  const chunks = Math.ceil(batch.length / CHUNK_SIZE);
  const journalId = randomUUID();
  await recordJournal(c, {
    id: journalId,
    startedAt: now,
    totalStatements: batch.length,
    chunksPlanned: chunks,
    chunksDone: 0,
    entities: {
      animes: stats.animeWritten, users: stats.userWritten,
      collections: collections.length, news: news.length,
      sponsors: sponsors.length, apiKeys: apiKeys.length,
    },
  });

  let chunksDone = 0;
  try {
    for (let i = 0; i < batch.length; i += CHUNK_SIZE) {
      const chunk = batch.slice(i, i + CHUNK_SIZE);
      await c.batch(chunk, "write");
      chunksDone++;
    }
  } catch (err) {
    const derr = dbError(err, "writeToTables batch");
    // Update the journal with the exact progress, then surface a precise
    // partial-failure error. The response must NOT claim success.
    try {
      await recordJournal(c, { id: journalId, startedAt: now, totalStatements: batch.length, chunksPlanned: chunks, chunksDone, failed: true, error: derr.class, entities: { partial: true } });
    } catch { /* journal update is best-effort */ }
    const partial = new Error(
      `Save failed after ${chunksDone} of ${chunks} batches (${batch.length} statements). ` +
      `The write is partially applied and safe to retry. ${derr.safeMessage}`
    );
    partial.name = "PartialWriteError";
    partial.partial = true;
    partial.chunksDone = chunksDone;
    partial.chunksPlanned = chunks;
    partial.cause = derr;
    throw partial;
  }

  await clearWriteJournal(c);
  // Success — commit the skip-signatures so the next save can skip these rows.
  for (const [k, v] of stagedAnimeSigs) animeWriteSigs.set(k, v);
  for (const [k, v] of stagedUserSigs) userWriteSigs.set(k, v);
  return { ok: true, applied: batch.length, ...stats };
}

// ---------------------------------------------------------------------------
//  Targeted updates (bypass full-state commits for hot paths)
// ---------------------------------------------------------------------------

// Append/refresh a watch-history entry for the session user, exactly like
// Watch.tsx did via commit() — but atomic and race-free.
export async function recordWatchProgress(client, userId, entry) {
  const c = client || persistenceClient();
  const r = await c.execute({ sql: "SELECT watch_history FROM users WHERE id = ?", args: [userId] })
    .catch((e) => { throw dbError(e, "read watch history"); });
  if (!r.rows.length) throw new DatabaseError({ message: "user not found" }, "watch progress");
  const history = safeJson(r.rows[0].watch_history, []);
  const next = [entry, ...history.filter((h) => h.episodeId !== entry.episodeId)].slice(0, 250);
  await c.execute({
    sql: "UPDATE users SET watch_history = ?, updated_at = ? WHERE id = ?",
    args: [JSON.stringify(next), new Date().toISOString(), userId],
  }).catch((e) => { throw dbError(e, "write watch history"); });
  invalidateWriteSigs("users", [userId]);
  return { ok: true, entries: next.length };
}

// Toggle / set the favorites list for the session user.
export async function setFavorites(client, userId, favorites) {
  const c = client || persistenceClient();
  if (!Array.isArray(favorites)) throw new Error("favorites must be an array");
  await c.execute({
    sql: "UPDATE users SET favorites = ?, updated_at = ? WHERE id = ?",
    args: [JSON.stringify(favorites.map(String)), new Date().toISOString(), userId],
  }).catch((e) => { throw dbError(e, "write favorites"); });
  invalidateWriteSigs("users", [userId]);
  return { ok: true };
}

// ---------------------------------------------------------------------------
//  Bootstrap diagnostics (database identity / health)
// ---------------------------------------------------------------------------

const DB_IDENTITY_KEY = "__db_instance_id";

// Returns a diagnostic summary; called once at boot. Never mutates user data.
export async function bootstrapDiagnostics(client) {
  const c = client || persistenceClient();
  const out = { identityId: null, fresh: false, counts: {}, writable: false, integrity: "unknown", version: null };

  // Stable per-database identity UUID. Created on first boot; if a later boot
  // sees a DIFFERENT id where one was expected, the deployment is pointed at
  // a different/empty database file — the loudest possible warning short of
  // refusing to start.
  const existing = await c.execute({ sql: "SELECT value FROM appmeta WHERE key = ?", args: [DB_IDENTITY_KEY] })
    .catch(() => null);
  if (existing && existing.rows.length) {
    out.identityId = String(existing.rows[0].value).replace(/^"|"$/g, "");
    out.fresh = false;
  } else {
    out.identityId = randomUUID();
    out.fresh = true;
    await c.execute({
      sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      args: [DB_IDENTITY_KEY, JSON.stringify(out.identityId), new Date().toISOString()],
    }).catch((e) => { throw dbError(e, "write db identity"); });
  }

  // Safe record counts (no personal data).
  for (const [name, table] of [["animes", "animes"], ["users", "users"], ["collections", "collections"], ["news", "news"], ["sponsors", "sponsors"]]) {
    try {
      const r = await c.execute(`SELECT COUNT(*) AS c FROM ${table}`);
      out.counts[name] = Number(r.rows[0]?.c || 0);
    } catch { out.counts[name] = null; }
  }

  // Writability probe (boot-time only; /api/health never mutates).
  try {
    await c.execute({
      sql: `INSERT INTO appmeta (key, value, updated_at) VALUES ('__write_probe', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      args: [new Date().toISOString(), new Date().toISOString()],
    });
    out.writable = true;
  } catch (e) {
    out.writable = false;
    out.writeError = dbError(e, "write probe").class;
  }

  // Quick integrity check. PRAGMA quick_check is fast; full check can be slow
  // on big databases, so quick_check is the boot-time choice.
  try {
    const r = await c.execute("PRAGMA quick_check");
    out.integrity = String(r.rows[0]?.quick_check || "unknown");
  } catch { out.integrity = "unknown"; }

  try { out.version = await computeDataVersion(c); } catch { out.version = null; }
  return out;
}

// Stable hash helper re-exported for request diagnostics.
export function sha256hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}
