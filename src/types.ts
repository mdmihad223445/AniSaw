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
  // Optional MAL/AniList IDs for this specific part. Set by the MegaPlay
  // importer (server/lib/importer.js) when a TV season is officially split
  // into multiple Parts/Cours (e.g. "Attack on Titan: Final Season Part 2",
  // "Dr. Stone: New World Part 2"). Each Part corresponds to a distinct
  // AniList entry with its own MAL ID, so storing the per-part MAL ID lets
  // updateAnime() re-probe each part independently for new episodes.
  //
  // When undefined (legacy imports, admin-authored parts, single-part
  // seasons), the parent Season's malId is used as fallback.
  malId?: string;
  anilistId?: string;
};

export type Season = {
  id: string;
  // Human-readable label. For imported multi-season TV series this is always
  // "Season N" (clean — no anime title prefix). The Watch page's Season
  // Selector renders `Season {number}` + optional `arcName` on two lines.
  title: string;
  number: number;
  // Optional MAL/AniList IDs for this specific season. Set by the MegaPlay
  // importer so multi-season anime can be re-probed per-season and so the
  // frontend merge logic can detect duplicate seasons by MAL ID.
  malId?: string;
  anilistId?: string;
  // Optional arc name (e.g. "Mugen Train Arc", "East Blue", "Final Season").
  // When set, the Watch page's Season Selector shows it on a second line
  // underneath "Season N". When empty, only "Season N" is shown.
  // Populated by the Ani AI importer (server/lib/importer.js) at import
  // time by extracting the arc name from each TV sequel's full AniList
  // title — e.g. "Demon Slayer: Kimetsu no Yaiba Mugen Train Arc" with
  // base title "Demon Slayer: Kimetsu no Yaiba" → arcName = "Mugen Train Arc".
  // The frontend NEVER generates arc names — it only renders what the
  // importer produced.
  arcName?: string;
  parts: Part[];
};

