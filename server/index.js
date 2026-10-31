// =============================================================================
//  AniSaw v14 — File-based SQLite (data.db) edition
// -----------------------------------------------------------------------------
//  CHANGE FROM v13:
//    • Turso / cloud libSQL REMOVED.  No network DB, no auth token, no
//      turso-config.json, no .env TURSO_URL / TURSO_TOKEN.
//    • The ONLY database is a local file:  ./data.db  (created on first run).
//    • The frontend's localStorage cache ("temp memory database") is also
//      gone — the server's data.db is the single source of truth.  When
//      data.db changes (password, email, anime list, settings, …) the next
//      /api/data read reflects it on the website automatically.
//    • Login (offline mode) is fixed:
//        - If the browser has a saved session token, /api/auth/verify is
//          tried first.  If it fails because the server is briefly
//          unreachable, the cached user id in localStorage is kept (no
//          forced logout).
//        - If /api/auth/login is unreachable, the legacy local-only check
//          against the cached user list is used (true offline login).
// =============================================================================

import "dotenv/config";
import http from "node:http";
import { readFile, writeFile, mkdir, stat, unlink, rename } from "node:fs/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes, createHash } from "node:crypto";
import { Client, GatewayIntentBits } from "discord.js";
import nodemailer from "nodemailer";
import { createClient } from "@libsql/client";
import { verify as otpVerify } from "otplib";

// MegaPlay scraper modules — merged from tool.zip so Ani AI can add/update
// anime by title and embed the MegaPlay player on the watch page.
import {
  searchAnimeCombined,
  searchJikanByTitle,
  searchAniListByTitle,
  getAniListByMalId,
  getSeasonsByMalId,
  probeMegaPlayEpisode,
  probeMegaPlayEpisodeCount,
  quickProbeMegaPlay,
  parseCommand,
} from "./lib/scraper.js";
import { buildMegaPlayUrl, buildMegaPlayUrlAniList } from "./lib/megaplay.js";
import { fetchRecentAnime, findAnikotoByMalId } from "./lib/anikoto.js";
import {
  addAnimeByTitle,
  addAnimeWithSeasons,
  updateAnime,
  updateAllAnime,
  toAnisawAnime,
} from "./lib/importer.js";

// Auto Add Anime — ported from the standalone "anime-site" tool.
// Provides the long-running background importer + SSE log stream + toggle
// persistence used by the new "Auto Add Anime" admin page.
import {
  startAutoAdd,
  stopAutoAdd,
  getAutoAddState,
  refreshAutoAddStateFromDb,
  onAutoAddProgress,
  isAutoAddEnabled,
  setAutoAddEnabled,
  getAutoAddGenres,
  setAutoAddGenres,
  AUTO_ADD_GENRE_OPTIONS,
  hasResumePoint,
  clearResume,
  clearLibrary,
  clearLogs,
  getLogs,
  onLog,
  addAnime,
  maybeAutoResumeOnBoot,
  setAutoAddAnnouncer,
  enqueueEnrichment,   // v23: Manual Add (Ani Ai) runs imports with background enrichment
  // v24: the Ani Ai engine — background chat imports with their own stop
  // switch + per-source logs + server-persisted chat history.
  addAnimeBackground,
  addAnimeBatchBackground, // v26: server-side "add N anime [genre]" batch imports
  // v28 (ported in v27.1): the natural-language Ani Ai command parser runs
  // SERVER-SIDE ("add 10 hentai anime" etc. never depends on exact wording)
  // and the batch resolver discovers titles on AniList behind the Stop button.
  parseAniAiCommand,
  addAnimeBackgroundBatch,
  // v28 (ported in v27.1): six separate per-worker logs + stats —
  // GET /api/auto-add/worker-logs + SSE "workerLog" frames.
  getWorkerLogs,
  onWorkerLog,
  getAniAiState,
  stopAniAi,
  onAniAiProgress,
} from "./lib/auto-add.js";
import { setDbClient as autoAddSetDbClient } from "./lib/auto-add-db.js";
import { setAppmetaClient as autoAddSetAppmetaClient } from "./lib/auto-add.js";
// v23: fetch helper with timeout — used by the webhook notification sender.
import { fetchWithTimeout } from "./lib/auto-add-net.js";
// v27.2 SMART SEARCH: local library + AniList metadata ranked search.
import { smartSearch, searchRateLimited } from "./lib/search.js";
// v27.2 FILTER METADATA BACKFILL: fills EMPTY season/studio/genres fields
// from AniList in a bounded background pass (never overwrites valid values).
import { startMetadataBackfill } from "./lib/backfill.js";
// DATA-INTEGRITY RELEASE: the persistence layer (reads/writes/redaction/
// hashing/OCC/versioning) lives in ./lib/persistence.js so it can be tested
// without booting the HTTP server. index.js keeps HTTP concerns only.
import { initSchema } from "./lib/schema.js";
import {
  setPersistenceClient,
  persistenceClient,
  DatabaseError,
  ConflictError,
  dbError,
  readStoredData,
  readFromTables,
  writeToTables,
  computeDataVersion,
  redactDataForClient,
  redactUsers,
  parseUserRow,
  parseAnimeRow,
  parseSponsorRow,
  parseCollectionRow,
  parseNewsRow,
  parseApiKeyRow,
  parseAdLogRow,
  parseAuditLogRow,
  parseUnlockRow,
  safeJson,
  hashSecret,
  verifySecret,
  isLegacyHash,
  isAdminRole,
  invalidateWriteSigs,
  recordWatchProgress,
  setFavorites,
  getWriteJournal,
  bootstrapDiagnostics,
  userSig,
  animeSig,
  collectionSig,
  newsSig,
  sponsorSig,
  apiKeySig,
} from "./lib/persistence.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..", "dist");
const port = Number(process.env.PORT || 8080);

// ---------------------------------------------------------------------------
//  File-based SQLite database (data.db)
// ---------------------------------------------------------------------------
//  The single source of truth.  Created automatically on first run via
//  CREATE TABLE IF NOT EXISTS statements in initSchema() below.
//
//  Location:  <project_root>/data.db   (same dir as package.json)
//
//  Back it up by copying this one file.  Delete it to reset everything.
// ---------------------------------------------------------------------------
const dbFile = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.resolve(__dirname, "..", "data.db");

// Path to database.sql - served at /api/db/schema.sql and executed at startup.
const schemaSqlFile = path.resolve(__dirname, "..", "database.sql");

let discordStatus = "Offline";
let discordClient = null;
const otpStore = new Map(); // 5-minute OTP codes — intentionally in-memory only

// ---------- libsql client (file: URL = local SQLite, no network) ----------
let dbClient = null;
let currentMode = "file"; // always "file" now

function getDbClient() {
  if (dbClient) return dbClient;
  // libsql client supports file: URLs natively — no HTTP, no auth token,
  // pure local disk I/O.  This is what makes data.db truly "file-based".
  dbClient = createClient({ url: `file:${dbFile}` });
  currentMode = "file";
  return dbClient;
}

// v20 SQLITE RESILIENCE: Enable WAL mode + busy_timeout.
//
// PROBLEM THIS FIXES:
//   When the Auto-Add importer is writing a HUGE franchise (One Piece has
//   1100+ episodes across ~15 seasons), each db.seasons.upsert / db.anime.create
//   call briefly holds a write lock. The default SQLite journal_mode=DELETE
//   gives writers an EXCLUSIVE lock — readers block immediately and any
//   SELECT during the write fails with SQLITE_BUSY.
//
//   The frontend polls /api/auto-add/status every 5s and calls refreshData()
//   → seedData() → /api/data → readStoredData() → SELECT * FROM animes.
//   During a One Piece import burst, this SELECT was failing with SQLITE_BUSY.
//   The COUNT(*) queries have .catch() that swallowed the error and returned
//   0, so readStoredData thought the DB was empty → returned null →
//   /api/data returned 404 → seedData returned EMPTY defaults →
//   catalog flashed "0 anime" for a few seconds mid-import.
//
// FIX:
//   1. PRAGMA journal_mode=WAL  — writers don't block readers. Readers see
//      the last-committed state even mid-write. This is the single biggest
//      SQLite concurrency win.
//   2. PRAGMA busy_timeout=5000 — if a writer IS briefly exclusive (e.g. during
//      COMMIT), readers wait up to 5s instead of failing immediately.
//   3. PRAGMA synchronous=NORMAL — safer than OFF (commits still hit disk) but
//      much faster than FULL. With WAL mode this is the recommended setting.
//
// These PRAGMAs are idempotent and safe to run on every server start.
// v26 FIX: the ping cache (lastPingResult + PING_CACHE_MS) lives HERE — it
// was moved to schema.js during an extraction but index.js still references
// it, which crashed pingDb() with a ReferenceError on boot.
let lastPingResult = { connected: false, latencyMs: 0, mode: "file", ts: 0 };
const PING_CACHE_MS = 2000;

let _pragmasApplied = false;
async function applyConcurrencyPragmas() {
  if (_pragmasApplied) return;
  const client = getDbClient();
  try {
    await client.execute("PRAGMA journal_mode=WAL");
    await client.execute("PRAGMA busy_timeout=5000");
    await client.execute("PRAGMA synchronous=NORMAL");
    _pragmasApplied = true;
    console.log("[AniSaw] SQLite pragmas applied: WAL mode, busy_timeout=5s, synchronous=NORMAL");
  } catch (err) {
    console.warn("[AniSaw] Could not apply SQLite pragmas:", err?.message);
  }
}

// ---------- Schema initialisation ----------
// (moved to ./lib/schema.js so tests create the identical schema; imported above)

async function pingDb() {
  const now = Date.now();
  if (now - lastPingResult.ts < PING_CACHE_MS) {
    return { connected: lastPingResult.connected, latencyMs: lastPingResult.latencyMs, mode: lastPingResult.mode };
  }
  try {
    const client = getDbClient();
    const start = Date.now();
    await client.execute("SELECT 1");
    const result = { connected: true, latencyMs: Date.now() - start, mode: currentMode };
    lastPingResult = { ...result, ts: now };
    return result;
  } catch (err) {
    const result = { connected: false, error: err?.message || "Database connection failed.", mode: currentMode };
    lastPingResult = { connected: false, latencyMs: 0, mode: currentMode, ts: now };
    return result;
  }
}

// (readStoredData / readFromTables moved to ./lib/persistence.js — imported above)

// (row parsers moved to ./lib/persistence.js)

// (writeStoredData / writeToTables moved to ./lib/persistence.js)

// ---------------------------------------------------------------------------
//  HTTP utilities — request ids, JSON body limits, gzip, safe responses
// ---------------------------------------------------------------------------
//  Every /api/* request gets an id (also returned as X-Request-Id) so a
//  client report can be correlated with the server access log line, which
//  records method, path, status, duration and (on 5xx) the redacted DB
//  error class — never bodies, tokens, or SQL parameters.

function requestId() {
  return randomBytes(8).toString("hex");
}

const MAX_BODY_BYTES_DEFAULT = 10 * 1024 * 1024; // 10 MB for ordinary endpoints
const MAX_BODY_BYTES_DATA = 256 * 1024 * 1024;   // /api/data legitimately carries huge libraries

function readJsonLimited(req, maxBytes = MAX_BODY_BYTES_DEFAULT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.removeAllListeners("data");
        req.removeAllListeners("end");
        const err = new Error(`Request body exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
        err.status = 413;
        reject(err);
        req.resume(); // drain
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        const err = new Error("Request body is not valid JSON.");
        err.status = 400;
        reject(err);
      }
    });
    req.on("error", (e) => { e.status = 400; reject(e); });
  });
}

// Back-compat alias used throughout the older handlers.
async function readJson(req) {
  return readJsonLimited(req);
}

// JSON response with gzip when the client accepts it and the payload is big
// enough to matter (mobile latency + bandwidth win on /api/data).
import zlib from "node:zlib";
function sendJson(req, res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Vary": "Accept-Encoding, Cookie",
    ...extraHeaders,
  };
  const accept = String(req?.headers?.["accept-encoding"] || "");
  if (body.length >= 4096 && /\bgzip\b/.test(accept)) {
    try {
      const gz = zlib.gzipSync(body, { level: 6 });
      headers["Content-Encoding"] = "gzip";
      headers["Content-Length"] = String(gz.length);
      res.writeHead(status, headers);
      res.end(gz);
      return;
    } catch { /* fall through to identity */ }
  }
  headers["Content-Length"] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

function sendDbError(req, res, err, reqIdVal, context) {
  const derr = dbError(err, context);
  console.error(`[AniSaw ${reqIdVal}] db error (${derr.class}) in ${context}: ${derr.detail}`);
  sendJson(req, res, derr.httpStatus || 503, {
    ok: false,
    error: derr.safeMessage,
    code: derr.class,
    retryable: derr.retryable,
    requestId: reqIdVal,
  });
}

// ---------------------------------------------------------------------------
//  Session resolution + authorization guards
// ---------------------------------------------------------------------------
//  The anisaw_session HttpOnly cookie is the authoritative credential for
//  API authorization (the body-token fallback exists for older clients).

// (SESSION_COOKIE_NAME is declared further below — function calls only run after module init, so the reference is safe.)

async function getSessionUser(req, bodyToken) {
  const cookies = parseCookies(req);
  const token = String(bodyToken || cookies[SESSION_COOKIE_NAME] || "");
  if (!token) return { user: null, token: null };
  const client = getDbClient();
  let row;
  try {
    const result = await client.execute({
      sql: `SELECT s.token, s.user_id, s.expires_at, u.id AS uid
            FROM user_sessions s LEFT JOIN users u ON u.id = s.user_id
            WHERE s.token = ?`,
      args: [token]
    });
    if (!result.rows.length) return { user: null, token: null };
    row = result.rows[0];
  } catch (err) {
    throw dbError(err, "session lookup");
  }
  if (row.expires_at && new Date(String(row.expires_at)).getTime() < Date.now()) {
    await client.execute({ sql: `DELETE FROM user_sessions WHERE token = ?`, args: [token] }).catch(() => {});
    return { user: null, token: null };
  }
  if (!row.uid) return { user: null, token: null }; // session for a deleted user
  const userRes = await client.execute({ sql: "SELECT * FROM users WHERE id = ?", args: [row.user_id] })
    .catch((e) => { throw dbError(e, "session user read"); });
  if (!userRes.rows.length) return { user: null, token: null };
  return { user: parseUserRow(userRes.rows[0]), token };
}

// Admin guard for destructive/admin endpoints. On a fresh install with zero
// users there is no admin to authenticate yet, so bootstrap mode allows the
// call (the first two signups become founders).
async function requireAdmin(req, res, reqIdVal) {
  let session;
  try {
    session = await getSessionUser(req);
  } catch (err) {
    sendDbError(req, res, err, reqIdVal, "admin auth");
    return null;
  }
  const user = session.user;
  if (user && isAdminRole(user.role)) return user;
  const client = getDbClient();
  try {
    const r = await client.execute("SELECT COUNT(*) AS c FROM users");
    if (Number(r.rows[0]?.c || 0) === 0) return { id: null, role: "founder", _bootstrap: true }; // bootstrap mode
  } catch (err) {
    sendDbError(req, res, err, reqIdVal, "admin auth (user count)");
    return null;
  }
  sendJson(req, res, user ? 403 : 401, {
    ok: false,
    error: user ? "Administrator privileges are required for this action." : "You must be logged in to do this.",
    requestId: reqIdVal,
  });
  return null;
}

// ---------------------------------------------------------------------------
//  writeStoredData — thin wrapper preserving the old call sites
// ---------------------------------------------------------------------------
//  NOTE: callers that need the full safety features (session guards, OCC)
//  call writeToTables directly with opts. This wrapper is for internal
//  server-side writes that are inherently trusted.
async function writeStoredData(data, opts = {}) {
  const client = getDbClient();
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  const result = await writeToTables(client, data, { sessionUser: { id: "__server__", role: "founder" }, ...opts });
  lastStats = null;
  lastStatsTs = 0;
  lastPingResult = { connected: true, latencyMs: 0, mode: currentMode, ts: Date.now() };
  return { bytes, ...result };
}

// ---------- Auth helpers ----------

function sha256hex(text) {
  return createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function newToken() {
  return randomBytes(32).toString("hex");
}

function deriveDeviceId(userId, fingerprint) {
  return `dev-${sha256hex(`${userId}|${fingerprint}`).slice(0, 24)}`;
}

function parseDeviceName(ua) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /SamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /CriOS\//.test(ua) ? "Chrome (iOS)"
    : /FxiOS\//.test(ua) ? "Firefox (iOS)"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari"
    : "Browser";
  const os = /Windows NT 10/.test(ua) ? "Windows 10/11"
    : /Windows NT 6\.3/.test(ua) ? "Windows 8.1"
    : /Windows NT 6\.2/.test(ua) ? "Windows 8"
    : /Windows NT 6\.1/.test(ua) ? "Windows 7"
    : /Windows NT/.test(ua) ? "Windows"
    : /iPhone OS 1[7-9]/.test(ua) ? "iOS 17+"
    : /iPhone OS 1[0-6]/.test(ua) ? "iOS"
    : /iPhone/.test(ua) ? "iOS"
    : /iPad/.test(ua) ? "iPadOS"
    : /Mac OS X 1[0-4]/.test(ua) ? "macOS"
    : /Mac OS X/.test(ua) ? "macOS"
    : /Android 1[0-4]/.test(ua) ? `Android ${ua.match(/Android (\d+)/)?.[1] || ""}`
    : /Android/.test(ua) ? "Android"
    : /CrOS/.test(ua) ? "Chrome OS"
    : /Linux/.test(ua) ? "Linux"
    : "Unknown OS";
  return `${browser} on ${os}`;
}

function clientIp(req) {
  const headers = [
    "cf-connecting-ip", "x-client-ip", "x-real-ip", "true-client-ip",
    "x-forwarded-for", "x-forwarded", "forwarded-for", "forwarded",
    "x-cluster-client-ip",
  ];
  for (const header of headers) {
    const value = req.headers[header];
    if (typeof value === "string" && value.trim()) {
      const ip = value.split(",")[0].trim();
      if (ip && ip !== "unknown") return ip;
    }
    if (Array.isArray(value) && value.length && String(value[0]).trim()) {
      return String(value[0]).trim();
    }
  }
  if (req.socket?.remoteAddress) {
    return req.socket.remoteAddress.replace(/^::ffff:/, "");
  }
  return "unknown";
}

// Best-effort IP geolocation. Returns a string like "City, Region, Country"
// or null when the lookup fails / the IP is local. Uses the free ipwho.is
// service (no API key, ~10k requests/month). We keep the timeout tight so
// OTP send is never blocked more than ~4s if the geo service is slow.
async function lookupIpLocation(ip) {
  if (!ip || ip === "unknown") return null;
  // Skip RFC1918 / loopback / link-local addresses — they have no public geo.
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc00:|fe80:|localhost$)/i.test(ip)) {
    return "Local network";
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: controller.signal,
      headers: { "Accept": "application/json" }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.success === false) return null;
    const parts = [data.city, data.region, data.country].filter(Boolean);
    if (parts.length) return parts.join(", ");
    if (data.country) return String(data.country);
    return null;
  } catch {
    return null;
  }
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function maskEmail(email) {
  const e = String(email || "").trim();
  if (!e) return "";
  const at = e.lastIndexOf("@");
  if (at < 1) return e;
  const name = e.slice(0, at);
  const domain = e.slice(at + 1);
  const visible = name.slice(0, Math.min(2, name.length));
  const masked = visible + "*".repeat(Math.max(2, name.length - visible.length));
  return `${masked}@${domain}`;
}

// Build a polished, mobile-friendly HTML email for an OTP. Two flavours:
//   • "login"      — "Someone tried to log in to your account from ..."
//   • anything else (signup / register / verification) —
//                   "Our website needs to verify your account before you can use it."
// Both versions show the 6-digit code prominently and include the activity
// details (IP / Location / Device / masked email) so the recipient can spot
// suspicious attempts at a glance.
function buildOtpEmail({ code, purpose, email, context = {} }) {
  const purposeKey = String(purpose || "verification").toLowerCase();
  const isLogin = purposeKey === "login";

  const ip = context.ip || "Unknown";
  const location = context.location || "Unknown";
  const device = context.device || "Unknown device";
  const maskedEmail = maskEmail(email);
  const year = new Date().getFullYear();

  const title = isLogin ? "Login attempt detected" : "Verify your account";

  const intro = isLogin
    ? `Someone is trying to log in to your <strong style="color:#ffffff">${escapeHtml(maskedEmail)}</strong> account. Our website needs to verify that it's really you. If this was you, use the code below to continue. If it wasn't you, ignore this email and consider changing your password.`
    : `Our website needs to verify your account before you can use it — this is to confirm that it's really you trying to sign up with <strong style="color:#ffffff">${escapeHtml(maskedEmail)}</strong>. Here is your OTP code:`;

  const footer = isLogin
    ? `If you did not attempt to log in, please secure your account immediately by changing your password and revoking active sessions from Settings. Never share this code with anyone — AniSaw staff will never ask for it.`
    : `If you didn't request this code, you can safely ignore this email — no account will be created. Never share this code with anyone — AniSaw staff will never ask for it.`;

  const subject = isLogin
    ? `AniSaw login code: ${code}`
    : `AniSaw verification code: ${code}`;

  const baseStyle = `font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;background:#0b0d12;color:#e8eaf0;margin:0;padding:0;-webkit-font-smoothing:antialiased`;
  const cardStyle = `max-width:540px;margin:32px auto;background:#11141b;border:1px solid #1f2433;border-radius:14px;overflow:hidden;box-shadow:0 6px 30px rgba(0,0,0,.45)`;
  const headStyle = `padding:22px 28px;border-bottom:1px solid #1f2433;display:flex;align-items:center;gap:10px`;
  const bodyStyle = `padding:28px`;
  const codeStyle = `font-size:34px;font-weight:800;letter-spacing:8px;color:#7dd3fc;background:#0c1118;border:1px dashed #2a3148;border-radius:10px;padding:18px 0;text-align:center;margin:18px 0 6px`;
  const footStyle = `padding:18px 28px;border-top:1px solid #1f2433;color:#7a8094;font-size:12px;line-height:1.55`;
  const labelStyle = `color:#7a8094;font-size:11px;text-transform:uppercase;letter-spacing:.08em`;
  const valueStyle = `color:#e8eaf0;font-size:14px;font-weight:600`;
  const rowStyle = `display:flex;justify-content:space-between;align-items:center;gap:12px;padding:9px 0;border-bottom:1px solid #1a1f2e`;
  const lastRow = `border-bottom:none`;
  const h1Style = `margin:0 0 8px;font-size:22px;font-weight:700;color:#ffffff;line-height:1.25`;
  const pStyle = `margin:0 0 14px;font-size:14px;line-height:1.6;color:#c8cdd9`;
  const smallNote = `margin-top:14px;font-size:12px;line-height:1.55;color:#7a8094`;

  const infoRows = `
    <div style="${rowStyle}"><span style="${labelStyle}">IP address</span><span style="${valueStyle}">${escapeHtml(ip)}</span></div>
    <div style="${rowStyle}"><span style="${labelStyle}">Location</span><span style="${valueStyle}">${escapeHtml(location)}</span></div>
    <div style="${rowStyle}"><span style="${labelStyle}">Device</span><span style="${valueStyle}">${escapeHtml(device)}</span></div>
    <div style="${rowStyle}${lastRow ? ';' + lastRow : ''}"><span style="${labelStyle}">Account</span><span style="${valueStyle}">${escapeHtml(maskedEmail)}</span></div>
  `;

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="${baseStyle}">
  <div style="${cardStyle}">
    <div style="${headStyle}">
      <div style="width:10px;height:10px;border-radius:50%;background:#7dd3fc;box-shadow:0 0 12px #7dd3fc;flex-shrink:0"></div>
      <strong style="color:#ffffff;letter-spacing:.06em;font-size:15px">AniSaw</strong>
    </div>
    <div style="${bodyStyle}">
      <h1 style="${h1Style}">${escapeHtml(title)}</h1>
      <p style="${pStyle}">${intro}</p>
      <div style="margin:18px 0 10px">
        <div style="${labelStyle};margin-bottom:8px">Your verification code</div>
        <div style="${codeStyle}">${escapeHtml(code)}</div>
        <div style="font-size:12px;color:#7a8094;text-align:center">Expires in 5 minutes</div>
      </div>
      <div style="margin-top:20px">
        <div style="${labelStyle};margin-bottom:6px">Activity details</div>
        ${infoRows}
      </div>
      <p style="${smallNote}">${footer}</p>
    </div>
    <div style="${footStyle}">
      © ${year} AniSaw. This email was sent to ${escapeHtml(email)} because a verification code was requested for your account.<br>
      If you did not initiate this request, you can safely ignore this email.
    </div>
  </div>
</body>
</html>`;

  const plainIntro = intro.replace(/<[^>]+>/g, "");
  const text = `${title}\n\n${plainIntro}\n\nYour verification code: ${code}\n(Expires in 5 minutes)\n\nActivity details:\n  IP address: ${ip}\n  Location:   ${location}\n  Device:     ${device}\n  Account:    ${maskedEmail}\n\n${footer.replace(/<[^>]+>/g, "")}\n\n© ${year} AniSaw`;

  return { html, text, subject };
}

async function recordDevice(client, { userId, fingerprint, userAgent, mac, ip }) {
  const deviceId = deriveDeviceId(userId, fingerprint);
  const deviceName = parseDeviceName(userAgent);
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO user_devices (id, user_id, ip, mac, fingerprint, user_agent, device_name, last_seen_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            ip=excluded.ip, mac=excluded.mac, user_agent=excluded.user_agent,
            device_name=excluded.device_name, last_seen_at=excluded.last_seen_at`,
    args: [deviceId, userId, ip, mac || "hidden-by-browser", fingerprint, userAgent || "", deviceName, now, now]
  });
  return { id: deviceId, userId, ip, mac: mac || "hidden-by-browser", fingerprint, userAgent, deviceName, lastSeenAt: now };
}

// ---------- Stats ----------

let lastStats = null;
let lastStatsTs = 0;
const STATS_CACHE_MS = 2000;

