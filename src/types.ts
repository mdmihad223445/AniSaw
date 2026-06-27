export type LanguageOption =
  | "Hindi"
  | "Bangla"
  | "Hindi fan dub"
  | "Bangla fan dub"
  | "Japanese"
  | "English";

export type EpisodeSource = {
  language: LanguageOption;
  kind: "external" | "file" | "hls";
  url: string;
  quality?: string;
  fileName?: string;
  subtitles?: SubtitleTrack[];
};

export type SubtitleTrack = {
  label: string;
  language: string;
  url: string;
};

export type Episode = {
  id: string;
  title: string;
  number: number;
  synopsis: string;
  sources: EpisodeSource[];
};

export type Part = {
  id: string;
  title: string;
  episodes: Episode[];
};

export type Season = {
  id: string;
  title: string;
  number: number;
  parts: Part[];
};

export type Anime = {
  id: string;
  anilistId?: string;
  malId?: string;
  format: "TV" | "MOVIE" | "OVA" | "ONA" | "SPECIAL";
  season?: "WINTER" | "SPRING" | "SUMMER" | "FALL" | "";
  seasonYear?: number;
  parentSeriesId?: string;
  title: string;
  year: number;
  studio?: string;
  genre: string;
  genres: string[];
  tags: string[];
  rating: number;
  status: string;
  poster: string;
  banner: string;
  synopsis: string;
  staff?: AnimeCredit[];
  characters?: AnimeCredit[];
  seasons: Season[];
};

export type AnimeCredit = {
  id?: string;
  name: string;
  nativeName?: string;
  role?: string;
  image?: string;
  description?: string;
  siteUrl?: string;
  priority?: number;
};

export type User = {
  id: string;
  customId?: string;
  email: string;
  username: string;
  fullName?: string;
  role: UserRole;
  passwordHash: string;
  emailVerified?: boolean;
  twoFactorEnabled?: boolean;
  twoFactorSecret?: string;
  avatarUrl?: string;
  bannerUrl?: string;
  bannerSize?: "compact" | "wide" | "cinema" | "full";
  watching: string[];
  toWatch: string[];
  watched: string[];
  favorites: string[];
  watchHistory: WatchHistoryItem[];
  following?: string[];
  followers?: string[];
};

export type UserRole = "founder" | "co-founder" | "owner" | "admin" | "staff" | "premium user" | "free user";

export type WatchHistoryItem = {
  animeId: string;
  episodeId: string;
  progress: number;
  duration: number;
  completed: boolean;
  updatedAt: string;
};

export type Collection = {
  id: string;
  title: string;
  description: string;
  animeIds: string[];
  // ID of the user who created this collection. Collections are private to
  // their owner — they only appear in the owner's Collections page and Home.
  // Other users can only view a collection via its share link (/collection/:id).
  ownerId?: string;
};

export type SiteSettings = {
  siteName: string;
  siteNameColor: string;
  accentColor: string;
  faviconUrl: string;
  appIconUrl: string;
  heroBannerUrl: string;
  heroAnimeId: string;
  heroBannerSize: "leaderboard" | "large-rectangle" | "large-mobile" | "half-page" | "medium-rectangle";
  heroBrightness: number;
  heroRotationSeconds: number;
  heroBanners: HeroBanner[];
  termsText: string;
  footerText: string;
  footerLinks: FooterLink[];
  // ─── Non-color theme configuration (no color pickers) ────────────
  layoutDensity: "compact" | "comfortable" | "spacious";
  cardCornerRadius: "sharp" | "rounded" | "soft" | "pill";
  cardShadow: "none" | "subtle" | "medium" | "strong";
  gridColumnsDesktop: 4 | 5 | 6 | 7;
  showRatingBadge: boolean;
  showYearOnCards: boolean;
  defaultCatalogSort: "rating" | "year" | "title";
  animationSpeed: "instant" | "fast" | "normal" | "slow";
  episodeListStyle: "list" | "grid";
  heroOverlayStyle: "gradient" | "solid" | "vignette" | "none";
  fontFamily: "DM Sans" | "Inter" | "Poppins" | "System UI";
  headingFontFamily: "Playfair Display" | "DM Serif Display" | "Inter" | "System UI";
};

