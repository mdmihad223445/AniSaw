import { starterAnime, starterCollections, starterNews } from "./data";
import type { AdsConfig, AdAnalytics, AiConfig, DatabaseConfig, DiscordConfig, EmailConfig, FooterLink, AppData, Session, SiteSettings, User, UserDevice } from "./types";

// Session storage layout (v15+):
//   localStorage["anisaw:session"] = { userId, token, fingerprint, rememberMe }
//   cookie  anisaw_session        = <token>  (HttpOnly, SameSite=Lax, Max-Age=30d or 7d)
// The HttpOnly cookie is sent automatically by the browser on every
// same-origin request — the client does NOT need to attach the token to
// fetch() manually. This is what makes the session "accepted automatically".
//
// On app load, the frontend calls /api/auth/verify; the server reads the
// token from the anisaw_session cookie (or the body.token fallback) and
// returns the user if the session is still valid in the user_sessions table.
//
// v15 CHANGE: founderAccounts / adminEmail / adminPassword are GONE.
//   The first two sign-ups on a fresh DB become founders automatically
//   (see src/App.tsx signup()). No plaintext founder credentials are
//   stored in this codebase anymore.
const SESSION_KEY = "anisaw:session";
const FINGERPRINT_KEY = "anisaw:fingerprint";
// v15: resume-watch cookie prefix. The full cookie name is
// `anisaw_resume_<sanitizedAnimeId>` and its value is
// `<seasonId>|<episodeId>|<time>` (URL-encoded). The cookie is set BOTH
// from the client (here, via setResumeCookie) AND from the server
// (POST /api/watch/progress) so cross-tab and cross-device sync both work.
const RESUME_COOKIE_PREFIX = "anisaw_resume_";
const legacyAnimeIds = new Set([
  "chainsaw-man",
  "to-your-eternity",
  "spirited-away",
  "tokyo-revengers",
  "haikyuu",
  "tower-of-god",
  "mob-psycho-100",
  "spy-family",
  "fullmetal-alchemist",
  "steins-gate",
  "hunter-x-hunter",
  "violet-evergarden"
]);
const legacyCollectionIds = new Set(["collection-action", "collection-classics", "collection-heart"]);
const legacyNewsIds = new Set(["news-bleach", "news-golden", "news-haikyuu"]);
// v15: founderAccounts / adminEmail / adminPassword have been REMOVED.
//   The first 2 sign-ups on a fresh DB become founders automatically
//   (see signup() in src/App.tsx). No hardcoded founder credentials
//   anywhere in the codebase.
export const defaultFooterLinks: FooterLink[] = [
  { id: "discord", label: "Discord", url: "", enabled: false },
  { id: "telegram", label: "Telegram", url: "", enabled: false },
  { id: "instagram", label: "Instagram", url: "", enabled: false },
  { id: "youtube", label: "YouTube", url: "", enabled: false },
  { id: "facebook", label: "Facebook", url: "", enabled: false }
];
export const defaultSettings: SiteSettings = {
  siteName: "Anisaw",
  siteNameColor: "#ffffff",
  accentColor: "#4ade80",
  // v26 THEME CUSTOMIZATION defaults — white site name, stock look.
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
  // v23: imported anime automatically join the hero rotation (ON by default).
  heroAutoBanners: true,
  heroHiddenAnimeIds: [],
  termsText: "Welcome to AniSaw. By using this website, you agree to follow platform rules, respect creator content, and avoid abusing accounts, comments, downloads, APIs, or streaming access.",
  footerText: "AniSaw.com",
  footerLinks: defaultFooterLinks,
  // Non-color theme defaults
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
export const defaultAds: AdsConfig = {
  enabled: false,
  provider: "Google Ad Manager",
  providerScript: "",
  rewardedUnitId: "",
  adsBeforeEpisode: 1,
  antiAdblock: false
};
export const defaultDatabase: DatabaseConfig = {
  mode: "File",
  tursoUrl: "",
  tursoToken: "",
  dbFileName: "data.db",
  totalQuotaBytes: 5 * 1024 * 1024 * 1024
};
export const defaultEmail: EmailConfig = {
  enabled: false,
  fromEmail: "",
  smtpHost: "",
  smtpPort: "587",
  smtpUser: "",
  smtpPassword: "",
  requireOtp: false
};
export const defaultDiscord: DiscordConfig = {
  enabled: false,
  // v23: notification method — "webhook" (URL only) or "bot" (token + channel).
  mode: "bot",
  webhookUrl: "",
  // v24: webhook extras — sender name, avatar (empty = site favicon), role mention.
  webhookName: "",
  webhookAvatarUrl: "",
  webhookRoleId: "",
  // v24: public domain for announcement links (empty = auto-detect).
  domain: "",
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
};
export const defaultAi: AiConfig = {
  openRouterKey: "",
  model: "openai/gpt-4o-mini",
  systemPrompt: "You are Ani Ai, the admin agent for this anime streaming website. Help admins understand the site, manage content safely, and explain what actions you can take before changing data."
};
export const defaultAdAnalytics: AdAnalytics = {
  totalViews: 0,
  rewardedCompletions: 0,
  failedCompletions: 0,
  revenueEstimate: 0,
  rpm: 0
};

export const makeId = (prefix: string) =>
  `${prefix}-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36)}`;

export async function sha256(text: string) {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fallbackHash(email: string) {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = Math.imul(31, h) + email.charCodeAt(i) | 0;
  return Math.abs(h).toString(16).padStart(32, "0").slice(0, 32);
}

// ─────────────────────────────────────────────────────────────────────────────
//  v15.1: Synchronous SHA-256 (pure-JS, no dependencies)
//
//  Why? Because gravatar() is called from synchronous JSX expressions like:
//    <img src={user.avatarUrl || gravatar(user.email)} />
//  The Web Crypto API's crypto.subtle.digest("SHA-256", ...) is async-only,
//  so we can't use it from inside a sync gravatar() call. Without a sync
//  SHA-256, the old code fell back to fallbackHash() — a non-cryptographic
//  JS number hash — which produced URLs that NEVER matched the user's actual
//  Gravatar account, so they always saw the identicon placeholder instead of
//  their uploaded picture.
//
//  This implementation is verified to produce hashes identical to Node's
//  crypto.createHash('sha256') and Python's hashlib.sha256(). It supports
//  UTF-8 input (via TextEncoder) and messages up to ~512 MB.
// ─────────────────────────────────────────────────────────────────────────────
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);

const SHA256_H_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]);