async function getDbStats() {
  const now = Date.now();
  if (lastStats && now - lastStatsTs < STATS_CACHE_MS) {
    return lastStats;
  }

  const ping = await pingDb();
  // For a local file DB, "total quota" is the disk free space (best effort).
  // We use a generous 5 GB default so the dashboard always shows a sensible
  // bar; the actual file size is what matters and is reported as usedBytes.
  const totalBytes = 5 * 1024 * 1024 * 1024;
  if (!ping.connected) {
    return {
      connected: false,
      error: ping.error,
      usedBytes: 0,
      totalBytes,
      availableBytes: totalBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
  try {
    const client = getDbClient();
    // For a local file, the ACTUAL database size is the file size on disk.
    let actualDbBytes = 0;
    try {
      const st = await stat(dbFile);
      actualDbBytes = st.size;
    } catch (err) {
      console.warn("[AniSaw] Could not stat data.db file:", err?.message);
    }
    // Fallback: PRAGMA page_size * page_count
    if (actualDbBytes === 0) {
      try {
        const pageSizeRes = await client.execute("PRAGMA page_size");
        const pageCountRes = await client.execute("PRAGMA page_count");
        const pageSize = Number(pageSizeRes.rows[0]?.["page_size"] || pageSizeRes.rows[0]?.ps || 0);
        const pageCount = Number(pageCountRes.rows[0]?.["page_count"] || pageCountRes.rows[0]?.pc || 0);
        actualDbBytes = pageSize * pageCount;
      } catch (err) {
        console.warn("[AniSaw] Could not read PRAGMA page_size/page_count:", err?.message);
      }
    }

    const [animeStats, userStats, collStats, newsStats, seasonsRes] = await Promise.all([
      client.execute("SELECT COUNT(*) as c FROM animes"),
      client.execute("SELECT COUNT(*) as c FROM users"),
      client.execute("SELECT COUNT(*) as c FROM collections"),
      client.execute("SELECT COUNT(*) as c FROM news"),
      client.execute("SELECT seasons FROM animes").catch(() => ({ rows: [] })),
    ]);

    const animeCount = Number(animeStats.rows[0]?.c || 0);
    const userCount = Number(userStats.rows[0]?.c || 0);
    const collectionCount = Number(collStats.rows[0]?.c || 0);
    const newsCount = Number(newsStats.rows[0]?.c || 0);

    let episodeCount = 0, sourceCount = 0;
    for (const row of seasonsRes.rows) {
      try {
        const seasons = safeJson(row.seasons, []);
        for (const s of seasons) {
          for (const p of (s.parts || [])) {
            episodeCount += (p.episodes || []).length;
            for (const e of (p.episodes || [])) {
              sourceCount += (e.sources || []).length;
            }
          }
        }
      } catch {}
    }

    const [
      animeBytesRes, userBytesRes, collBytesRes, newsBytesRes,
      metaBytesRes, apiBytesRes, adLogBytesRes, auditBytesRes
    ] = await Promise.all([
      client.execute("SELECT COALESCE(SUM(LENGTH(id) + LENGTH(title) + LENGTH(COALESCE(seasons,'')) + LENGTH(COALESCE(synopsis,'')) + LENGTH(COALESCE(poster,'')) + LENGTH(COALESCE(banner,'')) + LENGTH(COALESCE(staff,'')) + LENGTH(COALESCE(characters,'')) + LENGTH(COALESCE(genres,'')) + LENGTH(COALESCE(tags,''))), 0) as b FROM animes").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(email) + LENGTH(username) + LENGTH(password_hash) + LENGTH(COALESCE(watching,'')) + LENGTH(COALESCE(watched,'')) + LENGTH(COALESCE(favorites,'')) + LENGTH(COALESCE(watch_history,''))), 0) as b FROM users").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(title) + LENGTH(description) + LENGTH(anime_ids)), 0) as b FROM collections").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(title) + LENGTH(body) + LENGTH(COALESCE(image,''))), 0) as b FROM news").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(value)), 0) as b FROM appmeta").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(key) + LENGTH(name)), 0) as b FROM api_keys").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(id) + LENGTH(COALESCE(provider,''))), 0) as b FROM ad_logs").catch(() => ({ rows: [{ b: 0 }] })),
      client.execute("SELECT COALESCE(SUM(LENGTH(action) + LENGTH(target) + LENGTH(details)), 0) as b FROM audit_logs").catch(() => ({ rows: [{ b: 0 }] })),
    ]);

    const animeBytes = Number(animeBytesRes.rows[0]?.b || 0);
    const userBytes = Number(userBytesRes.rows[0]?.b || 0);
    const siteBytes = Number(collBytesRes.rows[0]?.b || 0) + Number(newsBytesRes.rows[0]?.b || 0) + Number(metaBytesRes.rows[0]?.b || 0) + Number(apiBytesRes.rows[0]?.b || 0) + Number(adLogBytesRes.rows[0]?.b || 0) + Number(auditBytesRes.rows[0]?.b || 0);

    const result = {
      connected: true,
      latencyMs: ping.latencyMs,
      usedBytes: actualDbBytes,
      totalBytes,
      availableBytes: Math.max(0, totalBytes - actualDbBytes),
      animeBytes,
      userBytes,
      siteBytes,
      animeCount,
      userCount,
      episodeCount,
      sourceCount,
      collectionCount,
      newsCount,
      updatedAt: new Date().toISOString()
    };
    lastStats = result;
    lastStatsTs = Date.now();
    return result;
  } catch (err) {
    return {
      connected: false,
      error: err?.message || "Failed to read stats.",
      usedBytes: 0,
      totalBytes,
      availableBytes: totalBytes,
      animeBytes: 0,
      userBytes: 0,
      siteBytes: 0,
      animeCount: 0,
      userCount: 0,
      episodeCount: 0,
      sourceCount: 0,
      collectionCount: 0,
      newsCount: 0,
      updatedAt: null
    };
  }
}

// ---------- Helpers ----------
// (readJson lives at the top of the file with the size-limited version)

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

// ---------------------------------------------------------------------------
//  Sponsor image storage
// ---------------------------------------------------------------------------
//  Sponsor posters are uploaded by the admin and stored ON THE SITE itself
//  under <project_root>/uploads/sponsors/.  The file is written byte-for-byte
//  from the upload — we do NOT re-encode, resize, or recompress it, so the
//  displayed image is byte-identical to what the admin chose (full original
//  quality).  Each file gets a unique id; the sponsor row stores that id in
//  `image_id` and the public URL is `/uploads/sponsors/<id>.<ext>`.
//
//  When a sponsor is deleted (manually via the admin UI OR automatically
//  because its active window expired), the image file is unlinked too so the
//  disk doesn't fill up with orphan posters.
// ---------------------------------------------------------------------------
const uploadsDir = path.resolve(__dirname, "..", "uploads");
const sponsorUploadsDir = path.join(uploadsDir, "sponsors");

async function ensureSponsorUploadDir() {
  try {
    await mkdir(sponsorUploadsDir, { recursive: true });
  } catch (err) {
    if (err && err.code !== "EEXIST") console.warn("[AniSaw] mkdir uploads/sponsors failed:", err?.message || err);
  }
}

// Map a sponsor image_id (and optional ext) to its absolute file path.
function sponsorImagePath(imageId, ext) {
  const safeId = String(imageId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  const safeExt = String(ext || "png").toLowerCase().replace(/[^a-z0-9]/g, "");
  return path.join(sponsorUploadsDir, `${safeId}.${safeExt || "png"}`);
}

// Delete a sponsor image file by image_id + ext.  Silently no-ops if the
// file doesn't exist (already deleted, never created, etc.).
async function deleteSponsorImageFile(imageId, ext) {
  if (!imageId) return;
  try {
    const file = sponsorImagePath(imageId, ext);
    await unlink(file);
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      console.warn("[AniSaw] deleteSponsorImageFile failed:", err?.message || err);
    }
  }
}

// Auto-cleanup: delete every sponsor whose expires_at is in the past, and
// also delete the associated image file.  Called once at boot and then on
// a 30-second interval.  Returns the number of sponsors purged.
async function purgeExpiredSponsors() {
  try {
    const client = getDbClient();
    const nowIso = new Date().toISOString();
    const expired = await client.execute(
      "SELECT id, image_id, image_ext FROM sponsors WHERE expires_at IS NOT NULL AND expires_at < ?",
      [nowIso]
    );
    if (!expired.rows || expired.rows.length === 0) return 0;
    const ids = expired.rows.map((r) => String(r.id));
    // Delete image files first (best-effort).
    for (const r of expired.rows) {
      await deleteSponsorImageFile(r.image_id, r.image_ext);
    }
    // Then delete the rows in a single batch.
    const batch = ids.map((id) => ({ sql: "DELETE FROM sponsors WHERE id = ?", args: [id] }));
    for (let i = 0; i < batch.length; i += 80) {
      await client.batch(batch.slice(i, i + 80), "write");
    }
    console.log(`[AniSaw] Auto-purged ${ids.length} expired sponsor(s) and their image files.`);
    return ids.length;
  } catch (err) {
    console.warn("[AniSaw] purgeExpiredSponsors error:", err?.message || err);
    return 0;
  }
}

// =============================================================================
//  DISCORD BOT (rebuilt)
// -----------------------------------------------------------------------------
//  Simple announcement bot driven entirely from the admin panel:
//    • Config: bot token + channel ID + optional role ID + 3 toggles
//      (new anime / new season / new episode).
//    • /api/discord/enable  -> persist enabled=true, log the bot in.
//    • /api/discord/disable -> log the bot out, persist enabled=false.
//    • On server boot, if enabled=true && token && channel, auto-start.
//
//  Announcement formats:
//    NEW ANIME  -> "A new anime <title> has been added in our website"
//    NEW SEASON -> "<title> Season <n> has been released"
//    NEW EPISODE-> "<title> Episode <n> has been released"
//  Every message carries an embed:  title = anime title, url = anime page,
//  image = anime poster.  If a role ID is configured, the role mention is
//  appended on its own line UNDER the text; without a role ID the message
//  is sent normally.
// =============================================================================

function buildDiscordAnnouncement(config, sample = {}) {
  const animeName = String(sample.animeName || "Test Anime").trim() || "Test Anime";
  const type = String(sample.type || "episode").toLowerCase();

  let text;
  if (type === "anime") {
    text = `A new anime ${animeName} has been added in our website`;
  } else if (type === "season") {
    const seasonNumber = Number(sample.seasonNumber || sample.season || 1) || 1;
    text = `${animeName} Season ${seasonNumber} has been released`;
  } else {
    const episodeNumber = Number(sample.episodeNumber || sample.episode || 1) || 1;
    text = `${animeName} Episode ${episodeNumber} has been released`;
  }

  // Optional role mention goes UNDER the text (own line). If no role ID is
  // configured the message is sent normally, without any mention.
  // v24: webhook mode has its own role ID field (webhookRoleId) so webhooks
  // can mention roles too — bot mode keeps using roleId.
  const roleId = String(config?.roleId || config?.webhookRoleId || "").replace(/[^0-9]/g, "");
  const content = roleId ? `${text}\n<@&${roleId}>` : text;

  // v18.1 Embed layout (in order):
  //   title       = anime title
  //   url         = anime page on the site
  //   description = anime synopsis/description
  //   image       = anime poster
  const embed = {
    title: animeName,
    url: sample.url || undefined,
    color:
      Number.parseInt(
        String(config?.embedColor || "#4ade80").replace("#", ""),
        16
      ) || 4902528,
  };
  const description = cleanSynopsisForDiscord(sample.description);
  if (description) embed.description = description;
  if (sample.poster) embed.image = { url: sample.poster };

  return { content, embed };
}

// Clean an anime synopsis for a Discord embed description: strip HTML,
// decode common entities, collapse whitespace, and cap the length
// (Discord embed descriptions allow up to 4096 chars — we keep 600 so the
// poster stays visible without expanding the embed into a wall of text).
function cleanSynopsisForDiscord(text) {
  const cleaned = String(text || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\r/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= 600) return cleaned;
  return cleaned.slice(0, 600).replace(/\s+\S*$/, "") + "…";
}

async function closeDiscordClient() {
  if (discordClient) {
    const dying = discordClient;
    discordClient = null;
    try { await dying.destroy(); } catch {}
  }
  discordStatus = "Offline";
}

async function startDiscordClient(config) {
  await closeDiscordClient();
  discordStatus = "Connecting to Discord...";
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  discordClient = client;

  // Safety net: if login() neither resolves nor fires "ready" within 15s,
  // give up. (login() normally resolves once the READY gateway event lands.)
  let readyTimer = null;
  const ready = new Promise((resolve, reject) => {
    readyTimer = setTimeout(() => {
      reject(new Error("Discord login timed out. Check token, intents, and network."));
    }, 15000);
    client.once("ready", () => { clearTimeout(readyTimer); resolve(); });
    client.once("error", (err) => { clearTimeout(readyTimer); reject(err); });
  });
  // Swallow rejections that happen after login() already failed — otherwise
  // they surface as noisy unhandled promise rejections in the console.
  ready.catch(() => {});

  client.once("ready", async () => {
    discordStatus = `Online as ${client.user?.tag || client.user?.username || "Discord bot"}`;
    const status = ["online", "idle", "dnd", "invisible"].includes(config.botStatus) ? config.botStatus : "online";
    try { client.user?.setPresence({ status, activities: [] }); } catch (err) { console.log("Presence error:", err); }
    console.log(`[AniSaw] Discord bot ${discordStatus}`);
  });

  client.on("error", (err) => {
    console.warn("[AniSaw] Discord client error:", err?.message || err);
  });

  try {
    await client.login(config.botToken);
  } catch (err) {
    clearTimeout(readyTimer);
    throw err;
  }
  await ready;
  return client;
}

// v24: normalize the admin's "Domain" setting into an origin (scheme + host).
// Accepts "anisaw-fun.onrender.com", "https://anisaw-fun.onrender.com",
// "http://host:8080/" etc. A bare host gets https:// prepended.
function normalizeNotifyDomain(raw) {
  const v = String(raw || "").trim().replace(/\/+$/, "");
  if (!v) return "";
  if (/^https?:\/\//i.test(v)) return v;
  return `https://${v}`;
}

// v24: resolve the base origin used for links inside Discord announcements.
// Priority: the admin's explicit Domain setting → the last-seen browser origin
// (siteOrigin) → the SITE_URL env var. This fixes notifications linking to an
// internal host (e.g. http://in3a.wammuhost.com:25708) when the real site is
// hosted somewhere else — the admin sets Domain once and every link uses it.
function resolveNotifyOrigin(config) {
  const domain = normalizeNotifyDomain(config?.domain);
  if (domain) return domain;
  return String(config?.siteOrigin || process.env.SITE_URL || "").replace(/\/+$/, "");
}

async function sendDiscordMessage(config, sample = {}) {
  // v23 WEBHOOK MODE: when the notification method is set to "webhook", the
  // announcement is a single HTTPS POST to the webhook URL — no bot client,
  // no gateway login, no token. Discord webhooks accept the exact same
  // { content, embeds } payload shape the bot path builds.
  //
  // v24 WEBHOOK EXTRAS:
  //   • username    — the admin's custom "Webhook name" (optional)
  //   • avatar_url  — the admin's custom "Webhook avatar"; when empty we
  //                   auto-use the site's own favicon as the avatar
  //   • role mention — webhookRoleId works exactly like bot mode's roleId
  if (config?.mode === "webhook") {
    const url = String(config.webhookUrl || "").trim();
    if (!url) throw new Error("Webhook URL is required.");
    const { content, embed } = buildDiscordAnnouncement(config, sample);
    // v24: custom name + avatar. Avatar falls back to the site favicon so the
    // webhook looks branded out of the box (the admin can override it).
    const webhookName = String(config.webhookName || "").trim();
    let webhookAvatar = String(config.webhookAvatarUrl || "").trim();
    if (!webhookAvatar) {
      const origin = resolveNotifyOrigin(config);
      if (origin) webhookAvatar = `${origin}/favicon.ico`;
    }
    const payload = {
      content,
      embeds: embed ? [embed] : [],
      allowed_mentions: { parse: ["roles"] },
    };
    if (webhookName) payload.username = webhookName.slice(0, 80); // Discord cap: 80 chars
    if (webhookAvatar) payload.avatar_url = webhookAvatar;
    const resp = await fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }, 15000);
    if (!resp.ok) {
      let detail = "";
      try { detail = (await resp.text()).slice(0, 200); } catch { /* ignore */ }
      throw new Error(`Webhook HTTP ${resp.status}${detail ? `: ${detail}` : ""}`);
    }
    return;
  }
  // BOT MODE (default / legacy configs): log in the gateway client and send
  // through discord.js as before.
  if (!discordClient?.isReady()) {
    try {
      await startDiscordClient(config);
    } catch (err) {
      // Surface the login error instead of leaving the status stuck on
      // "Connecting to Discord..." (e.g. background auto-add announcements).
      discordStatus = err?.message || "Discord login failed.";
      throw err;
    }
  }
  if (!discordClient?.isReady()) throw new Error("Discord bot is not online.");
  const channel = await discordClient.channels.fetch(config.channelId);
  if (!channel || !channel.isTextBased()) throw new Error("Channel ID must point to a text channel.");
  const { content, embed } = buildDiscordAnnouncement(config, sample);
  await channel.send({
    content,
    allowedMentions: { parse: ["roles"] },
    embeds: [embed]
  });
}

// v23: is this notification config in webhook mode with a usable URL?
function isWebhookConfigured(config) {
  return config?.mode === "webhook" && !!String(config.webhookUrl || "").trim();
}

// v23: is this notification config ready to send (webhook URL, or bot
// token + channel ID)?
function isNotifySendable(config) {
  if (!config) return false;
  if (config.mode === "webhook") return !!String(config.webhookUrl || "").trim();
  return !!String(config.botToken || "").trim() && !!String(config.channelId || "").trim();
}

// ---------- Discord config persistence (appmeta) ----------

async function readDiscordConfigFromDb() {
  try {
    const client = getDbClient();
    const r = await client.execute("SELECT value FROM appmeta WHERE key = 'discord'");
    if (r.rows?.[0]?.value) {
      const parsed = JSON.parse(typeof r.rows[0].value === "string" ? r.rows[0].value : String(r.rows[0].value));
      return parsed && typeof parsed === "object" ? parsed : null;
    }
  } catch (err) {
    console.warn("[AniSaw] readDiscordConfigFromDb error:", err?.message || err);
  }
  return null;
}

// ---------- v18.5: Brand asset file helpers ----------
// These wrap raw PNG bytes in ICO / SVG containers and write the result to
// both public/ (dev mode, served by Vite) and dist/ (production mode, served
// by the node server). The browser converts any input (JPG/GIF/SVG/PNG) to
// PNG via canvas before uploading, so we only deal with PNG input here.

// Wrap raw PNG bytes in a modern ICO container (PNG-embedded ICO, supported
// by all modern browsers since Chrome 88 / Firefox 89 / Safari 14).
//
// ICO layout:
//   Header (6 bytes):  reserved=0, type=1 (ICO), count=1
//   Directory (16 bytes): width, height, colors, reserved, planes, bpp, size, offset
//   Image data: raw PNG bytes
//
// For images >= 256px in either dimension, the width/height byte is set to 0
// (which means "256" in ICO spec). For smaller images, the actual dimension
// is used. Modern browsers all interpret 0 correctly.
//
// v18.6: HARDENED — the PNG bytes are now strictly validated before the ICO
// wrapper is built, so corrupt / non-PNG data cannot silently become a
// broken favicon. The browser converts JPG/GIF/SVG → PNG via canvas before
// uploading (see fileToPngDataUrl in src/shared.tsx), so we only ever expect
// PNG bytes here. But we still validate, because a bug in the browser-side
// conversion (or a hand-crafted malicious upload) should never be able to
// produce an invalid favicon.ico on disk.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Maximum accepted PNG size for a favicon — 512 KiB. Plenty for any reasonable
// favicon (a 256x256 RGBA PNG is ~30KB), and prevents a malicious upload
// from filling the disk or hanging the server.
const MAX_FAVICON_PNG_BYTES = 512 * 1024;

function pngBytesToIcoBuffer(pngBytes) {
  if (!Buffer.isBuffer(pngBytes) || pngBytes.length < 24) {
    throw new Error("PNG bytes too short — not a valid PNG file.");
  }
  if (pngBytes.length > MAX_FAVICON_PNG_BYTES) {
    throw new Error(`PNG too large for favicon (${pngBytes.length} bytes > ${MAX_FAVICON_PNG_BYTES}).`);
  }
  // Validate the 8-byte PNG signature so a non-PNG (or corrupt) upload is
  // rejected before we read garbage dimensions from offset 16/20.
  const sig = pngBytes.subarray(0, 8);
  if (!sig.equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature — the uploaded data is not a valid PNG file.");
  }
  // PNG IHDR chunk layout (after 8-byte signature):
  //   offset 8:  4-byte length (always 0x0D for IHDR)
  //   offset 12: 4-byte chunk type ("IHDR")
  //   offset 16: 4-byte width (big-endian)
  //   offset 20: 4-byte height (big-endian)
  //   ... (bit depth, color type, etc.)
  // We only need width + height for the ICO directory entry.
  const width = pngBytes.readUInt32BE(16);
  const height = pngBytes.readUInt32BE(20);
  if (!width || !height || width > 0xFFFFFFFF || height > 0xFFFFFFFF) {
    throw new Error(`Invalid PNG dimensions (${width}x${height}).`);
  }
  // ICO width/height are single bytes; 0 means "256" per the ICO spec.
  const w = width >= 256 ? 0 : width;
  const h = height >= 256 ? 0 : height;

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);   // reserved
  header.writeUInt16LE(1, 2);   // type (1 = ICO)
  header.writeUInt16LE(1, 4);   // count (1 image)

  const dir = Buffer.alloc(16);
  dir.writeUInt8(w & 0xff, 0);
  dir.writeUInt8(h & 0xff, 1);
  dir.writeUInt8(0, 2);         // colors (0 = no palette)
  dir.writeUInt8(0, 3);         // reserved
  dir.writeUInt16LE(1, 4);      // color planes
  dir.writeUInt16LE(32, 6);     // bits per pixel
  dir.writeUInt32LE(pngBytes.length, 8);  // image data size
  dir.writeUInt32LE(22, 12);    // offset to image data (6 + 16 = 22)

  return Buffer.concat([header, dir, pngBytes]);
}

