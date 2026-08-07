import { starterAnime, starterCollections, starterNews } from "./data";
import type { AdsConfig, AdAnalytics, AiConfig, DatabaseConfig, DiscordConfig, EmailConfig, FooterLink, AppData, Session, SiteSettings, User, UserDevice } from "./types";

// Session storage layout (v12+):
//   localStorage["anisaw:session"] = { userId, token, fingerprint }
// The token + fingerprint together form a persistent login that survives
// rehosts. On app load, the frontend calls /api/auth/verify with the
// token; if the token still exists in the data.db `user_sessions` table,
// the user is logged in automatically.
const SESSION_KEY = "anisaw:session";
const FINGERPRINT_KEY = "anisaw:fingerprint";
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
export const founderAccounts = [
  { email: "mdmihad929016@gmail.com", password: "PROGAMER@DUNIYAKAPAPA.COM", username: "Founder Mihad" },
  { email: "shadowpeakkk929016@gmail.com", password: "SHADOWPEAK@DUNIYAKAPAPA.COM", username: "Founder ShadowPeak" }
] as const;
export const adminEmail = founderAccounts[0].email;
export const adminPassword = founderAccounts[0].password;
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
  faviconUrl: "",
  appIconUrl: "",
  heroBannerUrl: "",
  heroAnimeId: "",
  heroBannerSize: "leaderboard",
  heroBrightness: 68,
  heroRotationSeconds: 4,
  heroBanners: [],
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

export function gravatar(email: string) {
  const hash = fallbackHash(email.trim().toLowerCase());
  return `https://www.gravatar.com/avatar/${hash}?d=identicon&s=160`;
}

// v13: Helper — merge server data with cache so empty arrays from the server
// never overwrite cached data the user already saw. This is the core fix for
// "refresh shows no anime / no account".
function mergeWithCache(server: AppData, cached: AppData | null): AppData {
  if (!cached) return server;
  // For every array field: if the server returned an empty array but the
  // cache has data, keep the cache. Otherwise use the server data.
  // This handles transient DB connection drops where the DB returns empty
  // results while reconnecting.
  const useCacheIfEmpty = (serverArr: any[] | undefined, cachedArr: any[] | undefined) =>
    (serverArr && serverArr.length > 0) ? serverArr : (cachedArr && cachedArr.length > 0 ? cachedArr : (serverArr || []));

  return {
    ...server,
    animes:      useCacheIfEmpty(server.animes,      cached.animes),
    users:       useCacheIfEmpty(server.users,       cached.users),
    collections: useCacheIfEmpty(server.collections, cached.collections),
    news:        useCacheIfEmpty(server.news,        cached.news),
    sponsors:    useCacheIfEmpty(server.sponsors,    cached.sponsors),
    apiKeys:     useCacheIfEmpty(server.apiKeys,     cached.apiKeys),
    adLogs:      useCacheIfEmpty(server.adLogs,      cached.adLogs),
    auditLogs:   useCacheIfEmpty(server.auditLogs,   cached.auditLogs),
    unlocks:     useCacheIfEmpty(server.unlocks,     cached.unlocks),
  };
}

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

export async function seedData(): Promise<AppData> {
  // v14: The local file data.db is the single source of truth.  We still
  // keep a tiny localStorage cache ("anisaw:data-cache") so the page
  // renders instantly on refresh and survives a brief server hiccup —
  // but every successful /api/data call OVERWRITES the cache with what
  // data.db returned, so DB changes propagate to the website on the
  // next read.
  const cached = readCache();

  // Read the live server DB info (just for the admin panel — file path,
  // size, etc.).  Always returns mode: "file" now.
  const cfgData = await readServerDbConfig();

  try {
    const response = await fetchWithRetry("/api/data", { cache: "no-store" }, 3, 400);

    if (response.ok) {
      const serverData = await response.json() as AppData;
      const migrated = await migrateData(serverData);

      // Overwrite database config with the live server info so the admin
      // panel always shows the real file path / size.
      migrated.database = {
        mode: "File",
        dbPath: cfgData.dbPath,
        dbFileName: cfgData.dbFileName || "data.db",
        tursoUrl: "",
        tursoToken: "",
        totalQuotaBytes: cfgData.totalQuotaBytes || migrated.database?.totalQuotaBytes || 5 * 1024 * 1024 * 1024
      };

      // v13: CRITICAL FIX — never let empty server data overwrite cached
      // data. If data.db temporarily returned empty arrays (cold start,
      // file lock, partial read), keep the cached arrays for every section.
      const merged = mergeWithCache(migrated, cached);

      writeCache(merged);
      return merged;
    }

    if (response.status === 404) {
      // DB is connected but has no data yet. v13: DO NOT save defaults to
      // the DB automatically — that was the old behaviour and it caused
      // real user data to be wiped when the DB had a transient empty
      // moment. Just return cached data (or defaults for display only).
      if (cached?.animes?.length || cached?.users?.length) {
        cached.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
        return cached;
      }
      // No cache and no DB data — return defaults for DISPLAY ONLY.
      // The user can click "Initialize Database" in admin to seed defaults
      // to the DB explicitly. We do NOT call saveData() here.
      const data = await createDefaultData();
      data.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      writeCache(data);
      return data;
    }

    // Other errors (503 DB not connecting, 500 server error, etc.):
    // Return cached data if available, otherwise defaults.
    console.warn(`seedData: /api/data returned ${response.status}, using cache.`);
    if (cached) {
      cached.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      return cached;
    }
    const defaults = await createDefaultData();
    defaults.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
    return defaults;
  } catch (err) {
    // Network error (server down, etc.): return cached data if available.
    console.warn("seedData: network error, using cache.", err);
    if (cached) {
      cached.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
      return cached;
    }
    const defaults = await createDefaultData();
    defaults.database = { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: cfgData.totalQuotaBytes || 5 * 1024 * 1024 * 1024 };
    return defaults;
  }
}