function rotr32(n: number, x: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Sync(message: string): string {
  // UTF-8 encode (handles non-ASCII emails correctly).
  const bytes = new TextEncoder().encode(message);
  const l = bytes.length;
  const bitLen = l * 8;

  // Padding: append 0x80, then zeros, then 64-bit big-endian length.
  // Total padded length must be a multiple of 64 bytes.
  const withPad = (((l + 9) + 63) >> 6) << 6;
  const data = new Uint8Array(withPad);
  data.set(bytes);
  data[l] = 0x80;
  const dv = new DataView(data.buffer);
  // High 32 bits of bit length (always 0 for messages < 512 MB).
  dv.setUint32(withPad - 8, 0, false);
  // Low 32 bits of bit length.
  dv.setUint32(withPad - 4, bitLen >>> 0, false);

  // Working state.
  const H = SHA256_H_INIT.slice();
  const w = new Uint32Array(64);

  for (let off = 0; off < withPad; off += 64) {
    // Load 16 big-endian 32-bit words from this 64-byte block.
    for (let t = 0; t < 16; t++) {
      w[t] = dv.getUint32(off + t * 4, false);
    }
    // Extend the 16 words to 64 words.
    for (let t = 16; t < 64; t++) {
      const w15 = w[t - 15];
      const s0 = rotr32(7, w15) ^ rotr32(18, w15) ^ (w15 >>> 3);
      const w2 = w[t - 2];
      const s1 = rotr32(17, w2) ^ rotr32(19, w2) ^ (w2 >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
    }

    // Initialize working variables from current hash state.
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];

    // 64 rounds of compression.
    for (let t = 0; t < 64; t++) {
      const S1 = rotr32(6, e) ^ rotr32(11, e) ^ rotr32(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[t] + w[t]) | 0;
      const S0 = rotr32(2, a) ^ rotr32(13, a) ^ rotr32(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + temp1) | 0;
      d = c; c = b; b = a; a = (temp1 + temp2) | 0;
    }

    // Add the compressed chunk to the current hash value.
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
    H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0;
    H[7] = (H[7] + h) | 0;
  }

  // Convert the 8 32-bit hash words to a 64-char hex string.
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += (H[i] >>> 0).toString(16).padStart(8, "0");
  }
  return hex;
}