// Validate that a Buffer contains a real, decodable PNG file (signature +
// IHDR chunk present with non-zero dimensions). Used by the brand-asset
// upload endpoint so a corrupt upload fails loudly instead of becoming a
// broken favicon.ico on disk.
function isValidPng(pngBytes) {
  if (!Buffer.isBuffer(pngBytes) || pngBytes.length < 24) return false;
  if (!pngBytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  // The 4 bytes at offset 12-15 should spell "IHDR".
  const ihdrTag = pngBytes.subarray(12, 16).toString("latin1");
  if (ihdrTag !== "IHDR") return false;
  const width = pngBytes.readUInt32BE(16);
  const height = pngBytes.readUInt32BE(20);
  return width > 0 && height > 0 && width <= 0x7FFFFFFF && height <= 0x7FFFFFFF;
}

// Wrap raw PNG bytes in an SVG container. The PNG is embedded as a base64
// data URL inside an <image> element. This is the only practical way to
// "convert" a raster image to SVG (true vectorization would require ML and
// would lose detail). Browsers render this fine — the SVG is just a vector
// wrapper around the raster pixels.
function pngBytesToSvgBuffer(pngBytes) {
  if (pngBytes.length < 24) {
    throw new Error("PNG bytes too short — not a valid PNG file.");
  }
  const width = pngBytes.readUInt32BE(16);
  const height = pngBytes.readUInt32BE(20);
  const b64 = pngBytes.toString("base64");
  // Use single quotes inside the SVG so we can use double quotes for attributes.
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <image href="data:image/png;base64,${b64}" xlink:href="data:image/png;base64,${b64}" width="${width}" height="${height}" preserveAspectRatio="xMidYMid meet" />
</svg>`;
  return Buffer.from(svg, "utf8");
}

// Write a brand-asset file to both public/ and dist/. Silently skips the
// dist/ write if dist/ doesn't exist (e.g. fresh clone, never built).
//
// v18.6: ATOMIC WRITE — write to a sibling temp file first, then rename it
// over the target. This guarantees the running server can NEVER observe a
// half-written file (which would otherwise be served as a broken favicon
// for the brief moment between the truncate-on-write and the bytes landing).
// `rename` is atomic on the same filesystem for both POSIX and Windows.
async function writeBrandAssetFile(filename, buffer) {
  const publicPath = path.resolve(__dirname, "..", "public", filename);
  const distPath = path.resolve(__dirname, "..", "dist", filename);
  // Write to public/ (dev mode source-of-truth — vite serves this directly).
  await atomicWriteFile(publicPath, buffer);
  // Write to dist/ (production server serves this). Skip if dist/ doesn't
  // exist yet — the next `npm run build` will copy from public/.
  try {
    const distDir = path.dirname(distPath);
    if (existsSync(distDir)) {
      await atomicWriteFile(distPath, buffer);
    }
  } catch (err) {
    console.warn(`[AniSaw] writeBrandAssetFile dist/${filename} write failed (non-fatal):`, err?.message || err);
  }
}

// Write `buffer` to `filePath` atomically: write to `${filePath}.tmp-${pid}-${rand}`
// then rename over the target. Falls back to a direct writeFile if the rename
// fails (e.g. EXDEV across filesystems — shouldn't happen here because both
// files are in the same directory, but we still want to be robust).
async function atomicWriteFile(filePath, buffer) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmp, buffer);
    await rename(tmp, filePath);
  } catch (err) {
    // Cleanup the temp file if rename failed.
    try { await unlink(tmp); } catch { /* ignore */ }
    // If the failure was just the rename (e.g. EXDEV), fall back to a direct
    // writeFile — better a written file than no file. The race window is tiny
    // and only affects brand-asset uploads (which are infrequent).
    if (err && err.code === "EXDEV") {
      await writeFile(filePath, buffer);
    } else {
      throw err;
    }
  }
}

// Delete a brand-asset file from both public/ and dist/. Silently no-ops if
// the file doesn't exist (already deleted, never created, etc.).
async function deleteBrandAssetFile(filename) {
  const publicPath = path.resolve(__dirname, "..", "public", filename);
  const distPath = path.resolve(__dirname, "..", "dist", filename);
  for (const p of [publicPath, distPath]) {
    try {
      await unlink(p);
    } catch (err) {
      if (err && err.code !== "ENOENT") {
        console.warn(`[AniSaw] deleteBrandAssetFile ${filename} failed:`, err?.message || err);
      }
    }
  }
}

// Update a single field in the settings row of appmeta, preserving all
// other fields. Much cheaper than rewriting the full AppData via /api/data
// POST (which would also re-sync every anime, user, collection, etc.).
async function updateSettingsField(field, value) {
  const settings = await readSettingsFromDb();
  settings[field] = value;
  const client = getDbClient();
  const now = new Date().toISOString();
  await client.execute({
    sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    args: ["settings", JSON.stringify(settings), now]
  });
}

// ---------- Site settings read (used by the dynamic /manifest.webmanifest route) ----------
// Reads ONLY the settings row from appmeta — much cheaper than the full
// readStoredData() rebuild. Returns the stored SiteSettings object merged
// over defaultSettings() so missing keys never break the manifest.
async function readSettingsFromDb() {
  try {
    const client = getDbClient();
    const r = await client.execute("SELECT value FROM appmeta WHERE key = 'settings'");
    if (r.rows?.[0]?.value) {
      const parsed = JSON.parse(typeof r.rows[0].value === "string" ? r.rows[0].value : String(r.rows[0].value));
      if (parsed && typeof parsed === "object") {
        return { ...defaultSettings(), ...parsed };
      }
    }
  } catch (err) {
    console.warn("[AniSaw] readSettingsFromDb error:", err?.message || err);
  }
  return defaultSettings();
}

// Build a PWA manifest JSON object from the given settings. When the admin
// uploaded a custom faviconUrl / appIconUrl, those URLs (now real file URLs
// like "/favicon.ico?v=12345" or "/pwa-icon.svg?v=12345") become the icon
// entries in the manifest. Falls back to the static /favicon.ico + /pwa-icon.svg
// when no custom icon is configured.
//
// v18.5: REWRITE — brand assets are now stored as REAL FILES in public/ and
// dist/ (favicon.ico, sitelogo.png, pwa-icon.svg, apple-touch-icon.png), not
// data: URLs. The settings value is a file URL with a cache-bust query. This
// fixes:
//   • the "remove then re-add doesn't work" bug — each upload generates a
//     new URL (?v=<new-timestamp>), so the SW's stale-while-revalidate cache
//     never serves the old file.
//   • the "old green logo still shows" bug — when the admin uploads a
//     favicon, the file is overwritten on disk; the manifest points to the
//     same URL but the SW fetches fresh content via the cache-bust query.
//   • PWA installability in dev mode — the static manifest now references
//     /favicon.ico + /pwa-icon.svg + /apple-touch-icon.png directly, so
//     Vite's dev server serves them and the manifest is valid.
function buildManifest(settings) {
  const name = (settings.siteName || "Anisaw").trim() || "Anisaw";
  const shortName = name.length > 12 ? name.slice(0, 12) : name;
  const accent = settings.accentColor || "#4ade80";
  // customIcon is now a file URL like "/favicon.ico?v=12345" or "/pwa-icon.svg?v=12345"
  // (or empty string when no brand asset has been uploaded yet).
  const customIcon = settings.appIconUrl || settings.faviconUrl || "";
  const icons = [];

  if (customIcon) {
    // The admin has uploaded a custom favicon or PWA icon. Use it for all
    // manifest icon slots. The file URL already includes a cache-bust
    // query (?v=<timestamp>) so the SW fetches fresh content.
    //
    // We declare multiple sizes + purposes so the browser picks the right
    // one for its context (any vs maskable, 192 vs 512).
    const isSvg = /\.svg(\?|$|#)/i.test(customIcon);
    const isIco = /\.ico(\?|$|#)/i.test(customIcon);
    const type = isSvg ? "image/svg+xml" : (isIco ? "image/x-icon" : "image/png");
    if (isSvg) {
      // SVG covers "any" size.
      icons.push({ src: customIcon, sizes: "any", type, purpose: "any" });
      icons.push({ src: customIcon, sizes: "any", type, purpose: "maskable" });
    } else {
      // Raster (PNG / ICO) — declare standard sizes.
      icons.push({ src: customIcon, sizes: "192x192", type, purpose: "any" });
      icons.push({ src: customIcon, sizes: "192x192", type, purpose: "maskable" });
      icons.push({ src: customIcon, sizes: "512x512", type, purpose: "any" });
      icons.push({ src: customIcon, sizes: "512x512", type, purpose: "maskable" });
    }
    // Also include apple-touch-icon.png as an additional "any" icon — iOS
    // home-screen prefers this over the manifest icons.
    icons.push({ src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png", purpose: "any" });
  } else {
    // No custom icon uploaded yet — fall back to the static default files
    // in public/ (favicon.ico + pwa-icon.svg + apple-touch-icon.png).
    // The duplicate green PNGs (pwa-icon-192/512/maskable) have been REMOVED.
    icons.push({ src: "/favicon.ico",          sizes: "any",     type: "image/x-icon",  purpose: "any" });
    icons.push({ src: "/pwa-icon.svg",         sizes: "any",     type: "image/svg+xml", purpose: "any" });
    icons.push({ src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png",     purpose: "any" });
  }

  return {
    name,
    short_name: shortName,
    description: `${name} anime streaming app`,
    id: "/",
    start_url: "/?pwa=1",
    scope: "/",
    display: "standalone",
    // v25 CUSTOM TITLE BAR: window-controls-overlay FIRST — the installed
    // app draws its own title bar (logo + name on the left, the OS
    // minimize / maximize-restore / close buttons on the right) instead of
    // Chrome's default bar with the "extension" + "Uninstall" controls.
    display_override: ["window-controls-overlay", "standalone", "browser"],
    orientation: "any",
    background_color: "#0a0a0a",
    theme_color: accent,
    categories: ["entertainment", "video"],
    icons
  };
}

async function persistDiscordConfig(next) {
  try {
    const client = getDbClient();
    const now = new Date().toISOString();
    const existing = (await readDiscordConfigFromDb()) || {};
    const merged = { ...existing, ...next };
    await client.execute({
      sql: `INSERT INTO appmeta (key, value, updated_at) VALUES ('discord', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      args: [JSON.stringify(merged), now]
    });
    return merged;
  } catch (err) {
    console.warn("[AniSaw] persistDiscordConfig error:", err?.message || err);
    return null;
  }
}

// ---------- v24: Ani Ai chat persistence (appmeta) ----------
// The chat history lives in appmeta under 'ani_ai_chat' so it survives page
// refreshes AND server restarts. Shape: [{ role, content, ts }], capped at
// 200 messages (oldest dropped first).

const ANI_AI_CHAT_KEY = "ani_ai_chat";
const ANI_AI_CHAT_LIMIT = 200;