// v12.3: Cache helpers — store the last known AppData in localStorage so
// the page renders instantly on refresh and never shows empty state during
// a slow DB reconnect.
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
      sponsors: Array.isArray(data?.sponsors) ? data.sponsors : [],
      settings: {
        ...defaultSettings,
        ...(data.settings ?? {}),
        heroBanners: data.settings?.heroBanners ?? (data.settings?.heroBannerUrl || data.settings?.heroAnimeId ? [{ id: makeId("hero"), animeId: data.settings?.heroAnimeId ?? "", imageUrl: data.settings?.heroBannerUrl ?? "" }] : []),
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
      users: safeUsers.map((user) => founderAccounts.some((founder) => founder.email === user.email.toLowerCase())
        ? { ...user, customId: user.customId ?? user.id, bannerSize: user.bannerSize ?? "wide", emailVerified: user.emailVerified ?? true, twoFactorEnabled: user.twoFactorEnabled ?? false, role: "founder" as const, watching: (user.watching ?? []).filter((id) => !legacyAnimeIds.has(id)), toWatch: (user.toWatch ?? []).filter((id) => !legacyAnimeIds.has(id)), watched: (user.watched ?? []).filter((id) => !legacyAnimeIds.has(id)), favorites: user.favorites ?? [], watchHistory: user.watchHistory ?? [] }
        : { ...user, customId: user.customId ?? user.id, bannerSize: user.bannerSize, emailVerified: user.emailVerified ?? false, twoFactorEnabled: user.twoFactorEnabled ?? false, role: String(user.role) === "user" ? "free user" as const : user.role, premiumGrantedAt: user.premiumGrantedAt, premiumExpiresAt: user.premiumExpiresAt, watching: (user.watching ?? []).filter((id) => !legacyAnimeIds.has(id)), toWatch: (user.toWatch ?? []).filter((id) => !legacyAnimeIds.has(id)), watched: (user.watched ?? []).filter((id) => !legacyAnimeIds.has(id)), favorites: user.favorites ?? [], watchHistory: user.watchHistory ?? [] })
  };
  for (const founder of founderAccounts) {
    if (!migrated.users.some((user) => user.email.toLowerCase() === founder.email)) {
      migrated.users.push({
        id: makeId("user"),
        customId: founder.username.toLowerCase().replaceAll(" ", "-"),
        email: founder.email,
        username: founder.username,
        role: "founder",
        passwordHash: await sha256(founder.password),
        emailVerified: true,
        twoFactorEnabled: false,
        avatarUrl: gravatar(founder.email),
        bannerSize: "wide",
        watching: [],
        toWatch: [],
        watched: [],
        favorites: [],
        watchHistory: []
      });
    }
  }
  return migrated;
}

export async function createDefaultData(): Promise<AppData> {
  const users: User[] = await Promise.all(founderAccounts.map(async (founder, index) => ({
    id: index === 0 ? "founder" : makeId("user"),
    customId: founder.username.toLowerCase().replaceAll(" ", "-"),
    email: founder.email,
    username: founder.username,
    role: "founder",
    passwordHash: await sha256(founder.password),
    emailVerified: true,
    twoFactorEnabled: false,
    avatarUrl: gravatar(founder.email),
    bannerSize: "wide",
    watching: [],
    toWatch: [],
    watched: [],
    favorites: [],
    watchHistory: []
  })));
  const data: AppData = { animes: starterAnime, users, collections: starterCollections, news: starterNews, sponsors: [], settings: defaultSettings, ai: defaultAi, ads: defaultAds, database: defaultDatabase, discord: defaultDiscord, email: defaultEmail, apiKeys: [], adAnalytics: defaultAdAnalytics, adLogs: [], auditLogs: [], unlocks: [] };
  return data;
}

export function saveData(data: AppData): Promise<{ ok: boolean; bytes?: number; error?: string }> {
  // v14: Save everything to data.db via the Node server. No localStorage data mirror.
  // Returns a promise so callers (e.g. Ani Ai) can await and report real success/failure.
  return fetch("/api/data", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  }).then((r) => r.json()).then((json) => json as { ok: boolean; bytes?: number; error?: string }).catch((err) => ({ ok: false, error: String(err) }));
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
// stores the token in localStorage, and returns the user object on success.
export async function loginPersistent(
  email: string,
  passwordHash: string
): Promise<{ ok: true; user: { id: string; email: string; username: string; role: string } } | { ok: false; error: string }> {
  const fingerprint = getDeviceFingerprint();
  try {
    const r = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        passwordHash,
        fingerprint,
        userAgent: getDeviceUserAgent()
      })
    });
    const json = await r.json() as { ok: boolean; error?: string; token?: string; user?: { id: string; email: string; username: string; role: string } };
    if (!json.ok || !json.token || !json.user) {
      return { ok: false, error: json.error || "Login failed." };
    }
    setSession({ userId: json.user.id, token: json.token, fingerprint });
    return { ok: true, user: json.user };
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
        body: JSON.stringify({ token: session.token })
      });
    } catch { /* non-fatal */ }
  }
  setSession(null);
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