export type HeroBanner = {
  id: string;
  animeId: string;
  imageUrl: string;
};

export type FooterLink = {
  id: "discord" | "telegram" | "instagram" | "youtube" | "facebook";
  label: string;
  url: string;
  enabled: boolean;
};

export type NewsArticle = {
  id: string;
  title: string;
  time: string;
  image: string;
  body: string[];
  pinned?: boolean;
};

export type Session = {
  userId: string;
};

export type AppData = {
  animes: Anime[];
  users: User[];
  collections: Collection[];
  news: NewsArticle[];
  ai: AiConfig;
  ads: AdsConfig;
  database: DatabaseConfig;
  discord: DiscordConfig;
  email: EmailConfig;
  apiKeys: ApiKeyConfig[];
  adAnalytics: AdAnalytics;
  adLogs: AdLog[];
  auditLogs: AuditLog[];
  unlocks: UnlockSession[];
  settings: SiteSettings;
};

export type AiConfig = {
  openRouterKey: string;
  model: string;
  systemPrompt: string;
};

export type AdsConfig = {
  enabled: boolean;
  provider: "Google Ad Manager" | "Adsterra" | "Monetag" | "PropellerAds" | "Unity Ads" | "AppLovin" | "IronSource" | "Vungle" | "Start.io";
  providerScript: string;
  rewardedUnitId: string;
  adsBeforeEpisode: number;
  antiAdblock: boolean;
};

export type AdAnalytics = {
  totalViews: number;
  rewardedCompletions: number;
  failedCompletions: number;
  revenueEstimate: number;
  rpm: number;
};

export type AdLog = {
  id: string;
  userId: string;
  animeId: string;
  episodeId: string;
  provider: AdsConfig["provider"];
  completed: boolean;
  watchedSeconds: number;
  createdAt: string;
};

export type UnlockSession = {
  id: string;
  userId: string;
  animeId: string;
  episodeId: string;
  unlockedAt: string;
};

export type DatabaseConfig = {
  mode: "Turso";
  tursoUrl: string;
  tursoToken: string;
  totalQuotaBytes: number;
};

export type EmailConfig = {
  enabled: boolean;
  fromEmail: string;
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPassword: string;
  requireOtp: boolean;
};

export type DiscordConfig = {
  enabled: boolean;
  botToken: string;
  botName: string;
  displayName: string;
  botStatus: "online" | "idle" | "dnd" | "invisible";
  customRpEnabled: boolean;
  customRpDetails: string;
  statusText: string;
  bio: string;
  pronouns: string;
  avatarUrl: string;
  bannerUrl: string;
  channelId: string;
  roleId: string;
  messageTemplate: string;
  announceNewAnime: boolean;
  announceNewEpisode: boolean;
  mentionRoleOnAnime: boolean;
  mentionRoleOnEpisode: boolean;
  embedColor: string;
  includePoster: boolean;
  includeEpisodeLink: boolean;
  lastStatus?: string;
};

export type AuditAction =
  | "user:create" | "user:edit" | "user:delete"
  | "anime:create" | "anime:edit" | "anime:delete"
  | "news:create" | "news:edit" | "news:delete"
  | "settings:edit" | "discord:edit" | "email:edit"
  | "api:create" | "api:delete"
  | "ai:command";

export type AuditLog = {
  id: string;
  actorId: string;
  actorEmail: string;
  actorUsername: string;
  actorAvatar?: string;
  actorRole: UserRole;
  action: AuditAction;
  target: string;
  details: string;
  createdAt: string;
};

export type ApiPermission =
  | "anime:create" | "anime:read" | "anime:edit" | "anime:delete"
  | "user:create" | "user:read" | "user:edit" | "user:delete"
  | "news:create" | "news:read" | "news:edit" | "news:delete"
  | "collections:read";

export type ApiKeyConfig = {
  id: string;
  name: string;
  key: string;
  permissions: ApiPermission[];
  createdAt: string;
};