async function readAniAiChat() {
  try {
    const client = getDbClient();
    const r = await client.execute("SELECT value FROM appmeta WHERE key = ?", [ANI_AI_CHAT_KEY]);
    if (r.rows?.[0]?.value) {
      const parsed = JSON.parse(typeof r.rows[0].value === "string" ? r.rows[0].value : String(r.rows[0].value));
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch (err) {
    console.warn("[AniSaw] readAniAiChat error:", err?.message || err);
  }
  return [];
}

async function appendAniAiChat(message) {
  try {
    const client = getDbClient();
    const history = await readAniAiChat();
    history.push({
      role: message.role === "user" ? "user" : "assistant",
      content: String(message.content || "").slice(0, 4000),
      ts: Date.now(),
    });
    while (history.length > ANI_AI_CHAT_LIMIT) history.shift();
    const now = new Date().toISOString();
    await client.execute({
      sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      args: [ANI_AI_CHAT_KEY, JSON.stringify(history), now],
    });
    return history;
  } catch (err) {
    console.warn("[AniSaw] appendAniAiChat error:", err?.message || err);
    return null;
  }
}

async function clearAniAiChat() {
  try {
    const client = getDbClient();
    await client.execute("DELETE FROM appmeta WHERE key = ?", [ANI_AI_CHAT_KEY]);
  } catch (err) {
    console.warn("[AniSaw] clearAniAiChat error:", err?.message || err);
  }
}

// ---------- Auto Add Anime -> Discord announcements (v18.1) ----------
// The background importer (server/lib/auto-add.js) fires the announcer hook
// whenever it creates a NEW anime (TV entry or movie) or adds a NEW season
// to an existing anime.  The hook resolves everything server-side (config
// from appmeta, URL from the stored siteOrigin), so it works even with no
// browser open — Auto Add Anime imports -> the bot announces to Discord.

// Must mirror src/shared.tsx slugify() so server-built URLs match the
// frontend routes (/anime/<slug>).
function slugifyForSite(value) {
  return String(value || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

// Sequential send queue — a big import run can create many anime at once;
// chaining the sends keeps Discord happy (discord.js also handles per-route
// rate limits internally) and keeps the log output readable.
let discordAnnounceQueue = Promise.resolve();
function enqueueDiscordAnnouncement(task) {
  discordAnnounceQueue = discordAnnounceQueue
    .then(task)
    .catch((err) => console.warn("[AniSaw] Discord announcement queue error:", err?.message || err));
}

async function announceAutoAddedToDiscord(event, payload = {}) {
  try {
    const cfg = await readDiscordConfigFromDb();
    if (!cfg || !cfg.enabled) return;
    // v23: the notification method must be configured — either a webhook URL
    // (webhook mode) or a bot token + channel ID (bot mode).
    if (!isNotifySendable(cfg)) return;
    if (event === "anime" && cfg.announceNewAnime === false) return;
    if (event === "season" && cfg.announceNewSeason === false) return;

    const title = String(payload.title || "").trim();
    if (!title) return;

    // v24: link origin = the admin's Domain setting (if set) → siteOrigin →
    // SITE_URL. Never links to an internal hostname the public can't reach.
    const base = resolveNotifyOrigin(cfg);
    const seasonNumber = Number(payload.seasonNumber) || undefined;

    enqueueDiscordAnnouncement(async () => {
      await sendDiscordMessage(cfg, {
        type: event === "season" ? "season" : "anime",
        animeName: title,
        poster: payload.poster || "",
        description: payload.description || "",
        url: base ? `${base}/anime/${encodeURIComponent(slugifyForSite(title))}` : undefined,
        seasonNumber,
      });
      console.log(`[AniSaw] Discord announcement sent (${event}): ${title}${seasonNumber ? ` Season ${seasonNumber}` : ""}`);
    });
  } catch (err) {
    console.warn("[AniSaw] Discord announcement setup failed:", err?.message || err);
  }
}

async function sendOtpEmail(config, email, purpose = "verification", context = {}) {
  if (!config?.enabled || !config?.smtpHost || !config?.smtpUser || !config?.smtpPassword) {
    throw new Error("Email SMTP is not configured.");
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  otpStore.set(email.toLowerCase(), { code, expiresAt: Date.now() + 5 * 60 * 1000, purpose });

  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: Number(config.smtpPort || 587),
    secure: Number(config.smtpPort) === 465,
    auth: { user: config.smtpUser, pass: config.smtpPassword }
  });

  const { html, text, subject } = buildOtpEmail({ code, purpose, email, context });

  await transporter.sendMail({
    from: config.fromEmail || config.smtpUser,
    to: email,
    subject,
    text,
    html
  });
}

// ---------- HTTP server ----------

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Session-Token");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Legacy liveness probe — kept for uptime monitors that expect a tiny
  // 200 OK. The full (read-only) diagnostics live at GET /api/health below.
  if (req.url === "/api/health" && req.method !== "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---------- Dynamic PWA manifest ----------
  // Serves /manifest.webmanifest from the LIVE site settings (site name +
  // accent color + custom favicon / app icon). This is what makes the
  // admin-uploaded favicon ALSO appear as the PWA install icon and
  // home-screen icon — the manifest's "name" / "short_name" / "icons"
  // are kept in sync with whatever the admin saved in Site Settings.
  //
  // Production: this route intercepts BEFORE the static dist/ fallback.
  // Dev (vite): the static public/manifest.webmanifest is still served
  // by Vite, and App.tsx ALSO re-points the <link rel="manifest"> to a
  // data: URL with the same shape (see src/App.tsx settings effect), so
  // dev mode stays consistent with production.
  if (req.url && req.url.split("?")[0] === "/manifest.webmanifest" && req.method === "GET") {
    try {
      const settings = await readSettingsFromDb();
      const manifest = buildManifest(settings);
      res.writeHead(200, {
        "content-type": "application/manifest+json; charset=utf-8",
        "cache-control": "public, max-age=0, must-revalidate"
      });
      res.end(JSON.stringify(manifest));
    } catch (err) {
      // Fall back to a minimal valid manifest so PWA installability is
      // never broken by a DB read failure.
      res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8" });
      res.end(JSON.stringify(buildManifest(defaultSettings())));
    }
    return;
  }

  // ---------- v18.5: Brand asset upload / remove ----------
  //
  // POST /api/admin/brand-asset
  //   body: { type: "favicon" | "siteLogo" | "pwaIcon", dataUrl: "data:image/png;base64,..." }
  //   response: { ok: true, url: "/favicon.ico?v=1692880000000" }
  //
  // DELETE /api/admin/brand-asset?type=favicon
  //   response: { ok: true }
  //
  // What it does:
  //   • favicon → wrap PNG bytes in ICO container → write to public/favicon.ico + dist/favicon.ico
  //                ALSO write the raw PNG to public/apple-touch-icon.png + dist/apple-touch-icon.png
  //                (iOS home-screen icon uses the PNG, not the ICO)
  //   • siteLogo → save raw PNG bytes → public/sitelogo.png + dist/sitelogo.png
  //   • pwaIcon  → wrap PNG bytes in SVG container → public/pwa-icon.svg + dist/pwa-icon.svg
  //
  // The browser sends a PNG data URL (it converts JPG/GIF/SVG → PNG via canvas
  // before uploading, see CropUpload in src/shared.tsx). The server only
  // wraps PNG bytes in the requested output format — no sharp / native deps.
  //
  // CRITICAL: writes go to BOTH public/ (for dev mode where vite serves
  // public/ directly) AND dist/ (for production mode where the node server
  // serves dist/). If dist/ doesn't exist (fresh clone, never built), the
  // dist/ write is silently skipped — the public/ write still goes through
  // and the next `npm run build` will copy it to dist/.
  //
  // On DELETE: the file is unlinked from both public/ and dist/. The settings
  // field is cleared (set to ""). The next page load falls back to no favicon
  // (browser shows default globe) / no logo (navbar shows text site name) /
  // no PWA icon (manifest has no icon, PWA install prompt shows default).
  //
  // Cache-bust query (?v=<timestamp>) is appended to the returned URL so the
  // browser/SW ALWAYS fetches a fresh copy. This is the fix for the
  // "remove then re-add doesn't work" bug — the URL changes on every upload,
  // so the SW's stale-while-revalidate cache never serves the old file.
  if (req.url && req.url.split("?")[0] === "/api/admin/brand-asset" && (req.method === "POST" || req.method === "DELETE")) {
    // v27.2 SECURITY FIX: brand assets are ADMINISTRATIVE WRITES (they modify
    // site settings + files on disk). The handler previously had NO session
    // check — any anonymous caller could replace the site logo/favicon or
    // clear the settings fields. Owner role is now taken from the session,
    // never from the request body.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      let type = "";
      let dataUrl = "";
      if (req.method === "POST") {
        const body = await readJson(req);
        type = String(body.type || "");
        dataUrl = String(body.dataUrl || "");
        if (!["favicon", "siteLogo", "pwaIcon"].includes(type)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `Invalid type "${type}". Must be favicon | siteLogo | pwaIcon.` }));
          return;
        }
        if (!dataUrl.startsWith("data:image/png;base64,")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "dataUrl must be a PNG data URL (data:image/png;base64,...). The browser is supposed to convert JPG/GIF/SVG → PNG via canvas before uploading." }));
          return;
        }
      } else {
        // DELETE — type comes from the query string.
        const u = new URL(req.url, "http://localhost");
        type = u.searchParams.get("type") || "";
        if (!["favicon", "siteLogo", "pwaIcon"].includes(type)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `Invalid type "${type}". Must be favicon | siteLogo | pwaIcon.` }));
          return;
        }
      }

      const pngBytes = dataUrl ? Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64") : null;

      // v18.6: HARD-VALIDATE the PNG bytes BEFORE we write anything to disk
      // or update any settings. This is the "image was validated" step from
      // the upload contract — a corrupt PNG cannot silently become a broken
      // favicon.ico on disk. We throw, which the catch below turns into a
      // 500 response with the actual error message.
      if (req.method === "POST" && pngBytes && !isValidPng(pngBytes)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Invalid PNG data — the uploaded bytes are not a valid PNG file. The browser converts JPG/GIF/SVG → PNG via canvas before uploading; if you see this, the conversion failed mid-flight." }));
        return;
      }

      const v = Date.now();

      // Determine the output filename + buffer for each type.
      let filename, outBuffer;
      if (type === "favicon") {
        if (req.method === "POST") {
          filename = "favicon.ico";
          // pngBytesToIcoBuffer throws on invalid PNG — caught by the outer
          // try/catch and turned into a 500 with the actual error message.
          outBuffer = pngBytesToIcoBuffer(pngBytes);
        } else {
          // Delete favicon + apple-touch-icon (the iOS icon we mirror)
          await deleteBrandAssetFile("favicon.ico");
          await deleteBrandAssetFile("apple-touch-icon.png");
          await updateSettingsField("faviconUrl", "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, url: "" }));
          return;
        }
      } else if (type === "siteLogo") {
        if (req.method === "POST") {
          filename = "sitelogo.png";
          outBuffer = pngBytes;
        } else {
          await deleteBrandAssetFile("sitelogo.png");
          await updateSettingsField("siteLogoUrl", "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, url: "" }));
          return;
        }
      } else {
        // pwaIcon
        if (req.method === "POST") {
          filename = "pwa-icon.svg";
          outBuffer = pngBytesToSvgBuffer(pngBytes);
        } else {
          await deleteBrandAssetFile("pwa-icon.svg");
          await updateSettingsField("appIconUrl", "");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, url: "" }));
          return;
        }
      }

      // v18.6: read the CURRENT settings BEFORE writing — we need the OLD
      // faviconUrl to decide whether to bump appIconUrl (see below).
      const prevSettings = await readSettingsFromDb();
      const prevFaviconUrl = prevSettings.faviconUrl || "";
      const prevAppIconUrl = prevSettings.appIconUrl || "";

      // 1) image was validated (above)
      // 2) favicon was generated (outBuffer is set)
      // 3) public/favicon.ico was replaced (writeBrandAssetFile OVERWRITES)
      // 4) production asset updated when applicable (writeBrandAssetFile
      //    also writes to dist/ if dist/ exists)
      await writeBrandAssetFile(filename, outBuffer);
      const url = `/${filename}?v=${v}`;

      // For favicon, also write the raw PNG to apple-touch-icon.png so iOS
      // home-screen uses the same brand mark (iOS can't read ICO).
      if (type === "favicon") {
        await writeBrandAssetFile("apple-touch-icon.png", pngBytes);
      }

      // 5) database/settings was updated.
      const settingsField = type === "favicon" ? "faviconUrl" : (type === "siteLogo" ? "siteLogoUrl" : "appIconUrl");
      await updateSettingsField(settingsField, url);

      // v18.6 BUGFIX: "appIconUrl stays stale after 2nd favicon upload".
      //
      // OLD (buggy) logic:
      //     if (!settings.appIconUrl) updateSettingsField("appIconUrl", url);
      //
      // After the first favicon upload, appIconUrl is "/favicon.ico?v=100".
      // On the SECOND favicon upload (v=200), appIconUrl is NOT empty, so it
      // is NOT updated. The manifest + React keep pointing to the OLD URL
      // "/favicon.ico?v=100", and the browser/SW may serve the OLD favicon.
      //
      // NEW logic: bump appIconUrl to the new favicon URL whenever it was
      // pointing at the OLD favicon URL (i.e., the admin has NOT uploaded a
      // separate PWA icon — appIconUrl only equals faviconUrl because the
      // favicon auto-mirrors into the PWA slot). If appIconUrl points to a
      // different file (e.g. "/pwa-icon.svg?v=..."), the admin has set a
      // separate PWA icon and we leave it alone.
      if (type === "favicon") {
        const appIconIsFaviconMirror =
          !prevAppIconUrl ||
          prevAppIconUrl === prevFaviconUrl ||
          /^\/favicon\.ico(\?|$|#)/i.test(prevAppIconUrl);
        if (appIconIsFaviconMirror) {
          await updateSettingsField("appIconUrl", url);
        }
      }

      // 6) response contains the current favicon URL/version.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, url, filename }));
    } catch (err) {
      console.warn("[AniSaw] /api/admin/brand-asset error:", err?.message || err);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Brand asset upload failed.", requestId: rid }));
    }
    return;
  }

  // ---------- DB status ----------
  if (req.url === "/api/db/status" && req.method === "GET") {
    const ping = await pingDb();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(ping));
    return;
  }

  // ---------- DB stats ----------
  if (req.url === "/api/db/stats" && req.method === "GET") {
    const stats = await getDbStats();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(stats));
    return;
  }

  // ---------- DB config (GET returns local file info) ----------
  // v14: There is no Turso URL/token anymore. We always use the local
  // file data.db. This endpoint just reports that fact so the admin
  // panel can show "File-based (data.db)" instead of asking for a URL.
  if (req.url === "/api/db/config" && req.method === "GET") {
    let fileSize = 0;
    try { fileSize = (await stat(dbFile)).size; } catch {}
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      mode: "file",
      dbPath: dbFile,
      dbFileName: path.basename(dbFile),
      fileSizeBytes: fileSize,
      // v27.2: stable database identity — the same value /api/health
      // reports. Comparing it across screens/processes is how you prove
      // they share ONE database file.
      identity: bootDiagnosticsCache?.identityId || null,
      initializedAt: readDbMarker()?.createdAt || null,
      // Keep these fields for backwards-compat with the old admin UI shape
      tursoUrl: "",
      tursoTokenMasked: "",
      hasToken: false,
      totalQuotaBytes: 5 * 1024 * 1024 * 1024
    }));
    return;
  }

  // v14: POST to /api/db/config is now a no-op (we always use data.db).
  // Returns success so the old admin UI's "Save" button doesn't break.
  if (req.url === "/api/db/config" && req.method === "POST") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      connected: true,
      mode: "file",
      latencyMs: 0,
      error: null
    }));
    return;
  }

  // ---------- database.sql (GET returns the SQL schema) ----------
  if (req.url === "/api/db/schema.sql" && req.method === "GET") {
    try {
      const sql = existsSync(schemaSqlFile)
        ? await readFile(schemaSqlFile, "utf8")
        : "-- database.sql not found";
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(sql);
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Failed to read schema." }));
    }
    return;
  }

  // v14: /api/db/reconnect is now a no-op (the local file is always
  // reachable). Returns success so the old admin UI button doesn't break.
  if (req.url === "/api/db/reconnect" && req.method === "POST") {
    const ping = await pingDb();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: ping.connected,
      connected: ping.connected,
      error: ping.error || null,
      latencyMs: ping.latencyMs || null,
      mode: "file"
    }));
    return;
  }

  // ---------- Sponsor image upload ----------
  // POST /api/sponsor/upload  (multipart/form-data, field name "image")
  //
  // Saves the uploaded image byte-for-byte to /uploads/sponsors/<id>.<ext>.
  // NO re-encoding, NO resizing, NO recompression — the file on disk is
  // identical to what the admin selected, so the on-site sponsor shows at
  // full original quality.  Returns:
  //   { ok: true, imageId, ext, url: "/uploads/sponsors/<id>.<ext>" }
  //
  // The admin frontend stores `imageId` + `ext` on the Sponsor row and
  // commits via /api/data; the actual file already lives on disk.
  if (req.url === "/api/sponsor/upload" && req.method === "POST") {
    // v27.2 SECURITY FIX: sponsor uploads write files to disk and are an
    // administrative action — admin session required (role never from body).
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      await ensureSponsorUploadDir();
      // Parse multipart/form-data by hand.  We only need the first file
      // part named "image" — this avoids pulling in a multipart dep.
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const ct = String(req.headers["content-type"] || "");
      const boundaryMatch = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
      if (!boundaryMatch) throw new Error("Missing multipart boundary.");
      const boundary = "--" + (boundaryMatch[1] || boundaryMatch[2]);

      // Split on boundary.  Each part is either a form-field or a file.
      const parts = [];
      let start = buf.indexOf(Buffer.from(boundary));
      while (start !== -1) {
        const next = buf.indexOf(Buffer.from(boundary), start + boundary.length);
        if (next === -1) break;
        const part = buf.slice(start + boundary.length, next);
        // Strip leading CRLF and trailing CRLF.
        let pStart = 0;
        while (pStart < part.length && (part[pStart] === 0x0d || part[pStart] === 0x0a)) pStart++;
        let pEnd = part.length;
        while (pEnd > pStart && (part[pEnd - 1] === 0x0d || part[pEnd - 1] === 0x0a)) pEnd--;
        parts.push(part.slice(pStart, pEnd));
        start = next;
      }

      let filePart = null;
      for (const part of parts) {
        const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
        if (headerEnd === -1) continue;
        const headerStr = part.slice(0, headerEnd).toString("utf8");
        const body = part.slice(headerEnd + 4);
        const nameMatch = headerStr.match(/name="([^"]+)"/i);
        const filenameMatch = headerStr.match(/filename="([^"]*)"/i);
        if (nameMatch && nameMatch[1] === "image" && filenameMatch && body.length > 0) {
          filePart = { filename: filenameMatch[1], body };
          break;
        }
      }
      if (!filePart) throw new Error("No image file received in upload.");

      // Derive a safe extension from the filename OR the content-type.
      const lowerName = filePart.filename.toLowerCase();
      let ext = "png";
      if (lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")) ext = "jpg";
      else if (lowerName.endsWith(".png")) ext = "png";
      else if (lowerName.endsWith(".gif")) ext = "gif";
      else if (lowerName.endsWith(".webp")) ext = "webp";
      else {
        const ct2 = String(req.headers["content-type"] || "").toLowerCase();
        if (ct2.includes("jpeg") || ct2.includes("jpg")) ext = "jpg";
        else if (ct2.includes("gif")) ext = "gif";
        else if (ct2.includes("webp")) ext = "webp";
      }

      const imageId = randomBytes(12).toString("hex");
      const filePath = sponsorImagePath(imageId, ext);
      await writeFile(filePath, filePart.body);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        imageId,
        ext,
        url: `/uploads/sponsors/${imageId}.${ext}`,
        bytes: filePart.body.length
      }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Sponsor upload failed.", requestId: rid }));
    }
    return;
  }

  // ---------- Sponsor image delete ----------
  // POST /api/sponsor/image/delete  { imageId, ext }
  // Deletes the image file from disk.  Called when the admin deletes a
  // sponsor from the UI (so the orphan file doesn't linger).
  if (req.url === "/api/sponsor/image/delete" && req.method === "POST") {
    // v27.2 SECURITY FIX: deleting files from disk is an administrative
    // action — admin session required.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      await deleteSponsorImageFile(body.imageId, body.ext);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to delete sponsor image.", requestId: rid }));
    }
    return;
  }

  // ---------- Sponsor purge expired (manual trigger) ----------
  // POST /api/sponsor/purge  — deletes all expired sponsors + their images.
  if (req.url === "/api/sponsor/purge" && req.method === "POST") {
    // v27.2 SECURITY FIX: purge deletes sponsor rows + image FILES from disk —
    // administrative action, admin session required.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const n = await purgeExpiredSponsors();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, purged: n }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Failed to purge sponsors.", requestId: rid }));
    }
    return;
  }

  // ---------- Read all app data from data.db ----------
  // GET /api/data              → full AppData (redacted by session)
  // GET /api/data?v=<version>  → tiny {ok,unchanged,version} when nothing
  //                              changed since the client's version. This is
  //                              the polling fast-path: during imports the
  //                              client asks "anything new?" instead of
  //                              re-downloading the whole library.
  if (req.url?.startsWith("/api/data") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const client = getDbClient();
      let clientVersion = null;
      try {
        const u = new URL(req.url, "http://localhost");
        clientVersion = u.searchParams.get("v");
      } catch { /* no query */ }
      if (clientVersion != null && clientVersion !== "") {
        const currentVersion = await computeDataVersion(client);
        if (currentVersion === clientVersion) {
          sendJson(req, res, 200, { ok: true, unchanged: true, version: currentVersion });
          return;
        }
      }
      const data = await readStoredData(client);
      if (!data) {
        // Genuinely empty database (a supported state) — distinct from a
        // failed read, which throws and lands in the 503 branch below.
        sendJson(req, res, 404, { ok: false, error: "No data yet. Save something to initialize data.db." });
        return;
      }
      const version = await computeDataVersion(client);
      let sessionUser = null;
      try { sessionUser = (await getSessionUser(req)).user; } catch { /* anonymous */ }
      const view = redactDataForClient(data, { admin: isAdminRole(sessionUser?.role), sessionUserId: sessionUser?.id || null });
      view.__v = version;
      sendJson(req, res, 200, view);
    } catch (err) {
      // A failed read is NEVER reported as an empty database (503, not 404).
      sendDbError(req, res, err, rid, "GET /api/data");
    }
    return;
  }

  // ---------- Write all app data to data.db ----------
  // POST /api/data  body: { ...AppData, __v?, __changes? }
  //   __v        — the data version the client loaded (for OCC)
  //   __changes  — { entity: { rowId: baseSignature } } for every row the
  //                client actually modified (see src/storage.ts diffData).
  // Safety (see server/lib/persistence.js):
  //   • upsert-only — a full-state save can NEVER delete anything
  //   • session guards — non-admins may only write their own user row,
  //     their own collections, append-only logs, and max-merged counters
  //   • OCC — declared rows that changed on the server since the client's
  //     snapshot are rejected with 409 + the conflicting ids
  if (req.url === "/api/data" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJsonLimited(req, MAX_BODY_BYTES_DATA);
      if (!body || typeof body !== "object") throw Object.assign(new Error("Body must be a JSON object."), { status: 400 });
      const declared = body.__changes || null;
      delete body.__changes;

      // Session: authenticated users get their guard profile; anonymous
      // writes are only allowed in bootstrap mode (no users yet).
      let sessionUser = null;
      let bootstrapInstall = false;
      try { sessionUser = (await getSessionUser(req)).user; } catch (err) { sendDbError(req, res, err, rid, "POST /api/data auth"); return; }
      const client = getDbClient();
      if (!sessionUser) {
        try {
          const r = await client.execute("SELECT COUNT(*) AS c FROM users");
          if (Number(r.rows[0]?.c || 0) > 0) {
            sendJson(req, res, 401, { ok: false, error: "You must be logged in to save changes.", authRequired: true, requestId: rid });
            return;
          }
          // v27.1 FIX: zero users → this is a FIRST-INSTALL bootstrap save.
          // Mark it so writeToTables applies its documented bootstrap-mode
          // guards (roles still computed server-side, passwords hashed) —
          // previously every row was silently guarded while the response
          // still claimed ok:true (the first-install save wrote nothing).
          bootstrapInstall = true;
        } catch (err) { sendDbError(req, res, err, rid, "POST /api/data user count"); return; }
      }

      // v18.1: preserve the stored discord.siteOrigin when the frontend's
      // full-data commit doesn't include it (the frontend draft may have
      // been loaded before the origin was captured). Background Discord
      // announcements depend on it to build anime URLs.
      if (body?.discord) {
        try {
          const storedDiscord = await readDiscordConfigFromDb();
          if (storedDiscord?.siteOrigin && !body.discord.siteOrigin) {
            body.discord.siteOrigin = storedDiscord.siteOrigin;
          }
        } catch { /* non-fatal */ }
      }
      // v14: Strip any stale Turso credentials from the body — we don't
      // need them. The database field is forced to "file" mode.
      if (body?.database) {
        body.database = {
          mode: "File",
          dbPath: dbFile,
          dbFileName: path.basename(dbFile),
          totalQuotaBytes: 5 * 1024 * 1024 * 1024
        };
      }
      const result = await writeToTables(client, body, { sessionUser, declared, bootstrap: bootstrapInstall });
      const version = await computeDataVersion(client);
      lastStats = null; lastStatsTs = 0;
      lastPingResult = { connected: true, latencyMs: 0, mode: currentMode, ts: Date.now() };
      sendJson(req, res, 200, {
        ok: true,
        bytes: result.bytes || result.applied || 0,
        version,
        applied: result.applied ?? null,
        animeWritten: result.animeWritten ?? null,
        userWritten: result.userWritten ?? null,
        guarded: result.guarded?.length ? result.guarded : undefined,
      });
    } catch (error) {
      if (error instanceof ConflictError) {
        console.warn(`[AniSaw ${rid}] save conflict on ${JSON.stringify(error.conflicts)}`);
        sendJson(req, res, 409, {
          ok: false,
          conflict: true,
          error: error.message,
          conflicts: error.conflicts,
          currentVersion: error.currentVersion,
          requestId: rid,
        });
        return;
      }
      if (error instanceof DatabaseError) {
        sendDbError(req, res, error, rid, "POST /api/data");
        return;
      }
      const status = Number(error?.status) || (error?.partial ? 503 : 400);
      console.error(`[AniSaw ${rid}] save failed: ${error?.message || error}${error?.partial ? ` (partial: ${error.chunksDone}/${error.chunksPlanned} batches)` : ""}`);
      sendJson(req, res, status, {
        ok: false,
        partial: error?.partial || undefined,
        error: error?.message || "data.db save failed",
        requestId: rid,
      });
    }
    return;
  }

  // ---------- Explicit anime deletion (v16) ----------
  // POST /api/anime/delete  { animeId: "..." }
  //
  // Since writeToTables no longer auto-deletes anime (to protect
  // background-imported anime from stale frontend commits), the admin's
  // "Delete Anime" button calls this explicit endpoint to remove a
  // single anime by ID. Also deletes its rows from anime_seasons.
  // DATA-INTEGRITY RELEASE: requires an admin session (or bootstrap mode).
  if (req.url === "/api/anime/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const animeId = String(body.animeId || "");
      if (!animeId) throw Object.assign(new Error("animeId is required."), { status: 400 });
      const client = getDbClient();
      await client.batch([
        { sql: "DELETE FROM anime_seasons WHERE anime_id = ?", args: [animeId] },
        { sql: "DELETE FROM animes WHERE id = ?", args: [animeId] },
      ], "write");
      invalidateWriteSigs("animes", [animeId]);
      sendJson(req, res, 200, { ok: true, deletedId: animeId });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "anime delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete anime.", requestId: rid });
    }
    return;
  }

  // ---------- Bulk anime deletion (v16) ----------
  // POST /api/anime/delete-bulk  { animeIds: ["id1", "id2", ...] }
  //
  // Used by Ani Ai's "remove N anime by genre" and similar batch
  // operations. Deletes each anime + its anime_seasons rows.
  if (req.url === "/api/anime/delete-bulk" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const animeIds = Array.isArray(body.animeIds) ? body.animeIds.map(String).filter(Boolean) : [];
      if (animeIds.length === 0) {
        sendJson(req, res, 200, { ok: true, deletedCount: 0 });
        return;
      }
      const client = getDbClient();
      const batch = [];
      for (const id of animeIds) {
        batch.push({ sql: "DELETE FROM anime_seasons WHERE anime_id = ?", args: [id] });
        batch.push({ sql: "DELETE FROM animes WHERE id = ?", args: [id] });
      }
      // Execute in chunks of 80. Deletion here is explicit + admin-authorized,
      // and each chunk is independent; a mid-way failure throws with the
      // progress reported in the message (retry is idempotent).
      const CHUNK = 80;
      let done = 0;
      try {
        for (let i = 0; i < batch.length; i += CHUNK) {
          await client.batch(batch.slice(i, i + CHUNK), "write");
          done++;
        }
      } catch (err) {
        const partial = new Error(`Bulk delete failed after ${done} of ${Math.ceil(batch.length / CHUNK)} batches — safe to retry. ${err?.message || ""}`);
        partial.partial = true;
        throw partial;
      }
      invalidateWriteSigs("animes", animeIds);
      sendJson(req, res, 200, { ok: true, deletedCount: animeIds.length });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "anime delete-bulk");
      sendJson(req, res, Number(error?.status) || (error?.partial ? 503 : 400), { ok: false, partial: error?.partial || undefined, error: error?.message || "Failed to delete anime.", requestId: rid });
    }
    return;
  }

  // ---------- Delete ALL anime (v16) ----------
  // POST /api/anime/delete-all
  //
  // Used by Ani Ai's "delete all anime" founder command. Wipes the
  // entire animes + anime_seasons tables.
  if (req.url === "/api/anime/delete-all" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const client = getDbClient();
      await client.batch([
        { sql: "DELETE FROM anime_seasons", args: [] },
        { sql: "DELETE FROM animes", args: [] },
      ], "write");
      invalidateWriteSigs("animes");
      sendJson(req, res, 200, { ok: true });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "anime delete-all");
      sendJson(req, res, 400, { ok: false, error: error?.message || "Failed to delete all anime.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  DATA-INTEGRITY RELEASE — explicit per-resource deletion endpoints
  //  (replaces the old implicit "absent from full-state payload = delete"
  //  reconciliation that could wipe accounts/collections/news when a stale
  //  browser snapshot was committed)
  // =========================================================================

  // POST /api/user/delete  { userId } or { userIds: [...] }  — admin only.
  // Deletes user rows + their sessions + devices atomically per user.
  if (req.url === "/api/user/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const ids = (Array.isArray(body.userIds) ? body.userIds : [body.userId]).map(String).filter(Boolean);
      if (ids.length === 0) throw Object.assign(new Error("userId or userIds is required."), { status: 400 });
      // A founder may not be deleted by a non-founder admin.
      const client = getDbClient();
      for (const id of ids) {
        if (admin.id && id === admin.id) throw Object.assign(new Error("You cannot delete your own account."), { status: 400 });
      }
      const existing = await client.execute({
        sql: `SELECT id, role FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
        args: ids,
      }).catch((e) => { throw dbError(e, "user delete lookup"); });
      const rows = existing.rows.map((r) => ({ id: String(r.id), role: String(r.role) }));
      const protectedIds = rows.filter((r) => r.role === "founder" && admin.role !== "founder").map((r) => r.id);
      if (protectedIds.length > 0) {
        throw Object.assign(new Error("Founder accounts can only be deleted by another founder."), { status: 403 });
      }
      const batch = [];
      for (const id of ids) {
        batch.push({ sql: "DELETE FROM user_sessions WHERE user_id = ?", args: [id] });
        batch.push({ sql: "DELETE FROM user_devices WHERE user_id = ?", args: [id] });
        batch.push({ sql: "DELETE FROM users WHERE id = ?", args: [id] });
      }
      await client.batch(batch, "write");
      invalidateWriteSigs("users", ids);
      sendJson(req, res, 200, { ok: true, deletedCount: rows.length, deletedIds: rows.map((r) => r.id) });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "user delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete user.", requestId: rid });
    }
    return;
  }

  // POST /api/collection/delete  { collectionId }  — owner or admin.
  if (req.url === "/api/collection/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const id = String(body.collectionId || "");
      if (!id) throw Object.assign(new Error("collectionId is required."), { status: 400 });
      const client = getDbClient();
      const found = await client.execute({ sql: "SELECT id, owner_id FROM collections WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "collection delete lookup"); });
      if (!found.rows.length) { sendJson(req, res, 200, { ok: true, deletedCount: 0 }); return; }
      const ownerId = found.rows[0].owner_id ? String(found.rows[0].owner_id) : null;
      let sessionUser = null;
      try { sessionUser = (await getSessionUser(req)).user; } catch (err) { return sendDbError(req, res, err, rid, "collection delete auth"); }
      if (ownerId && sessionUser && ownerId !== sessionUser.id && !isAdminRole(sessionUser.role)) {
        sendJson(req, res, 403, { ok: false, error: "You can only delete your own collections.", requestId: rid });
        return;
      }
      if (!sessionUser) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to delete a collection.", requestId: rid });
        return;
      }
      await client.execute({ sql: "DELETE FROM collections WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "collection delete"); });
      sendJson(req, res, 200, { ok: true, deletedId: id });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "collection delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete collection.", requestId: rid });
    }
    return;
  }

  // POST /api/news/delete  { newsId }  — admin only.
  if (req.url === "/api/news/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const id = String(body.newsId || "");
      if (!id) throw Object.assign(new Error("newsId is required."), { status: 400 });
      const client = getDbClient();
      await client.execute({ sql: "DELETE FROM news WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "news delete"); });
      sendJson(req, res, 200, { ok: true, deletedId: id });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "news delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete news.", requestId: rid });
    }
    return;
  }

  // POST /api/sponsor/delete  { sponsorId }  — admin only. Also removes the
  // uploaded image file (best-effort).
  if (req.url === "/api/sponsor/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const id = String(body.sponsorId || "");
      if (!id) throw Object.assign(new Error("sponsorId is required."), { status: 400 });
      const client = getDbClient();
      const row = await client.execute({ sql: "SELECT image_id, image_ext FROM sponsors WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "sponsor delete lookup"); });
      if (row.rows[0]) await deleteSponsorImageFile(row.rows[0].image_id, row.rows[0].image_ext);
      await client.execute({ sql: "DELETE FROM sponsors WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "sponsor delete"); });
      sendJson(req, res, 200, { ok: true, deletedId: id });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "sponsor delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete sponsor.", requestId: rid });
    }
    return;
  }

  // POST /api/apikey/delete  { apiKeyId }  — admin only.
  if (req.url === "/api/apikey/delete" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const id = String(body.apiKeyId || body.id || "");
      if (!id) throw Object.assign(new Error("apiKeyId is required."), { status: 400 });
      const client = getDbClient();
      await client.execute({ sql: "DELETE FROM api_keys WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "api key delete"); });
      sendJson(req, res, 200, { ok: true, deletedId: id });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "api key delete");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to delete API key.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  v27.2 — ADMIN USER MANAGEMENT (server-side create / edit / reset)
  // ------------------------------------------------------------------------
  //  The old Admin → Users form built the whole user row in the BROWSER and
  //  committed it through the full-state /api/data save. That path (a) could
  //  not persist Full Name reliably, (b) hashed passwords client-side with a
  //  bare SHA-256, and (c) offered no secure password reset. These dedicated
  //  endpoints move all of it server-side:
  //
  //    POST /api/admin/user/create         — create a user (Full Name + role)
  //    POST /api/admin/user/update         — edit profile fields (Full Name…)
  //    POST /api/admin/user/reset-password — dedicated password reset
  //
  //  Hard rules:
  //    • Admin session required; the actor's role comes from the SESSION,
  //      never from the request body.
  //    • Rank rules mirror the frontend's editableRolesFor(): you may only
  //      manage strictly-lower-ranked accounts, and only assign roles your
  //      own rank may assign. Founders are protected from non-founders.
  //    • Passwords arrive as the SHA-256 hex of the plaintext (the same
  //      established chain as signup/login) and are stored salted-scrypt via
  //      hashSecret() — the project's established secure hashing method.
  //    • A successful reset invalidates the TARGET user's sessions.
  //    • Audit events are recorded WITHOUT any password material.
  //    • Responses never contain password hashes or 2FA secrets.
  // =========================================================================
  const SERVER_ROLE_RANK = { founder: 7, "co-founder": 6, owner: 5, admin: 4, staff: 3, "premium user": 2, "free user": 1 };
  const serverEditableRoles = (role) => {
    if (role === "founder") return ["founder", "co-founder", "owner", "admin", "staff", "premium user", "free user"];
    if (role === "co-founder") return ["owner", "admin", "staff", "premium user", "free user"];
    if (role === "owner") return ["admin", "staff", "premium user", "free user"];
    if (role === "admin") return ["staff", "premium user", "free user"];
    return [];
  };
  const adminAudit = async (client, actor, action, target, details) => {
    try {
      await client.execute({
        sql: `INSERT INTO audit_logs (id, actor_id, actor_email, actor_username, actor_avatar, actor_role, action, target, details, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          `audit-${randomBytes(9).toString("hex")}`,
          actor?.id ?? null, actor?.email ?? null, actor?.username ?? null,
          actor?.avatarUrl ?? null, String(actor?.role ?? ""),
          String(action || ""), String(target || ""), String(details || ""),
          new Date().toISOString(),
        ],
      });
    } catch { /* audit is best-effort, never blocks the action */ }
  };
  const readTargetUser = async (client, userId) => {
    const r = await client.execute({ sql: "SELECT * FROM users WHERE id = ?", args: [String(userId)] })
      .catch((e) => { throw dbError(e, "admin user lookup"); });
    if (!r.rows.length) return null;
    return parseUserRow(r.rows[0]);
  };
  const assertCanManage = (actor, target, actionLabel) => {
    if (!actor || !target) return;
    if (actor.id && String(actor.id) === String(target.id)) {
      throw Object.assign(new Error(`You cannot ${actionLabel} your own account here — use Settings for that.`), { status: 400 });
    }
    const actorRank = SERVER_ROLE_RANK[actor.role] ?? 0;
    const targetRank = SERVER_ROLE_RANK[target.role] ?? 0;
    if (target.role === "founder" && actor.role !== "founder") {
      throw Object.assign(new Error("Founder accounts can only be managed by another founder."), { status: 403 });
    }
    if (actorRank <= targetRank) {
      throw Object.assign(new Error(`Your role (${actor.role}) cannot ${actionLabel} a ${target.role}.`), { status: 403 });
    }
  };

  // POST /api/admin/user/create  { email, username, fullName?, passwordHash, role?, premiumExpiresAt? }
  if (req.url === "/api/admin/user/create" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const email = String(body.email || "").toLowerCase().trim();
      const username = String(body.username || "").trim();
      const fullName = body.fullName != null ? String(body.fullName).trim() : null;
      const passwordHash = String(body.passwordHash || "");
      const assignable = serverEditableRoles(admin.role);
      const role = assignable.includes(body.role) ? String(body.role) : "free user";
      const premiumExpiresAt = (role === "premium user" && body.premiumExpiresAt)
        ? new Date(String(body.premiumExpiresAt)).toISOString()
        : null;

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error("Please enter a valid email."), { status: 400 });
      if (!/^[a-z0-9._]+$/.test(username)) throw Object.assign(new Error("Username can only use lowercase letters, dot, and underscore."), { status: 400 });
      // The established chain hashes the plaintext with SHA-256 in the browser
      // and sends the hex digest; the server then stores it salted-scrypt.
      if (!/^[a-f0-9]{64}$/i.test(passwordHash)) {
        throw Object.assign(new Error("passwordHash must be the SHA-256 hex digest of the password."), { status: 400 });
      }

      const client = getDbClient();
      const id = `user-${randomBytes(9).toString("hex")}`;
      const customId = `user-${randomBytes(9).toString("hex")}`;
      const storedHash = await hashSecret(passwordHash);
      const avatarUrl = `https://www.gravatar.com/avatar/${sha256hex(email)}?d=identicon&s=160`;
      const nowIso = new Date().toISOString();

      try {
        await client.execute({
          sql: `INSERT INTO users (id, custom_id, email, username, full_name, role, password_hash,
                  email_verified, two_factor_enabled, avatar_url, watching, to_watch, watched,
                  favorites, watch_history, following, followers, premium_granted_at, premium_expires_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?, ?, ?)`,
          args: [id, customId, email, username, fullName || null, role, storedHash, avatarUrl,
            role === "premium user" ? nowIso : null, premiumExpiresAt, nowIso],
        });
      } catch (e) {
        const msg = String(e?.message || "");
        if (/users\.email/i.test(msg)) throw Object.assign(new Error("Email is already used."), { status: 409 });
        if (/users\.username/i.test(msg)) throw Object.assign(new Error("Username is already used."), { status: 409 });
        throw dbError(e, "admin create user");
      }
      invalidateWriteSigs("users", [id]);
      await adminAudit(client, admin, "user:create", email, `Admin created user ${email}${fullName ? ` (${fullName})` : ""} with role ${role}.`);

      // Read-back WITHOUT secrets — the client list view stays redacted.
      const created = await readTargetUser(client, id);
      sendJson(req, res, 200, {
        ok: true,
        user: created && {
          id: created.id, email: created.email, username: created.username, fullName: created.fullName ?? "",
          role: created.role, avatarUrl: created.avatarUrl ?? "", premiumExpiresAt: created.premiumExpiresAt ?? null,
        },
      });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "admin create user");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to create user.", requestId: rid });
    }
    return;
  }

  // POST /api/admin/user/update  { userId, email?, username?, fullName?, role?, premiumExpiresAt? | clearPremium? }
  //  • Absent/undefined fields are left UNCHANGED.
  //  • fullName may be set to "" to clear it.
  //  • Changing role to "premium user" without premiumExpiresAt keeps any
  //    existing expiry; clearPremium: true removes the premium timestamps.
  if (req.url === "/api/admin/user/update" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const userId = String(body.userId || "");
      if (!userId) throw Object.assign(new Error("userId is required."), { status: 400 });
      const client = getDbClient();
      const target = await readTargetUser(client, userId);
      if (!target) throw Object.assign(new Error("User not found."), { status: 404 });
      assertCanManage(admin, target, "edit");

      const sets = [];
      const args = [];
      const changes = [];

      if (body.email !== undefined) {
        const email = String(body.email || "").toLowerCase().trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error("Please enter a valid email."), { status: 400 });
        if (email !== target.email) {
          const dupe = await client.execute({ sql: "SELECT id FROM users WHERE LOWER(email) = ? AND id != ? LIMIT 1", args: [email, userId] });
          if (dupe.rows.length) throw Object.assign(new Error("Email is already used."), { status: 409 });
          sets.push("email = ?"); args.push(email); changes.push("email");
        }
      }
      if (body.username !== undefined) {
        const username = String(body.username || "").trim();
        if (!/^[a-z0-9._]+$/.test(username)) throw Object.assign(new Error("Username can only use lowercase letters, dot, and underscore."), { status: 400 });
        if (username !== target.username) {
          const dupe = await client.execute({ sql: "SELECT id FROM users WHERE LOWER(username) = ? AND id != ? LIMIT 1", args: [username, userId] });
          if (dupe.rows.length) throw Object.assign(new Error("Username is already used."), { status: 409 });
          sets.push("username = ?"); args.push(username); changes.push("username");
        }
      }
      if (body.fullName !== undefined) {
        const fullName = String(body.fullName ?? "").trim();
        if (fullName !== (target.fullName ?? "")) {
          sets.push("full_name = ?"); args.push(fullName || null); changes.push("full name");
        }
      }
      let newRole = target.role;
      if (body.role !== undefined && String(body.role) !== target.role) {
        const assignable = serverEditableRoles(admin.role);
        if (!assignable.includes(body.role)) {
          throw Object.assign(new Error(`Your role (${admin.role}) cannot assign the role "${body.role}".`), { status: 403 });
        }
        newRole = String(body.role);
        sets.push("role = ?"); args.push(newRole); changes.push(`role → ${newRole}`);
      }
      if (body.clearPremium === true) {
        sets.push("premium_granted_at = NULL"); sets.push("premium_expires_at = NULL");
        changes.push("premium cleared");
      } else if (body.premiumExpiresAt !== undefined) {
        const iso = body.premiumExpiresAt ? new Date(String(body.premiumExpiresAt)).toISOString() : null;
        sets.push("premium_expires_at = ?"); args.push(iso);
        if (iso && !target.premiumGrantedAt) sets.push("premium_granted_at = ?");
        if (iso && !target.premiumGrantedAt) args.push(new Date().toISOString());
        changes.push("premium expiry");
      } else if (newRole === "premium user" && target.role !== "premium user" && !target.premiumExpiresAt) {
        // Promoting to premium with no duration supplied: stamp a 30-day
        // default so the premium features actually expire sensibly.
        sets.push("premium_granted_at = ?"); args.push(new Date().toISOString());
        sets.push("premium_expires_at = ?"); args.push(new Date(Date.now() + 30 * 86400_000).toISOString());
        changes.push("premium 30d default");
      }
      if (newRole !== "premium user" && target.role === "premium user" && body.role !== undefined) {
        // Demoted from premium — clear the premium timestamps.
        if (!sets.includes("premium_granted_at = NULL")) sets.push("premium_granted_at = NULL");
        if (!sets.includes("premium_expires_at = NULL")) sets.push("premium_expires_at = NULL");
      }

      if (sets.length === 0) {
        sendJson(req, res, 200, { ok: true, unchanged: true });
        return;
      }
      sets.push("updated_at = ?"); args.push(new Date().toISOString());
      args.push(userId);
      await client.execute({ sql: `UPDATE users SET ${sets.join(", ")} WHERE id = ?`, args })
        .catch((e) => { throw dbError(e, "admin update user"); });
      invalidateWriteSigs("users", [userId]);
      await adminAudit(client, admin, "user:edit", target.email, `Admin edited user ${target.email}: ${changes.join(", ")}.`);

      const updated = await readTargetUser(client, userId);
      sendJson(req, res, 200, {
        ok: true,
        user: updated && {
          id: updated.id, email: updated.email, username: updated.username, fullName: updated.fullName ?? "",
          role: updated.role, avatarUrl: updated.avatarUrl ?? "", premiumExpiresAt: updated.premiumExpiresAt ?? null,
        },
      });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "admin update user");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to update user.", requestId: rid });
    }
    return;
  }

  // POST /api/admin/user/reset-password  { userId, passwordHash }
  //  • passwordHash = SHA-256 hex of the new plaintext (browser-side sha256,
  //    exactly like signup/login). Stored salted-scrypt on the server.
  //  • Blank/missing hash is REJECTED here — "leave unchanged" simply means
  //    not calling this endpoint at all (the edit form's blank field).
  //  • All of the target's sessions are invalidated after a successful reset.
  //  • The audit event records the reset WITHOUT the password (or its hash).
  if (req.url === "/api/admin/user/reset-password" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const userId = String(body.userId || "");
      const passwordHash = String(body.passwordHash || "");
      if (!userId) throw Object.assign(new Error("userId is required."), { status: 400 });
      if (!/^[a-f0-9]{64}$/i.test(passwordHash)) {
        throw Object.assign(new Error("passwordHash must be the SHA-256 hex digest of the new password."), { status: 400 });
      }
      const client = getDbClient();
      const target = await readTargetUser(client, userId);
      if (!target) throw Object.assign(new Error("User not found."), { status: 404 });
      assertCanManage(admin, target, "reset the password of");

      const storedHash = await hashSecret(passwordHash);
      const nowIso = new Date().toISOString();
      await client.batch([
        { sql: "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", args: [storedHash, nowIso, userId] },
        // Invalidate every existing session for the target account — a reset
        // password must log the account out of all its devices.
        { sql: "DELETE FROM user_sessions WHERE user_id = ?", args: [userId] },
      ], "write").catch((e) => { throw dbError(e, "admin reset password"); });
      invalidateWriteSigs("users", [userId]);
      await adminAudit(client, admin, "user:password-reset", target.email, `Admin reset the password for ${target.email}; all sessions invalidated. (Password not recorded.)`);

      sendJson(req, res, 200, { ok: true, sessionsInvalidated: true });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "admin reset password");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to reset password.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  DATA-INTEGRITY RELEASE — targeted user endpoints (race-free hot paths)
  // =========================================================================

  // POST /api/user/progress  { animeId, episodeId, progress?, duration?, completed? }
  // Records a watch-history entry for the logged-in user ATOMICALLY, without
  // a full-state commit. This is the highest-frequency write in the app and
  // the one most exposed to two-tab races.
  if (req.url === "/api/user/progress" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const session = await getSessionUser(req);
      if (!session.user) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to record progress.", requestId: rid });
        return;
      }
      const animeId = String(body.animeId || "");
      const episodeId = String(body.episodeId || "");
      if (!animeId || !episodeId) throw Object.assign(new Error("animeId and episodeId are required."), { status: 400 });
      const entry = {
        animeId, episodeId,
        progress: Math.max(0, Number(body.progress || 1) || 1),
        duration: Math.max(0, Number(body.duration || 0) || 0),
        completed: Boolean(body.completed),
        updatedAt: new Date().toISOString(),
      };
      const result = recordWatchProgress(getDbClient(), session.user.id, entry);
      sendJson(req, res, 200, { ok: true, ...(await result) });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "user progress");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to record progress.", requestId: rid });
    }
    return;
  }

  // POST /api/user/favorites  { animeId, favorite?: boolean }  — toggle/set
  // a favorite for the logged-in user atomically.
  if (req.url === "/api/user/favorites" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const session = await getSessionUser(req);
      if (!session.user) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to manage favorites.", requestId: rid });
        return;
      }
      const animeId = String(body.animeId || "");
      if (!animeId) throw Object.assign(new Error("animeId is required."), { status: 400 });
      const current = Array.isArray(session.user.favorites) ? session.user.favorites.map(String) : [];
      const wants = typeof body.favorite === "boolean"
        ? body.favorite
        : !current.includes(animeId);
      const next = wants
        ? (current.includes(animeId) ? current : [...current, animeId])
        : current.filter((id) => id !== animeId);
      await setFavorites(getDbClient(), session.user.id, next);
      sendJson(req, res, 200, { ok: true, favorites: next });
    } catch (error) {
      if (error instanceof DatabaseError) return sendDbError(req, res, error, rid, "user favorites");
      sendJson(req, res, Number(error?.status) || 400, { ok: false, error: error?.message || "Failed to update favorites.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  DATA-INTEGRITY RELEASE — paginated + detail anime reads
  //  (lightweight alternatives to fetching the whole library; used by API
  //  consumers and available to the frontend catalog)
  // =========================================================================

  // GET /api/anime?page=1&limit=24&q=&genre=&sort=rating  → slim card data
  if (req.url?.startsWith("/api/anime?") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const u = new URL(req.url, "http://localhost");
      const page = Math.max(1, Number(u.searchParams.get("page") || 1) || 1);
      const limit = Math.min(120, Math.max(1, Number(u.searchParams.get("limit") || 24) || 24));
      const q = (u.searchParams.get("q") || "").toLowerCase().trim();
      const genre = (u.searchParams.get("genre") || "").trim();
      const sort = u.searchParams.get("sort") || "title";
      const orderBy = { title: "title ASC", rating: "rating DESC", year: "year DESC", updated: "updated_at DESC" }[sort] || "title ASC";
      const client = getDbClient();
      const where = [];
      const args = [];
      if (q) { where.push("(LOWER(title) LIKE ? OR LOWER(COALESCE(genre,'')) LIKE ? OR LOWER(COALESCE(genres,'')) LIKE ?)"); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
      if (genre) { where.push("(LOWER(COALESCE(genre,'')) LIKE ? OR LOWER(COALESCE(genres,'')) LIKE ?)"); args.push(`%${genre.toLowerCase()}%`, `%${genre.toLowerCase()}%`); }
      const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
      const countRes = await client.execute({ sql: `SELECT COUNT(*) AS c FROM animes ${whereSql}`, args })
        .catch((e) => { throw dbError(e, "anime list count"); });
      const total = Number(countRes.rows[0]?.c || 0);
      const rows = await client.execute({
        sql: `SELECT id, title, year, rating, status, poster, banner, format, season, season_year, genre, genres, studio
              FROM animes ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
        args: [...args, limit, (page - 1) * limit],
      }).catch((e) => { throw dbError(e, "anime list"); });
      // Slim shape: no seasons/staff/characters/synopsis (the heavy columns).
      const items = rows.rows.map((r) => ({
        id: String(r.id || ""),
        title: String(r.title || ""),
        year: Number(r.year) || 0,
        rating: Number(r.rating) || 0,
        status: String(r.status || ""),
        poster: String(r.poster || ""),
        banner: String(r.banner || ""),
        format: String(r.format || "TV"),
        season: r.season || "",
        seasonYear: r.season_year || undefined,
        genre: String(r.genre || ""),
        genres: safeJson(r.genres, []),
        studio: r.studio || undefined,
      }));
      sendJson(req, res, 200, { ok: true, page, limit, total, pages: Math.max(1, Math.ceil(total / limit)), items });
    } catch (err) {
      sendDbError(req, res, err, rid, "GET /api/anime");
    }
    return;
  }

  // GET /api/anime/:idOrSlug  → full anime detail (on demand)
  if (req.url?.startsWith("/api/anime/") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const idOrSlug = decodeURIComponent(req.url.slice("/api/anime/".length).split("?")[0] || "");
      if (!idOrSlug) throw Object.assign(new Error("Anime id is required."), { status: 400 });
      const client = getDbClient();
      const byId = await client.execute({ sql: "SELECT * FROM animes WHERE id = ?", args: [idOrSlug] })
        .catch((e) => { throw dbError(e, "anime detail"); });
      let row = byId.rows[0];
      if (!row) {
        const byTitle = await client.execute({ sql: "SELECT * FROM animes WHERE LOWER(REPLACE(title,' ','-')) = ? LIMIT 1", args: [idOrSlug.toLowerCase()] })
          .catch((e) => { throw dbError(e, "anime detail slug"); });
        row = byTitle.rows[0];
      }
      if (!row) {
        sendJson(req, res, 404, { ok: false, error: "Anime not found." });
        return;
      }
      sendJson(req, res, 200, { ok: true, anime: parseAnimeRow(row) });
    } catch (err) {
      sendDbError(req, res, err, rid, "GET /api/anime/:id");
    }
    return;
  }

  // =========================================================================
  //  DATA-INTEGRITY RELEASE — health + diagnostics (read-only, never mutates)
  // =========================================================================
  // GET /api/health  →  { ok, process, db: { reachable, writable(boot),
  //                        integrity(boot), identity, counts, writeJournal,
  //                        autoAddRunning } }
  if (req.url === "/api/health" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const out = { ok: true, process: { up: true, pid: process.pid, uptimeSec: Math.round(process.uptime()) }, db: {} };
    try {
      const client = getDbClient();
      const t0 = Date.now();
      await client.execute("SELECT 1");
      out.db.reachable = true;
      out.db.latencyMs = Date.now() - t0;
      out.db.identity = bootDiagnosticsCache?.identityId || null;
      // v27.2: the configured path + marker state — so an operator can verify
      // from ANY client that every screen/process is talking to the SAME
      // database file (the "dashboard 200 / Auto Add 1000" class of bug is a
      // database-identity mismatch until proven otherwise).
      out.db.path = dbFile;
      out.db.initializedAt = readDbMarker()?.createdAt || null;
      out.db.writable = bootDiagnosticsCache?.writable ?? null;
      out.db.integrity = bootDiagnosticsCache?.integrity ?? null;
      out.db.counts = bootDiagnosticsCache?.counts || null;
      out.db.schemaVersion = SCHEMA_VERSION || null;
      try {
        const j = await getWriteJournal(client);
        out.db.writeJournal = j ? { interrupted: true, ...j } : { interrupted: false };
      } catch { out.db.writeJournal = { interrupted: false, unknown: true }; }
      try { out.db.version = await computeDataVersion(client); } catch { /* optional */ }
      try { out.autoAddRunning = getAutoAddState().running; } catch { /* optional */ }
    } catch (err) {
      out.ok = false;
      out.db.reachable = false;
      out.db.error = dbError(err, "health check").class;
    }
    sendJson(req, res, out.ok ? 200 : 503, out);
    return;
  }

  // ---------- Auth: login ----------
  // Body: { email, passwordHash, fingerprint, userAgent, mac?, rememberMe? }
  //   passwordHash must be the SHA-256 hex of the user's plaintext password
  //   (the frontend already hashes before sending).
  // Resp: { ok, token, user } on success, { ok: false, error } on failure.
  //
  // DATA-INTEGRITY RELEASE:
  //   • Direct user lookup by email/username (no full-DB read).
  //   • verifySecret() supports legacy unsalted-SHA-256 rows AND new salted
  //     scrypt rows; a successful login with a legacy hash transparently
  //     upgrades the stored hash to scrypt (existing passwords keep working).
  //   • DB failures return 503 (classified) — never "wrong password".
  if (req.url === "/api/auth/login" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const email = String(body.email || "").toLowerCase().trim();
      const passwordHash = String(body.passwordHash || "");
      const fingerprint = String(body.fingerprint || "");
      const userAgent = String(body.userAgent || req.headers["user-agent"] || "");
      const mac = body.mac ? String(body.mac) : "";
      // v15: "Remember me for 30 days" checkbox on the login form.
      const rememberMe = Boolean(body.rememberMe);
      const ip = clientIp(req);

      if (!email || !passwordHash || !fingerprint) {
        throw Object.assign(new Error("email, passwordHash, and fingerprint are required."), { status: 400 });
      }

      const client = getDbClient();
      await seedDefaultData();

      const found = await client.execute({
        sql: "SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ? LIMIT 2",
        args: [email, email],
      }).catch((e) => { throw dbError(e, "login user lookup"); });

      // Empty users table → tell the user to sign up.
      if (!found.rows.length) {
        const anyUser = await client.execute("SELECT COUNT(*) AS c FROM users").catch((e) => { throw dbError(e, "login user count"); });
        if (Number(anyUser.rows[0]?.c || 0) === 0) {
          throw Object.assign(new Error("No accounts exist yet. Be the first to sign up!"), { status: 400 });
        }
        throw Object.assign(new Error("Email or password is wrong."), { status: 401 });
      }

      let matched = null;
      for (const row of found.rows) {
        const candidate = parseUserRow(row);
        if (await verifySecret(candidate.passwordHash, passwordHash)) { matched = candidate; break; }
      }
      if (!matched) throw Object.assign(new Error("Email or password is wrong."), { status: 401 });
      const user = matched;

      // v27.2 SECURITY FIX: two-factor is now enforced SERVER-SIDE. The old
      // flow relied on the browser knowing the user's TOTP secret (leaked via
      // /api/data — since fixed), so it silently broke. A login for a
      // 2FA-enabled account now requires a valid `totp` code in the request;
      // without one the server answers 401 { twoFactorRequired: true } so the
      // login form can ask for the code and retry. The secret never leaves
      // the server.
      if (user.twoFactorEnabled && user.twoFactorSecret) {
        const totp = String(body.totp || "").replace(/\D/g, "");
        if (!totp) {
          sendJson(req, res, 401, {
            ok: false,
            twoFactorRequired: true,
            error: "Enter your 6 digit authenticator code.",
            requestId: rid,
          });
          return;
        }
        if (!/^\d{6}$/.test(totp)) {
          sendJson(req, res, 401, { ok: false, twoFactorRequired: true, error: "Enter a valid 6 digit authenticator code.", requestId: rid });
          return;
        }
        const otp = await otpVerify({ secret: String(user.twoFactorSecret), token: totp, epochTolerance: 30 })
          .catch(() => null);
        if (!otp || !otp.valid) {
          sendJson(req, res, 401, { ok: false, twoFactorRequired: true, error: "Wrong authenticator code.", requestId: rid });
          return;
        }
      }

      // Transparent hash upgrade: legacy unsalted SHA-256 → salted scrypt.
      if (isLegacyHash(user.passwordHash)) {
        try {
          const upgraded = await hashSecret(passwordHash);
          await client.execute({
            sql: "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
            args: [upgraded, new Date().toISOString(), user.id],
          });
          invalidateWriteSigs("users", [user.id]);
          console.log(`[AniSaw] Upgraded password hash to scrypt for user ${user.id} on login.`);
        } catch (e) {
          console.warn("[AniSaw] Password hash upgrade failed (non-fatal):", e?.message || e);
        }
      }

      // Record / refresh device
      const device = await recordDevice(client, { userId: user.id, fingerprint, userAgent, mac, ip });

      // v15 SECURITY FIX: fresh, random, cryptographically-secure token.
      const token = newToken();
      const now = new Date();
      const nowIso = now.toISOString();
      const ttlMs = (rememberMe ? SESSION_REMEMBER_TTL_SEC : SESSION_DEFAULT_TTL_SEC) * 1000;
      const expiresIso = new Date(now.getTime() + ttlMs).toISOString();

      // One active token per (user, browser fingerprint).
      try {
        await client.execute({
          sql: `DELETE FROM user_sessions WHERE user_id = ? AND fingerprint = ?`,
          args: [user.id, fingerprint]
        });
      } catch {}

      await client.execute({
        sql: `INSERT INTO user_sessions (token, user_id, device_id, ip, fingerprint, created_at, last_used_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [token, user.id, device.id, ip, fingerprint, nowIso, nowIso, expiresIso]
      }).catch((e) => { throw dbError(e, "login session insert"); });

      setSessionCookie(res, req, token, rememberMe);

      sendJson(req, res, 200, {
        ok: true,
        token,
        rememberMe,
        expiresAt: expiresIso,
        user: { id: user.id, email: user.email, username: user.username, role: user.role }
      });
    } catch (err) {
      if (err instanceof DatabaseError) return sendDbError(req, res, err, rid, "login");
      sendJson(req, res, Number(err?.status) || 400, { ok: false, error: err?.message || "Login failed.", requestId: rid });
    }
    return;
  }

  // ---------- Auth: signup (DATA-INTEGRITY RELEASE) ----------
  // POST /api/auth/signup  { email, username, passwordHash, fullName?, fingerprint?, userAgent?, rememberMe? }
  //   passwordHash = SHA-256 hex of the plaintext password (frontend hashes).
  //
  // Race-safe account creation:
  //   • email/username uniqueness is enforced by the INSERT hitting the
  //     UNIQUE constraints (two concurrent signups can never both succeed).
  //   • the founder rule (first TWO accounts become founders) is applied
  //     inside the same atomic batch as the INSERT — no client-supplied
  //     roles, no count-then-insert race.
  //   • the password hash is stored scrypt-salted server-side.
  //   • a session token is minted immediately (device recorded if the
  //     fingerprint is provided).
  if (req.url === "/api/auth/signup" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const email = String(body.email || "").toLowerCase().trim();
      const username = String(body.username || "").trim();
      const passwordHash = String(body.passwordHash || "");
      const fullName = body.fullName ? String(body.fullName) : null;
      const fingerprint = String(body.fingerprint || "");
      const userAgent = String(body.userAgent || req.headers["user-agent"] || "");
      const rememberMe = Boolean(body.rememberMe);
      const ip = clientIp(req);

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error("Please enter a valid email."), { status: 400 });
      if (!/^[a-z0-9._]+$/.test(username)) throw Object.assign(new Error("Username can only use lowercase letters, dot, and underscore."), { status: 400 });
      if (!passwordHash || passwordHash.length < 8) throw Object.assign(new Error("A password hash is required."), { status: 400 });

      await seedDefaultData();
      const client = getDbClient();

      const id = `user-${randomBytes(9).toString("hex")}`;
      const customId = `user-${randomBytes(9).toString("hex")}`;
      const storedHash = await hashSecret(passwordHash);
      const avatarUrl = `https://www.gravatar.com/avatar/${sha256hex(email)}?d=identicon&s=160`;
      const nowIso = new Date().toISOString();

      // Atomic: insert + founder rule in ONE batch (transactional in libsql).
      // The subselect counts users AFTER the insert, so of N concurrent
      // signups on an empty DB exactly the first two land with count<=2.
      try {
        await client.batch([
          {
            sql: `INSERT INTO users (id, custom_id, email, username, full_name, role, password_hash,
                    email_verified, two_factor_enabled, avatar_url, watching, to_watch, watched,
                    favorites, watch_history, following, followers, updated_at)
                  VALUES (?, ?, ?, ?, ?, 'free user', ?, 1, 0, ?, '[]', '[]', '[]', '[]', '[]', '[]', '[]', ?)`,
            args: [id, customId, email, username, fullName, storedHash, avatarUrl, nowIso],
          },
          {
            sql: `UPDATE users SET role = 'founder' WHERE id = ? AND (SELECT COUNT(*) FROM users) <= 2`,
            args: [id],
          },
        ], "write");
      } catch (e) {
        const msg = String(e?.message || "");
        if (/users\.email/i.test(msg)) throw Object.assign(new Error("Email is already used."), { status: 409 });
        if (/users\.username/i.test(msg)) throw Object.assign(new Error("Username is already used."), { status: 409 });
        throw dbError(e, "signup insert");
      }

      // Read back the authoritative role (founder rule applied above).
      const created = await client.execute({ sql: "SELECT * FROM users WHERE id = ?", args: [id] })
        .catch((e) => { throw dbError(e, "signup readback"); });
      const user = parseUserRow(created.rows[0]);

      // Mint a session right away so the user is logged in after signup.
      let token = null, expiresIso = null;
      if (fingerprint) {
        const device = await recordDevice(client, { userId: user.id, fingerprint, userAgent, mac: "", ip });
        token = newToken();
        const ttlMs = (rememberMe ? SESSION_REMEMBER_TTL_SEC : SESSION_DEFAULT_TTL_SEC) * 1000;
        expiresIso = new Date(Date.now() + ttlMs).toISOString();
        try {
          await client.execute({
            sql: `DELETE FROM user_sessions WHERE user_id = ? AND fingerprint = ?`,
            args: [user.id, fingerprint]
          });
        } catch {}
        await client.execute({
          sql: `INSERT INTO user_sessions (token, user_id, device_id, ip, fingerprint, created_at, last_used_at, expires_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [token, user.id, device.id, ip, fingerprint, nowIso, nowIso, expiresIso],
        }).catch((e) => { throw dbError(e, "signup session insert"); });
        setSessionCookie(res, req, token, rememberMe);
      }

      sendJson(req, res, 200, {
        ok: true,
        token,
        expiresAt: expiresIso,
        user: { id: user.id, customId: user.customId, email: user.email, username: user.username, role: user.role, avatarUrl: user.avatarUrl },
      });
    } catch (err) {
      if (err instanceof DatabaseError) return sendDbError(req, res, err, rid, "signup");
      sendJson(req, res, Number(err?.status) || 400, { ok: false, error: err?.message || "Signup failed.", requestId: rid });
    }
    return;
  }

  // ---------- Auth: verify session token ----------
  // v15: Token can come from the request body OR from the anisaw_session
  // cookie (which the browser sends automatically with every same-origin
  // request). The cookie path is what makes the session "accepted
  // automatically" — the client doesn't have to remember to attach the
  // token to every fetch.
  // DATA-INTEGRITY RELEASE: direct user lookup (this is the hottest auth
  // endpoint — it used to re-read the ENTIRE database on every page load)
  // and DB failures return 503 instead of "session invalid".
  if (req.url === "/api/auth/verify" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const cookies = parseCookies(req);
      const token = String(body.token || cookies[SESSION_COOKIE_NAME] || "");
      if (!token) throw Object.assign(new Error("Token required."), { status: 400 });
      const client = getDbClient();

      const result = await client.execute({
        sql: `SELECT token, user_id, device_id, ip, fingerprint, expires_at FROM user_sessions WHERE token = ?`,
        args: [token]
      }).catch((e) => { throw dbError(e, "verify session lookup"); });
      if (result.rows.length === 0) {
        sendJson(req, res, 200, { ok: false, error: "Session not found." });
        return;
      }
      const row = result.rows[0];
      if (row.expires_at) {
        const exp = new Date(String(row.expires_at));
        if (exp.getTime() < Date.now()) {
          await client.execute({ sql: `DELETE FROM user_sessions WHERE token = ?`, args: [token] });
          sendJson(req, res, 200, { ok: false, error: "Session expired." });
          return;
        }
      }
      const now = new Date().toISOString();
      await client.execute({
        sql: `UPDATE user_sessions SET last_used_at = ? WHERE token = ?`,
        args: [now, token]
      });

      const userRes = await client.execute({
        sql: `SELECT id, email, username, role FROM users WHERE id = ?`,
        args: [row.user_id]
      }).catch((e) => { throw dbError(e, "verify user lookup"); });
      const user = userRes.rows[0];
      if (!user) {
        // The session points at a deleted account — treat as logged out.
        sendJson(req, res, 200, { ok: false, error: "User not found." });
        return;
      }
      sendJson(req, res, 200, {
        ok: true,
        user: { id: String(user.id), email: String(user.email), username: String(user.username), role: String(user.role) }
      });
    } catch (err) {
      if (err instanceof DatabaseError) return sendDbError(req, res, err, rid, "verify");
      sendJson(req, res, Number(err?.status) || 400, { ok: false, error: err?.message || "Verify failed.", requestId: rid });
    }
    return;
  }

  // ---------- Auth: logout ----------
  // v15: Token can come from the body OR the cookie. Either way, we delete
  // the session row AND clear the cookie so the browser stops sending it.
  if (req.url === "/api/auth/logout" && req.method === "POST") {
    try {
      const body = await readJson(req).catch(() => ({}));
      const cookies = parseCookies(req);
      const token = String(body.token || cookies[SESSION_COOKIE_NAME] || "");
      const client = getDbClient();
      if (token) {
        try { await client.execute({ sql: `DELETE FROM user_sessions WHERE token = ?`, args: [token] }); } catch {}
      }
      clearSessionCookie(res, req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Logout failed." }));
    }
    return;
  }

  // ---------- Watch progress: SAVE resume point ----------
  // POST /api/watch/progress
  //   Body: { animeId, seasonId?, episodeId?, time? }
  // Sets a cookie `anisaw_resume_<sanitizedAnimeId>` whose value is
  // `<seasonId>|<episodeId>|<time>`. The cookie lives for 1 year so the
  // user can come back to a half-finished episode months later. The
  // cookie is NOT HttpOnly — the client-side Watch page reads it on the
  // next visit so it can auto-seek the player back to the saved position.
  //
  // This endpoint is NOT required for the resume feature to work (the
  // client can also write the cookie directly via document.cookie), but
  // routing it through the server means cross-tab sync is automatic and
  // the cookie is set even if the user has JS-only-on-HTTPS restrictions.
  if (req.url === "/api/watch/progress" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const animeId = String(body.animeId || "");
      if (!animeId) throw new Error("animeId is required.");
      const seasonId = String(body.seasonId || body.season || "");
      const episodeId = String(body.episodeId || body.episode || "");
      const time = Math.max(0, Number(body.time || 0) || 0);
      appendResumeCookie(res, req, animeId, seasonId, episodeId, time);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, animeId, seasonId, episodeId, time }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Save progress failed." }));
    }
    return;
  }

  // ---------- Watch progress: READ resume point ----------
  // GET /api/watch/progress?animeId=<id>
  // Returns { ok, animeId, seasonId, episodeId, time } by parsing the
  // anisaw_resume_<animeId> cookie. Returns { ok: false } when there's
  // no resume cookie (i.e. the user has never started this anime, or
  // the cookie has expired).
  if (req.url?.startsWith("/api/watch/progress?") && req.method === "GET") {
    try {
      const url = new URL(req.url, "http://localhost");
      const animeId = String(url.searchParams.get("animeId") || "");
      if (!animeId) throw new Error("animeId is required.");
      const raw = readResumeCookie(req, animeId);
      if (!raw) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, animeId }));
        return;
      }
      const parts = raw.split("|");
      const seasonId = parts[0] || "";
      const episodeId = parts[1] || "";
      const time = Number(parts[2] || 0) || 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, animeId, seasonId, episodeId, time }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Read progress failed." }));
    }
    return;
  }

  // ---------- Watch progress: CLEAR resume point ----------
  // POST /api/watch/progress/clear  Body: { animeId }
  // Expires the resume cookie immediately (e.g. when the user finishes the
  // anime or wants to start fresh).
  if (req.url === "/api/watch/progress/clear" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const animeId = String(body.animeId || "");
      if (!animeId) throw new Error("animeId is required.");
      const name = sanitizeResumeCookieName(animeId);
      const header = buildCookieHeader(name, "", 0, {
        httpOnly: false,
        sameSite: "Lax",
        path: "/",
        secure: isHttps(req),
      });
      const existing = res.getHeader("Set-Cookie");
      if (!existing) {
        res.setHeader("Set-Cookie", header);
      } else if (Array.isArray(existing)) {
        res.setHeader("Set-Cookie", [...existing, header]);
      } else {
        res.setHeader("Set-Cookie", [String(existing), header]);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err?.message || "Clear progress failed." }));
    }
    return;
  }

  // ---------- User: list devices ----------
  if (req.url?.startsWith("/api/user/devices") && req.method === "GET") {
    // v27.2 SECURITY FIX: device information (IP, MAC, user-agent, device
    // names, fingerprints) is PRIVATE. It was previously readable by ANY
    // anonymous caller who knew (or guessed) a userId. Now the session user
    // may only list their OWN devices; admins (session role, never a body
    // value) may list anyone's for the admin user table.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const session = await getSessionUser(req);
      const url = new URL(req.url, "http://localhost");
      const userId = url.searchParams.get("userId") || "";
      if (!userId) throw new Error("userId is required.");
      if (!session.user) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to list devices.", requestId: rid });
        return;
      }
      const viewerIsAdmin = isAdminRole(session.user.role);
      if (String(session.user.id) !== String(userId) && !viewerIsAdmin) {
        sendJson(req, res, 403, { ok: false, error: "You can only view your own devices.", requestId: rid });
        return;
      }
      const client = getDbClient();
      const result = await client.execute({
        sql: `SELECT id, user_id, ip, mac, fingerprint, user_agent, device_name, last_seen_at, created_at
              FROM user_devices WHERE user_id = ? ORDER BY last_seen_at DESC`,
        args: [userId]
      });
      const devices = result.rows.map((r) => ({
        id: String(r.id),
        userId: String(r.user_id),
        ip: r.ip ? String(r.ip) : "unknown",
        mac: r.mac ? String(r.mac) : "hidden-by-browser",
        fingerprint: r.fingerprint ? String(r.fingerprint) : "",
        userAgent: r.user_agent ? String(r.user_agent) : "",
        deviceName: r.device_name ? String(r.device_name) : "Unknown device",
        lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
        createdAt: r.created_at ? String(r.created_at) : null
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, devices }));
    } catch (err) {
      sendJson(req, res, 400, { ok: false, error: err?.message || "Failed to list devices.", requestId: rid });
    }
    return;
  }

  // ---------- User: get current client IP ----------
  if (req.url === "/api/user/ip" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ip: clientIp(req) }));
    return;
  }

  // ---------- User: update MAC for current device ----------
  // v27.1 SECURITY FIX: this endpoint used to trust the body's userId with NO
  // session check — an anonymous caller could rewrite any user's device MAC.
  // The session cookie is now authoritative: the logged-in user may only
  // update their OWN device row.
  if (req.url === "/api/user/device/mac" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const session = await getSessionUser(req);
      if (!session.user) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to do this.", requestId: rid });
        return;
      }
      const body = await readJson(req);
      const userId = String(body.userId || "");
      const fingerprint = String(body.fingerprint || "");
      const mac = String(body.mac || "");
      if (!userId || !fingerprint || !mac) throw new Error("userId, fingerprint, and mac are required.");
      if (String(session.user.id) !== userId) {
        sendJson(req, res, 403, { ok: false, error: "You can only update your own device.", requestId: rid });
        return;
      }
      const client = getDbClient();
      const deviceId = deriveDeviceId(userId, fingerprint);
      await client.execute({
        sql: `UPDATE user_devices SET mac = ? WHERE id = ?`,
        args: [mac, deviceId]
      });
      sendJson(req, res, 200, { ok: true });
    } catch (err) {
      sendJson(req, res, 400, { ok: false, error: err?.message || "Failed to update MAC.", requestId: rid });
    }
    return;
  }

  // ---------- User: log out all OTHER devices (revoke unknown sessions) ----------
  // Body: { userId, fingerprint }
  //   userId        — the account whose other devices should be logged out
  //   fingerprint   — the CURRENT device's fingerprint; its session + device
  //                   row are PRESERVED. Every other row in user_sessions and
  //                   user_devices for this user is deleted.
  // Resp: { ok, revoked: <count> }
  //
  // This is the server-side half of the "Logout all unknown devices" button
  // on the Settings → Devices page. The frontend gates this call behind a
  // 2FA TOTP code OR an email OTP (whichever the user has configured) — but
  // v27.1 no longer trusts that for AUTHORIZATION: the request must ALSO
  // carry a valid session for the SAME account. (The old endpoint performed
  // the destructive DELETE for any anonymous caller who knew a userId —
  // revoking a victim's sessions is a denial of service.)
  if (req.url === "/api/user/devices/logout-others" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const session = await getSessionUser(req);
      if (!session.user) {
        sendJson(req, res, 401, { ok: false, error: "You must be logged in to do this.", requestId: rid });
        return;
      }
      const body = await readJson(req);
      const userId = String(body.userId || "");
      const fingerprint = String(body.fingerprint || "");
      if (!userId || !fingerprint) {
        throw new Error("userId and fingerprint are required.");
      }
      if (String(session.user.id) !== userId) {
        sendJson(req, res, 403, { ok: false, error: "You can only log out your own devices.", requestId: rid });
        return;
      }
      const client = getDbClient();

      // Preserve the current device's row so the user stays logged in here.
      // deriveDeviceId() mirrors what recordDevice() uses, so the ids match
      // exactly across the user_devices and user_sessions tables.
      const currentDeviceId = deriveDeviceId(userId, fingerprint);

      // Delete OTHER sessions for this user (every session whose device_id
      // is not the current device, OR whose fingerprint differs). We use
      // user_id + a fingerprint != ? check so we cover both the
      // device_id-linked rows and any legacy rows that only have a
      // fingerprint.
      const sessRes = await client.execute({
        sql: `DELETE FROM user_sessions
              WHERE user_id = ? AND (fingerprint IS NOT ? OR fingerprint != ?)`,
        args: [userId, fingerprint, fingerprint]
      });
      // Also clear sessions whose device_id points at another device row.
      // (Belts-and-braces: the previous DELETE already covers the
      // fingerprint column, but some legacy rows may have a NULL/empty
      // fingerprint and only a device_id, so we sweep those too.)
      await client.execute({
        sql: `DELETE FROM user_sessions
              WHERE user_id = ? AND COALESCE(fingerprint, '') = ''
                AND COALESCE(device_id, '') != ?`,
        args: [userId, currentDeviceId]
      });

      // Delete OTHER device rows for this user. The current device's row is
      // kept so the device still appears in the "Current device" card and
      // future logins on this browser are recognised.
      const devRes = await client.execute({
        sql: `DELETE FROM user_devices WHERE user_id = ? AND id != ?`,
        args: [userId, currentDeviceId]
      });

      const revoked = (Number(sessRes?.meta?.changes ?? 0)) + (Number(devRes?.meta?.changes ?? 0));
      sendJson(req, res, 200, { ok: true, revoked });
    } catch (err) {
      sendJson(req, res, 400, { ok: false, error: err?.message || "Failed to log out other devices.", requestId: rid });
    }
    return;
  }

  // v27.1 SECURITY FIX: this arbitrary AniList GraphQL passthrough used to be
  // anonymous — anyone could relay queries through the server (rate-limit
  // abuse). Every frontend caller is an admin page (Admin.tsx), so it is
  // admin-gated now.
  if (req.url === "/api/anilist" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const upstream = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json", "user-agent": "AniSaw/1.0" },
        body: JSON.stringify({ query: body.query, variables: body.variables || {} })
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "AniList proxy failed" }));
    }
    return;
  }

  if (req.url === "/api/jikan" && req.method === "POST") {
    // v27.1 SECURITY FIX: admin-gated like /api/anilist (all callers are
    // admin pages; anonymous relay is rate-limit abuse).
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const rawPath = String(body.path || "/anime");
      const safePath = /^\/anime(\/\d+)?(\/full|\/characters|\/staff)?$/.test(rawPath) ? rawPath : "/anime";
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(body.params || {})) {
        if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
      }
      const query = params.toString();
      const upstream = await fetch(`https://api.jikan.moe/v4${safePath}${query ? `?${query}` : ""}`, {
        headers: { "accept": "application/json", "user-agent": "AniSaw/1.0" }
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") || "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MAL/Jikan proxy failed" }));
    }
    return;
  }

  // ==========================================================================
  // MegaPlay scraper endpoints — merged from tool.zip
  // --------------------------------------------------------------------------
  // These endpoints let Ani AI (or any admin client) add/update anime by
  // title. The server does the heavy lifting (no CORS issues, no Vite proxy
  // needed) and returns Anisaw-shaped Anime objects that the frontend can
  // commit via the existing /api/data POST.
  // ==========================================================================

  // --- MegaPlay URL builder (no network call, just returns the embed URL) ---
  // GET /api/megaplay/url?malId=20&ep=1&lang=sub
  // v27.1 SECURITY FIX: admin-gated (scraper/relay endpoints must not be
  // callable anonymously — the comment above says "any admin client").
  if (req.url?.startsWith("/api/megaplay/url") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const anilistId = u.searchParams.get("anilistId");
      const ep = u.searchParams.get("ep") || "1";
      const lang = u.searchParams.get("lang") || "sub";
      let url;
      if (malId) url = buildMegaPlayUrl(malId, ep, lang);
      else if (anilistId) url = buildMegaPlayUrlAniList(anilistId, ep, lang);
      else throw new Error("malId or anilistId is required.");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, url }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay URL build failed." }));
    }
    return;
  }

  // --- MegaPlay episode probe (single episode) ---
  // GET /api/megaplay/probe?malId=20&ep=1&lang=sub
  // v27.1 SECURITY FIX: admin-gated (see /api/megaplay/url).
  if (req.url?.startsWith("/api/megaplay/probe") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const ep = Number(u.searchParams.get("ep") || "1");
      const lang = u.searchParams.get("lang") || "sub";
      if (!malId) throw new Error("malId is required.");
      const exists = await probeMegaPlayEpisode(malId, ep, lang);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, exists }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay probe failed." }));
    }
    return;
  }

  // --- MegaPlay episode count probe (binary search) ---
  // GET /api/megaplay/count?malId=20&lang=sub
  // v27.1 SECURITY FIX: admin-gated (see /api/megaplay/url).
  if (req.url?.startsWith("/api/megaplay/count") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const u = new URL(req.url, "http://localhost");
      const malId = u.searchParams.get("malId");
      const lang = u.searchParams.get("lang") || "sub";
      if (!malId) throw new Error("malId is required.");
      const count = await probeMegaPlayEpisodeCount(malId, lang);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, count }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "MegaPlay count probe failed." }));
    }
    return;
  }

  // --- Anikoto catalog proxy (paginated recent anime list) ---
  // GET /api/anikoto/recent?page=1&perPage=50
  if (req.url?.startsWith("/api/anikoto/recent") && req.method === "GET") {
    try {
      const u = new URL(req.url, "http://localhost");
      const page = Number(u.searchParams.get("page") || "1");
      const perPage = Number(u.searchParams.get("perPage") || "50");
      const result = await fetchRecentAnime(page, perPage);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (error) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Anikoto fetch failed." }));
    }
    return;
  }

  // --- Anikoto search by MAL ID ---
  // GET /api/anikoto/by-mal/:malId
  if (req.url?.startsWith("/api/anikoto/by-mal/") && req.method === "GET") {
    try {
      const malId = Number(req.url.split("/api/anikoto/by-mal/")[1]?.split("?")[0]);
      if (!malId) throw new Error("malId is required.");
      const anime = await findAnikotoByMalId(malId, 60);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, anime }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Anikoto lookup failed." }));
    }
    return;
  }

  // --- Combined search (Jikan first, AniList fallback) — ADMIN relay ---
  // GET /api/scraper/search?q=naruto  (admin-only; the PUBLIC smart search
  // lives at /api/search below)
  // =========================================================================
  //  v27.2 — SMART SEARCH (public)
  //  GET /api/search?q=jjk
  //
  //  Local library + AniList metadata in one ranked response:
  //    • canonical / English / Romaji title matches (exact > abbreviation
  //      initials > prefix > substring)
  //    • CHARACTER + STAFF name associations — "Gojo", "Yuji", "Satoru"
  //      all find Jujutsu Kaisen through the characters stored on the row
  //    • genre / studio / year text matches
  //    • external AniList hits ranked BELOW every local match
  //
  //  Contract (important): external hits are DISPLAY-ONLY. Nothing is
  //  written to the database from a search — importing uses the existing
  //  admin import action. The endpoint is rate-limited per IP (the external
  //  leg relays upstream requests).
  // =========================================================================
  if (req.url?.startsWith("/api/search") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const u = new URL(req.url, "http://localhost");
      const q = (u.searchParams.get("q") || "").slice(0, 120);
      if (!q.trim()) {
        sendJson(req, res, 400, { ok: false, error: "q (query) is required.", requestId: rid });
        return;
      }
      if (searchRateLimited(clientIp(req))) {
        sendJson(req, res, 429, { ok: false, error: "Too many searches — please slow down.", requestId: rid });
        return;
      }
      const results = await smartSearch(getDbClient(), q);
      sendJson(req, res, 200, { ok: true, ...results });
    } catch (err) {
      // A failed search is a search error — NEVER an empty-library signal.
      sendJson(req, res, 503, { ok: false, error: "Search is temporarily unavailable.", code: dbError(err, "search").class, requestId: rid });
    }
    return;
  }

  if (req.url?.startsWith("/api/scraper/search") && req.method === "GET") {
    // v27.2 SECURITY FIX: the raw scraper relay is an importer/admin surface —
    // the PUBLIC smart search now lives at /api/search (bounded, ranked,
    // rate-limited). Anonymous callers can no longer relay arbitrary upstream
    // scraper queries through this endpoint.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const u = new URL(req.url, "http://localhost");
      const q = u.searchParams.get("q") || "";
      if (!q) throw new Error("q (query) is required.");
      const results = await searchAnimeCombined(q);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, results }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Search failed.", requestId: rid }));
    }
    return;
  }

  // --- Add anime by title (with sequel seasons) ---
  // POST /api/scraper/add  { title, includeSeasons: true }
  //
  // Returns one or more Anisaw-shaped Anime objects ready to be UPSERTed
  // into the `animes` table. The frontend commits them via /api/data.
  if (req.url === "/api/scraper/add" && req.method === "POST") {
    // v27.2 SECURITY FIX: scraper operations are heavy upstream relays + the
    // returned objects are committed straight into the library — admin only.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const title = parseCommand(body.title || "");
      const includeSeasons = body.includeSeasons !== false; // default true
      if (!title) throw new Error("title is required.");

      // Server-Sent Events stream for live progress (optional — the body
      // can also include `stream: true` to get SSE instead of a single
      // JSON response). When stream is false (default), we collect all
      // progress messages into the response so the caller can show them
      // after the fact.
      const messages = [];
      const onProgress = (msg) => messages.push({ ts: Date.now(), msg });

      const result = includeSeasons
        ? await addAnimeWithSeasons(title, { onProgress })
        : await addAnimeByTitle(title, { onProgress });

      res.writeHead(result.ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Add failed.", requestId: rid }));
    }
    return;
  }

  // --- Update one anime by title or id ---
  // POST /api/scraper/update  { title?, animeId?, anime? }
  //
  // If `anime` (the full Anisaw Anime object) is provided, we use it
  // directly. Otherwise we look it up by title or animeId in the DB.
  if (req.url === "/api/scraper/update" && req.method === "POST") {
    // v27.2 SECURITY FIX: admin-gated like /api/scraper/add.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const messages = [];
      const onProgress = (msg) => messages.push({ ts: Date.now(), msg });

      // Resolve the existing anime
      let existingAnime = body.anime;
      if (!existingAnime) {
        const client = getDbClient();
        let row = null;
        if (body.animeId) {
          const r = await client.execute({
            sql: "SELECT * FROM animes WHERE id = ?",
            args: [String(body.animeId)],
          });
          row = r.rows[0];
        } else if (body.title) {
          const r = await client.execute({
            sql: "SELECT * FROM animes WHERE LOWER(title) = LOWER(?) ORDER BY updated_at DESC LIMIT 1",
            args: [String(body.title)],
          });
          row = r.rows[0];
        }
        if (!row) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Anime not found in the database." }));
          return;
        }
        existingAnime = parseAnimeRow(row);
      }

      const result = await updateAnime(existingAnime, { onProgress });
      res.writeHead(result.ok ? 200 : 400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Update failed.", requestId: rid }));
    }
    return;
  }

  // --- Update ALL anime (batch) ---
  // POST /api/scraper/update-all  { animes: Anime[] }
  //
  // The frontend sends the current anime list. The server re-probes each
  // one and returns a list of updated Anime objects (in the same order)
  // plus a list of failures. The frontend commits the updated list via
  // /api/data.
  if (req.url === "/api/scraper/update-all" && req.method === "POST") {
    // v27.2 SECURITY FIX: admin-gated like /api/scraper/add.
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const animes = Array.isArray(body.animes) ? body.animes : [];
      if (animes.length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, updated: [], newEpisodesTotal: 0, failed: [], messages: [{ msg: "No anime to update." }] }));
        return;
      }

      const messages = [];
      const onProgress = (done, total, msg) => {
        // keep the message log bounded — push at most every 5% of progress
        if (done % Math.max(1, Math.ceil(total / 100)) === 0 || done === total) {
          messages.push({ ts: Date.now(), msg: `[${done}/${total}] ${msg}` });
        }
      };

      const result = await updateAllAnime(animes, { onProgress });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...result, messages }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Update-all failed." }));
    }
    return;
  }

  // =========================================================================
  //  AUTO ADD ANIME  —  /api/auto-add/*
  //  -------------------------------------------------------------------------
  //  All endpoints for the new "Auto Add Anime" admin page.  The actual
  //  importing logic lives in server/lib/auto-add.js (ported from the
  //  standalone "anime-site" tool).  These routes are thin HTTP wrappers
  //  around that module's exports.
  // =========================================================================

  // POST /api/auto-add/start  — kick off the background importer (no body needed)
  // DATA-INTEGRITY RELEASE:
  //   • admin session required (or bootstrap mode)
  //   • startAutoAdd() flips its state latch SYNCHRONOUSLY (phase="starting",
  //     running=true) before its first await, so the response — and any
  //     immediate /status poll — shows the real backend state instantly.
  //     This is the root fix for "Auto Add shows OFF after clicking Start".
  //   • duplicate starts (double-clicks, concurrent admins) hit the latch and
  //     are rejected instead of launching two import engines.
  if (req.url === "/api/auto-add/start" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      // If toggle is OFF, refuse to start (matches the user requirement:
      // "When OFF, no background importing should run").
      const enabled = await isAutoAddEnabled();
      if (!enabled) {
        sendJson(req, res, 200, { ok: false, error: "Toggle is OFF. Turn ON the Auto Add Anime toggle first." });
        return;
      }
      // Fire-and-forget — startAutoAdd runs as a long async task. Its state
      // latch is already set synchronously, so no "already running" race.
      void startAutoAdd().catch((e) => console.warn("[auto-add] start failed:", e?.message || e));
      sendJson(req, res, 200, { ok: true, state: getAutoAddState() });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Failed to start Auto Add.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/stop  — request a stop.
  // No body (or { force: false }) → GRACEFUL stop: the current franchise(s)
  // finish importing completely, then the run halts.
  // { force: true } → FORCE stop: aborts mid-franchise immediately.
  // The UI maps this to the user's 2-click requirement: 1st Stop click =
  // graceful, 2nd Stop click = force.
  if (req.url === "/api/auto-add/stop" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      let body = {};
      try { body = (await readJson(req)) || {}; } catch { body = {}; }
      const force = body?.force === true;
      // v28 (ported in v27.1): stopAutoAdd returns whether this request was
      // NEW or a repeat (repeated force-stop clicks never re-log/re-process).
      const stopped = stopAutoAdd(force) || {};
      sendJson(req, res, 200, { ok: true, force, alreadyRequested: stopped.alreadyRequested === true, state: getAutoAddState() });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Failed to stop Auto Add.", requestId: rid });
    }
    return;
  }

  // GET /api/auto-add/genres  — genre filter options + current selection
  if (req.url === "/api/auto-add/genres" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const selected = await getAutoAddGenres();
      sendJson(req, res, 200, { ok: true, options: AUTO_ADD_GENRE_OPTIONS, selected });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Genre fetch failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/genres  { genres: ["Action", ...] }  — persist the
  // genre filter. Empty array = no filter (import every franchise).
  if (req.url === "/api/auto-add/genres" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const selected = await setAutoAddGenres(Array.isArray(body?.genres) ? body.genres : []);
      sendJson(req, res, 200, { ok: true, selected });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Genre update failed.", requestId: rid });
    }
    return;
  }

  // GET /api/auto-add/status  — current state (running flag, phase, counters,
  // queue, etc.). OPEN to all sessions: the frontend's global poll uses it to
  // decide when a refresh is worthwhile — it must stay cheap and public.
  // DATA-INTEGRITY RELEASE: a failed library count is reported as null
  // ("unknown") instead of a fake 0, and the error class is surfaced.
  if (req.url === "/api/auto-add/status" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const state = getAutoAddState();
      const enabled = await isAutoAddEnabled();
      const resumable = await hasResumePoint();
      let libraryCount = null;
      let libraryCountError = null;
      let dataVersion = null;
      try {
        const client = getDbClient();
        const r = await client.execute("SELECT COUNT(*) as c FROM animes");
        libraryCount = Number(r.rows[0]?.c || 0);
      } catch (e) {
        libraryCount = null; // unknown — NEVER a fake 0
        libraryCountError = dbError(e, "status library count").class;
      }
      // v27.2 COUNT-CONSISTENCY: report the server's data VERSION next to the
      // library count so the frontend's global poll can detect ANY database
      // change (other tabs/devices, deletions, edits) — not just library
      // growth — and keep every screen on the same authoritative state.
      try {
        dataVersion = await computeDataVersion(getDbClient());
      } catch { dataVersion = null; }
      sendJson(req, res, 200, { ok: true, state, enabled, resumable, libraryCount, libraryCountError, version: dataVersion });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Status fetch failed.", requestId: rid });
    }
    return;
  }

  // GET /api/auto-add/toggle  — read the persisted ON/OFF state
  if (req.url === "/api/auto-add/toggle" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const enabled = await isAutoAddEnabled();
      sendJson(req, res, 200, { ok: true, enabled });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Toggle fetch failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/toggle  { enabled: true|false }  — set the toggle (persisted)
  if (req.url === "/api/auto-add/toggle" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const enabled = !!body.enabled;
      await setAutoAddEnabled(enabled);
      // If switching OFF, also request a stop on any in-flight run.
      if (!enabled) {
        stopAutoAdd();
      }
      // Refresh the in-memory state so the next /status reflects the change.
      await refreshAutoAddStateFromDb();
      sendJson(req, res, 200, { ok: true, enabled });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Toggle update failed.", requestId: rid });
    }
    return;
  }

  // GET /api/auto-add/logs  — return the current in-memory log buffer (newest last)
  // v24: ?source=autoadd|aniai filters by log source (the Ani Ai panel only
  // asks for its own logs; the Auto Add page only asks for the importer's).
  // DATA-INTEGRITY RELEASE: admin-only (importer logs can contain provider
  // URLs and internal detail).
  if (req.url?.startsWith("/api/auto-add/logs") && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      let source = null;
      try {
        const u = new URL(req.url, "http://localhost");
        const s = u.searchParams.get("source");
        if (s === "autoadd" || s === "aniai") source = s;
      } catch { /* no/bad query */ }
      sendJson(req, res, 200, { ok: true, logs: getLogs(source) });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Logs fetch failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/logs/clear  — wipe the in-memory log buffer
  // v24: body { source: "autoadd" | "aniai" } clears ONLY that stream;
  // no body clears everything (legacy behaviour).
  if (req.url === "/api/auto-add/logs/clear" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      let source = null;
      try {
        const body = await readJson(req);
        if (body?.source === "autoadd" || body?.source === "aniai") source = body.source;
      } catch { /* empty body — clear all */ }
      clearLogs(source);
      sendJson(req, res, 200, { ok: true });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Logs clear failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/clear-resume  — forget the resume point (forces fresh start next time)
  if (req.url === "/api/auto-add/clear-resume" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      await clearResume();
      sendJson(req, res, 200, { ok: true });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Resume clear failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/clear-library  — DANGER: deletes ALL anime from the library
  if (req.url === "/api/auto-add/clear-library" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      await clearLibrary();
      // Rows were deleted outside writeToTables — invalidate the skip-sigs
      // so the next save can't think those anime are "already written".
      invalidateWriteSigs("animes");
      sendJson(req, res, 200, { ok: true });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Library clear failed.", requestId: rid });
    }
    return;
  }

  // POST /api/auto-add/manual  { title: "...", background?: true }
  // ------------------------------------------------------------------
  // v24: the Ani Ai chat uses addAnimeBackground() — the dedicated Ani Ai
  // engine with its own queue, its own Stop/Force Stop switch, "aniai"-tagged
  // logs and INLINE characters+staff enrichment (a title only completes when
  // its credits are synced). Pass { background: false } to await the legacy
  // synchronous addAnime() result.
  // ------------------------------------------------------------------
  if (req.url === "/api/auto-add/manual" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const title = String(body.title || "").trim();
      if (!title) {
        sendJson(req, res, 400, { ok: false, error: "Title is required.", requestId: rid });
        return;
      }
      const background = body?.background !== false;
      if (background) {
        // v24: route through the Ani Ai engine (queue + stop switch +
        // ani-ai-tagged logs + inline enrichment).
        const queued = addAnimeBackground(title);
        if (!queued?.ok) {
          sendJson(req, res, 400, { ok: false, error: queued?.error || "Could not queue the import.", requestId: rid });
          return;
        }
        sendJson(req, res, 200, { ok: true, background: true, message: `Importing "${title}" in the background.`, queued: queued.queued });
        return;
      }
      const result = await addAnime(title, { enqueueEnrichment });
      sendJson(req, res, 200, { ok: true, result });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Manual add failed.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  v24: ANI AI ENDPOINTS — chat history, engine status, stop switches.
  //  (DATA-INTEGRITY RELEASE: admin-guarded — the chat engine can import
  //  and delete anime.)
  // =========================================================================

  // GET /api/ani-ai/chat  — the persisted chat history (survives refresh)
  if (req.url === "/api/ani-ai/chat" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const messages = await readAniAiChat();
      sendJson(req, res, 200, { ok: true, messages });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Chat fetch failed.", requestId: rid });
    }
    return;
  }

  // POST /api/ani-ai/chat  { role: "user"|"assistant", content: "..." }
  //   — append one message to the persisted chat history.
  if (req.url === "/api/ani-ai/chat" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      if (!body?.content || !String(body.content).trim()) {
        sendJson(req, res, 400, { ok: false, error: "content is required.", requestId: rid });
        return;
      }
      const history = await appendAniAiChat({ role: body.role, content: body.content });
      sendJson(req, res, 200, { ok: true, messages: history ?? [] });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Chat append failed.", requestId: rid });
    }
    return;
  }

  // POST /api/ani-ai/chat/clear  — wipe the persisted chat history
  if (req.url === "/api/ani-ai/chat/clear" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      await clearAniAiChat();
      sendJson(req, res, 200, { ok: true });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Chat clear failed.", requestId: rid });
    }
    return;
  }

  // GET /api/ani-ai/status  — live Ani Ai engine state (for the Stop buttons)
  if (req.url === "/api/ani-ai/status" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      sendJson(req, res, 200, { ok: true, state: getAniAiState() });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Status fetch failed.", requestId: rid });
    }
    return;
  }

  // POST /api/ani-ai/add-batch  { count: number, genres?: string[] }
  // ------------------------------------------------------------------
  // v26: "add 10 anime" / "add 10 hentai anime" from the Ani Ai chat now
  // run SERVER-SIDE through the Ani Ai engine (same queue, same Stop
  // switch, ani-ai-tagged logs). The response returns INSTANTLY with the
  // queue position; progress streams via the SSE log panel.
  if (req.url === "/api/ani-ai/add-batch" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      // v26 FIX: reject a missing/invalid count UP FRONT — the old
      // Math.max(1, ...) clamping silently turned a missing count into 1,
      // so the "count is required" guard was unreachable.
      const rawCount = Number(body?.count);
      if (!Number.isFinite(rawCount) || rawCount < 1) {
        sendJson(req, res, 400, { ok: false, error: "count is required (a number of at least 1).", requestId: rid });
        return;
      }
      const count = Math.max(1, Math.min(10000, Math.round(rawCount)));
      // v27.1: both batch endpoints (this one and /api/ani-ai/command) run
      // through the SAME resolver engine — discovery on AniList behind the
      // Stop button, cross-chunk dedup, already-imported titles skipped.
      // Genre names are validated against the canonical list inside the
      // engine (addAnimeBackgroundBatch) — the response echoes the VALIDATED
      // genres, never the raw client strings.
      const result = addAnimeBatchBackground({ count, genres: Array.isArray(body?.genres) ? body.genres : [] });
      if (!result?.ok) {
        sendJson(req, res, 400, { ok: false, error: result?.error || "Could not queue the batch.", requestId: rid });
        return;
      }
      sendJson(req, res, 200, { ok: true, ...result, message: `Importing ${result.count} anime${result.genres.length ? ` (${result.genres.join(", ")})` : ""} in the background.` });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Batch add failed.", requestId: rid });
    }
    return;
  }

  // POST /api/ani-ai/command  { text: "add 10 hentai anime" }  — v28 (ported).
  // ------------------------------------------------------------------
  // The backend command parser (parseAniAiCommand) is the single source of
  // truth for what a chat message means. It resolves the intent WITHOUT
  // relying on exact wording, then dispatches to the Ani Ai engine:
  //   • "Jujutsu Kaisen" / "add Jujutsu Kaisen"  → single franchise import
  //   • "add 10 anime"                            → batch of 10 (popular)
  //   • "add 10 hentai anime"                     → batch of 10 Hentai
  // The response is INSTANT (the engine queues + resolves in the background
  // with full stop support) — the first useful reply no longer waits for any
  // network request.
  if (req.url === "/api/ani-ai/command" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const text = String(body?.text || "").trim();
      if (!text) {
        sendJson(req, res, 400, { ok: false, error: "text is required.", requestId: rid });
        return;
      }
      const intent = parseAniAiCommand(text);
      if (intent.kind === "empty") {
        sendJson(req, res, 400, { ok: false, error: "Enter an anime title or a command like \"add 10 anime\".", requestId: rid });
        return;
      }
      if (intent.kind === "batch") {
        const queued = addAnimeBackgroundBatch(intent.count, intent.genres);
        if (!queued?.ok) {
          sendJson(req, res, 400, { ok: false, error: queued?.error || "Could not queue the batch.", requestId: rid });
          return;
        }
        sendJson(req, res, 200, {
          ok: true,
          kind: "batch",
          count: intent.count,
          genres: intent.genres,
          reply: intent.all
            ? `Started — importing everything AniList has (up to ${intent.count}${intent.genres.length ? ` ${intent.genres.join(" + ")}` : ""} NEW anime; already-imported titles are skipped, and I'll report exactly how many were actually found). Each title imports with full seasons, characters & staff. Progress streams in the logs panel below — the Stop button works at any time.`
            : `Started — importing ${intent.count}${intent.genres.length ? ` ${intent.genres.join(" + ")}` : ""} anime with full seasons, characters & staff. Each title is resolved on AniList (already-imported ones are skipped so you get ${intent.count} NEW anime) and queued behind the Stop button. Progress streams in the logs panel below.`,
        });
        return;
      }
      // Single title import (bare title or "add <title>")
      const queued = addAnimeBackground(intent.title);
      if (!queued?.ok) {
        sendJson(req, res, 400, { ok: false, error: queued?.error || "Could not queue the import.", requestId: rid });
        return;
      }
      sendJson(req, res, 200, {
        ok: true,
        kind: "title",
        title: intent.title,
        reply: `Started — importing the entire "${intent.title}" franchise in the background (every season, sequel, prequel, movie, OVA and special, with English / Japanese / Hindi sources plus characters & staff). Progress streams in the logs panel below.`,
      });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Command failed.", requestId: rid });
    }
    return;
  }

  // POST /api/ani-ai/stop  — no body (or { force: false }) = graceful stop
  // (finish the current title, cancel the rest of the queue);
  // { force: true } = abort the current import within ~100ms.
  if (req.url === "/api/ani-ai/stop" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      let body = {};
      try { body = (await readJson(req)) || {}; } catch { body = {}; }
      const force = body?.force === true;
      stopAniAi(force);
      sendJson(req, res, 200, { ok: true, force });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Stop failed.", requestId: rid });
    }
    return;
  }

  // GET /api/auto-add/events  — Server-Sent Events stream for live logs + state
  // Each line is `data: {json}\n\n`.  The connection stays open until the
  // client disconnects.  This is how the admin UI gets the "scrolling live
  // log panel" + real-time progress card updates.
  // DATA-INTEGRITY RELEASE: admin-only (streams importer logs + state).
  if (req.url === "/api/auto-add/events" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Send an initial hello + current state + buffered logs so the panel
    // has something to show immediately.
    const sendState = () => {
      try {
        res.write(`data: ${JSON.stringify({ type: "state", state: getAutoAddState() })}\n\n`);
      } catch {}
    };
    // v24: Ani Ai engine state rides the SAME stream as its own frame type —
    // the Ani Ai panel updates its Stop buttons in real time.
    const sendAniAiState = () => {
      try {
        res.write(`data: ${JSON.stringify({ type: "aniAiState", state: getAniAiState() })}\n\n`);
      } catch {}
    };
    const sendLogs = () => {
      try {
        for (const entry of getLogs()) {
          res.write(`data: ${JSON.stringify({ type: "log", entry })}\n\n`);
        }
      } catch {}
    };
    sendState();
    sendAniAiState();
    sendLogs();

    const unsubProgress = onAutoAddProgress(() => sendState());
    const unsubAniAiProgress = onAniAiProgress(() => sendAniAiState());
    const unsubLog = onLog((entry) => {
      try {
        res.write(`data: ${JSON.stringify({ type: "log", entry })}\n\n`);
      } catch {}
    });
    // v28 (ported in v27.1): per-worker log frames — the admin page keeps SIX
    // separate log panels (one per worker), each fed by its own frame stream.
    const unsubWorkerLog = onWorkerLog((workerId, entry) => {
      try {
        res.write(`data: ${JSON.stringify({ type: "workerLog", worker: workerId, entry })}\n\n`);
      } catch {}
    });
    // Send the current per-worker log buffers once on connect so a page
    // refresh immediately repopulates all six panels.
    try {
      for (const [workerId, entries] of Object.entries(getWorkerLogs())) {
        for (const entry of entries) {
          res.write(`data: ${JSON.stringify({ type: "workerLog", worker: Number(workerId), entry })}\n\n`);
        }
      }
    } catch {}

    // Heartbeat every 25s to keep proxies from closing the idle connection.
    const heartbeat = setInterval(() => {
      try { res.write(`: heartbeat\n\n`); } catch {}
    }, 25000);

    // Clean up on disconnect.
    const cleanup = () => {
      clearInterval(heartbeat);
      try { unsubProgress(); } catch {}
      try { unsubAniAiProgress(); } catch {}
      try { unsubLog(); } catch {}
      try { unsubWorkerLog(); } catch {}
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    return;
  }

  // GET /api/auto-add/worker-logs  — v28 (ported in v27.1): the SIX separate
  // per-worker logs (each worker's own ring buffer + its stats block:
  // completed / failed / retries / items / accumulated time / last error).
  // Used by the admin Auto Add page to render one dedicated log panel per
  // worker. DATA-INTEGRITY: admin-only (same guard as the SSE stream).
  if (req.url === "/api/auto-add/worker-logs" && req.method === "GET") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const logs = getWorkerLogs();
      const state = getAutoAddState();
      const workers = {};
      for (const w of state.workers || []) {
        workers[w.id] = { label: w.label, stats: w.stats ?? null, status: w.status, current: w.current };
      }
      sendJson(req, res, 200, { ok: true, logs, workers });
    } catch (error) {
      sendJson(req, res, 500, { ok: false, error: error?.message || "Worker logs fetch failed.", requestId: rid });
    }
    return;
  }

  // =========================================================================
  //  v17: ANIME VALIDATION ENDPOINT
  //  POST /api/anime/validate  { anilistId?, malId?, animeId? }
  //
  //  Compares the database's stored character/staff counts for one anime
  //  against AniList's authoritative counts (pageInfo.total). Returns:
  //    {
  //      ok: true,
  //      anilistCharTotal: 36,       // AniList's reported total
  //      anilistStaffTotal: 80,      // AniList's reported total
  //      dbCharCount: 25,            // what's in the DB
  //      dbStaffCount: 75,           // what's in the DB
  //      mismatch: true,             // true if DB < AniList (partial data)
  //      message: "DB has 25 characters, AniList has 36 — partial fetch."
  //    }
  //
  //  The frontend can call this after a sync to verify the import matched
  //  AniList, and re-trigger sync if mismatched.
  //  v27.1 SECURITY FIX: admin-gated — it fires upstream AniList requests
  //  from the server and is only used by the admin panel.
  // =========================================================================
  if (req.url === "/api/anime/validate" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    const admin = await requireAdmin(req, res, rid);
    if (!admin) return;
    try {
      const body = await readJson(req);
      const client = getDbClient();

      // Resolve the anime from the DB.
      let row = null;
      if (body.animeId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE id = ?", args: [String(body.animeId)] });
        row = r.rows[0];
      } else if (body.malId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE mal_id = ? LIMIT 1", args: [String(body.malId)] });
        row = r.rows[0];
      } else if (body.anilistId) {
        const r = await client.execute({ sql: "SELECT * FROM animes WHERE anilist_id = ? LIMIT 1", args: [String(body.anilistId)] });
        row = r.rows[0];
      }
      if (!row) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Anime not found in the database." }));
        return;
      }

      const dbStaff = safeJson(row.staff, []);
      const dbChars = safeJson(row.characters, []);
      const anilistId = row.anilist_id ? Number(row.anilist_id) : null;
      const malId = row.mal_id ? Number(row.mal_id) : null;

      if (!anilistId && !malId) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, mismatch: false, message: "Anime has no AniList ID — cannot validate.", dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }

      // Use the scraper's getAniListByMalId/getAniListById to get the
      // authoritative counts. These functions paginate and return the
      // FULL list, so we can compare lengths directly.
      const { getAniListByMalId, getAniListById } = await import("./lib/scraper.js");
      let fullMeta = null;
      try {
        fullMeta = malId ? await getAniListByMalId(malId) : await getAniListById(anilistId);
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: `AniList fetch failed: ${err?.message || err}`, dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }
      if (!fullMeta) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "AniList returned null.", dbCharCount: dbChars.length, dbStaffCount: dbStaff.length }));
        return;
      }

      const anilistCharTotal = typeof fullMeta.anilist_char_fetched === "number"
        ? fullMeta.anilist_char_fetched
        : (fullMeta.characters?.length ?? 0);
      const anilistStaffTotal = typeof fullMeta.anilist_staff_fetched === "number"
        ? fullMeta.anilist_staff_fetched
        : (fullMeta.staff?.length ?? 0);
      const charMismatch = dbChars.length < anilistCharTotal;
      const staffMismatch = dbStaff.length < anilistStaffTotal;
      const mismatch = charMismatch || staffMismatch;

      // If mismatched AND the fresh fetch is more complete, auto-update
      // the DB with the fresh complete data. This is the "retry" the user
      // asked for: "If AniList has 36 characters, Database has 35, Import
      // failed. Retry."
      let autoUpdated = false;
      if (mismatch && fullMeta.characters?.length > dbChars.length) {
        // Write the fresh complete data. The auto-add-db.js update()
        // function's no-downgrade rule ensures we only write if the new
        // data is equally or more complete.
        try {
          const { setDbClient } = await import("./lib/auto-add-db.js");
          // The DB client is already set globally; we just need to call
          // the update. We use a direct SQL UPDATE here for simplicity.
          const charactersJson = JSON.stringify(fullMeta.characters);
          const staffJson = JSON.stringify(fullMeta.staff);
          await client.execute({
            sql: `UPDATE animes SET characters = ?, staff = ?, updated_at = ? WHERE id = ?`,
            args: [charactersJson, staffJson, new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z"), row.id],
          });
          autoUpdated = true;
        } catch (updateErr) {
          console.warn("[validate] auto-update failed:", updateErr?.message);
        }
      }

      const message = mismatch
        ? (autoUpdated
            ? `DB had ${dbChars.length} characters + ${dbStaff.length} staff; AniList has ${anilistCharTotal} + ${anilistStaffTotal}. Auto-updated DB with fresh complete data.`
            : `DB has ${dbChars.length} characters + ${dbStaff.length} staff; AniList has ${anilistCharTotal} + ${anilistStaffTotal}. Mismatch detected.`)
        : `DB matches AniList: ${dbChars.length} characters + ${dbStaff.length} staff.`;

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        anilistCharTotal,
        anilistStaffTotal,
        dbCharCount: dbChars.length,
        dbStaffCount: dbStaff.length,
        mismatch,
        autoUpdated,
        message,
      }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Validation failed." }));
    }
    return;
  }

  if (req.url === "/api/email/send-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      if (!body.email) throw new Error("Email is required.");
      // Gather context for the email body: where (IP + geo) and what device
      // the request came from. The IP comes from req (server-side, more
      // trustworthy than what the client sends); userAgent prefers the
      // client-provided value (matches what register/login records) and
      // falls back to the raw HTTP header.
      const ip = clientIp(req);
      const rawUa = String(body.userAgent || req.headers["user-agent"] || "");
      const device = parseDeviceName(rawUa);
      const location = await lookupIpLocation(ip);
      await sendOtpEmail(body.config, body.email, body.purpose || "verification", {
        ip,
        location: location || "Unknown",
        device,
        userAgent: rawUa
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP send failed" }));
    }
    return;
  }

  if (req.url === "/api/email/verify-otp" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const record = otpStore.get(String(body.email || "").toLowerCase());
      if (!record || record.expiresAt < Date.now()) throw new Error("OTP expired. Send a new code.");
      if (String(body.code || "") !== record.code) throw new Error("Wrong OTP.");
      otpStore.delete(String(body.email || "").toLowerCase());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "OTP verify failed" }));
    }
    return;
  }

  // 2FA TOTP code verification
  // v27.2 SECURITY FIX: the endpoint previously verified a CLIENT-SUPPLIED
  // secret — which (a) only worked while /api/data leaked twoFactorSecret to
  // browsers (fixed) and (b) verified nothing about the account. The secret
  // now comes from the SERVER'S database, resolved through the caller's own
  // authenticated session (or — kept for the login step — by the login email
  // WITHOUT ever returning the secret).
  if (req.url === "/api/2fa/verify" && req.method === "POST") {
    const rid = requestId();
    res.setHeader("X-Request-Id", rid);
    try {
      const body = await readJson(req);
      const token = String(body.token || "").replace(/\D/g, "");
      if (!/^\d{6}$/.test(token)) throw new Error("Enter a valid 6 digit code.");
      let secret = "";
      const session = await getSessionUser(req).catch(() => ({ user: null }));
      if (session.user) {
        // Logged-in flow (Settings → enabling/disabling 2FA): verify against
        // the SESSION user's stored secret. The body may never supply one.
        const r = await clientExecuteFor2fa(session.user.id);
        secret = r;
      } else if (body.email) {
        // Login step: resolve by email/username WITHOUT returning anything
        // but the verification outcome. Never trust a body-supplied secret.
        const client = getDbClient();
        const found = await client.execute({
          sql: "SELECT two_factor_secret FROM users WHERE LOWER(email) = ? OR LOWER(username) = ? LIMIT 1",
          args: [String(body.email).toLowerCase(), String(body.email).toLowerCase()],
        });
        secret = found.rows[0]?.two_factor_secret ? String(found.rows[0].two_factor_secret) : "";
      }
      if (!secret) throw new Error("2FA is not set up for this account.");
      const result = await otpVerify({ secret, token, epochTolerance: 30 });
      if (!result || !result.valid) throw new Error("Wrong authenticator code.");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "2FA verify failed", requestId: rid }));
    }
    return;
  }

  // Helper used by /api/2fa/verify to read the session user's own secret.
  async function clientExecuteFor2fa(userId) {
    const client = getDbClient();
    const r = await client.execute({
      sql: "SELECT two_factor_secret FROM users WHERE id = ? LIMIT 1",
      args: [String(userId)],
    });
    return r.rows[0]?.two_factor_secret ? String(r.rows[0].two_factor_secret) : "";
  }

  // ---------- Discord bot control (rebuilt) ----------
  // Helper: remember where the site is hosted, so BACKGROUND announcements
  // (Auto Add Anime importer) can build absolute anime URLs without a
  // browser request. Captured from the Origin/Referer header whenever the
  // admin talks to the Discord endpoints.
  const captureSiteOrigin = (req) => {
    try {
      const raw = req.headers.origin || req.headers.referer;
      if (!raw) return "";
      return new URL(raw).origin;
    } catch { return ""; }
  };

  // POST /api/discord/enable  { full discord config from the admin panel }
  //   Validates token + channel, persists enabled=true in appmeta, and logs
  //   the bot in.  The bot stays online (and auto-starts on server reboot)
  //   until /api/discord/disable is called.
  if (req.url === "/api/discord/enable" && req.method === "POST") {
    try {
      const body = await readJson(req).catch(() => ({}));
      // The request body IS the draft config; fall back to the persisted
      // config when the body is empty (e.g. re-enable after a crash).
      const stored = (await readDiscordConfigFromDb()) || {};
      const config = { ...stored, ...(body && typeof body === "object" ? body : {}) };
      const siteOrigin = captureSiteOrigin(req);
      if (siteOrigin) config.siteOrigin = siteOrigin;
      config.enabled = true;
      // v23 WEBHOOK MODE: no bot client to log in — just persist the enabled
      // flag and the webhook URL. Announcements are plain HTTPS POSTs.
      if (config.mode === "webhook") {
        const url = String(config.webhookUrl || "").trim();
        if (!url) throw new Error("Webhook URL is required.");
        config.webhookUrl = url;
        discordStatus = "Webhook mode";
        const persisted = await persistDiscordConfig({ ...config, lastStatus: discordStatus });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, online: true, status: discordStatus, config: persisted ? { enabled: persisted.enabled } : undefined }));
        return;
      }
      const botToken = String(config.botToken || "").trim();
      const channelId = String(config.channelId || "").trim();
      if (!botToken) throw new Error("Bot token is required.");
      if (!channelId) throw new Error("Channel ID is required.");
      config.botToken = botToken;
      config.channelId = channelId;
      await startDiscordClient(config);
      // Persist enabled=true so the bot auto-starts on the next server boot.
      const persisted = await persistDiscordConfig({ ...config, lastStatus: discordStatus });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, online: true, status: discordStatus, config: persisted ? { enabled: persisted.enabled } : undefined }));
    } catch (error) {
      // NOTE: capture the reason BEFORE closeDiscordClient() — it resets
      // discordStatus to "Offline", which would otherwise mask the error.
      const reason = error?.message || "Discord enable failed";
      await closeDiscordClient().catch(() => {});
      discordStatus = reason;
      await persistDiscordConfig({ enabled: false, lastStatus: reason }).catch(() => {});
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, online: false, error: reason }));
    }
    return;
  }

  // POST /api/discord/disable  — log the bot out and persist enabled=false.
  if (req.url === "/api/discord/disable" && req.method === "POST") {
    try {
      await closeDiscordClient();
      await persistDiscordConfig({ enabled: false, lastStatus: "Offline" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, online: false, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Discord disable failed" }));
    }
    return;
  }

  // POST /api/discord/status  — live state for the Enable/Disable button.
  if (req.url === "/api/discord/status" && req.method === "POST") {
    const online = !!discordClient?.isReady();
    if (online) {
      discordStatus = `Online as ${discordClient.user?.tag || discordClient.user?.username || "Discord bot"}`;
    }
    const stored = await readDiscordConfigFromDb().catch(() => null);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      online,
      enabled: !!stored?.enabled,
      status: discordStatus,
      botTag: online ? (discordClient.user?.tag || null) : null,
    }));
    return;
  }

  // POST /api/discord/test  — send a sample "new anime" announcement so the
  // admin can verify token / channel / role mention / poster embed.
  if (req.url === "/api/discord/test" && req.method === "POST") {
    try {
      const body = await readJson(req).catch(() => ({}));
      const stored = (await readDiscordConfigFromDb()) || {};
      const config = { ...stored, ...(body && typeof body === "object" ? body : {}) };
      // v23: mode-aware validation — webhook mode needs only the webhook URL.
      if (config.mode === "webhook") {
        if (!String(config.webhookUrl || "").trim()) throw new Error("Webhook URL is required.");
      } else if (!config.botToken || !config.channelId) {
        throw new Error("Bot token and channel ID are required.");
      }
      // Sample "new anime" announcement (no poster/url — embed shows title only).
      await sendDiscordMessage(config, { type: "anime", animeName: "Test Anime" });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Discord test failed" }));
    }
    return;
  }

  // POST /api/discord/announce  { config, sample }  — fired by the frontend
  // when the admin saves a new anime / new season / new episode.  The
  // granular toggles (announceNewAnime / announceNewSeason /
  // announceNewEpisode) are evaluated by the caller; the server only checks
  // that the bot is enabled and configured.
  if (req.url === "/api/discord/announce" && req.method === "POST") {
    try {
      const body = await readJson(req);
      const config = body.config || {};
      const sample = body.sample || {};
      if (!config.enabled) throw new Error("Discord bot is disabled.");
      // v23: mode-aware validation — webhook mode needs only the webhook URL.
      if (config.mode === "webhook") {
        if (!String(config.webhookUrl || "").trim()) throw new Error("Webhook URL is required.");
      } else if (!config.botToken || !config.channelId) {
        throw new Error("Bot token and channel ID are required.");
      }
      // Keep the stored siteOrigin fresh (used by background announcements)
      // and available on the config used for this send.
      const siteOrigin = captureSiteOrigin(req);
      if (siteOrigin) {
        config.siteOrigin = siteOrigin;
        void persistDiscordConfig({ siteOrigin }).catch(() => {});
      }
      await sendDiscordMessage(config, sample);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: discordStatus }));
    } catch (error) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error?.message || "Discord announcement failed" }));
    }
    return;
  }

  // ---------- Sponsor image static files ----------
  // Serve /uploads/sponsors/<id>.<ext> from disk.  These are sponsor
  // posters uploaded by the admin and stored on the site itself (no
  // external CDN, no data URLs in the DB).  Long cache lifetime because
  // each file has a unique random id — if a sponsor is re-uploaded it
  // gets a new id and therefore a new URL.
  if (req.url && req.url.startsWith("/uploads/sponsors/")) {
    try {
      const rel = decodeURIComponent(req.url.split("?")[0].slice("/uploads/sponsors/".length));
      // Strict path sanitization — only allow a basename like <id>.<ext>.
      if (!/^[a-zA-Z0-9_-]+\.[a-z0-9]{2,4}$/.test(rel)) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const file = path.join(sponsorUploadsDir, rel);
      if (!file.startsWith(sponsorUploadsDir + path.sep) && file !== sponsorUploadsDir) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      if (!existsSync(file)) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const body = await readFile(file);
      res.writeHead(200, {
        "content-type": mime[path.extname(file)] || "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable"
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Server error");
    }
    return;
  }

  const requested = decodeURIComponent((req.url || "/").split("?")[0]);

  if (!existsSync(root)) {
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: frontend not built</h2>
      <p>The <code>dist/</code> folder is missing. Run <code>npm run build</code> first, then restart the server.</p>
    </body></html>`);
    return;
  }

  // v18.6: BRAND-ASSET CACHE CONTROL.
  //
  // The admin can upload a new favicon / site logo / PWA icon at any time,
  // which OVERWRITES the same canonical file (/favicon.ico, /sitelogo.png,
  // /pwa-icon.svg, /apple-touch-icon.png). The URL changes (?v=<upload-ts>)
  // when the admin uploads, but the FILENAME does not — so the browser must
  // ALWAYS revalidate, otherwise an old response cached under
  // "/favicon.ico?v=100" could outlive the upload of "/favicon.ico?v=200".
  //
  // We set:
  //   Cache-Control: no-cache, must-revalidate
  //
  // `no-cache` does NOT mean "don't cache at all" — it means "the browser
  // MUST revalidate with the server before using a cached response". Combined
  // with the upload-time ?v=<ts> query, this means:
  //   • Brand-asset URL changes → browser makes a fresh request → gets new
  //     content. No stale favicon possible.
  //   • Brand-asset URL is the same (rare, only between uploads) → browser
  //     revalidates via If-Modified-Since / If-None-Match → server returns
  //     304 if unchanged, or the new bytes if changed. Either way, no
  //     stale favicon possible.
  const BRAND_ASSET_FILES = new Set([
    "/favicon.ico",
    "/apple-touch-icon.png",
    "/pwa-icon.svg",
    "/sitelogo.png",
    "/manifest.webmanifest"
  ]);
  const isBrandAsset = BRAND_ASSET_FILES.has(requested);
  // Don't fall through to index.html for image / manifest / brand-asset
  // requests — if the file is missing, return a real 404 so the browser
  // knows the favicon is gone (instead of silently receiving HTML).
  const ext = path.extname(requested).toLowerCase();
  const isImageOrManifest =
    ext === ".ico" || ext === ".png" || ext === ".svg" || ext === ".jpg" ||
    ext === ".jpeg" || ext === ".gif" || ext === ".webp" ||
    ext === ".webmanifest" || ext === ".json";

  let file = path.join(root, requested === "/" ? "index.html" : requested);

  if (!existsSync(file)) {
    if (isImageOrManifest || isBrandAsset) {
      // Real 404 for missing image/manifest/brand-asset requests — never
      // silently return index.html, which would corrupt the browser's
      // favicon display.
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    // SPA fallback for HTML navigation routes.
    file = path.join(root, "index.html");
  }

  try {
    const body = await readFile(file);
    // v18.6: brand assets get no-cache + must-revalidate. Everything else
    // (JS/CSS/HTML/other static) keeps the original no-Cache-Control behavior
    // so the browser uses its heuristic (which is fine for hashed Vite assets
    // that change filenames on rebuild, and for index.html which the SW
    // already handles via network-first navigation).
    if (isBrandAsset) {
      res.writeHead(200, {
        "content-type": mime[path.extname(file)] || "application/octet-stream",
        "cache-control": "no-cache, must-revalidate"
      });
    } else {
      res.writeHead(200, {
        "content-type": mime[path.extname(file)] || "application/octet-stream"
      });
    }
    res.end(body);
  } catch {
    res.writeHead(503, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><body style="font:16px sans-serif;padding:40px;background:#0a0a0a;color:#f0f0f0">
      <h2 style="color:#e65b50">AniSaw: build output missing</h2>
      <p>Run <code>npm run build</code> then restart the server.</p>
    </body></html>`);
  }
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") {
    console.log(`Port ${port} is already in use. Another AniSaw server is already running, so this start command is stopping safely.`);
    process.exit(0);
  }
  throw error;
});