export type Anime = {
  id: string;
  anilistId?: string;
  malId?: string;
  // Media format. Sourced from AniList's `format` field at import time:
  //   TV       — broadcast television series (these populate the Season Selector)
  //   MOVIE    — theatrical / direct-to-video films (standalone catalog entries)
  //   OVA      — Original Video Animation (standalone catalog entries)
  //   ONA      — Original Net Animation (standalone catalog entries)
  //   SPECIAL  — special episodes, recaps, DVD extras (standalone catalog entries)
  // AniList also exposes a MUSIC format (music videos) — the importer treats
  // it the same as SPECIAL. "Recap" and "Spin-off" are not AniList formats —
  // recaps are classified as SPECIAL, and spin-offs are detected via the
  // AniList relation type (SPIN_OFF) during franchise BFS. All non-TV formats
  // are stored as standalone Anime records with `parentSeriesId` pointing back
  // to the TV series — they NEVER appear inside a TV series' Season Selector.
  format: "TV" | "MOVIE" | "OVA" | "ONA" | "SPECIAL";
  season?: "WINTER" | "SPRING" | "SUMMER" | "FALL" | "";
  seasonYear?: number;
  // ID of the parent TV series when this anime is a MOVIE / OVA / ONA /
  // SPECIAL discovered during a TV-series import. Set by the Ani AI
  // importer (server/lib/importer.js) so the frontend can group franchise
  // entries together (Netflix-style "Movies in this franchise" rail).
  // Undefined for TV series themselves and for standalone imports (e.g.
  // "add mugen train" with no TV series in the search results).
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

// v17: Expanded AnimeCredit type — mirrors ALL fields AniList exposes for
// characters and staff. The database stores these as JSON in the `animes`
// table's `staff` / `characters` TEXT columns (SQLite TEXT can hold up to
// 1GB, so there's no truncation risk). Older code only stored
// {id, name, nativeName, role, image, description, siteUrl} — losing
// gender, age, favourites, bloodType, dates, alternativeNames, etc.
// All optional fields stay optional for backwards-compat with existing
// DB rows that were written before v17.
//
// NOTE on AniList's schema differences:
//   - Character type has: id, name, image, description, gender, dateOfBirth,
//     age, bloodType, siteUrl, favourites. NO dateOfDeath, yearsActive,
//     homeTown, primaryOccupations (those are Staff-only).
//   - Staff type has all of the above PLUS dateOfDeath, yearsActive,
//     homeTown, primaryOccupations.
//   - Voice actors are Staff nodes, so they have ALL Staff fields.
//     The voiceActor* fields below mirror the staff fields.
export type AnimeCredit = {
  id?: string;
  // AniList's numeric ID for this character/staff node. Stored as a string
  // so it survives JSON serialization without losing precision.
  anilistId?: string;
  name: string;
  nativeName?: string;
  // AniList exposes alternative names (e.g. "Monkey D. Luffy" might have
  // ["Luffy", "Straw Hat"] as alternatives).
  alternativeNames?: string[];
  role?: string;
  image?: string;
  // Full description (HTML stripped). v17: NO truncation — the old
  // compactDescription() sliced to 220 chars, silently discarding ~80%
  // of every bio. Now we store the full text.
  description?: string;
  siteUrl?: string;
  // Demographic metadata (AniList exposes these for characters + staff).
  gender?: string;
  age?: string;
  bloodType?: string;
  dateOfBirth?: string;  // ISO date "YYYY-MM-DD" (partial if month/day unknown)
  // Staff-only field (AniList's Character type does NOT have dateOfDeath).
  // For characters, this is undefined. For staff, it's the death date.
  dateOfDeath?: string;
  // Favourites count on AniList (how many users favourited this character/staff).
  favourites?: number;
  // Staff-only fields (undefined for characters).
  yearsActive?: number[];  // e.g. [2010, 2024]
  homeTown?: string;
  primaryOccupations?: string[];  // e.g. ["Director", "Storyboard Artist"]
  // Character-only: voice actor details (English preferred, Japanese fallback).
  // The VA is a Staff node, so these mirror the staff fields above.
  voiceActorId?: string;
  voiceActorAnilistId?: string;
  voiceActorName?: string;
  voiceActorNativeName?: string;
  voiceActorImage?: string;
  voiceActorLanguage?: string;  // "English" | "Japanese" | etc.
  voiceActorSiteUrl?: string;
  voiceActorGender?: string;
  voiceActorDescription?: string;
  voiceActorFavourites?: number;
  voiceActorDateOfBirth?: string;
  voiceActorDateOfDeath?: string;
  voiceActorYearsActive?: number[];
  voiceActorHomeTown?: string;
  voiceActorPrimaryOccupations?: string[];
  // Legacy: MAL sync sets this for sorting (higher = more popular).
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
  // ─── Premium role time management ─────────────────────────────────
  // ISO timestamp (UTC) of when the user was granted the "premium user" role.
  // Set by the admin panel when the role is changed to "premium user".
  // Cleared when the role is changed to anything else.
  premiumGrantedAt?: string;
  // ISO timestamp (UTC) of when the premium role expires. When the current
  // time passes this timestamp, the user is automatically reverted to the
  // "free user" role. The expiry check happens on every /api/data read on
  // the server (so expiry fires even if the user never logs in) AND on
  // every app load on the client (so the UI updates immediately).
  premiumExpiresAt?: string;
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
  // ─── v26 THEME CUSTOMIZATION ────────────────────────────────────────
  // Separate, admin-tunable colors. All optional — every one falls back to
  // the site's stock look when unset, so old installs keep their appearance.
  buttonColor?: string;      // primary button background (falls back to white)
  textColor?: string;        // general text color (falls back to #f0f0f0)
  navActiveColor?: string;   // nav tab highlight / active color (falls back to #ffffff)
  navBgColor?: string;       // navigation bar background color (hex; default #000000)
  navOpacity?: number;       // navigation bar opacity 0-100 (0 = transparent, 100 = solid; default 62)
  faviconUrl: string;
  appIconUrl: string;
  // Wide brand logo (icon + name combined). When set, the navbar HIDES the
  // text site name and renders this image instead. Clicking the logo always
  // navigates to the home page.
  siteLogoUrl: string;
  heroBannerUrl: string;
  heroAnimeId: string;
  heroBannerSize: "leaderboard" | "large-rectangle" | "large-mobile" | "half-page" | "medium-rectangle";
  heroBrightness: number;
  heroRotationSeconds: number;
  heroBanners: HeroBanner[];
  // v23: auto hero banners — recently imported anime with a banner image
  // automatically join the home hero rotation (up to 10 total slides) without
  // the admin lifting a finger. Deleting one from the Hero Banner admin adds
  // its animeId to heroHiddenAnimeIds so it never comes back.
  heroAutoBanners?: boolean;
  heroHiddenAnimeIds?: string[];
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
  // v24: optional per-banner height override. When set, THIS banner renders
  // at its own size on the home page; the global heroBannerSize applies to
  // every banner without an override ("Apply for all banners" clears the
  // overrides and sets the global one).
  size?: SiteSettings["heroBannerSize"];
};

export type FooterLink = {
  id: "discord" | "telegram" | "instagram" | "youtube" | "facebook";
  label: string;
  url: string;
  enabled: boolean;
};

// ─── Sponsor overlay ──────────────────────────────────────────────────
// An admin-configured sponsor poster that pops up when a user opens the
// site. The poster stays on screen until the user clicks the SKIP button,
// which is locked for the first 5 seconds (a live countdown is shown on
// the button). Clicking the poster itself opens `linkUrl` in a new tab.
// Static images (PNG/JPG/WebP) AND animated images (GIF / animated WebP)
// are supported — we just use <img> which renders both.
//
// THREE display modes are supported:
//   • "portrait"  — tall poster, 9:16 aspect (top-to-bottom)
//   • "wide"      — wide banner, 16:9 aspect (left-to-right)
//   • "custom"    — admin-defined pixel size (customWidth × customHeight)
// The image is rendered with object-fit: contain so the FULL source image
// is always visible with no cropping and no blur, regardless of mode.
//
// If multiple enabled sponsors are active at the same time, the overlay
// picks ONE at random per page load. The pick is locked to a single
// page-load (module-level flag, NOT sessionStorage), so:
//   • Navigating between routes in the SPA never re-triggers a sponsor.
//   • A hard refresh / new tab DOES re-trigger and may show a different
//     random sponsor.
//
// Time management mirrors the premium-user pattern: the admin picks a
// duration (days / hours / minutes / seconds) and we stamp
//   grantedAt  = now (when the sponsor was made active)
//   expiresAt  = now + duration (when the sponsor stops being active)
// Outside the [grantedAt, expiresAt] window the sponsor is not shown.
// When editing an existing sponsor, the admin sees "Added at" (grantedAt)
// and the live "End at" preview (expiresAt).
export type SponsorMode = "portrait" | "wide" | "custom";

export type Sponsor = {
  id: string;
  title: string;
  imageUrl: string;        // on-site URL like /uploads/sponsors/<id>.<ext> (or legacy data:/external URL)
  imageId?: string;        // when uploaded via admin, the unique file id on disk
  imageExt?: string;       // "png" | "jpg" | "gif" | "webp"
  linkUrl: string;         // where the user goes when they click the poster
  mode: SponsorMode;       // portrait (9:16) | wide (16:9) | custom (any size)
  customWidth?: number;    // px — used only when mode === "custom"
  customHeight?: number;   // px — used only when mode === "custom"
  grantedAt?: string;      // ISO timestamp — sponsor became active at this time
  expiresAt?: string;      // ISO timestamp — sponsor stops being active at this time
  enabled: boolean;        // admin can disable without deleting
  createdAt: string;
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
  token?: string;          // persistent session token (v12+)
  fingerprint?: string;    // stable per-browser device fingerprint
  // v15: when true, the session cookie Max-Age is 30 days; otherwise 7 days.
  // Stored here purely so the client UI can reflect the user's choice
  // (e.g. show "Remember me" as checked after refresh).
  rememberMe?: boolean;
};

// One row in the `user_devices` table. List of these is shown on the
// user panel "Devices" section.
export type UserDevice = {
  id: string;
  userId: string;
  ip: string;
  mac: string;             // "hidden-by-browser" if the user hasn't typed it
  fingerprint: string;
  userAgent: string;
  deviceName: string;      // e.g. "Chrome on Windows 10"
  lastSeenAt: string;      // ISO timestamp
  createdAt: string;       // ISO timestamp
};

export type AppData = {
  animes: Anime[];
  users: User[];
  collections: Collection[];
  news: NewsArticle[];
  sponsors: Sponsor[];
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
  // DATA-INTEGRITY RELEASE: server-assigned data version (optimistic
  // concurrency + cheap change detection for polling). Undefined on data
  // that never came from the server (pure defaults).
  __v?: string;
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

// v14: Database is now a LOCAL FILE (data.db).  The Turso-specific fields
// (tursoUrl, tursoToken) are gone — they're kept as `string` for backwards-
// compat with older cached AppData blobs, but the server ignores them.
export type DatabaseConfig = {
  mode: "File" | "Turso";
  tursoUrl?: string;     // legacy — always "" in v14
  tursoToken?: string;   // legacy — always "" in v14
  dbPath?: string;       // absolute path to data.db on the server
  dbFileName?: string;   // "data.db"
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
  // v23: notification method — "webhook" (needs only webhookUrl) or "bot"
  // (needs botToken + channelId). Legacy configs without a mode behave as "bot".
  mode?: "webhook" | "bot";
  webhookUrl?: string;
  // v24: webhook extras — custom sender name, avatar (auto-falls back to the
  // site favicon when empty) and the role to mention under announcements.
  webhookName?: string;
  webhookAvatarUrl?: string;
  webhookRoleId?: string;
  // v24: public domain used for links inside announcements. Empty = auto-detect
  // from the admin's browser origin. Set it (e.g. "anisaw-fun.onrender.com")
  // when the site is hosted on a different domain than the admin panel.
  domain?: string;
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
  announceNewSeason: boolean;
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