// v15.1: gravatar() now uses the REAL SHA-256 hash of the email. This
// matches Gravatar's modern hash format (since 2024) and will return the
// user's actually-uploaded profile picture instead of an identicon.
//
// We use sha256Sync() (pure-JS SHA-256) instead of crypto.subtle.digest
// because gravatar() is called synchronously from many JSX expressions
// (Profile, Settings, Admin audit logs, Nav avatar, etc.) — making it
// async would require refactoring every caller.
export function gravatar(email: string) {
  const hash = sha256Sync(String(email || "").trim().toLowerCase());
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=160`;
}

// v17: REMOVED mergeWithCache().
// Previously, when the server returned an empty anime list (e.g. right after
// the user cleared the library, or after deleting the last anime), the
// frontend would silently substitute the stale localStorage cache — making
// deleted anime "reappear" on refresh. Worse, the next commit() would
// UPSERT those resurrected anime back into data.db, undoing the deletion.
//
// data.db is now the SINGLE source of truth. The localStorage cache is
// kept ONLY as a network-failure fallback (see the catch block in seedData)
// — never as a substitute for a successful (but empty) server response.

// v14: Fetch with retry. The local file DB is usually instant, but the
// first request after a server start can take a few hundred ms while the
// schema initializes. Retrying with backoff means the user sees their data
// instead of an empty state during that window.
async function fetchWithRetry(url: string, opts: RequestInit = {}, retries = 3, backoffMs = 400): Promise<Response> {
  let lastErr: any;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetch(url, opts);
      // Retry on 503 (DB not ready) and 5xx server errors. Don't retry 404
      // (that's a legitimate "DB is empty" response) or 4xx client errors.
      if (res.status === 503 || (res.status >= 500 && res.status < 600)) {
        if (attempt < retries - 1) {
          await new Promise((r) => setTimeout(r, backoffMs * (attempt + 1)));
          continue;
        }
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < retries - 1) {
        await new Promise((r) => setTimeout(r, backoffMs * (attempt + 1)));
        continue;
      }
    }
  }
  throw lastErr || new Error("fetch failed");
}

// ---------------------------------------------------------------------------
// DATA-INTEGRITY RELEASE — canonical row signatures (client side)
// ---------------------------------------------------------------------------
// These mirror the server's sig functions (server/lib/persistence.js) over
// the CLIENT-VISIBLE shape (no passwordHash / twoFactorSecret — the server
// never sends those). They power the change manifest attached to every
// save so the server can detect conflicting concurrent edits (HTTP 409).

function animeSig(a: any): string {
  return JSON.stringify([
    String(a?.id ?? ""), String(a?.anilistId ?? ""), String(a?.malId ?? ""),
    String(a?.format ?? ""), a?.season ?? null, a?.seasonYear ?? null, a?.parentSeriesId ?? null,
    String(a?.title ?? ""), a?.year ?? null, a?.studio ?? null, a?.genre ?? null,
    JSON.stringify(a?.genres ?? []), JSON.stringify(a?.tags ?? []),
    Number(a?.rating ?? 0), String(a?.status ?? ""), String(a?.poster ?? ""), String(a?.banner ?? ""),
    String(a?.synopsis ?? ""), JSON.stringify(a?.staff ?? []), JSON.stringify(a?.characters ?? []),
    JSON.stringify(a?.seasons ?? []),
  ]);
}
function userSig(u: any): string {
  return JSON.stringify([
    String(u?.id ?? ""), String(u?.customId ?? ""), String(u?.email ?? "").toLowerCase(),
    String(u?.username ?? ""), u?.fullName ?? null, String(u?.role ?? "free user"),
    u?.emailVerified ? 1 : 0, u?.twoFactorEnabled ? 1 : 0,
    u?.avatarUrl ?? null, u?.bannerUrl ?? null, u?.bannerSize ?? null,
    JSON.stringify(u?.watching ?? []), JSON.stringify(u?.toWatch ?? []),
    JSON.stringify(u?.watched ?? []), JSON.stringify(u?.favorites ?? []),
    JSON.stringify(u?.watchHistory ?? []), JSON.stringify(u?.following ?? []),
    JSON.stringify(u?.followers ?? []), u?.premiumGrantedAt ?? null, u?.premiumExpiresAt ?? null,
  ]);
}
function collectionSig(c: any): string {
  return JSON.stringify([
    String(c?.id ?? ""), String(c?.title ?? ""), String(c?.description ?? ""),
    c?.ownerId ?? null, JSON.stringify(c?.animeIds ?? []),
  ]);
}
function newsSig(n: any): string {
  return JSON.stringify([
    String(n?.id ?? ""), String(n?.title ?? ""), n?.time ?? null, n?.image ?? null,
    JSON.stringify(n?.body ?? []), n?.pinned ? 1 : 0,
  ]);
}
function sponsorSig(s: any): string {
  return JSON.stringify([
    String(s?.id ?? ""), String(s?.title ?? ""), String(s?.imageUrl ?? ""),
    s?.imageId ?? null, s?.imageExt ?? null, String(s?.linkUrl ?? ""),
    String(s?.mode ?? "portrait"), s?.customWidth ?? null, s?.customHeight ?? null,
    s?.grantedAt ?? null, s?.expiresAt ?? null, s?.enabled ? 1 : 0, String(s?.createdAt ?? ""),
  ]);
}
function apiKeySig(k: any): string {
  return JSON.stringify([
    String(k?.id ?? ""), String(k?.name ?? ""), String(k?.key ?? ""),
    JSON.stringify(k?.permissions ?? []), String(k?.createdAt ?? ""),
  ]);
}

export type ChangeManifest = {
  animes?: Record<string, string>;
  users?: Record<string, string>;
  collections?: Record<string, string>;
  news?: Record<string, string>;
  sponsors?: Record<string, string>;
  apiKeys?: Record<string, string>;
  appmeta?: Record<string, string>;
};

// diffData(next, base) → the change manifest: for every row in `next` that
// differs from `base` (the last server-confirmed snapshot), record
// { [id]: signature-of-the-BASE row}. New rows record the literal "new".
export function diffData(next: AppData, base: AppData | null): ChangeManifest {
  const changes: ChangeManifest = {};
  if (!base) return changes;
  const diffRows = <T>(nextRows: T[], baseRows: T[], sig: (r: T) => string, bucket: keyof ChangeManifest, idOf: (r: T) => string) => {
    const baseById = new Map(baseRows.map((r) => [idOf(r), r] as const));
    let changed: Record<string, string> | null = null;
    for (const row of nextRows ?? []) {
      const id = idOf(row);
      const before = baseById.get(id);
      if (!before) {
        (changed ?? (changed = {}))[id] = "new";
      } else if (sig(before) !== sig(row)) {
        (changed ?? (changed = {}))[id] = sig(before);
      }
    }
    if (changed) changes[bucket] = changed;
  };
  diffRows(next.animes ?? [], base.animes ?? [], animeSig, "animes", (a) => String((a as any).id ?? ""));
  diffRows(next.users ?? [], base.users ?? [], userSig, "users", (u) => String((u as any).id ?? ""));
  diffRows(next.collections ?? [], base.collections ?? [], collectionSig, "collections", (c) => String((c as any).id ?? ""));
  diffRows(next.news ?? [], base.news ?? [], newsSig, "news", (n) => String((n as any).id ?? ""));
  diffRows(next.sponsors ?? [], base.sponsors ?? [], sponsorSig, "sponsors", (s) => String((s as any).id ?? ""));
  diffRows(next.apiKeys ?? [], base.apiKeys ?? [], apiKeySig, "apiKeys", (k) => String((k as any).id ?? ""));
  const metaKeys = ["settings", "ai", "ads", "database", "discord", "email", "adAnalytics"] as const;
  let metaChanged: Record<string, string> | null = null;
  for (const key of metaKeys) {
    const before = JSON.stringify((base as any)[key] ?? null);
    const after = JSON.stringify((next as any)[key] ?? null);
    if (before !== after) (metaChanged ?? (metaChanged = {}))[key] = before;
  }
  if (metaChanged) changes.appmeta = metaChanged;
  return changes;
}

// The last server-confirmed snapshot (updated on every successful load and
// save). diffData() compares against this when building the change manifest.
let lastSyncedData: AppData | null = null;
export function markSynced(data: AppData) {
  lastSyncedData = data;
}
export function getLastSynced(): AppData | null {
  return lastSyncedData;
}

// ---------------------------------------------------------------------------
// fetchAppData — the hardened seedData
// ---------------------------------------------------------------------------
export type FetchAppDataResult = {
  data: AppData;
  /** true when the payload came from the localStorage cache because the
   *  server could not be reached (or returned a non-JSON/garbage response).
   *  While stale, the app MUST NOT perform full-state saves. */
  stale: boolean;
  /** true when the server reported "unchanged since your version" and the
   *  previous data was kept (no re-render needed). */
  unchanged: boolean;
  /** server-assigned data version, when known */
  version: string | null;
};

async function parseJsonResponse(response: Response): Promise<any | null> {
  // Guard against non-JSON bodies. A Cloudflare challenge/interstitial page
  // answers 200 with an HTML body — parsing that as JSON throws, and the
  // OLD code then fell back to the cache while STILL ALLOWING saves (the
  // exact "data vanished after Cloudflare verification" chain). We treat
  // any non-JSON body as a transient failure (→ stale cache, saves blocked).
  const type = String(response.headers.get("content-type") || "");
  if (type && !/application\/json/i.test(type)) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function fetchAppData(): Promise<FetchAppDataResult> {
  const cached = readCache();
  const cfgData = await readServerDbConfig();
  const knownVersion = currentDataVersion();

  try {
    const url = knownVersion ? `/api/data?v=${encodeURIComponent(knownVersion)}` : "/api/data";
    const response = await fetchWithRetry(url, { cache: "no-store" }, 3, 400);

    if (response.ok) {
      const payload = await parseJsonResponse(response);
      if (payload && payload.unchanged === true) {
        // Nothing changed server-side since our version — keep current state.
        // v27.2 COUNT-CONSISTENCY: return the CACHED snapshot as `data` so a
        // caller whose IN-MEMORY state is stale (another tab bumped the shared
        // data-version in localStorage after refreshing) can still converge:
        // App.refreshData() adopts this snapshot when it differs. Previously
        // the in-memory state could show an old library count forever while
        // the Auto Add page (its own /api/auto-add/status counter) showed the
        // real one — the "dashboard says 200, Auto Add says 1000" mismatch.
        return { data: cached ?? (await createDefaultData()), stale: false, unchanged: true, version: payload.version ?? knownVersion };
      }
      if (payload && typeof payload === "object" && Array.isArray(payload.animes)) {
        const migrated = await migrateData(payload as AppData);
        migrated.database = {
          mode: "File",
          dbPath: cfgData.dbPath,
          dbFileName: cfgData.dbFileName || "data.db",
          tursoUrl: "",
          tursoToken: "",
          totalQuotaBytes: cfgData.totalQuotaBytes || migrated.database?.totalQuotaBytes || 5 * 1024 * 1024 * 1024
        };
        // TRUST THE SERVER — unconditionally. If data.db legitimately returns
        // an empty anime list (library cleared, everything deleted), we show
        // an empty list. The old v20 "resilience" hack substituted the stale
        // cache here, which RESURRECTED deleted anime and fed them back into
        // the DB on the next save. That path is gone: a successful 2xx JSON
        // response is authoritative, empty or not.
        writeCache(migrated);
        markSynced(migrated);
        setDataVersion(migrated.__v ?? null);
        return { data: migrated, stale: false, unchanged: false, version: migrated.__v ?? null };
      }
      // 200 but not JSON (proxy page / partial response) → transient failure
      console.warn("seedData: /api/data returned a non-JSON body — treating as transient failure.");
    } else if (response.status === 404) {
      // DB is connected but has no data yet. Return an EMPTY default — do NOT
      // substitute the cache. The user can seed defaults from the admin panel.
      const data = await createDefaultData();
      data.animes = [];
      data.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      writeCache(data);
      markSynced(data);
      setDataVersion(null);
      return { data, stale: false, unchanged: false, version: null };
    } else {
      console.warn(`seedData: /api/data returned ${response.status} — treating as transient failure.`);
    }

    // 5xx / non-JSON: the ONLY legitimate cache fallback. The data is marked
    // STALE so the app can block full-state saves until the server is back.
    if (cached) {
      cached.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      return { data: cached, stale: true, unchanged: false, version: knownVersion };
    }
    const defaults = await createDefaultData();
    defaults.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
    return { data: defaults, stale: true, unchanged: false, version: knownVersion };
  } catch (err) {
    // Network error (server down, etc.): cached data if available, marked STALE.
    console.warn("seedData: network error, using cache.", err);
    if (cached) {
      cached.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      return { data: cached, stale: true, unchanged: false, version: knownVersion };
    }
    const defaults = await createDefaultData();
    defaults.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
    return { data: defaults, stale: true, unchanged: false, version: knownVersion };
  }
}

// Back-compat wrapper: existing callers that just want the AppData.
export async function seedData(): Promise<AppData> {
  const result = await fetchAppData();
  return result.data;
}

// ---------------------------------------------------------------------------
// Data version tracking (for cheap polling)
// ---------------------------------------------------------------------------
const VERSION_KEY = "anisaw:data-version";
let _dataVersion: string | null = null;
function currentDataVersion(): string | null {
  if (_dataVersion !== null) return _dataVersion;
  try { _dataVersion = localStorage.getItem(VERSION_KEY); } catch { _dataVersion = null; }
  return _dataVersion;
}
function setDataVersion(v: string | null) {
  _dataVersion = v;
  try {
    if (v === null) localStorage.removeItem(VERSION_KEY);
    else localStorage.setItem(VERSION_KEY, v);
  } catch { /* quota */ }
}
// v27.2: read access for the global poll — the /api/auto-add/status endpoint
// reports the server's data version alongside the library count, so the poll
// can detect ANY data change (user edits from other tabs/devices included),
// not just anime-count growth.
export function getDataVersion(): string | null {
  return currentDataVersion();
}

// v12.3: Cache helpers — store the last known AppData in localStorage so
// the page renders instantly on refresh and never shows empty state during
// a slow DB reconnect.
// v17: The cache is now a NETWORK-FAILURE FALLBACK ONLY.  It is never used
// to substitute a successful (but empty) server response.  clearCache()
// is exported so admin actions like "Clear Library" can wipe the cache
// immediately after the server confirms the clear — guaranteeing the next
// seedData() call returns the truly empty list from data.db.
const CACHE_KEY = "anisaw:data-cache";
function readCache(): AppData | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AppData;
  } catch { return null; }
}
function writeCache(data: AppData) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch { /* quota */ }
}
export function clearCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
}

// v14: Reads the local-file DB info from the server via /api/db/config.
// The server always returns mode: "file" now, plus the on-disk path and
// current file size.  No network DB, no auth token — purely local info.
async function readServerDbConfig(): Promise<Partial<DatabaseConfig> & { hasToken?: boolean; tursoTokenMasked?: string; fileSizeBytes?: number }> {
  try {
    const r = await fetch("/api/db/config", { cache: "no-store" });
    if (!r.ok) return {};
    const cfg = await r.json() as { mode?: string; dbPath?: string; dbFileName?: string; fileSizeBytes?: number; tursoUrl?: string; hasToken?: boolean; tursoTokenMasked?: string; totalQuotaBytes?: number };
    return {
      mode: "File",
      dbPath: cfg.dbPath,
      dbFileName: cfg.dbFileName || "data.db",
      totalQuotaBytes: cfg.totalQuotaBytes || 5 * 1024 * 1024 * 1024,
      fileSizeBytes: cfg.fileSizeBytes
    };
  } catch {
    return {};
  }
}

async function migrateData(data: AppData): Promise<AppData> {
  // Defensive: ensure all required arrays exist so we never crash on partial data.
  const safeAnimes = Array.isArray(data?.animes) ? data.animes : [];
  const safeUsers = Array.isArray(data?.users) ? data.users : [];
  const safeCollections = Array.isArray(data?.collections) ? data.collections : [];
  const safeNews = Array.isArray(data?.news) ? data.news : starterNews;
  const migrated = {
      ...data,
      animes: safeAnimes.filter((anime) => !legacyAnimeIds.has(anime.id)),
      collections: safeCollections
        .filter((collection) => !legacyCollectionIds.has(collection.id))
        .map((collection) => ({ ...collection, animeIds: (collection.animeIds ?? []).filter((id) => !legacyAnimeIds.has(id)) })),
      sponsors: Array.isArray(data?.sponsors)
        ? data.sponsors.map((s: any) => ({
            ...s,
            // Normalize mode for legacy sponsors created before the 3-mode
            // (portrait / wide / custom) feature shipped. Anything missing
            // or unknown falls back to "portrait" so the overlay always
            // has a valid shape to render.
            mode: (s?.mode === "wide" || s?.mode === "custom") ? s.mode : "portrait",
            customWidth: typeof s?.customWidth === "number" ? s.customWidth : undefined,
            customHeight: typeof s?.customHeight === "number" ? s.customHeight : undefined,
            // Sponsor image is stored on-site under /uploads/sponsors/.
            // imageId + imageExt are persisted so the admin can keep
            // referring to the same file across edits.
            imageId: typeof s?.imageId === "string" ? s.imageId : undefined,
            imageExt: typeof s?.imageExt === "string" ? s.imageExt : undefined,
          }))
        : [],
      settings: {
        ...defaultSettings,
        ...(data.settings ?? {}),
        heroBanners: data.settings?.heroBanners ?? (data.settings?.heroBannerUrl || data.settings?.heroAnimeId ? [{ id: makeId("hero"), animeId: data.settings?.heroAnimeId ?? "", imageUrl: data.settings?.heroBannerUrl ?? "" }] : []),
        heroAutoBanners: data.settings?.heroAutoBanners ?? true,
        heroHiddenAnimeIds: data.settings?.heroHiddenAnimeIds ?? [],
        footerLinks: defaultFooterLinks.map((fallback) => data.settings?.footerLinks?.find((link) => link.id === fallback.id) ?? fallback)
      },
      ai: { ...defaultAi, ...(data.ai ?? {}) },
      ads: { ...defaultAds, ...(data.ads ?? {}) },
      database: { ...defaultDatabase, ...(data.database ?? {}) },
      discord: { ...defaultDiscord, ...(data.discord ?? {}) },
      email: { ...defaultEmail, ...(data.email ?? {}) },
      apiKeys: data.apiKeys ?? [],
      adAnalytics: { ...defaultAdAnalytics, ...(data.adAnalytics ?? {}) },
      adLogs: data.adLogs ?? [],
      auditLogs: data.auditLogs ?? [],
      unlocks: data.unlocks ?? [],
      news: safeNews.filter((article) => !legacyNewsIds.has(article.id)),
      users: safeUsers.map((user) => ({
        ...user,
        customId: user.customId ?? user.id,
        bannerSize: user.bannerSize,
        emailVerified: user.emailVerified ?? false,
        twoFactorEnabled: user.twoFactorEnabled ?? false,
        // v15: NO founder-rewrite-by-email anymore. The role stored in the
        // DB is trusted as-is. The first 2 sign-ups were already assigned
        // role='founder' by signup(); admins can promote/demote freely.
        role: String(user.role) === "user" ? "free user" as const : user.role,
        premiumGrantedAt: user.premiumGrantedAt,
        premiumExpiresAt: user.premiumExpiresAt,
        watching: (user.watching ?? []).filter((id) => !legacyAnimeIds.has(id)),
        toWatch: (user.toWatch ?? []).filter((id) => !legacyAnimeIds.has(id)),
        watched: (user.watched ?? []).filter((id) => !legacyAnimeIds.has(id)),
        favorites: user.favorites ?? [],
        watchHistory: user.watchHistory ?? []
      }))
  };
  // v15: NO founder injection. The first 2 sign-ups already get the founder
  // role from signup(). We do NOT push synthetic founder accounts here.
  return migrated;
}

// v15: createDefaultData() returns an EMPTY users array. The first 2
// sign-ups will be promoted to role='founder' automatically by signup()
// in src/App.tsx. No hardcoded founder accounts anymore.
export async function createDefaultData(): Promise<AppData> {
  const data: AppData = { animes: starterAnime, users: [], collections: starterCollections, news: starterNews, sponsors: [], settings: defaultSettings, ai: defaultAi, ads: defaultAds, database: defaultDatabase, discord: defaultDiscord, email: defaultEmail, apiKeys: [], adAnalytics: defaultAdAnalytics, adLogs: [], auditLogs: [], unlocks: [] };
  return data;
}

export type SaveResult = {
  ok: boolean;
  bytes?: number;
  error?: string;
  /** 409 — the server changed since our snapshot; caller should refresh. */
  conflict?: boolean;
  conflicts?: { entity: string; id: string }[];
  currentVersion?: string;
  /** 401 — the session is no longer valid; caller should prompt re-login. */
  authRequired?: boolean;
  /** true when the server wrote some (not all) batches — retry is safe. */
  partial?: boolean;
};

export function saveData(data: AppData, changes?: ChangeManifest): Promise<SaveResult> {
  // v14: Save everything to data.db via the Node server. No localStorage data mirror.
  // DATA-INTEGRITY RELEASE: every save carries the data version it was based
  // on (__v) and the change manifest (__changes — which rows the client
  // actually modified + their base signatures) so the server can reject
  // conflicting concurrent edits with 409 instead of silently clobbering.
  const payload: any = { ...data };
  if (data.__v !== undefined) payload.__v = data.__v;
  if (changes) payload.__changes = changes;
  return fetch("/api/data", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).then(async (r) => {
    let json: any = null;
    try { json = await r.json(); } catch { json = { ok: false, error: "Invalid server response." }; }
    if (r.status === 409) {
      return {
        ok: false,
        conflict: true,
        conflicts: json?.conflicts ?? [],
        currentVersion: json?.currentVersion,
        error: json?.error || "Data changed on the server. Please refresh and retry.",
      } as SaveResult;
    }
    if (r.status === 401) {
      return { ok: false, authRequired: true, error: json?.error || "You must be logged in to save changes." } as SaveResult;
    }
    return json as SaveResult;
  }).catch((err) => ({ ok: false, error: String(err) }) as SaveResult);
}

export function getSession(): Session | null {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) as Session : null;
}

export function setSession(session: Session | null) {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}

// ---------- Device fingerprint (v12+) ----------
// A stable hash of navigator.userAgent + screen size + timezone + language.
// Used to recognise the same browser across rehosts. Browsers do NOT expose
// MAC addresses, so we use this fingerprint as the closest equivalent.
export function getDeviceFingerprint(): string {
  // Cached — the fingerprint is stable for the lifetime of the browser
  // profile, so we compute it once and reuse.
  const cached = localStorage.getItem(FINGERPRINT_KEY);
  if (cached) return cached;
  const parts = [
    navigator.userAgent,
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    navigator.language || "",
    String(navigator.hardwareConcurrency || 0),
    String((navigator as any).deviceMemory || 0)
  ];
  // Simple synchronous hash (djb2) — good enough for fingerprinting, no
  // need for crypto here.
  let h1 = 0x811c9dc5;
  const src = parts.join("|");
  for (let i = 0; i < src.length; i++) {
    h1 ^= src.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  const fp = (h1 >>> 0).toString(16).padStart(8, "0") + "-" +
             src.length.toString(16).padStart(4, "0");
  localStorage.setItem(FINGERPRINT_KEY, fp);
  return fp;
}

export function getDeviceUserAgent(): string {
  return navigator.userAgent || "";
}

// ---------- Persistent session API (v12+) ----------

// Verify a stored session token against the server. Returns the user object
// if the session is valid, or null otherwise. Used on app load to restore
// the user's login without making them type a password again.
//
// v14 OFFLINE FIX: If the server is unreachable (network error, server
// down, etc.), we return null WITHOUT clearing the localStorage session.
// The caller (App.tsx) then falls back to the cached userId and keeps the
// user logged in. This is the "fix login (offline mode)" change: the user
// stays logged in even when the server is briefly unreachable.
export async function verifySession(): Promise<{ id: string; email: string; username: string; role: string } | null> {
  const session = getSession();
  if (!session?.token) return null;
  try {
    const r = await fetch("/api/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: session.token,
        fingerprint: session.fingerprint || getDeviceFingerprint()
      })
    });
    if (!r.ok) return null;
    const json = await r.json() as { ok: boolean; user?: { id: string; email: string; username: string; role: string } };
    if (!json.ok || !json.user) return null;
    return json.user;
  } catch {
    // Network error: server unreachable. Return null but DO NOT clear the
    // localStorage session — the caller will fall back to the cached
    // userId so the user stays logged in (offline mode).
    return null;
  }
}

// Login via the persistent-session API. Records the device, mints a token,
// stores the token in localStorage, AND tells the server to set the
// anisaw_session HttpOnly cookie. The cookie is what makes the session
// "accepted automatically" on subsequent requests — the browser sends it
// without any client-side glue code.
//
// v15: `rememberMe` controls the cookie's Max-Age.
//   true  → 30 days (cookie + DB row both expire in 30 days)
//   false → 7 days  (cookie + DB row both expire in 7 days)
// Both options persist across browser restarts so the user stays logged
// in either way. "Remember me" just makes it last longer.
export async function loginPersistent(
  email: string,
  passwordHash: string,
  rememberMe = false,
  totp = ""
): Promise<{ ok: true; user: { id: string; email: string; username: string; role: string }; expiresAt?: string } | { ok: false; error: string; twoFactorRequired?: boolean }> {
  const fingerprint = getDeviceFingerprint();
  try {
    const r = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        passwordHash,
        fingerprint,
        userAgent: getDeviceUserAgent(),
        rememberMe,
        totp
      })
    });
    const json = await r.json() as { ok: boolean; error?: string; token?: string; expiresAt?: string; twoFactorRequired?: boolean; user?: { id: string; email: string; username: string; role: string } };
    if (!json.ok || !json.token || !json.user) {
      // v27.2: the server enforces 2FA server-side and answers 401 with
      // twoFactorRequired: true — the login form asks for the code and
      // retries. (The old flow needed the TOTP secret in the browser, which
      // no longer leaves the server.)
      return { ok: false, error: json.error || "Login failed.", twoFactorRequired: json.twoFactorRequired === true };
    }
    // We still store the token in localStorage too, so verifySession() can
    // send it explicitly when the cookie isn't there yet (e.g. right after
    // login before the cookie has been set on the next request).
    setSession({ userId: json.user.id, token: json.token, fingerprint, rememberMe: Boolean(rememberMe) });
    return { ok: true, user: json.user, expiresAt: json.expiresAt };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

export async function logoutPersistent(): Promise<void> {
  const session = getSession();
  if (session?.token) {
    try {
      await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // We still send the token in the body for clients that don't have
        // the cookie yet. The server reads from EITHER the body or the
        // anisaw_session cookie.
        body: JSON.stringify({ token: session.token })
      });
    } catch { /* non-fatal */ }
  }
  setSession(null);
}

// ─────────────────────────────────────────────────────────────────────────────
//  v15: Resume-watch cookie helpers
//
//  The browser stores one cookie per anime the user has started watching:
//    anisaw_resume_<sanitizedAnimeId> = "<seasonId>|<episodeId>|<time>"
//
//  The cookie lasts 1 year and is shared across all tabs of the same
//  browser profile. When the user clicks "Watch" on an anime they've
//  already started, the app reads this cookie and jumps to the saved
//  season + episode + playback position.
//
//  These helpers ALSO work client-side only (writing the cookie directly
//  via document.cookie) so the resume feature works even when the server
//  is unreachable. The server's /api/watch/progress POST endpoint is the
//  preferred path (cross-tab + cross-device sync) but the client-side
//  fallback guarantees the cookie is always up to date.
// ─────────────────────────────────────────────────────────────────────────────

function sanitizeResumeCookieName(animeId: string): string {
  return RESUME_COOKIE_PREFIX + String(animeId || "").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
}

// Read the resume cookie value for an anime. Returns null when no cookie
// is set, otherwise { seasonId, episodeId, time }.
export function getResumeCookie(animeId: string): { seasonId: string; episodeId: string; time: number } | null {
  if (typeof document === "undefined" || !document.cookie) return null;
  const name = sanitizeResumeCookieName(animeId);
  const parts = document.cookie.split(/;\s*/);
  for (const p of parts) {
    if (!p) continue;
    const idx = p.indexOf("=");
    if (idx === -1) continue;
    const k = p.slice(0, idx).trim();
    const v = p.slice(idx + 1).trim();
    if (k === name) {
      try {
        const decoded = decodeURIComponent(v);
        const [seasonId, episodeId, timeStr] = decoded.split("|");
        return {
          seasonId: seasonId || "",
          episodeId: episodeId || "",
          time: Number(timeStr || 0) || 0
        };
      } catch { return null; }
    }
  }
  return null;
}

// Write the resume cookie directly via document.cookie. Use this when
// you need the cookie updated immediately (e.g. on tab close) without
// waiting for a server round-trip.
export function setResumeCookie(animeId: string, seasonId: string, episodeId: string, time: number): void {
  if (typeof document === "undefined") return;
  const name = sanitizeResumeCookieName(animeId);
  const value = encodeURIComponent([seasonId || "", episodeId || "", String(Math.max(0, Math.floor(time || 0)))].join("|"));
  const maxAge = 365 * 24 * 60 * 60; // 1 year
  const isHttps = typeof location !== "undefined" && location.protocol === "https:";
  const secure = isHttps ? "; Secure" : "";
  document.cookie = `${name}=${value}; Max-Age=${maxAge}; Path=/; SameSite=Lax${secure}`;
}

// Clear the resume cookie (e.g. after the user finishes the anime or
// explicitly clears their progress).
export function clearResumeCookie(animeId: string): void {
  if (typeof document === "undefined") return;
  const name = sanitizeResumeCookieName(animeId);
  document.cookie = `${name}=; Max-Age=0; Path=/; SameSite=Lax`;
}

// Save resume progress to the server. The server sets the cookie on the
// response, which means it's also synced to other tabs + other devices.
// Falls back to client-side setResumeCookie() on network error so the
// resume feature keeps working even when the server is unreachable.
export async function saveResumeToServer(animeId: string, seasonId: string, episodeId: string, time: number): Promise<void> {
  // Always update client-side first so the cookie is current even if the
  // server is slow / unreachable.
  setResumeCookie(animeId, seasonId, episodeId, time);
  try {
    await fetch("/api/watch/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ animeId, seasonId, episodeId, time })
    });
  } catch { /* non-fatal — client-side cookie is already set */ }
}

// Clear resume progress on the server (and client).
export async function clearResumeOnServer(animeId: string): Promise<void> {
  clearResumeCookie(animeId);
  try {
    await fetch("/api/watch/progress/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ animeId })
    });
  } catch { /* non-fatal */ }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Per-anime language preference cookie
//
//  Stores the user's chosen audio/subtitle language for each anime so the
//  Watch page can restore it on a later visit (alongside the episode + time
//  from the resume cookie). The cookie name is
//  `anisaw_lang_<sanitizedAnimeId>` and its value is the language string
//  (URL-encoded, e.g. "Japanese", "English", "Hindi", ...). It lives for
//  1 year and is shared across all tabs of the same browser.
//
//  Client-side only — no server sync (language is a UI preference, not
//  critical playback state). The resume cookie already handles cross-tab
//  episode/time sync via the server's /api/watch/progress endpoint.
// ─────────────────────────────────────────────────────────────────────────────
const LANG_COOKIE_PREFIX = "anisaw_lang_";

function sanitizeLangCookieName(animeId: string): string {
  return LANG_COOKIE_PREFIX + String(animeId || "").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60);
}

// Read the saved language for an anime. Returns null when no cookie is set.
export function getLanguageCookie(animeId: string): string | null {
  if (typeof document === "undefined" || !document.cookie || !animeId) return null;
  const name = sanitizeLangCookieName(animeId);
  const parts = document.cookie.split(/;\s*/);
  for (const p of parts) {
    if (!p) continue;
    const idx = p.indexOf("=");
    if (idx === -1) continue;
    const k = p.slice(0, idx).trim();
    const v = p.slice(idx + 1).trim();
    if (k === name) {
      try {
        const decoded = decodeURIComponent(v);
        return decoded || null;
      } catch { return null; }
    }
  }
  return null;
}

// Write the language preference cookie for an anime.
export function setLanguageCookie(animeId: string, language: string): void {
  if (typeof document === "undefined" || !animeId || !language) return;
  const name = sanitizeLangCookieName(animeId);
  const value = encodeURIComponent(language);
  const maxAge = 365 * 24 * 60 * 60; // 1 year
  const isHttps = typeof location !== "undefined" && location.protocol === "https:";
  const secure = isHttps ? "; Secure" : "";
  document.cookie = `${name}=${value}; Max-Age=${maxAge}; Path=/; SameSite=Lax${secure}`;
}

// Fetch the list of devices that have ever logged into the current user's
// account. Used by the user panel "Devices" section.
export async function listUserDevices(userId: string): Promise<UserDevice[]> {
  try {
    const r = await fetch(`/api/user/devices?userId=${encodeURIComponent(userId)}`, { cache: "no-store" });
    if (!r.ok) return [];
    const json = await r.json() as { ok: boolean; devices?: UserDevice[] };
    return json.ok && Array.isArray(json.devices) ? json.devices : [];
  } catch {
    return [];
  }
}

// Fetch the client's current public IP (as seen by the server).
export async function getClientIp(): Promise<string> {
  try {
    const r = await fetch("/api/user/ip", { cache: "no-store" });
    if (!r.ok) return "unknown";
    const json = await r.json() as { ok: boolean; ip?: string };
    return json.ip || "unknown";
  } catch {
    return "unknown";
  }
}

// Update the MAC address for the current device (the user types it in
// manually because browsers cannot read MAC addresses).
export async function updateDeviceMac(userId: string, mac: string): Promise<boolean> {
  try {
    const r = await fetch("/api/user/device/mac", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, fingerprint: getDeviceFingerprint(), mac })
    });
    const json = await r.json() as { ok: boolean };
    return Boolean(json.ok);
  } catch {
    return false;
  }
}

// Log out every OTHER device that has ever logged into this account.
// The current device (identified by its fingerprint) is preserved so the
// user stays logged in on this browser. Used by the Settings → Devices
// "Logout all unknown devices" button. Returns the number of sessions +
// device rows the server deleted, or -1 on failure.
//
// The frontend gates this call behind a 2FA TOTP code OR an email OTP
// before invoking it — the server itself just performs the destructive
// DELETE.
export async function revokeOtherDevices(userId: string): Promise<{ ok: boolean; revoked?: number; error?: string }> {
  try {
    const r = await fetch("/api/user/devices/logout-others", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId, fingerprint: getDeviceFingerprint() })
    });
    const json = await r.json() as { ok: boolean; revoked?: number; error?: string };
    return { ok: Boolean(json.ok), revoked: Number(json.revoked ?? 0), error: json.error };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}