// ---------------------------------------------------------------------------
//  Auto-seed default settings on first run
// ---------------------------------------------------------------------------
//  v15 SECURITY REWRITE:
//    • NO hardcoded founder accounts are seeded anymore.
//    • The first TWO users to register through /signup are auto-promoted
//      to role='founder' (see signup() in src/App.tsx + the server-side
//      /api/auth/promote-founders hook called from /api/data POST).
//    • On a fresh DB we ONLY seed the default app settings (settings, ai,
//      ads, database, discord, email, adAnalytics) — no users at all.
//    • /api/auth/login now returns a clear "No accounts exist yet — be
//      the first to sign up" message when the users table is empty.
//    • A real session token (crypto.randomBytes(32).toString('hex')) is
//      always minted and stored in BOTH the user_sessions table AND an
//      HttpOnly + SameSite=Lax cookie named `anisaw_session`.
//    • The cookie is "accepted automatically" — no consent banner, no
//      localStorage fallback that disappears on refresh.
//    • The cookie has Max-Age=2592000 (30 days) when rememberMe=true,
//      otherwise Max-Age=604800 (7 days). Both are persistent across
//      browser restarts so the user stays logged in.
//    • A separate `anisaw_resume_<animeId>` cookie (1 year) is set by the
//      Watch page to remember the user's season/episode/time so they can
//      resume a half-finished episode even after closing the tab.
// ---------------------------------------------------------------------------
//  NOTE: FOUNDER_ACCOUNTS has been INTENTIONALLY REMOVED. There are no
//  plaintext founder credentials anywhere in this codebase anymore.
//  The first two sign-ups on a fresh DB become founders automatically.
// ---------------------------------------------------------------------------
const SESSION_COOKIE_NAME = "anisaw_session"; // defined here (helpers above import it via hoisting)
const RESUME_COOKIE_PREFIX = "anisaw_resume_";
// 7 days in seconds. Used when "Remember me" is NOT checked.
const SESSION_DEFAULT_TTL_SEC = 7 * 24 * 60 * 60;
// 30 days in seconds. Used when "Remember me" IS checked.
const SESSION_REMEMBER_TTL_SEC = 30 * 24 * 60 * 60;
// 1 year in seconds. Used for the resume-watch cookie.
const RESUME_TTL_SEC = 365 * 24 * 60 * 60;

