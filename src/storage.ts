import { starterAnime, starterCollections, starterNews } from "./data";
import type { AdsConfig, AdAnalytics, AiConfig, DatabaseConfig, DiscordConfig, EmailConfig, FooterLink, AppData, Session, SiteSettings, User } from "./types";

const DATA_KEY = "anisaw:data";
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
  mongoUri: "",
  databaseName: "",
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

export async function seedData(): Promise<AppData> {
  try {
    const response = await fetch("/api/data", { cache: "no-store" });
    if (response.ok) {
      const serverData = await response.json() as AppData;
      localStorage.setItem(DATA_KEY, JSON.stringify(serverData));
      return migrateData(serverData);
    }
  } catch {}
  const found = localStorage.getItem(DATA_KEY);
  if (found) {
    const migrated = await migrateData(JSON.parse(found) as AppData);
    saveData(migrated);
    return migrated;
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
      database: { ...defaultDatabase, ...(data.database ?? {}) },
      discord: { ...defaultDiscord, ...(data.discord ?? {}) },
      email: { ...defaultEmail, ...(data.email ?? {}) },
      apiKeys: data.apiKeys ?? [],
      adAnalytics: { ...defaultAdAnalytics, ...(data.adAnalytics ?? {}) },
      adLogs: data.adLogs ?? [],
      auditLogs: data.auditLogs ?? [],
      unlocks: data.unlocks ?? [],
      news: (data.news ?? starterNews).filter((article) => !legacyNewsIds.has(article.id)),
      users: data.users.map((user) => founderAccounts.some((founder) => founder.email === user.email.toLowerCase())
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
  const data: AppData = { animes: starterAnime, users, collections: starterCollections, news: starterNews, settings: defaultSettings, ai: defaultAi, ads: defaultAds, database: defaultDatabase, discord: defaultDiscord, email: defaultEmail, apiKeys: [], adAnalytics: defaultAdAnalytics, adLogs: [], auditLogs: [], unlocks: [] };
  return data;
}

export function saveData(data: AppData) {
  localStorage.setItem(DATA_KEY, JSON.stringify(data));
  fetch("/api/data", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }).catch(() => {});
}

export function getSession(): Session | null {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? JSON.parse(raw) as Session : null;
}

export function setSession(session: Session | null) {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else localStorage.removeItem(SESSION_KEY);
}
