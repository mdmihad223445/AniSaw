import type { AdsConfig, AdAnalytics, AiConfig, DatabaseConfig, DiscordConfig, EmailConfig, FooterLink, AppData, Session, SiteSettings, User } from "./types";

const DATA_KEY = "anisaw:data";
const DATA_BACKUP_KEY = "anisaw:data:backup";
const SESSION_KEY = "anisaw:session";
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
  { email: "mdmihad929016@gmail.com", password: "prOgAmEer@&$_2", username: "Founder Mihad" },
  { email: "shadowpeakkk929016@gmail.com", password: "Shadowisthebiggestgayofalltime", username: "Founder ShadowPeak" }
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
  footerLinks: defaultFooterLinks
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
  mode: "LocalStorage",
  mongoHost: "cluster0.fopxnwe.mongodb.net",
  mongoUsername: "shadabkan76_db_user",
  mongoPassword: "",
  databaseName: "anisaw",
  collectionPrefix: "anisaw"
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

function parseLegacyMongoUri(uri?: string) {
  if (!uri || !uri.startsWith("mongodb+srv://")) return null;
  try {
    const cleaned = uri.replace("mongodb+srv://", "");
    const [creds, hostPart] = cleaned.split("@");
    const [username = "", password = ""] = creds.split(":");
    const host = hostPart?.split("/")[0]?.split("?")[0] || defaultDatabase.mongoHost;
    return {
      mongoHost: host,
      mongoUsername: decodeURIComponent(username || defaultDatabase.mongoUsername),
      mongoPassword: decodeURIComponent(password || "")
    };
  } catch {
    return null;
  }
}

function episodeCount(data: AppData) {
  return (data.animes ?? []).reduce((total, anime) =>
    total + (anime.seasons ?? []).reduce((seasonTotal, season) =>
      seasonTotal + (season.parts ?? []).reduce((partTotal, part) => partTotal + (part.episodes ?? []).length, 0), 0), 0);
}

function dataScore(data: AppData | null) {
  if (!data) return -1;
  const settings = data.settings ?? defaultSettings;
  const discord = data.discord ?? defaultDiscord;
  const email = data.email ?? defaultEmail;
  const ads = data.ads ?? defaultAds;
  const database = data.database ?? defaultDatabase;
  const ai = data.ai ?? defaultAi;
  const nonFounderUsers = (data.users ?? []).filter((user) => !founderAccounts.some((founder) => founder.email === user.email.toLowerCase())).length;
  const customSettings =
    settings.siteName !== defaultSettings.siteName ||
    settings.faviconUrl ||
    settings.appIconUrl ||
    settings.heroBanners?.length ||
    settings.heroBannerUrl ||
    settings.footerLinks?.some((link) => link.enabled || link.url) ||
    settings.termsText !== defaultSettings.termsText;
  return (data.animes ?? []).length * 1000
    + episodeCount(data) * 100
    + (data.collections ?? []).length * 150
    + (data.news ?? []).length * 80
    + nonFounderUsers * 60
    + ((data.apiKeys ?? []).length * 60)
    + ((data.auditLogs ?? []).length > 0 ? 40 : 0)
    + (customSettings ? 500 : 0)
    + (discord.enabled || discord.botToken || discord.channelId || discord.messageTemplate !== defaultDiscord.messageTemplate ? 500 : 0)
    + (email.enabled || email.smtpHost || email.smtpUser ? 400 : 0)
    + (ads.enabled || ads.providerScript || ads.rewardedUnitId ? 300 : 0)
    + (database.mode === "MongoDB" || database.mongoHost || database.mongoUsername || database.mongoPassword ? 300 : 0)
    + (ai.openRouterKey ? 300 : 0);
}

function chooseBestData(candidates: AppData[]) {
  return candidates
    .filter(Boolean)
    .sort((a, b) => dataScore(b) - dataScore(a) || (b._savedAt ?? 0) - (a._savedAt ?? 0))[0];
}

export async function seedData(): Promise<AppData> {
  const found = localStorage.getItem(DATA_KEY);
  const backup = localStorage.getItem(DATA_BACKUP_KEY);
  const localData = found ? await migrateData(JSON.parse(found) as AppData) : null;
  const backupData = backup ? await migrateData(JSON.parse(backup) as AppData) : null;
  try {
    const response = await fetch("/api/data", { cache: "no-store" });
    if (response.ok) {
      const serverData = await migrateData(await response.json() as AppData);
      const chosen = chooseBestData([serverData, localData, backupData].filter(Boolean) as AppData[]);
      localStorage.setItem(DATA_KEY, JSON.stringify(chosen));
      localStorage.setItem(DATA_BACKUP_KEY, JSON.stringify(chosen));
      if (dataScore(chosen) > dataScore(serverData) || (chosen._savedAt ?? 0) > (serverData._savedAt ?? 0)) saveData(chosen);
      return chosen;
    }
  } catch {}
  const fallback = chooseBestData([localData, backupData].filter(Boolean) as AppData[]);
  if (fallback) {
    saveData(fallback);
    return fallback;
  }
  const data = await createDefaultData();
  saveData(data);
  return data;
}