// Detect whether the incoming request is HTTPS (directly or behind a proxy).
// Used to decide whether to set the `Secure` flag on cookies.
function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const xfProto = req.headers["x-forwarded-proto"];
  if (typeof xfProto === "string" && xfProto.toLowerCase().includes("https")) return true;
  return false;
}

// Parse the Cookie request header into a {name: value} object.
// Returns an empty object when no cookies are present.
function parseCookies(req) {
  const out = {};
  const raw = req.headers["cookie"];
  if (!raw || typeof raw !== "string") return out;
  for (const part of raw.split(/;\s*/)) {
    if (!part) continue;
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name) out[name] = decodeURIComponent(value);
  }
  return out;
}

// Build a Set-Cookie header value with sane security defaults.
//   name       — cookie name
//   value      — cookie value (will be URI-encoded)
//   maxAgeSec  — cookie lifetime in seconds (omit for session cookie)
//   options    — { httpOnly?: true (default), sameSite?: 'Lax'|'Strict'|'None', path?: '/' (default), secure?: bool }
function buildCookieHeader(name, value, maxAgeSec, options = {}) {
  const enc = encodeURIComponent(value);
  const parts = [`${name}=${enc}`];
  parts.push(`Path=${options.path || "/"}`);
  if (options.httpOnly !== false) parts.push("HttpOnly");
  const sameSite = options.sameSite || "Lax";
  parts.push(`SameSite=${sameSite}`);
  if (maxAgeSec != null) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  // Auto-set Secure when the request is HTTPS OR when explicitly forced.
  if (options.secure === true || (options.secure !== false && options.__https === true)) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

// Set the anisaw_session cookie on the response.
function setSessionCookie(res, req, token, rememberMe) {
  const maxAge = rememberMe ? SESSION_REMEMBER_TTL_SEC : SESSION_DEFAULT_TTL_SEC;
  const header = buildCookieHeader(SESSION_COOKIE_NAME, token, maxAge, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isHttps(req),
  });
  res.setHeader("Set-Cookie", header);
}

// Clear the anisaw_session cookie by setting it with Max-Age=0.
function clearSessionCookie(res, req) {
  const header = buildCookieHeader(SESSION_COOKIE_NAME, "", 0, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isHttps(req),
  });
  res.setHeader("Set-Cookie", header);
}

// Cookie names may contain only alphanumerics + a few safe chars. anime ids
// can contain dots/dashes/underscores, so we sanitize to a safe cookie name.
function sanitizeResumeCookieName(animeId) {
  return RESUME_COOKIE_PREFIX + String(animeId || "").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
}

// Read a single resume cookie value from the request. Returns null when
// no resume cookie is present for this anime.
function readResumeCookie(req, animeId) {
  const cookies = parseCookies(req);
  return cookies[sanitizeResumeCookieName(animeId)] || null;
}

// Set the resume-watch cookie. Multiple Set-Cookie headers may already exist
// on the response, so we APPEND rather than overwrite.
function appendResumeCookie(res, req, animeId, seasonId, episodeId, time) {
  const name = sanitizeResumeCookieName(animeId);
  // Use a pipe-delimited format so we can parse it without a JSON dep.
  const raw = [seasonId || "", episodeId || "", String(time || 0)].join("|");
  const header = buildCookieHeader(name, raw, RESUME_TTL_SEC, {
    httpOnly: false,           // client-side JS needs to read+update this
    sameSite: "Lax",
    path: "/",
    secure: isHttps(req),
  });
  const existing = res.getHeader("Set-Cookie");
  if (!existing) {
    res.setHeader("Set-Cookie", header);
  } else if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing, header]);
  } else {
    res.setHeader("Set-Cookie", [String(existing), header]);
  }
}