async function migrateData(data: AppData): Promise<AppData> {
  const migrated = {
      ...data,
      animes: (data.animes ?? []).filter((anime) => !legacyAnimeIds.has(anime.id)),
      collections: (data.collections ?? [])
        .filter((collection) => !legacyCollectionIds.has(collection.id))
        .map((collection) => ({ ...collection, animeIds: collection.animeIds.filter((id) => !legacyAnimeIds.has(id)) })),
      settings: {
        ...defaultSettings,
        ...(data.settings ?? {}),
        heroBanners: data.settings?.heroBanners ?? (data.settings?.heroBannerUrl || data.settings?.heroAnimeId ? [{ id: makeId("hero"), animeId: data.settings?.heroAnimeId ?? "", imageUrl: data.settings?.heroBannerUrl ?? "" }] : []),
        footerLinks: defaultFooterLinks.map((fallback) => data.settings?.footerLinks?.find((link) => link.id === fallback.id) ?? fallback)
      },
      ai: { ...defaultAi, ...(data.ai ?? {}) },
      ads: { ...defaultAds, ...(data.ads ?? {}) },
      database: {
        ...defaultDatabase,
        ...(data.database ?? {}),
        ...(parseLegacyMongoUri((data.database as any)?.mongoUri) ?? {}),
        databaseName: data.database?.databaseName || defaultDatabase.databaseName,
        collectionPrefix: data.database?.collectionPrefix || defaultDatabase.collectionPrefix
      },
      discord: { ...defaultDiscord, ...(data.discord ?? {}) },
      email: { ...defaultEmail, ...(data.email ?? {}) },
      apiKeys: data.apiKeys ?? [],
      adAnalytics: { ...defaultAdAnalytics, ...(data.adAnalytics ?? {}) },
      adLogs: data.adLogs ?? [],
      auditLogs: data.auditLogs ?? [],
      unlocks: data.unlocks ?? [],
      news: (data.news ?? []).filter((article) => !legacyNewsIds.has(article.id)),
      users: (data.users ?? []).map((user) => founderAccounts.some((founder) => founder.email === user.email.toLowerCase())
        ? { ...user, customId: user.customId ?? user.id, bannerSize: user.bannerSize ?? "wide", emailVerified: user.emailVerified ?? true, twoFactorEnabled: user.twoFactorEnabled ?? false, role: "founder" as const, watching: user.watching.filter((id) => !legacyAnimeIds.has(id)), toWatch: user.toWatch.filter((id) => !legacyAnimeIds.has(id)), watched: user.watched.filter((id) => !legacyAnimeIds.has(id)), favorites: user.favorites ?? [], watchHistory: user.watchHistory ?? [] }
        : { ...user, customId: user.customId ?? user.id, bannerSize: user.bannerSize, emailVerified: user.emailVerified ?? false, twoFactorEnabled: user.twoFactorEnabled ?? false, role: String(user.role) === "user" ? "free user" as const : user.role, watching: user.watching.filter((id) => !legacyAnimeIds.has(id)), toWatch: user.toWatch.filter((id) => !legacyAnimeIds.has(id)), watched: user.watched.filter((id) => !legacyAnimeIds.has(id)), favorites: user.favorites ?? [], watchHistory: user.watchHistory ?? [] })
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

async function createDefaultData(): Promise<AppData> {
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
  const data: AppData = { animes: [], users, collections: [], news: [], settings: defaultSettings, ai: defaultAi, ads: defaultAds, database: defaultDatabase, discord: defaultDiscord, email: defaultEmail, apiKeys: [], adAnalytics: defaultAdAnalytics, adLogs: [], auditLogs: [], unlocks: [] };
  return data;
}

export function saveData(data: AppData) {
  const previous = localStorage.getItem(DATA_KEY);
  if (previous) {
    try {
      const previousData = JSON.parse(previous) as AppData;
      if (dataScore(previousData) >= dataScore(data)) localStorage.setItem(DATA_BACKUP_KEY, previous);
    } catch {}
  }
  const stamped: AppData = { ...data, _savedAt: Date.now() };
  localStorage.setItem(DATA_KEY, JSON.stringify(stamped));
  localStorage.setItem(DATA_BACKUP_KEY, JSON.stringify(stamped));
  fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(stamped) }).catch(() => {});
  return stamped;
}

export function getSession(): Session | null {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) as Session : null;
}

export function setSession(session: Session | null) {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}