function gravatarUrl(email) {
  // Simple synchronous fallback hash (browsers can't use crypto.subtle here,
  // and we're on the server anyway — use Node's createHash for stability).
  const hash = createHash("sha256").update(String(email || "").trim().toLowerCase()).digest("hex");
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=160`;
}

function defaultSettings() {
  return {
    siteName: "Anisaw",
    siteNameColor: "#ffffff",
    accentColor: "#4ade80",
    // v26 THEME CUSTOMIZATION defaults — white site name + stock look.
    // Empty string = "use the built-in fallback" (white buttons, #f0f0f0
    // text, white nav active tab) so old installs are visually unchanged.
    buttonColor: "",
    textColor: "",
    navActiveColor: "",
    navBgColor: "#000000",
    navOpacity: 62,
    faviconUrl: "",
    appIconUrl: "",
    siteLogoUrl: "",
    heroBannerUrl: "",
    heroAnimeId: "",
    heroBannerSize: "leaderboard",
    heroBrightness: 68,
    heroRotationSeconds: 4,
    heroBanners: [],
    termsText: "Welcome to AniSaw. By using this website, you agree to follow platform rules, respect creator content, and avoid abusing accounts, comments, downloads, APIs, or streaming access.",
    footerText: "AniSaw.com",
    footerLinks: [
      { id: "discord", label: "Discord", url: "", enabled: false },
      { id: "telegram", label: "Telegram", url: "", enabled: false },
      { id: "instagram", label: "Instagram", url: "", enabled: false },
      { id: "youtube", label: "YouTube", url: "", enabled: false },
      { id: "facebook", label: "Facebook", url: "", enabled: false }
    ],
    layoutDensity: "comfortable",
    cardCornerRadius: "rounded",
    cardShadow: "subtle",
    gridColumnsDesktop: 6,
    showRatingBadge: true,
    showYearOnCards: true,
    defaultCatalogSort: "rating",
    animationSpeed: "normal",
    episodeListStyle: "list",
    heroOverlayStyle: "gradient",
    fontFamily: "DM Sans",
    headingFontFamily: "Playfair Display"
  };
}

async function seedDefaultData() {
  const client = getDbClient();
  const now = new Date().toISOString();

  // Check if ANY data exists already.
  // DATA-INTEGRITY RELEASE: count failures PROPAGATE (previously a failed
  // count was swallowed as 0, which could re-seed settings over an existing
  // database during an outage).
  try {
    const [animeCountRes, userCountRes, metaCountRes] = await Promise.all([
      client.execute("SELECT COUNT(*) as c FROM animes").catch((e) => { throw dbError(e, "seed count animes"); }),
      client.execute("SELECT COUNT(*) as c FROM users").catch((e) => { throw dbError(e, "seed count users"); }),
      client.execute("SELECT COUNT(*) as c FROM appmeta").catch((e) => { throw dbError(e, "seed count appmeta"); }),
    ]);
    const animeCount = Number(animeCountRes.rows[0]?.c || 0);
    const userCount = Number(userCountRes.rows[0]?.c || 0);
    const metaCount = Number(metaCountRes.rows[0]?.c || 0);
    const hasData = animeCount > 0 || userCount > 0 || metaCount > 0;
    if (hasData) {
      // v15: No founder seeding. The first two sign-ups on a fresh DB
      // become founders automatically (server-side rule in /api/auth/signup
      // and writeToTables).
      return; // Don't re-seed settings if data already exists
    }

    // --- Fresh DB: seed DEFAULT SETTINGS ONLY (no founder accounts) ---
    console.log("[AniSaw] Database is empty — seeding default settings (NO founder accounts). The first 2 sign-ups will become founders automatically.)");

    // Seed default settings into appmeta
    const metaKeys = {
      settings: defaultSettings(),
      ai: {
        openRouterKey: "",
        model: "openai/gpt-4o-mini",
        systemPrompt: "You are Ani Ai, the admin agent for this anime streaming website. Help admins understand the site, manage content safely, and explain what actions you can take before changing data."
      },
      ads: {
        enabled: false,
        provider: "Google Ad Manager",
        providerScript: "",
        rewardedUnitId: "",
        adsBeforeEpisode: 1,
        antiAdblock: false
      },
      database: {
        mode: "File",
        dbFileName: "data.db",
        tursoUrl: "",
        tursoToken: "",
        totalQuotaBytes: 5 * 1024 * 1024 * 1024
      },
      discord: {
        enabled: false,
        botToken: "",
        botName: "AniSaw Bot",
        displayName: "AniSaw Bot",
        botStatus: "online",
        customRpEnabled: false,
        customRpDetails: "new anime releases",
        statusText: "new anime releases",
        bio: "Watching new anime releases on AniSaw",
        pronouns: "",
        avatarUrl: "",
        bannerUrl: "",
        channelId: "",
        roleId: "",
        messageTemplate: "{role} {animename} episode {episode} just released: {episodename} {url}",
        announceNewAnime: true,
        announceNewEpisode: true,
        announceNewSeason: true,
        mentionRoleOnAnime: true,
        mentionRoleOnEpisode: true,
        embedColor: "#4ade80",
        includePoster: true,
        includeEpisodeLink: true,
        lastStatus: "Not connected"
      },
      email: {
        enabled: false,
        fromEmail: "",
        smtpHost: "",
        smtpPort: "587",
        smtpUser: "",
        smtpPassword: "",
        requireOtp: false
      },
      adAnalytics: {
        totalViews: 0,
        rewardedCompletions: 0,
        failedCompletions: 0,
        revenueEstimate: 0,
        rpm: 0
      }
    };

    for (const [key, value] of Object.entries(metaKeys)) {
      await client.execute({
        sql: `INSERT INTO appmeta (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        args: [key, JSON.stringify(value), now]
      });
    }

    console.log("[AniSaw] Default data seeded successfully. Login is now ready.");
  } catch (err) {
    console.warn("[AniSaw] seedDefaultData error:", err?.message || err);
  }
}

// Boot-time diagnostics cache (filled once by bootstrap, read by /api/health).
let bootDiagnosticsCache = null;
const SCHEMA_VERSION = 14;

// ── Database initialisation marker (v27.2) ────────────────────────────────
// A small JSON marker file NEXT TO the database file records that a database
// was deliberately created at this location. It makes first-time creation an
// EXPLICIT, ONE-TIME choice and closes the permanent-ANISAW_ALLOW_NEW_DB hole:
//
//   • DB file exists                      → normal boot (marker back-filled).
//   • DB file missing + marker EXISTS     → FATAL. A database previously lived
//     here and has gone missing (volume not mounted, wrong DB_PATH, volume
//     recreated). The server REFUSES to start — even with
//     ANISAW_ALLOW_NEW_DB=1 — so an empty replacement can never masquerade
//     as "accounts and anime vanished".
//   • DB file missing + no marker         → refuse unless the operator passes
//     ANISAW_ALLOW_NEW_DB=1 for exactly this first run (the one-time setup
//     choice). The marker is written right after creation so every later
//     start is protected.
const DB_MARKER_FILENAME = ".anisaw-db-initialized";

function dbMarkerPath() {
  return path.join(path.dirname(dbFile), DB_MARKER_FILENAME);
}

function readDbMarker() {
  try {
    const raw = readFileSync(dbMarkerPath(), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch { return null; }
}

function writeDbMarker(identityId) {
  try {
    writeFileSync(dbMarkerPath(), JSON.stringify({
      identityId: String(identityId || ""),
      dbPath: dbFile,
      createdAt: new Date().toISOString(),
    }, null, 2), { mode: 0o644 });
    return true;
  } catch (err) {
    console.warn(`[AniSaw] Could not write the DB initialisation marker (${dbMarkerPath()}): ${err?.message || err}`);
    return false;
  }
}

// On startup: create data.db (if missing), initialise schema, and verify.
// DATA-INTEGRITY RELEASE (see mission §7 — database identity & persistence):
//   • When DB_PATH is EXPLICITLY configured but the file is missing, the
//     server REFUSES to start (instead of silently creating a new empty
//     database). This is exactly how "accounts vanished" after a volume
//     misconfiguration: a fresh data.db shadowed the real one. First
//     deployments can opt in with ANISAW_ALLOW_NEW_DB=1.
//   • A stable database identity UUID is stored in appmeta on first boot and
//     logged every boot. If it ever CHANGES, the loudest possible warning is
//     emitted — the deployment is pointing at a different database file.
//   • Quick integrity check + writability probe run at boot (never from
//     /api/health, which must not mutate).
//   • A surviving write journal from a previous run (interrupted multi-chunk
//     save) is reported explicitly.
async function bootstrap() {
  console.log(`[AniSaw] Database file: ${dbFile}`);

  // ── Database identity guard (v27.2 — explicit one-time setup) ───────────
  // ANISAW_ALLOW_NEW_DB is NO LONGER baked into the Docker image / compose
  // file. First-time creation requires passing it for exactly one start; the
  // marker file next to the database then protects every later start — even
  // if someone re-adds the variable permanently.
  const dbPathExplicit = !!process.env.DB_PATH;
  const dbExists = existsSync(dbFile);
  const marker = readDbMarker();
  const allowNewDb = process.env.ANISAW_ALLOW_NEW_DB === "1";

  if (!dbExists && marker) {
    // A database was created here before (identity recorded) but the file is
    // gone. Creating a fresh empty database now is EXACTLY the "data loss"
    // scenario — refuse unconditionally.
    console.error("");
    console.error("=========================================================================");
    console.error("  FATAL: The database file is MISSING but this location was previously");
    console.error(`         initialised as a database: ${dbFile}`);
    console.error("");
    console.error(`  Marker created: ${marker.createdAt || "unknown"} · identity ${marker.identityId || "unknown"}`);
    console.error("");
    console.error("  Refusing to start with a new empty database — this guard exists so a");
    console.error("  missing volume / wrong DB_PATH can never look like data loss.");
    console.error("");
    console.error("  • Check the volume mount and the DB_PATH value, then restart.");
    console.error("  • If you REALLY want a fresh database here, remove the marker file:");
    console.error(`      ${dbMarkerPath()}`);
    console.error("    and start once with ANISAW_ALLOW_NEW_DB=1 (this is destructive).");
    console.error("=========================================================================");
    process.exit(1);
  }

  if (!dbExists && !dbPathExplicit) {
    // Default (unconfigured) path: same rules, so an accidental cwd change or
    // a wiped directory can never silently mint a second database either.
    if (!allowNewDb) {
      console.error("");
      console.error("  FATAL: no database file exists at the default location:");
      console.error(`         ${dbFile}`);
      console.error("  Set DB_PATH explicitly, or pass ANISAW_ALLOW_NEW_DB=1 for a first");
      console.error("  deployment to create it.");
      process.exit(1);
    }
    console.warn("[AniSaw] Creating a NEW database at the default path (ANISAW_ALLOW_NEW_DB=1).");
  }

  if (!dbExists && dbPathExplicit && !allowNewDb) {
    console.error("");
    console.error("=========================================================================");
    console.error("  FATAL: DB_PATH is configured but the database file does not exist:");
    console.error(`         ${dbFile}`);
    console.error("");
    console.error("  Refusing to start with a new empty database — this guard exists so a");
    console.error("  missing volume/misconfigured path can never look like data loss.");
    console.error("");
    console.error("  • First deployment on this path?  start ONCE with ANISAW_ALLOW_NEW_DB=1");
    console.error("    (one-time setup; the marker file then protects every later start).");
    console.error("  • Existing data?  check the volume mount / DB_PATH value and retry.");
    console.error("=========================================================================");
    process.exit(1);
  }
  if (!dbExists) {
    console.warn("[AniSaw] DB_PATH file missing but ANISAW_ALLOW_NEW_DB=1 — creating a NEW database (first deployment).");
  }

  try {
    await mkdir(path.dirname(dbFile), { recursive: true });
  } catch {}
  await initSchema(getDbClient()); // v26 FIX: schema.js expects the client (was called without it — every CREATE TABLE was skipped and the boot then failed on 'schema is missing a required table')
  await applyConcurrencyPragmas(); // v20: WAL + busy_timeout

  const client = getDbClient();
  setPersistenceClient(client);

  // ── Boot diagnostics (identity, integrity, writability, counts) ─────────
  try {
    const diag = await bootstrapDiagnostics(client);
    bootDiagnosticsCache = diag;
    // Back-fill / create the initialisation marker. On FIRST creation this is
    // the one-time-setup record; on an existing deployment it simply upgrades
    // the install to marker-protected mode without changing any data.
    if (!marker) writeDbMarker(diag.identityId);
    const fileStat = await stat(dbFile).catch(() => null);
    console.log(`[AniSaw] DB identity ${diag.identityId}${diag.fresh ? " (new database)" : ""}`);
    console.log(`[AniSaw] DB marker: ${dbMarkerPath()}${marker ? " (existing)" : " (created)"}`);
    if (fileStat) {
      console.log(`[AniSaw] DB file: ${dbFile} (${fileStat.size} bytes, mtime ${fileStat.mtime.toISOString()})`);
    }
    console.log(`[AniSaw] DB quick_check: ${diag.integrity} · writable: ${diag.writable} · counts: ${JSON.stringify(diag.counts)}`);
    if (!diag.writable) {
      console.error(`[AniSaw] FATAL: database is NOT writable (${diag.writeError || "unknown"}). Check volume permissions.`);
      process.exit(1);
    }
  } catch (err) {
    console.error("[AniSaw] Boot diagnostics failed:", err?.message || err);
    process.exit(1);
  }

  // ── Interrupted write journal from a previous run? ──────────────────────
  try {
    const journal = await getWriteJournal(client);
    if (journal && journal.failed) {
      console.warn(`[AniSaw] WRITE JOURNAL: a previous save was interrupted mid-write (id ${journal.id}, ${journal.chunksDone}/${journal.chunksPlanned} batches). ` +
        `All operations are idempotent upserts — re-saving the same data is safe. /api/health reports this until the next successful save.`);
    }
  } catch { /* journal read is best-effort */ }

  const ping = await pingDb();
  if (ping.connected) {
    console.log(`[AniSaw] data.db ready (${ping.latencyMs}ms).`);
  } else {
    console.warn(`[AniSaw] data.db init failed: ${ping.error}`);
  }

  // Auto-seed default SETTINGS (no users, no founders) on first run.
  await seedDefaultData().catch((e) => {
    console.error("[AniSaw] seedDefaultData failed:", e?.message || e);
  });

  // Wire the Auto Add Anime subsystem to the SAME libsql client the rest of
  // the server uses, then load persisted toggle/resume state and (if the
  // toggle is ON) auto-resume the background importer.
  try {
    autoAddSetDbClient(client);
    autoAddSetAppmetaClient(client);
    await refreshAutoAddStateFromDb();
    const enabled = await isAutoAddEnabled();
    const resumePage = (await hasResumePoint()) ? "yes" : "no";
    console.log(`[AniSaw] Auto Add Anime: toggle=${enabled ? "ON" : "OFF"}, resume point present=${resumePage}`);
    if (enabled) {
      maybeAutoResumeOnBoot().catch((e) => console.warn("[AniSaw] Auto-resume error:", e?.message || e));
    }
  } catch (err) {
    console.warn("[AniSaw] Auto Add Anime wiring failed:", err?.message || err);
  }

  // v18.1: Wire the Auto Add Anime importer to the Discord bot.
  setAutoAddAnnouncer((event, payload) => announceAutoAddedToDiscord(event, payload));

  // v27.2 FILTER METADATA BACKFILL: fill empty season / studio / genres from
  // AniList (bounded, safe — only empty fields, never blocks boot). This is
  // what keeps the Season / Studio / Genre filter options populated for
  // imported titles whose import path did not carry those fields.
  try {
    startMetadataBackfill(client);
  } catch (err) {
    console.warn("[AniSaw] metadata backfill could not start:", err?.message || err);
  }

  // Discord bot auto-start (unchanged behaviour).
  try {
    const cfg = await readDiscordConfigFromDb();
    if (cfg?.enabled && cfg?.mode === "webhook") {
      discordStatus = "Webhook mode";
      console.log("[AniSaw] Notifications are in webhook mode — no bot client needed.");
    } else if (cfg?.enabled && cfg?.botToken && cfg?.channelId) {
      console.log("[AniSaw] Discord bot is enabled — auto-starting...");
      await startDiscordClient(cfg);
      await persistDiscordConfig({ lastStatus: discordStatus });
    } else {
      console.log("[AniSaw] Discord bot is disabled — staying offline.");
    }
  } catch (err) {
    console.warn("[AniSaw] Discord auto-start failed:", err?.message || err);
    await closeDiscordClient().catch(() => {});
  }

  // Sponsor overlay housekeeping (unchanged behaviour).
  try {
    await ensureSponsorUploadDir();
    const purged = await purgeExpiredSponsors();
    if (purged > 0) {
      console.log(`[AniSaw] Sponsor boot purge: removed ${purged} expired sponsor(s).`);
    }
    // v26: .unref() so this periodic job never keeps the process alive on
    // its own (the automated test suite boots + closes the server; a bare
    // interval made node --test hang for its full timeout after passing).
    const sponsorPurgeTimer = setInterval(() => { purgeExpiredSponsors().catch(() => {}); }, 30_000);
    sponsorPurgeTimer.unref?.();
  } catch (err) {
    console.warn("[AniSaw] Sponsor init error:", err?.message || err);
  }
}

// Only bind the port when this file is executed directly (node server/index.js).
// Test suites import the module without starting a listener.
const isDirectRun = import.meta.url === `file://${process.argv[1]}` || import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  server.listen(port, () => {
  const isDev = process.env.NODE_ENV === "development" || !!process.env.ANISAW_DEV;
  console.log("");
  console.log("================================================================");
  console.log("  AniSaw Node server running at http://127.0.0.1:" + port);
  console.log("  Database file: " + dbFile);
  console.log("----------------------------------------------------------------");
  if (isDev) {
    console.log("  MODE: dev  (started by `npm run dev` — 2 ports)");
    console.log("    Port 5173 (Vite, hot reload):   http://127.0.0.1:5173");
    console.log("    Port " + port + " (Node API + DB):       http://127.0.0.1:" + port);
    console.log("    Open http://127.0.0.1:5173 in your browser");
  } else {
    console.log("  MODE: production  (started by `npm start` — 1 port)");
    console.log("    Port " + port + " (Node serves built frontend + API + DB)");
    console.log("    Open http://127.0.0.1:" + port + " in your browser");
  }
  console.log("================================================================");
  console.log("");
  bootstrap().catch((err) => console.warn("[AniSaw] Bootstrap error:", err && err.message));
});
}

// Exported for the automated test suite (tests boot the app on an ephemeral
// port with a disposable temp database — never the production data.db).
export { server, bootstrap as bootstrapApp };
