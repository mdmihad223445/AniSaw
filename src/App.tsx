import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { languageOptions } from "./data";
import type { AdsConfig, Anime, ApiPermission, AppData, Episode, EpisodeSource, LanguageOption, NewsArticle, Part, Season, SiteSettings, User, UserRole, AuditAction } from "./types";
import { defaultAi, getSession, gravatar, makeId, saveData, seedData, setSession, sha256 } from "./storage";

type Page = "home" | "catalog" | "news" | "collections" | "collectionView" | "profile" | "settings" | "anime" | "watch" | "article" | "admin" | "terms" | "sitemap" | "error";
type Modal = "login" | "signup" | "collection" | "saveCollection" | null;

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

const blankAnime = (): Anime => ({
  id: makeId("anime"),
  format: "TV",
  title: "",
  year: new Date().getFullYear(),
  studio: "",
  genre: "Action",
  genres: ["Action"],
  tags: [],
  rating: 8,
  status: "Airing",
  poster: "",
  banner: "",
  synopsis: "",
  seasons: []
});

type AniListMedia = {
  id: number;
  idMal?: number;
  format?: Anime["format"];
  season?: Anime["season"];
  seasonYear?: number;
  startDate?: { year?: number };
  status?: string;
  title?: { english?: string; romaji?: string; native?: string };
  description?: string;
  coverImage?: { large?: string; extraLarge?: string };
  bannerImage?: string;
  genres?: string[];
  tags?: { name: string }[];
  averageScore?: number;
  studios?: { nodes?: { name: string }[] };
};

const stripHtml = (text = "") => text.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim();
const validUsername = (value: string) => /^[a-z._]+$/.test(value);
const generateUserId = () => `u_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
const fallbackImage = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='480' height='720' viewBox='0 0 480 720'%3E%3Crect width='480' height='720' fill='%23090909'/%3E%3Cpath d='M144 392h192L276 300l-44 58-28-36z' fill='%23222222'/%3E%3Ccircle cx='202' cy='270' r='26' fill='%23333333'/%3E%3Ctext x='240' y='460' text-anchor='middle' fill='%23777777' font-family='Arial' font-size='28' font-weight='700'%3EAniSaw%3C/text%3E%3C/svg%3E";

declare global {
  interface Window {
    jwplayer?: any;
    __jwPromise?: Promise<void>;
  }
}

function animeFromAniList(media: AniListMedia): Anime {
  const genres = media.genres?.length ? media.genres : ["Action"];
  return {
    ...blankAnime(),
    id: `anilist-${media.id}`,
    anilistId: String(media.id),
    malId: media.idMal ? String(media.idMal) : "",
    format: media.format && ["TV", "MOVIE", "OVA", "ONA", "SPECIAL"].includes(media.format) ? media.format : "TV",
    season: media.season || "",
    seasonYear: media.seasonYear || media.startDate?.year || new Date().getFullYear(),
    title: media.title?.english || media.title?.romaji || media.title?.native || `AniList ${media.id}`,
    year: media.seasonYear || media.startDate?.year || new Date().getFullYear(),
    studio: media.studios?.nodes?.[0]?.name || "",
    genre: genres[0],
    genres,
    tags: media.tags?.slice(0, 10).map((tag) => tag.name) ?? [],
    rating: media.averageScore ? Number((media.averageScore / 10).toFixed(1)) : 8,
    status: media.status || "Unknown",
    poster: media.coverImage?.extraLarge || media.coverImage?.large || "",
    banner: media.bannerImage || media.coverImage?.extraLarge || "",
    synopsis: stripHtml(media.description)
  };
}

type JikanAnimeMedia = {
  mal_id: number;
  title?: string;
  title_english?: string;
  title_japanese?: string;
  year?: number;
  type?: string;
  status?: string;
  synopsis?: string;
  score?: number;
  images?: { webp?: { large_image_url?: string }; jpg?: { large_image_url?: string } };
  genres?: { name: string }[];
  studios?: { name: string }[];
  aired?: { from?: string };
};

function animeFromJikan(media: JikanAnimeMedia): Anime {
  const genres = media.genres?.length ? media.genres.map((genre) => genre.name) : ["Action"];
  const year = media.year || (media.aired?.from ? Number(media.aired.from.slice(0, 4)) : new Date().getFullYear());
  const format = media.type === "Movie" ? "MOVIE" : media.type === "OVA" ? "OVA" : media.type === "ONA" ? "ONA" : media.type === "Special" ? "SPECIAL" : "TV";
  return {
    ...blankAnime(),
    id: `mal-${media.mal_id}`,
    malId: String(media.mal_id),
    format,
    season: "",
    seasonYear: year,
    title: media.title_english || media.title || media.title_japanese || `MAL ${media.mal_id}`,
    year,
    studio: media.studios?.[0]?.name || "",
    genre: genres[0],
    genres,
    rating: media.score ? Number((media.score / 1.25).toFixed(1)) : 8,
    status: media.status || "Unknown",
    poster: media.images?.webp?.large_image_url || media.images?.jpg?.large_image_url || "",
    banner: media.images?.webp?.large_image_url || media.images?.jpg?.large_image_url || "",
    synopsis: stripHtml(media.synopsis)
  };
}

const roleRank: Record<UserRole, number> = {
  "founder": 7,
  "co-founder": 6,
  "owner": 5,
  "admin": 4,
  "staff": 3,
  "premium user": 2,
  "free user": 1
};

const canBypassAds = (role?: UserRole) => !!role && roleRank[role] >= roleRank["premium user"];
const canUseAdmin = (role?: UserRole) => !!role && roleRank[role] >= roleRank.staff;
const canManageApis = (role?: UserRole) => !!role && roleRank[role] >= roleRank.admin;
const editableRolesFor = (role?: UserRole): UserRole[] => {
  if (role === "founder") return ["founder", "co-founder", "owner", "admin", "staff", "premium user", "free user"];
  if (role === "co-founder") return ["owner", "admin", "staff", "premium user", "free user"];
  if (role === "owner") return ["admin", "staff", "premium user", "free user"];
  if (role === "admin") return ["staff", "premium user", "free user"];
  return [];
};

function animeEpisodeCount(anime: Anime) {
  return anime.seasons.flatMap((season) => season.parts).flatMap((part) => part.episodes).length;
}

function latestEpisodeInfo(anime: Anime) {
  for (const season of [...anime.seasons].sort((a, b) => b.number - a.number)) {
    const episodes = season.parts.flatMap((part) => part.episodes).sort((a, b) => b.number - a.number);
    if (episodes[0]) return { season, episode: episodes[0] };
  }
  return null;
}

async function announceDiscord(config: AppData["discord"], sample: Record<string, unknown>) {
  if (!config.enabled || !config.botToken || !config.channelId) return;
  await fetch("/api/discord/announce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ config, sample })
  }).catch(() => {});
}

const blankEpisode = (number: number): Episode => ({
  id: makeId("episode"),
  title: `Episode ${number}`,
  number,
  synopsis: "",
  sources: []
});

const blankNews = (): NewsArticle => ({
  id: makeId("news"),
  title: "",
  time: "Just now",
  image: "",
  body: [""]
});

const footerIcons: Record<SiteSettings["footerLinks"][number]["id"], string> = {
  youtube: "/assets/icons/youtube.png",
  discord: "/assets/icons/discord.png",
  telegram: "/assets/icons/telegram.png",
  instagram: "/assets/icons/instagram.png",
  facebook: "/assets/icons/facebook.png"
};

const roleIcons: Record<UserRole, string> = {
  founder: "/assets/founder.png",
  "co-founder": "/assets/icons/founder-role.png",
  owner: "/assets/icons/founder-role.png",
  admin: "/assets/icons/admin.png",
  staff: "/assets/icons/staff.png",
  "premium user": "/assets/icons/premium-user.png",
  "free user": "/assets/icons/members.png"
};

const roleDisplay = (role: UserRole) =>
  role === "co-founder"
    ? "Co-Founder"
    : role === "premium user"
      ? "Premium User"
      : role === "free user"
        ? "Free User"
        : role.charAt(0).toUpperCase() + role.slice(1);

const animeGenreOptions = [
  "Action",
  "Adventure",
  "Fantasy",
  "Sci-Fi",
  "Comedy",
  "Drama",
  "Romance",
  "Horror",
  "Thriller",
  "Mystery",
  "Psychological",
  "Isekai",
  "Mecha",
  "Slice of Life",
  "Iyashikei",
  "Sports",
  "Cyberpunk",
  "Harem / Reverse Harem",
  "Supernatural",
  "Historical",
  "Military",
  "Music",
  "Parody",
  "Hentai"
] as const;

function normalizeGenreLabel(value: string) {
  const cleaned = value.trim().toLowerCase().replace(/\s+/g, " ");
  const aliases: Record<string, string> = {
    "sci fi": "Sci-Fi",
    "science fiction": "Sci-Fi",
    "slice of life": "Slice of Life",
    "iyashikei (healing)": "Iyashikei",
    "iyashikei": "Iyashikei",
    "harem": "Harem / Reverse Harem",
    "reverse harem": "Harem / Reverse Harem",
    "harem / reverse harem": "Harem / Reverse Harem",
    "super natural": "Supernatural"
  };
  return aliases[cleaned] || animeGenreOptions.find((genre) => genre.toLowerCase() === cleaned) || value.trim();
}

function parseAniAiImportCommand(command: string) {
  const clean = command.trim().replace(/\s+/g, " ");
  const hasAniList = /anilist/i.test(clean);
  const hasMAL = /myanimelist|(?:\bmal\b)/i.test(clean);
  const source = hasAniList && hasMAL ? "both" : hasMAL ? "mal" : hasAniList ? "anilist" : "both";
  if (/^(add|import|sync)\s+(all\s+)?anime(s)?(\s+from\s+(anilist|myanimelist|mal))?$/i.test(clean) || /^(add|import|sync)\s+all\s+anime(s)?/i.test(clean)) {
    return { mode: "all" as const, source };
  }
  const countGenre = clean.match(/^(?:add|import|sync)\s+(\d+)\s+(.+?)\s+anime(?:s)?(?:\s+from\s+(?:anilist|myanimelist|mal))?$/i);
  if (countGenre) {
    const limit = Number(countGenre[1]);
    const genre = normalizeGenreLabel(countGenre[2].replace(/\b(?:animes?|titles?|records?|shows?)\b/i, "").trim());
    return { mode: "count" as const, limit: Number.isFinite(limit) && limit > 0 ? limit : 10, genre: genre || undefined, source };
  }
  const countOnly = clean.match(/^(?:add|import|sync)\s+(\d+)\s+anime(?:s)?(?:\s+from\s+(?:anilist|myanimelist|mal))?$/i);
  if (countOnly) return { mode: "count" as const, limit: Number(countOnly[1]), genre: undefined, source };
  return null;
}

function CrownIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 7l4.5 4 4.5-7 4.5 7L21 7l-2 10H5L3 7z" fill="currentColor" />
      <path d="M6 19h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

function RoleBadge({ role, compact = false }: { role: UserRole; compact?: boolean }) {
  const icon = roleIcons[role];
  if (role === "founder") {
    return (
      <span className={`role-badge role-badge-founder${compact ? " compact" : ""}`} title="Founder">
        <span className="role-crown"><CrownIcon /></span>
        <span>Founder</span>
      </span>
    );
  }
  return (
    <span className={`role-badge role-badge-${role.replace(/\s+/g, "-")}${compact ? " compact" : ""}`} title={roleDisplay(role)}>
      <img src={icon} alt="" />
      <span>{roleDisplay(role)}</span>
    </span>
  );
}

const adProviders: AdsConfig["provider"][] = ["Google Ad Manager", "Adsterra", "Monetag", "PropellerAds", "Unity Ads", "AppLovin", "IronSource", "Vungle", "Start.io"];

function withCacheBust(url: string) {
  if (!url || url.startsWith("data:") || url.startsWith("blob:")) return url;
  const joiner = url.includes("?") ? "&" : "?";
  return `${url}${joiner}v=${Date.now()}`;
}

function readUpload(file: File, onLoad: (url: string) => void) {
  const reader = new FileReader();
  reader.onload = () => onLoad(String(reader.result));
  reader.readAsDataURL(file);
}

const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

function profilePath(user: User) {
  return `/profile/${encodeURIComponent(user.customId || user.username)}`;
}

function withAudit(data: AppData, actor: User | null, action: AuditAction, target: string, details: string): AppData {
  if (!actor || roleRank[actor.role] < roleRank.staff) return data;
  return {
    ...data,
    auditLogs: [{
      id: makeId("audit"),
      actorId: actor.id,
      actorEmail: actor.email,
      actorUsername: actor.username,
      actorAvatar: actor.avatarUrl || gravatar(actor.email),
      actorRole: actor.role,
      action,
      target,
      details,
      createdAt: new Date().toISOString()
    }, ...(data.auditLogs ?? [])].slice(0, 1000)
  };
}

function getRecommendations(animes: Anime[], user: User | null, current?: Anime) {
  const watchedIds = new Set(user?.watchHistory.map((item) => item.animeId) ?? []);
  const watched = animes.filter((anime) => watchedIds.has(anime.id));
  const signals = new Set<string>();
  for (const anime of watched) {
    (anime.genres?.length ? anime.genres : [anime.genre]).forEach((genre) => signals.add(genre.toLowerCase()));
    anime.tags?.forEach((tag) => signals.add(tag.toLowerCase()));
  }
  return animes
    .filter((anime) => anime.id !== current?.id)
    .map((anime) => ({
      anime,
      score: [...(anime.genres ?? []), anime.genre, ...(anime.tags ?? [])].filter((value) => signals.has(value.toLowerCase())).length
    }))
    .sort((a, b) => b.score - a.score || b.anime.rating - a.anime.rating)
    .slice(0, 6)
    .map((item) => item.anime);
}

function preloadImage(src?: string) {
  if (!src) return;
  const img = new Image();
  img.decoding = "async";
  img.loading = "eager";
  img.src = src;
}

type AdminTab = "dashboard" | "users" | "anime" | "add" | "news" | "hero" | "ads" | "database" | "discord" | "email" | "api" | "footer" | "termsAdmin" | "aniAi" | "site" | "audit";
type SettingsTab = "account" | "security";

function normalizeAdminTab(section = ""): AdminTab {
  return (section === "user" || section === "users" ? "users"
    : section === "ai" || section === "aniAi" ? "aniAi"
    : section === "anime" ? "anime"
    : section === "add" ? "add"
    : section === "news" ? "news"
    : section === "hero" ? "hero"
    : section === "ads" ? "ads"
    : section === "database" ? "database"
    : section === "discord" ? "discord"
    : section === "email" ? "email"
    : section === "api" ? "api"
    : section === "footer" ? "footer"
    : section === "terms" || section === "termsAdmin" ? "termsAdmin"
    : section === "audit" ? "audit"
    : section === "site" ? "site"
    : "dashboard") as AdminTab;
}

function adminPathForTab(tab: AdminTab) {
  return tab === "aniAi" ? "ai" : tab === "termsAdmin" ? "terms" : tab;
}

function resolveRoute(path: string, search: string, animes: Anime[]) {
  const sharedCollection = new URLSearchParams(search).get("collection");
  if (path === "/" || path === "/home") return { page: "home" as const };
  if (path === "/catalog") return { page: "catalog" as const };
  if (path === "/news") return { page: "news" as const };
  if (path === "/collections") return { page: "collections" as const };
  if (path === "/profile") return { page: "profile" as const };
  if (path.startsWith("/profile/")) return { page: "profile" as const, activeId: decodeURIComponent(path.split("/").pop() || "") };
  if (path === "/settings" || path.startsWith("/settings/")) return { page: "settings" as const, settingsTab: path.endsWith("/security") ? "security" as const : "account" as const };
  if (path === "/admin" || path.startsWith("/admin/")) {
    const section = decodeURIComponent(path.split("/").pop() || "");
    return { page: "admin" as const, adminTab: normalizeAdminTab(section) };
  }
  if (path.startsWith("/collection/")) return { page: "collectionView" as const, activeId: decodeURIComponent(path.split("/").pop() || "") };
  if (path.startsWith("/watch/")) {
    const [, , animeId = "", episodeId = ""] = path.split("/");
    return { page: "watch" as const, watchAnimeId: decodeURIComponent(animeId), watchEpisodeId: decodeURIComponent(episodeId) };
  }
  if (path.startsWith("/anime/")) {
    const slug = decodeURIComponent(path.split("/").pop() || "");
    return { page: animes.some((anime) => anime.id === slug || anime.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") === slug) ? "anime" as const : "error" as const, activeId: slug };
  }
  if (sharedCollection) return { page: "collectionView" as const, activeId: sharedCollection };
  if (path === "/terms") return { page: "terms" as const };
  if (path === "/sitemap") return { page: "sitemap" as const };
  return { page: "error" as const };
}

function loadJwPlayer() {
  if (window.jwplayer) return Promise.resolve();
  if (window.__jwPromise) return window.__jwPromise;
  window.__jwPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>("script[data-jwplayer]");
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("JW Player failed to load.")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://cdn.jwplayer.com/libraries/IDzF9Zmk.js";
    script.async = true;
    script.dataset.jwplayer = "true";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("JW Player failed to load."));
    document.head.appendChild(script);
  });
  return window.__jwPromise;
}

function FastImage({ src, alt, className, eager = false }: { src?: string; alt: string; className?: string; eager?: boolean }) {
  const [ready, setReady] = useState(false);
  const [currentSrc, setCurrentSrc] = useState(src || fallbackImage);
  useEffect(() => {
    setReady(false);
    setCurrentSrc(src || fallbackImage);
  }, [src]);
  return <img className={`${className ?? ""} ${ready ? "image-loaded" : "image-loading"}`} src={currentSrc || fallbackImage} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" fetchPriority={eager ? "high" : "auto"} onLoad={() => setReady(true)} onError={() => { setCurrentSrc(fallbackImage); setReady(true); }} />;
}

export default function App() {
  const [data, setData] = useState<AppData | null>(null);
  const [page, setPage] = useState<Page>("home");
  const [activeId, setActiveId] = useState("");
  const [articleId, setArticleId] = useState("");
  const [watchIds, setWatchIds] = useState({ animeId: "", episodeId: "" });
  const [modal, setModal] = useState<Modal>(null);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [profileTab, setProfileTab] = useState<"watching" | "toWatch" | "watched">("watching");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("account");
  const [adminTab, setAdminTab] = useState<AdminTab>("dashboard");
  const [message, setRawMessage] = useState("");
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [animeToSave, setAnimeToSave] = useState("");
  const [smartSearchOpen, setSmartSearchOpen] = useState(false);
  const manifestUrlRef = useRef("");

  useEffect(() => {
    seedData().then((loaded) => {
      setData(loaded);
      setSessionUserId(getSession()?.userId ?? null);
      const resolved = resolveRoute(window.location.pathname, window.location.search, loaded.animes);
      setPage(resolved.page);
      if (resolved.activeId) setActiveId(resolved.activeId);
      if (resolved.watchAnimeId || resolved.watchEpisodeId) setWatchIds({ animeId: resolved.watchAnimeId ?? "", episodeId: resolved.watchEpisodeId ?? "" });
      setAdminTab(resolved.adminTab ?? "dashboard");
      setSettingsTab(resolved.settingsTab ?? "account");
    });
  }, []);

  useEffect(() => {
    const onPop = () => {
      if (!data) return;
      const resolved = resolveRoute(window.location.pathname, window.location.search, data.animes);
      setPage(resolved.page);
      if (resolved.activeId !== undefined) setActiveId(resolved.activeId);
      if (resolved.watchAnimeId || resolved.watchEpisodeId) setWatchIds({ animeId: resolved.watchAnimeId ?? "", episodeId: resolved.watchEpisodeId ?? "" });
      setAdminTab(resolved.adminTab ?? "dashboard");
      setSettingsTab(resolved.settingsTab ?? "account");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [data]);

  useEffect(() => {
    if (!data) return;
    document.title = data.settings.siteName || "Anisaw";
    document.documentElement.style.setProperty("--accent", data.settings.accentColor || "#4ade80");
    document.querySelector("meta[name='theme-color']")?.setAttribute("content", data.settings.accentColor || "#4ade80");
    let favicon = document.querySelector<HTMLLinkElement>("link[rel='icon']");
    if (!favicon) {
      favicon = document.createElement("link");
      favicon.rel = "icon";
      document.head.appendChild(favicon);
    }
    const iconUrl = data.settings.appIconUrl || data.settings.faviconUrl || "/pwa-icon.svg";
    favicon.href = withCacheBust(data.settings.faviconUrl || iconUrl || "/favicon.ico");
    let manifestLink = document.querySelector<HTMLLinkElement>("link[rel='manifest']");
    if (!manifestLink) {
      manifestLink = document.createElement("link");
      manifestLink.rel = "manifest";
      document.head.appendChild(manifestLink);
    }
    if (manifestUrlRef.current) URL.revokeObjectURL(manifestUrlRef.current);
    manifestUrlRef.current = URL.createObjectURL(new Blob([JSON.stringify({
      name: data.settings.siteName || "Anisaw",
      short_name: data.settings.siteName || "Anisaw",
      description: `${data.settings.siteName || "Anisaw"} anime streaming app`,
      id: "/",
      start_url: "/?pwa=1",
      scope: "/",
      display: "standalone",
      display_override: ["standalone", "window-controls-overlay", "browser"],
      background_color: "#0a0a0a",
      theme_color: data.settings.accentColor || "#4ade80",
      icons: [
        { src: iconUrl, sizes: "192x192", type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png", purpose: "any" },
        { src: iconUrl, sizes: "512x512", type: iconUrl.endsWith(".svg") ? "image/svg+xml" : "image/png", purpose: "any maskable" }
      ]
    })], { type: "application/manifest+json" }));
    manifestLink.href = manifestUrlRef.current;
    navigator.serviceWorker?.getRegistration().then((registration) => registration?.update()).catch(() => {});
  }, [data]);

  useEffect(() => () => {
    if (manifestUrlRef.current) URL.revokeObjectURL(manifestUrlRef.current);
  }, []);

  useEffect(() => {
    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
  }, []);

  const setMessage = (value: string) => {
    setRawMessage("");
    window.setTimeout(() => setRawMessage(value), 0);
  };

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setRawMessage(""), 3200);
    return () => window.clearTimeout(timer);
  }, [message]);

  const currentUser = useMemo(() => data?.users.find((u) => u.id === sessionUserId) ?? null, [data, sessionUserId]);
  const isAdmin = canUseAdmin(currentUser?.role);

  function commit(next: AppData) {
    const saved = saveData(next);
    setData(saved);
  }

  function go(next: Page, id = "") {
    setPage(next);
    const adminTabId = next === "admin" ? normalizeAdminTab(id) : null;
    if (id) {
      if (next === "article") setArticleId(id);
      else if (next === "admin" && adminTabId) setAdminTab(adminTabId);
      else if (next === "settings") setSettingsTab(id as SettingsTab);
      else setActiveId(id);
    }
    const path = next === "home" ? "/home"
      : next === "anime" && id ? `/anime/${encodeURIComponent(id)}`
      : next === "collectionView" && id ? `/collection/${encodeURIComponent(id)}`
      : next === "profile" && id ? `/profile/${encodeURIComponent(id)}`
      : next === "profile" ? "/profile"
      : next === "settings" && id ? `/settings/${encodeURIComponent(id)}`
      : next === "settings" ? "/settings"
      : next === "watch" && id ? `/watch/${encodeURIComponent(id.split("/")[0] || "")}/${encodeURIComponent(id.split("/")[1] || "")}`
      : next === "watch" ? (watchIds.animeId && watchIds.episodeId ? `/watch/${encodeURIComponent(watchIds.animeId)}/${encodeURIComponent(watchIds.episodeId)}` : "/watch")
      : next === "admin" && adminTabId && adminTabId !== "dashboard" ? `/admin/${encodeURIComponent(adminPathForTab(adminTabId))}`
      : next === "admin" ? "/admin"
      : next === "terms" ? "/terms"
      : next === "sitemap" ? "/sitemap"
      : next === "error" ? window.location.pathname
      : `/${next}`;
    window.history.pushState(null, "", path);
    window.scrollTo(0, 0);
  }

  async function login(email: string, password: string) {
    if (!data) return;
    const hash = await sha256(password);
    const user = data.users.find((u) => u.email.toLowerCase() === email.toLowerCase() && u.passwordHash === hash);
    if (!user) {
      setMessage("Email or password is wrong.");
      return "Email or password is wrong.";
    }
    setSessionUserId(user.id);
    setSession({ userId: user.id });
    setModal(null);
    setMessage("Logged in.");
  }

  async function signup(email: string, username: string, password: string, fullName = "") {
    if (!data) return;
    const cleanUsername = username.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setMessage("Please enter a valid email.");
      return "Please enter a valid email.";
    }
    if (password.length <= 8) {
      setMessage("Password needs more than 8 characters.");
      return "Password needs more than 8 characters.";
    }
    if (!validUsername(cleanUsername)) {
      setMessage("Username can only use lowercase letters, dot, and underscore.");
      return "Username can only use lowercase letters, dot, and underscore.";
    }
    if (data.users.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
      setMessage("Email is already used.");
      return "Email is already used.";
    }
    if (data.users.some((u) => u.username.toLowerCase() === cleanUsername.toLowerCase())) {
      setMessage("Username is already used.");
      return "Username is already used.";
    }
    const user: User = {
      id: generateUserId(),
      customId: generateUserId(),
      email,
      username: cleanUsername,
      fullName,
      role: "free user",
      passwordHash: await sha256(password),
      emailVerified: true,
      twoFactorEnabled: false,
      avatarUrl: "",
      bannerUrl: "",
      favorites: [],
      watchHistory: [],
      watching: [],
      toWatch: [],
      watched: []
    };
    commit({ ...data, users: [...data.users, user] });
    setSessionUserId(user.id);
    setSession({ userId: user.id });
    setModal(null);
    setMessage("Account created successfully.");
  }

  function logout() {
    if (!window.confirm("Log out of your account?")) return;
    setSessionUserId(null);
    setSession(null);
    go("home");
  }

  function updateUser(patch: Partial<User>) {
    if (!data || !currentUser) return;
    commit({ ...data, users: data.users.map((u) => u.id === currentUser.id ? { ...u, ...patch } : u) });
  }

  function addUserList(key: "watching" | "toWatch" | "watched", animeId: string) {
    if (!currentUser) return setModal("login");
    const next = Array.from(new Set([...currentUser[key], animeId]));
    updateUser({ [key]: next } as Partial<User>);
    setMessage("Saved to your library.");
  }

  async function installApp() {
    if (!installPrompt) {
      setMessage("Install is available from your browser menu after the app is ready.");
      return;
    }
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    setInstallPrompt(null);
    setMessage(choice.outcome === "accepted" ? "App install started." : "Install canceled.");
  }

  function openSaveCollection(animeId: string) {
    if (!currentUser) return setModal("login");
    setAnimeToSave(animeId);
    setModal("saveCollection");
  }

  if (!data) return <div className="loading">Loading Anisaw...</div>;

  const filtered = data.animes.filter((a) => a.title.toLowerCase().includes(search.toLowerCase()));
  const smartResults = search.trim()
    ? data.animes.filter((a) => a.title.toLowerCase().includes(search.toLowerCase())).slice(0, 6)
    : [];
  const activeAnime = data.animes.find((a) => a.id === activeId || a.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") === activeId) ?? data.animes[0];
  const watchAnime = data.animes.find((a) => a.id === watchIds.animeId);
  const watchEpisode = watchAnime?.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((e) => e.id === watchIds.episodeId);
  const activeArticle = data.news.find((n) => n.id === articleId) ?? data.news[0];
  const profileUser = page === "profile" && activeId ? data.users.find((user) => [user.username, user.customId].filter(Boolean).some((value) => value!.toLowerCase() === activeId.toLowerCase())) ?? currentUser : currentUser;
  const activeCollection = data.collections.find((collection) => collection.id === activeId);

  return (
    <>
      <Nav page={page} go={go} search={search} setSearch={setSearch} smartResults={smartResults} smartSearchOpen={smartSearchOpen} setSmartSearchOpen={setSmartSearchOpen} user={currentUser} settings={data.settings} installApp={installApp} openModal={setModal} logout={logout} />
      {message && <button className={/wrong|failed|fail|canceled|locked|early|error/i.test(message) ? "toast error" : "toast success"} onClick={() => setRawMessage("")}>{message}</button>}
      <main>
        {page === "home" && <Home animes={data.animes} collections={data.collections} settings={data.settings} go={go} addUserList={addUserList} />}
        {page === "catalog" && <Catalog animes={filtered} go={go} />}
        {page === "news" && <News articles={data.news} go={go} />}
        {page === "collections" && <Collections data={data} currentUser={currentUser} commit={commit} openModal={setModal} setMessage={setMessage} />}
        {page === "collectionView" && <CollectionView collection={activeCollection} animes={data.animes} go={go} setMessage={setMessage} />}
        {page === "profile" && <Profile user={profileUser} viewer={currentUser} animes={data.animes} tab={profileTab} setTab={setProfileTab} go={go} logout={logout} setMessage={setMessage} />}
        {page === "settings" && <Settings user={currentUser} emailConfig={data.email} isAdmin={isAdmin} updateUser={updateUser} go={go} logout={logout} setMessage={setMessage} tab={settingsTab} setTab={setSettingsTab} />}
        {page === "anime" && (activeAnime ? <AnimeDetail anime={activeAnime} related={data.animes.filter((a) => a.genre === activeAnime.genre && a.id !== activeAnime.id)} go={go} addUserList={addUserList} saveToCollection={openSaveCollection} startWatch={(episodeId) => { setWatchIds({ animeId: activeAnime.id, episodeId }); go("watch", `${activeAnime.id}/${episodeId}`); }} /> : <EmptyContent title="Empty library" text="No anime added yet. Add anime from the admin panel first." />)}
        {page === "watch" && <Watch data={data} commit={commit} user={currentUser} anime={watchAnime} episode={watchEpisode} recommendations={getRecommendations(data.animes, currentUser, watchAnime)} startWatch={(episodeId) => watchAnime && (setWatchIds({ animeId: watchAnime.id, episodeId }), go("watch", `${watchAnime.id}/${episodeId}`))} go={go} setMessage={setMessage} />}
        {page === "article" && (activeArticle ? <Article article={activeArticle} articles={data.news} go={go} /> : <EmptyContent title="No news added yet" text="Add news from the admin panel first." />)}
        {page === "admin" && <Admin data={data} commit={commit} currentUser={currentUser} allowed={isAdmin} setMessage={setMessage} go={go} tab={adminTab} setTab={setAdminTab} />}
        {page === "terms" && <Terms settings={data.settings} />}
        {page === "sitemap" && <Sitemap data={data} go={go} />}
        {page === "error" && <ErrorPage go={go} />}
      </main>
      <Footer settings={data.settings} go={go} />
      {modal === "login" && <AuthModal mode="login" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("signup")} login={login} signup={signup} />}
      {modal === "signup" && <AuthModal mode="signup" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("login")} login={login} signup={signup} />}
      {modal === "collection" && <CollectionModal data={data} commit={commit} close={() => setModal(null)} setMessage={setMessage} />}
      {modal === "saveCollection" && <SaveToCollectionModal data={data} animeId={animeToSave} commit={commit} close={() => setModal(null)} setMessage={setMessage} />}
    </>
  );
}

function Nav({ page, go, search, setSearch, smartResults, smartSearchOpen, setSmartSearchOpen, user, settings, installApp, openModal, logout }: {
  page: Page; go: (p: Page, id?: string) => void; search: string; setSearch: (v: string) => void; smartResults: Anime[]; smartSearchOpen: boolean; setSmartSearchOpen: (v: boolean) => void; user: User | null; settings: SiteSettings; installApp: () => void; openModal: (m: Modal) => void; logout: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <nav className="navbar">
      <button className="logo" style={{ color: settings.siteNameColor || "#fff" }} onClick={() => go("home")}>{settings.siteName || "Anisaw"}</button>
      <div className="nav-links">
        {(["home", "catalog", "news", "collections"] as Page[]).map((p) => <button key={p} className={page === p ? "active" : ""} onClick={() => go(p)}>{p[0].toUpperCase() + p.slice(1)}</button>)}
      </div>
      <div className="nav-search-wrap"><label className="nav-search"><span>Search</span><input value={search} onChange={(e) => { setSearch(e.target.value); setSmartSearchOpen(true); }} placeholder="Search anime" onFocus={() => { go("catalog"); setSmartSearchOpen(true); }} onBlur={() => window.setTimeout(() => setSmartSearchOpen(false), 150)} /></label>{smartSearchOpen && smartResults.length > 0 && <div className="smart-search-popover">{smartResults.map((anime) => <button key={anime.id} onClick={() => go("anime", anime.id)}><img src={anime.poster} alt="" /><span>{anime.title}</span></button>)}</div>}</div>
      {user ? (
        <div className="nav-user">
          <button className="btn-ghost" onClick={() => go("profile")}>My Library</button>
          <button className="btn-primary" onClick={installApp}>Install App</button>
          <div className="profile-menu-wrap">
            <button className="avatar-button" onClick={() => setMenuOpen(!menuOpen)}><img src={user.avatarUrl || gravatar(user.email)} alt={user.username} /></button>
            {menuOpen && <div className="profile-menu">
              <button onClick={() => { go("profile"); setMenuOpen(false); }}>My Library</button>
              <button onClick={() => { go("settings"); setMenuOpen(false); }}>Setting</button>
              {canUseAdmin(user.role) && <button onClick={() => { go("admin"); setMenuOpen(false); }}>Admin panel</button>}
              <button className="danger-link" onClick={() => { setMenuOpen(false); logout(); }}>LogOut</button>
            </div>}
          </div>
        </div>
      ) : (
        <div className="nav-user">
          <button className="btn-ghost" onClick={() => openModal("login")}>Log In</button>
          <button className="btn-primary" onClick={() => openModal("signup")}>Get Started</button>
          <button className="btn-outline" onClick={installApp}>Install App</button>
        </div>
      )}
    </nav>
  );
}

function Home({ animes, collections, settings, go, addUserList }: { animes: Anime[]; collections: AppData["collections"]; settings: SiteSettings; go: (p: Page, id?: string) => void; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; }) {
  const slides = (settings.heroBanners?.length ? settings.heroBanners : [{ id: "legacy", animeId: settings.heroAnimeId, imageUrl: settings.heroBannerUrl }]).slice(0, 10);
  const [slideIndex, setSlideIndex] = useState(0);
  useEffect(() => {
    if (slides.length <= 1) return;
    const timer = window.setInterval(() => setSlideIndex((index) => (index + 1) % slides.length), Math.max(3, Math.min(5, settings.heroRotationSeconds || 4)) * 1000);
    return () => window.clearInterval(timer);
  }, [slides.length, settings.heroRotationSeconds]);
  const slide = slides[slideIndex] ?? slides[0];
  const hero = animes.find((anime) => anime.id === slide?.animeId) ?? animes.find((anime) => anime.id === settings.heroAnimeId) ?? animes[0];
  const heroImage = slide?.imageUrl || settings.heroBannerUrl || hero?.banner || hero?.poster;
  useEffect(() => {
    preloadImage(heroImage);
    slides.slice(0, 3).forEach((item) => preloadImage(item.imageUrl || animes.find((anime) => anime.id === item.animeId)?.banner));
  }, [heroImage, slides.length, animes]);
  if (!hero) return <EmptyContent title="Empty library" text="No anime has been added yet." />;
  return (
    <section>
      <div className={`home-hero hero-size-${settings.heroBannerSize || "leaderboard"}`}>
        <div className="home-hero-bg" style={{ backgroundImage: `url(${heroImage})`, filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} />
        <div className="home-hero-overlay" />
        <div className="home-hero-content">
          <h1>{hero.title}</h1>
          <div className="hero-btns">
            <button className="btn-primary" onClick={() => go("anime", hero.id)}>Learn More</button>
            <button className="btn-outline" onClick={() => addUserList("toWatch", hero.id)}>To Watch</button>
          </div>
          {slides.length > 1 && <div className="hero-dots">{slides.map((item, index) => <button key={item.id} className={index === slideIndex ? "active" : ""} onClick={() => setSlideIndex(index)} aria-label={`Hero banner ${index + 1}`} />)}</div>}
        </div>
      </div>
      <Rail title="Special For You" animes={animes.slice(1, 7)} go={go} />
      <section className="home-section">
        <h2 className="section-label">Featured Collections</h2>
        <div className="collections-row">{collections.map((c) => <CollectionCard key={c.id} collection={c} animes={animes} />)}</div>
      </section>
      <Rail title="Trending Now" animes={[...animes].sort((a, b) => b.rating - a.rating).slice(0, 8)} go={go} />
      <section className="home-section"><h2 className="section-label">Most Popular</h2><div className="anime-grid">{animes.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div></section>
    </section>
  );
}

function Rail({ title, animes, go }: { title: string; animes: Anime[]; go: (p: Page, id?: string) => void }) {
  return <section className="home-section"><h2 className="section-label">{title}</h2><div className="carousel-scroll">{animes.map((a) => <AnimeCard key={a.id} anime={a} go={go} compact />)}</div></section>;
}

function AnimeCard({ anime, go, compact = false }: { anime: Anime; go: (p: Page, id?: string) => void; compact?: boolean }) {
  return (
    <button className={compact ? "carousel-item" : "anime-card"} onClick={() => go("anime", anime.id)}>
      <FastImage src={anime.poster} alt={anime.title} eager={compact} />
      <span className="card-info"><strong>{anime.title}</strong><small>{anime.year}, {(anime.genres?.length ? anime.genres : [anime.genre]).slice(0, 3).join(", ")}</small></span>
    </button>
  );
}

function Catalog({ animes, go }: { animes: Anime[]; go: (p: Page, id?: string) => void }) {
  const genres = Array.from(new Set(animes.flatMap((a) => a.genres?.length ? a.genres : [a.genre])));
  const studios = Array.from(new Set(animes.map((a) => a.studio).filter(Boolean))) as string[];
  const years = Array.from(new Set(animes.map((a) => a.year))).sort((a, b) => b - a);
  const seasons = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const [genre, setGenre] = useState("All");
  const [studio, setStudio] = useState("All");
  const [year, setYear] = useState("All");
  const [season, setSeason] = useState("All");
  const visible = animes.filter((a) =>
    (genre === "All" || (a.genres?.length ? a.genres : [a.genre]).includes(genre)) &&
    (studio === "All" || a.studio === studio) &&
    (year === "All" || String(a.year) === year) &&
    (season === "All" || a.season === season)
  );
  return (
    <div className="page-shell catalog-layout">
      <aside className="filter-panel">
        <h1>Catalog</h1>
        <label className="field"><span>Genres</span><select value={genre} onChange={(e) => setGenre(e.target.value)}><option>All</option>{genres.map((g) => <option key={g}>{g}</option>)}</select></label>
        <label className="field"><span>Studio</span><select value={studio} onChange={(e) => setStudio(e.target.value)}><option>All</option>{studios.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="field"><span>Year</span><select value={year} onChange={(e) => setYear(e.target.value)}><option>All</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label>
        <label className="field"><span>Season</span><select value={season} onChange={(e) => setSeason(e.target.value)}><option>All</option>{seasons.map((s) => <option key={s}>{s}</option>)}</select></label>
        <div className="filter-list">{genres.map((g) => <button key={g} className={genre === g ? "active-pill" : ""} onClick={() => setGenre(g)}>{g}</button>)}</div>
      </aside>
      <section><div className="catalog-header"><h2>{visible.length} Titles</h2><span>Sort by rating</span></div><div className="anime-grid">{visible.sort((a, b) => b.rating - a.rating).map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div></section>
    </div>
  );
}

function News({ articles, go }: { articles: NewsArticle[]; go: (p: Page, id?: string) => void }) {
  if (!articles.length) return <EmptyContent title="No news added yet" text="Add news from the admin panel." />;
  const sorted = [...articles].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const [hero, ...cards] = sorted;
  return <div className="page-shell"><div className="page-title-section"><h1>News</h1></div><button className="news-hero" onClick={() => go("article", hero.id)}><img src={hero.image} alt={hero.title} /><span><small>{hero.time}</small><strong>{hero.title}</strong></span></button><div className="news-grid">{cards.map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
}

function Collections({ data, currentUser, commit, openModal, setMessage }: { data: AppData; currentUser: User | null; commit: (d: AppData) => void; openModal: (m: Modal) => void; setMessage: (v: string) => void }) {
  const sharedId = new URLSearchParams(window.location.search).get("collection");
  const collections = sharedId ? [...data.collections].sort((a, b) => Number(b.id === sharedId) - Number(a.id === sharedId)) : data.collections;
  const sharedCollection = data.collections.find((collection) => collection.id === sharedId);
  const sharedAnime = sharedCollection?.animeIds.map((id) => data.animes.find((anime) => anime.id === id)).filter(Boolean) as Anime[] | undefined;
  const share = async (collectionId: string) => {
    const url = `${window.location.origin}/collection/${encodeURIComponent(collectionId)}`;
    try {
      await navigator.clipboard.writeText(url);
      setMessage("Collection link copied successfully.");
    } catch {
      const input = document.createElement("input");
      input.value = url;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
      setMessage("Collection link copied successfully.");
    }
  };
  return <div className="collections-showcase"><div className="collection-float left">{data.animes.slice(0, 4).map((a) => <img key={a.id} src={a.poster} alt="" />)}</div><div className="collection-float right">{data.animes.slice(4, 8).map((a) => <img key={a.id} src={a.poster} alt="" />)}</div><section className="collections-window"><div className="collections-page-header"><h1>Featured Collections</h1><button className="btn-primary" onClick={() => currentUser ? openModal("collection") : openModal("login")}>Create Playlist</button></div>{sharedCollection && <section className="shared-collection-detail"><div><h2>{sharedCollection.title}</h2><p>{sharedCollection.description || `${sharedCollection.animeIds.length} saved anime`}</p></div><button className="btn-outline" onClick={() => share(sharedCollection.id)}>Share Link</button><div className="anime-grid">{sharedAnime?.map((anime) => <AnimeCard key={anime.id} anime={anime} go={() => undefined} />)}</div>{!sharedAnime?.length && <p className="muted">No anime saved in this collection yet.</p>}</section>}<div className="collections-grid">{collections.map((c) => <div className={c.id === sharedId ? "coll-card shared" : "coll-card"} key={c.id}><CollectionCard collection={c} animes={data.animes} /><p>{c.description || `${c.animeIds.length} saved anime`}</p><div className="collection-actions"><button className="btn-primary" onClick={() => { window.history.pushState(null, "", `/collection/${c.id}`); window.location.reload(); }}>View</button><button className="btn-outline" onClick={() => share(c.id)}>Share Link</button><button className="btn-ghost" onClick={() => commit({ ...data, collections: data.collections.filter((x) => x.id !== c.id) })}>Delete</button></div></div>)}</div><button className="collection-show-more">Show More</button></section></div>;
}

function CollectionView({ collection, animes, go, setMessage }: { collection?: AppData["collections"][number]; animes: Anime[]; go: (p: Page, id?: string) => void; setMessage: (v: string) => void }) {
  if (!collection) return <EmptyContent title="Collection not found" text="This playlist link is missing or deleted." />;
  const saved = collection.animeIds.map((id) => animes.find((anime) => anime.id === id)).filter(Boolean) as Anime[];
  const share = async () => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/collection/${collection.id}`);
      setMessage("Collection link copied successfully.");
    } catch {
      setMessage("Copy link failed.");
    }
  };
  return <div className="page-shell collection-view"><div className="page-title-section"><h1>{collection.title}</h1><p className="muted">{collection.description || `${saved.length} anime saved`}</p><button className="btn-outline" onClick={share}>Share collection</button></div><div className="anime-grid">{saved.map((anime) => <AnimeCard key={anime.id} anime={anime} go={go} />)}</div>{!saved.length && <EmptyContent title="No anime in this collection" text="Save anime from the anime detail page first." />}</div>;
}

function CollectionCard({ collection, animes }: { collection: AppData["collections"][number]; animes: Anime[] }) {
  return <div><h3>{collection.title}</h3><div className="coll-thumbs">{collection.animeIds.slice(0, 3).map((id) => { const anime = animes.find((a) => a.id === id); return anime ? <FastImage key={id} src={anime.poster} alt={anime.title} /> : null; })}</div></div>;
}

function Profile({ user, viewer, animes, tab, setTab, go, logout, setMessage }: { user: User | null; viewer: User | null; animes: Anime[]; tab: "watching" | "toWatch" | "watched"; setTab: (t: "watching" | "toWatch" | "watched") => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void }) {
  if (!user) return <Gate />;
  const existingAnimeIds = new Set(animes.map((anime) => anime.id));
  const listIds = (key: "watching" | "toWatch" | "watched") => user[key].filter((id) => existingAnimeIds.has(id));
  const ids = listIds(tab);
  const shareProfile = async () => {
    const url = `${location.origin}${profilePath(user)}`;
    try {
      await navigator.clipboard.writeText(url);
      setMessage("Profile link copied successfully.");
    } catch {
      setMessage("Copy link failed.");
    }
  };
  const historyAnime = new Set(user.watchHistory.map((item) => item.animeId)).size;
  const ownProfile = viewer?.id === user.id;
  return <div><div className={`profile-banner profile-banner-${user.bannerSize || "wide"} ${user.bannerUrl ? "" : "empty"}`}>{user.bannerUrl ? <img src={user.bannerUrl} alt="" /> : <span>No profile banner yet</span>}</div><div className="profile-info-row"><img className="profile-avatar" src={user.avatarUrl || gravatar(user.email)} alt={user.username} /><div><h1>{user.fullName || user.username}</h1><p>@{user.username} - <RoleBadge role={user.role} compact /></p><button className="btn-outline" onClick={shareProfile}>Share Profile</button></div></div><div className="profile-tabs">{(["watching", "toWatch", "watched"] as const).map((t) => <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>{t} <span>{listIds(t).length}</span></button>)}</div><section className="profile-content"><div className="metric-grid"><div><strong>{historyAnime}</strong><span>Anime watched</span></div><div><strong>{user.watchHistory.length}</strong><span>Episodes watched</span></div><div><strong>{user.favorites.filter((id) => existingAnimeIds.has(id)).length}</strong><span>Favorites</span></div></div><h2 className="section-label">Watch History</h2><div className="admin-table">{user.watchHistory.slice(0, 12).map((item) => { const anime = animes.find((a) => a.id === item.animeId); return <div className="admin-table-row" key={`${item.episodeId}-${item.updatedAt}`}><span>{anime?.title ?? "Deleted anime"}<small>{item.completed ? "Completed" : `${Math.floor(item.progress)}s watched`}</small></span><small>{new Date(item.updatedAt).toLocaleString()}</small></div>; })}</div><div className="anime-grid">{ids.map((id) => animes.find((a) => a.id === id)).filter(Boolean).map((a) => <AnimeCard key={a!.id} anime={a!} go={go} />)}</div></section></div>;
}

function Settings({ user, emailConfig, isAdmin, updateUser, go, logout, setMessage, tab, setTab }: { user: User | null; emailConfig: AppData["email"]; isAdmin: boolean; updateUser: (p: Partial<User>) => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void; tab: SettingsTab; setTab: (tab: SettingsTab) => void }) {
  const [username, setUsername] = useState(user?.username ?? "");
  const [fullName, setFullName] = useState(user?.fullName ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? "");
  const [bannerUrl, setBannerUrl] = useState(user?.bannerUrl ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [bannerSize, setBannerSize] = useState<User["bannerSize"]>(user?.bannerSize ?? "wide");
  const [cropBannerSrc, setCropBannerSrc] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [twoFactorSecret, setTwoFactorSecret] = useState(user?.twoFactorSecret || `ANISAW-${makeId("2fa").toUpperCase()}`);
  if (!user) return <Gate />;
  const saveAccount = async () => {
    if (!validUsername(username.trim())) return setMessage("Username can only use lowercase letters, dot, and underscore.");
    updateUser({ username: username.trim(), fullName, avatarUrl, bannerUrl, bannerSize });
    setMessage("Saved changes successfully.");
  };
  const changePassword = async () => {
    if (await sha256(currentPassword) !== user.passwordHash) return setMessage("Existing password is wrong.");
    if (password.length <= 8) return setMessage("Password needs more than 8 characters.");
    updateUser({ passwordHash: await sha256(password) });
    setCurrentPassword("");
    setPassword("");
    setMessage("Saved changes successfully.");
  };
  const sendEmailCode = async () => {
    try {
      const response = await fetch("/api/email/send-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: "email verification", config: emailConfig }) });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "OTP send failed.");
      setMessage("OTP sent to your email.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "OTP send failed.");
    }
  };
  const verifyEmail = async () => {
    try {
      const response = await fetch("/api/email/verify-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code: emailCode }) });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong OTP.");
      updateUser({ email, emailVerified: true });
      setMessage("Saved changes successfully.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Wrong OTP.");
    }
  };
  const enable2FA = () => {
    if (!/^\d{6}$/.test(twoFactorCode)) return setMessage("Enter a valid 6 digit authenticator code.");
    updateUser({ twoFactorEnabled: true, twoFactorSecret });
    setMessage("Saved changes successfully.");
  };
  return <div className="settings-layout"><aside className="settings-sidebar"><h1>Settings</h1><button className={tab === "account" ? "active" : ""} onClick={() => { setTab("account"); go("settings"); }}>Account info</button><button className={tab === "security" ? "active" : ""} onClick={() => { setTab("security"); go("settings", "security"); }}>Security info</button>{isAdmin && <button onClick={() => go("admin")}>Admin panel</button>}<button className="danger-link" onClick={logout}>LogOut</button></aside><section className="settings-content">{tab === "account" ? <div className="settings-card"><h2>Account info</h2><div className="settings-avatar-row"><img src={avatarUrl || gravatar(user.email)} alt={username} /><div className="avatar-choice-row"><button className="change-btn" onClick={() => setAvatarUrl(gravatar(user.email))}>Use gravatar</button><button className="change-btn" onClick={() => setAvatarUrl("")}>Use custom avatar</button></div></div><label className="field"><span>Custom avatar image link</span><input value={avatarUrl} onChange={(e) => setAvatarUrl(e.target.value)} placeholder="https://... supports gif too" /></label><CropUpload label="Upload / crop avatar" aspect={1} onDone={setAvatarUrl} /><label className="field"><span>Profile banner image / gif link</span><input value={bannerUrl} onChange={(e) => setBannerUrl(e.target.value)} placeholder="https://.../banner.gif" /></label><CropUpload label="Upload / crop profile banner" aspect={32 / 10} onDone={setBannerUrl} /><label className="field"><span>Profile banner size</span><select value={bannerSize} onChange={(e) => setBannerSize(e.target.value as User["bannerSize"])}><option value="compact">Compact 320 x 100</option><option value="wide">Wide full banner</option><option value="cinema">Cinema banner</option><option value="full">Full page banner</option></select></label><button type="button" className={`settings-banner-preview profile-banner profile-banner-${bannerSize || "wide"} ${bannerUrl ? "" : "empty"}`} onClick={() => bannerUrl && setCropBannerSrc(bannerUrl)}>{bannerUrl ? <img src={bannerUrl} alt="" /> : <span>No banner selected</span>}</button>{cropBannerSrc && <ImageCropModal src={cropBannerSrc} aspect={32 / 10} onDone={setBannerUrl} onClose={() => setCropBannerSrc("")} />}<label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} /></label><label className="field"><span>Full name / nickname</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} /></label><button className="settings-save-btn" onClick={saveAccount}>Save changes</button></div> : <div className="settings-card"><h2>Security info</h2><label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label><div className="settings-inline-actions"><button className="btn-outline" onClick={sendEmailCode}>Send code</button><input value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Email code" /><button className="btn-primary" onClick={verifyEmail}>Verify email</button></div><div className="settings-static-row"><span>Email verification</span><strong>{user.emailVerified ? "Verified" : "Not verified"}</strong></div><label className="field"><span>Existing password</span><input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} /></label><label className="field"><span>New password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label><button className="btn-primary full" onClick={changePassword}>Change password</button><div className="twofa-box"><h3>Google Authenticator 2FA</h3><p>Secret: <code>{twoFactorSecret}</code></p><label className="field"><span>Authenticator code</span><input value={twoFactorCode} onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label><button className="btn-outline" onClick={() => setTwoFactorSecret(`ANISAW-${makeId("2fa").toUpperCase()}`)}>Regenerate secret</button><button className="btn-primary" onClick={enable2FA}>{user.twoFactorEnabled ? "Update 2FA" : "Enable 2FA"}</button></div><button className="danger full" onClick={logout}>LogOut</button></div>}</section></div>;
}

function AnimeDetail({ anime, related, go, addUserList, saveToCollection, startWatch }: { anime: Anime; related: Anime[]; go: (p: Page, id?: string) => void; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; saveToCollection: (animeId: string) => void; startWatch: (episodeId: string) => void }) {
  const firstEpisode = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes)[0];
  const genreText = (anime.genres?.length ? anime.genres : [anime.genre]).join(", ");
  return <div><section className="anime-detail-hero"><div className="anime-detail-bg" style={{ backgroundImage: `url(${anime.banner || anime.poster})` }} /><div className="anime-detail-content"><img className="anime-poster-lg" src={anime.poster} alt={anime.title} /><div><h1>{anime.title}</h1><div className="anime-meta-row"><span>{anime.year}</span>{anime.studio && <span>{anime.studio}</span>}<span>{genreText}</span><span className="rating-badge">{anime.rating}</span></div><p>{anime.synopsis}</p><div className="anime-detail-btns"><button className="btn-primary" disabled={!firstEpisode} onClick={() => firstEpisode && startWatch(firstEpisode.id)}>Watch</button><button className="btn-outline" onClick={() => saveToCollection(anime.id)}>Save to Collection</button><button className="btn-ghost" onClick={() => addUserList("toWatch", anime.id)}>To Watch</button></div></div></div></section><section className="anime-detail-body"><h2 className="section-label">Episodes</h2><EpisodeList anime={anime} startWatch={startWatch} /><h2 className="section-label">More {genreText} Anime</h2><div className="anime-grid">{related.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div></section></div>;
}

function EpisodeList({ anime, startWatch }: { anime: Anime; startWatch: (episodeId: string) => void }) {
  return <div className="episode-stack">{anime.seasons.map((s) => <div key={s.id} className="episode-season"><h3>{s.title}</h3>{s.parts.map((p) => <div key={p.id}><h4>{p.title}</h4>{p.episodes.map((e) => <button className="episode-row" key={e.id} onClick={() => startWatch(e.id)}><span>{e.number}. {e.title}</span><small>{e.sources.length} source(s)</small></button>)}</div>)}</div>)}</div>;
}

function Watch({ data, commit, user, anime, episode, recommendations, startWatch, go, setMessage }: { data: AppData; commit: (d: AppData) => void; user: User | null; anime?: Anime; episode?: Episode; recommendations: Anime[]; startWatch: (episodeId: string) => void; go: (p: Page, id?: string) => void; setMessage: (v: string) => void }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const jwHostRef = useRef<HTMLDivElement | null>(null);
  const jwPlayerRef = useRef<any | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [language, setLanguage] = useState<LanguageOption>("Japanese");
  const [speed, setSpeed] = useState("1");
  const [volume, setVolume] = useState("1");
  const [sourceUrl, setSourceUrl] = useState(episode?.sources[0]?.url ?? "");
  const [qualityChoice, setQualityChoice] = useState("Auto");
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playerStarted, setPlayerStarted] = useState(false);
  const [previewFrame, setPreviewFrame] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [seasonFilter, setSeasonFilter] = useState<number | "all">("all");
  const [autoNext, setAutoNext] = useState(true);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [adState, setAdState] = useState<"idle" | "required" | "playing" | "completed">("idle");
  const [adSeconds, setAdSeconds] = useState(0);
  const [adblockDetected, setAdblockDetected] = useState(false);
  const sources = episode?.sources ?? [];
  const visibleSources = sources.filter((s) => s.language === language);
  const source = sources.find((s) => s.url === sourceUrl) ?? visibleSources[0] ?? sources[0];
  const isEmbed = !!source && (source.url.includes("youtube.com") || source.url.includes("youtu.be") || source.url.includes("bilibili"));
  const useNativeVideo = !!source && !isEmbed && (source.kind === "file" || source.url.startsWith("data:") || source.url.startsWith("blob:") || /\.(mp4|webm|ogg)(\?|#|$)/i.test(source.url));
  const seasons = anime?.seasons ?? [];
  const allEpisodes = seasons.flatMap((season) => season.parts.flatMap((part) => part.episodes.map((ep) => ({ ...ep, season, part }))));
  const episodeIndex = episode ? allEpisodes.findIndex((ep) => ep.id === episode.id) : -1;
  const prevEpisode = episodeIndex > 0 ? allEpisodes[episodeIndex - 1] : null;
  const nextEpisode = episodeIndex >= 0 ? allEpisodes[episodeIndex + 1] : null;
  const activeSeasonNumber = allEpisodes.find((ep) => ep.id === episode?.id)?.season.number ?? seasons[0]?.number ?? "all";
  const shownEpisodes = seasonFilter === "all" ? allEpisodes : allEpisodes.filter((ep) => ep.season.number === seasonFilter);
  const shouldShowSidebar = anime?.format !== "MOVIE" && !(anime?.format === "OVA" && allEpisodes.length <= 1);
  const unlocked = !!user && (canBypassAds(user.role) || data.unlocks.some((unlock) => unlock.userId === user.id && unlock.episodeId === episode?.id));
  const adRequired = !!user && !!anime && !!episode && data.ads.enabled && user.role === "free user" && !unlocked;
  useEffect(() => {
    if (!sources.some((s) => s.url === sourceUrl)) setSourceUrl(sources[0]?.url ?? "");
    setQualityChoice("Auto");
    setPlayerStarted(false);
    setPreviewFrame(anime?.banner || anime?.poster || "");
  }, [episode?.id, sources, sourceUrl]);
  useEffect(() => {
    if (episode) setSeasonFilter(activeSeasonNumber);
  }, [episode?.id, activeSeasonNumber]);
  useEffect(() => {
    setAdState(adRequired ? "required" : "completed");
    setAdSeconds(0);
  }, [adRequired, episode?.id]);
  useEffect(() => {
    if (data.ads.antiAdblock) {
      setAdblockDetected(data.ads.enabled && !data.ads.providerScript.trim() && user?.role === "free user");
    }
  }, [data.ads, user?.role]);
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = Number(speed);
      videoRef.current.volume = Number(volume);
    }
    try {
      jwPlayerRef.current?.setPlaybackRate?.(Number(speed));
      jwPlayerRef.current?.setVolume?.(Number(volume) * 100);
    } catch {}
  }, [speed, volume, source?.url]);
  useEffect(() => {
    if (!jwHostRef.current || !source || isEmbed || useNativeVideo) return;
    let canceled = false;
    loadJwPlayer().then(() => {
      if (canceled || !jwHostRef.current || !window.jwplayer) return;
      jwPlayerRef.current?.remove?.();
      jwPlayerRef.current = window.jwplayer(jwHostRef.current).setup({
        file: source.url,
        image: anime?.banner || anime?.poster || "",
        width: "100%",
        height: "100%",
        autostart: false,
        controls: true,
        stretching: "uniform",
        playbackRateControls: true,
        playbackRates: [0.5, 1, 1.25, 1.5, 2],
        tracks: source.subtitles?.map((track) => ({ file: track.url, label: track.label, kind: "captions", default: false })) ?? []
      });
      jwPlayerRef.current.on("time", onTimeUpdate);
      jwPlayerRef.current.on("ready", onTimeUpdate);
      jwPlayerRef.current.on("bufferChange", onTimeUpdate);
      jwPlayerRef.current.on("play", () => setIsPlaying(true));
      jwPlayerRef.current.on("pause", () => setIsPlaying(false));
      jwPlayerRef.current.on("firstFrame", () => setPreviewFrame(anime?.banner || anime?.poster || previewFrame));
      jwPlayerRef.current.on("complete", () => autoNext && nextEpisode ? setCountdown(5) : setMessage("Finished. No next episode."));
      jwPlayerRef.current.setVolume?.(Number(volume) * 100);
      jwPlayerRef.current.setPlaybackRate?.(Number(speed));
    }).catch(() => setMessage("JW Player failed to load. Check internet or JW library access."));
    return () => {
      canceled = true;
      jwPlayerRef.current?.remove?.();
      jwPlayerRef.current = null;
    };
  }, [isEmbed, useNativeVideo, source?.url, source?.kind]);
  useEffect(() => {
    if (!jwPlayerRef.current || !source || isEmbed || useNativeVideo) return;
    jwPlayerRef.current.load?.([{ file: source.url, image: anime?.banner || anime?.poster || "" }]);
  }, [source?.url, isEmbed, useNativeVideo]);
  useEffect(() => {
    if (!source || isEmbed) return;
    let canceled = false;
    const capturePreview = async () => {
      const fallback = anime?.banner || anime?.poster || "";
      setPreviewFrame(fallback);
      if (!source.url || source.url.includes("youtube.com") || source.url.includes("youtu.be") || source.url.includes("bilibili")) return;
      try {
        const video = document.createElement("video");
        video.crossOrigin = "anonymous";
        video.preload = "auto";
        video.muted = true;
        video.playsInline = true;
        video.src = source.url;
        await video.play().catch(() => undefined);
        await new Promise<void>((resolve, reject) => {
          const done = () => resolve();
          video.addEventListener("loadedmetadata", done, { once: true });
          video.addEventListener("error", () => reject(new Error("preview")), { once: true });
          window.setTimeout(() => resolve(), 1200);
        });
        video.currentTime = Math.min(1, Math.max(0, (video.duration || 2) * 0.03));
        await new Promise<void>((resolve) => {
          video.addEventListener("seeked", () => resolve(), { once: true });
          window.setTimeout(() => resolve(), 1000);
        });
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth || 1280;
        canvas.height = video.videoHeight || 720;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const frame = canvas.toDataURL("image/jpeg", 0.78);
        if (!canceled) setPreviewFrame(frame || fallback);
      } catch {
        if (!canceled) setPreviewFrame(fallback);
      }
    };
    void capturePreview();
    return () => { canceled = true; };
  }, [source?.url, isEmbed, anime?.banner, anime?.poster]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !user || !episode) return;
    const saved = user.watchHistory.find((item) => item.episodeId === episode.id);
    if (saved && saved.progress > 5) {
      const resume = () => {
        if (Number.isFinite(saved.progress) && saved.progress < (video.duration || Infinity) - 8) video.currentTime = saved.progress;
      };
      video.addEventListener("loadedmetadata", resume, { once: true });
      return () => video.removeEventListener("loadedmetadata", resume);
    }
  }, [episode?.id, user?.id]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.code === "Space" || event.key.toLowerCase() === "k") {
        event.preventDefault();
        togglePlay();
      }
      if (event.key.toLowerCase() === "f") fullScreen();
      if (event.key === "<") seekBy(-10);
      if (event.key === "=") seekBy(10);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  useEffect(() => {
    if (countdown === null || !nextEpisode) return;
    if (countdown <= 0) {
      startWatch(nextEpisode.id);
      setCountdown(null);
      return;
    }
    const timer = window.setTimeout(() => setCountdown(countdown - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [countdown, nextEpisode, startWatch]);
  if (!anime || !episode) return <div className="page-shell"><h1>Episode not found</h1></div>;
  const togglePlay = () => {
    setPlayerStarted(true);
    if (jwPlayerRef.current) {
      const state = jwPlayerRef.current.getState?.();
      if (state === "playing" || state === "buffering") jwPlayerRef.current.pause?.();
      else jwPlayerRef.current.play?.();
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) video.play();
    else video.pause();
  };
  const formatTime = (value: number) => {
    if (!Number.isFinite(value)) return "0:00";
    const mins = Math.floor(value / 60);
    const secs = Math.floor(value % 60).toString().padStart(2, "0");
    return `${mins}:${secs}`;
  };
  const seekBy = (amount: number) => {
    if (jwPlayerRef.current) {
      const pos = jwPlayerRef.current.getPosition?.() || 0;
      const len = jwPlayerRef.current.getDuration?.() || duration || 0;
      jwPlayerRef.current.seek?.(Math.max(0, Math.min(len, pos + amount)));
      return;
    }
    if (videoRef.current) videoRef.current.currentTime = Math.max(0, Math.min(duration, videoRef.current.currentTime + amount));
  };
  const seekToPointer = (event: MouseEvent<HTMLDivElement>) => {
    if (!duration) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const next = ((event.clientX - rect.left) / rect.width) * duration;
    if (jwPlayerRef.current) jwPlayerRef.current.seek?.(next);
    else if (videoRef.current) videoRef.current.currentTime = next;
  };
  const fullScreen = () => jwPlayerRef.current?.setFullscreen?.(true) ?? containerRef.current?.requestFullscreen?.();
  const toggleMute = () => {
    const next = volume === "0" ? "1" : "0";
    setVolume(next);
    if (videoRef.current) videoRef.current.volume = Number(next);
    jwPlayerRef.current?.setVolume?.(Number(next) * 100);
  };
  const onTimeUpdate = () => {
    if (jwPlayerRef.current) {
      const position = Number(jwPlayerRef.current.getPosition?.() || 0);
      const length = Number(jwPlayerRef.current.getDuration?.() || 0);
      const buffer = Number(jwPlayerRef.current.getBuffer?.() || 0);
      setCurrentTime(position);
      setDuration(length);
      setBuffered(buffer);
      if (user && anime && episode && position > 0) {
        const item = { animeId: anime.id, episodeId: episode.id, progress: position, duration: length, completed: !!length && position >= length * 0.92, updatedAt: new Date().toISOString() };
        const users = data.users.map((candidate) => candidate.id === user.id ? { ...candidate, watchHistory: [item, ...candidate.watchHistory.filter((history) => history.episodeId !== episode.id)].slice(0, 250) } : candidate);
        if (Math.floor(position) % 10 === 0) commit({ ...data, users });
      }
      if (autoNext && nextEpisode && length && position >= length - 0.35 && countdown === null) setCountdown(5);
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    setCurrentTime(video.currentTime);
    setDuration(video.duration || 0);
    if (video.buffered.length && video.duration) setBuffered((video.buffered.end(video.buffered.length - 1) / video.duration) * 100);
    if (user && anime && episode && video.currentTime > 0) {
      const item = { animeId: anime.id, episodeId: episode.id, progress: video.currentTime, duration: video.duration || 0, completed: !!video.duration && video.currentTime >= video.duration * 0.92, updatedAt: new Date().toISOString() };
      const users = data.users.map((candidate) => candidate.id === user.id ? { ...candidate, watchHistory: [item, ...candidate.watchHistory.filter((history) => history.episodeId !== episode.id)].slice(0, 250) } : candidate);
      if (Math.floor(video.currentTime) % 10 === 0) commit({ ...data, users });
    }
    if (autoNext && nextEpisode && video.duration && video.currentTime >= video.duration - 0.35 && countdown === null) setCountdown(5);
  };
  const handleVideoDoubleClick = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (x < rect.width * 0.33) seekBy(-10);
    else if (x > rect.width * 0.66) seekBy(10);
    else togglePlay();
  };
  const startRewardAd = () => {
    setAdState("playing");
    setAdSeconds(0);
    const id = makeId("adlog");
    const tick = window.setInterval(() => {
      setAdSeconds((seconds) => {
        if (seconds >= 24) {
          window.clearInterval(tick);
          if (user && anime && episode) {
            commit({
              ...data,
              adAnalytics: { ...data.adAnalytics, totalViews: data.adAnalytics.totalViews + 1, rewardedCompletions: data.adAnalytics.rewardedCompletions + 1, revenueEstimate: Number((data.adAnalytics.revenueEstimate + data.adAnalytics.rpm / 1000).toFixed(4)) },
              adLogs: [...data.adLogs, { id, userId: user.id, animeId: anime.id, episodeId: episode.id, provider: data.ads.provider, completed: true, watchedSeconds: 25, createdAt: new Date().toISOString() }],
              unlocks: [...data.unlocks, { id: makeId("unlock"), userId: user.id, animeId: anime.id, episodeId: episode.id, unlockedAt: new Date().toISOString() }]
            });
          }
          setAdState("completed");
          setPlayerStarted(true);
          jwPlayerRef.current?.play?.();
          videoRef.current?.play().catch(() => undefined);
          return 25;
        }
        return seconds + 1;
      });
    }, 1000);
  };
  const closeAdEarly = () => {
    if (user && anime && episode) {
      commit({ ...data, adAnalytics: { ...data.adAnalytics, totalViews: data.adAnalytics.totalViews + 1, failedCompletions: data.adAnalytics.failedCompletions + 1 }, adLogs: [...data.adLogs, { id: makeId("adlog"), userId: user.id, animeId: anime.id, episodeId: episode.id, provider: data.ads.provider, completed: false, watchedSeconds: adSeconds, createdAt: new Date().toISOString() }] });
    }
    setAdState("required");
    setMessage("Ad closed early. Episode playback is locked.");
  };
  const playableSources = visibleSources.length ? visibleSources : sources;
  const languageSources = Array.from(new Set(sources.map((item) => item.language)));
  const qualitySources = Array.from(new Set(sources.map((item) => item.quality).filter(Boolean)));
  const chooseQuality = (quality: string) => {
    setQualityChoice(quality);
    const found = quality === "Auto"
      ? playableSources.find((item) => item.kind === "hls" || item.url.endsWith(".m3u8")) ?? playableSources.find((item) => item.quality === "1080p") ?? playableSources.find((item) => item.quality === "720p") ?? playableSources[0]
      : playableSources.find((item) => item.quality === quality) ?? sources.find((item) => item.language === language && item.quality === quality) ?? playableSources[0];
    if (found) {
      setLanguage(found.language);
      setSourceUrl(found.url);
    }
    setSettingsOpen(false);
  };
  const embedUrl = source?.url.includes("youtube.com/watch")
    ? source.url.replace("watch?v=", "embed/")
    : source?.url.includes("youtu.be/")
      ? source.url.replace("youtu.be/", "www.youtube.com/embed/")
      : source?.url;
  const settingsMenu = <div className="quality-wrap"><button className="ctrl-btn icon-btn" onClick={() => setSettingsOpen(!settingsOpen)} title="Settings"><img src="/assets/icons/settings.png" alt="" /></button>{settingsOpen && <div className="quality-menu"><h4>Quality</h4>{(["Auto", "480p", "720p", "1080p"] as const).map((q) => <button key={q} className={qualityChoice === q || (q !== "Auto" && source?.quality === q) ? "active" : ""} onClick={() => chooseQuality(q)}>{q}</button>)}{qualitySources.length > 0 && <p className="quality-note">Auto uses HLS adaptive streaming when your source is .m3u8. External links use the closest quality you added.</p>}<h4>Source</h4>{playableSources.map((item) => <button key={`${item.language}-${item.url}`} className={item.url === source?.url ? "active" : ""} onClick={() => { setSourceUrl(item.url); setQualityChoice(item.quality || "Auto"); setSettingsOpen(false); }}>{item.quality || "Auto"} - {item.language}</button>)}{!isEmbed && <label><span>Speed</span><select value={speed} onChange={(e) => setSpeed(e.target.value)}><option value="0.5">0.5x</option><option value="1">1x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2x</option></select></label>}</div>}</div>;
}

function Article({ article, articles, go }: { article: NewsArticle; articles: NewsArticle[]; go: (p: Page, id?: string) => void }) {
  return <div className="article-page"><small>{article.time}</small><h1>{article.title}</h1><img className="article-hero-img" src={article.image} alt={article.title} />{article.body.map((p) => <p key={p}>{p}</p>)}<h2>You May Also Read</h2><div className="news-grid">{articles.filter((n) => n.id !== article.id).map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
}

function AuthModal({ mode, users, emailConfig, close, switchMode, login, signup }: { mode: "login" | "signup"; users: User[]; emailConfig: AppData["email"]; close: () => void; switchMode: () => void; login: (e: string, p: string) => Promise<string | void>; signup: (e: string, u: string, p: string, f?: string) => Promise<string | void> }) {
  const [email, setEmail] = useState("");
  const [username, setUsername] = useState("");
  const [fullName, setFullName] = useState("");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [otpMode, setOtpMode] = useState(false);
  const [useTwoFactor, setUseTwoFactor] = useState(false);
  const [localError, setLocalError] = useState("");
  const emailRequireOtp = emailConfig.enabled && emailConfig.requireOtp;
  const needsTwoFactor = mode === "login" && users.find((user) => user.email.toLowerCase() === email.toLowerCase())?.twoFactorEnabled;
  const beginOtp = async () => {
    try {
      const response = await fetch("/api/email/send-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: mode, config: emailConfig }) });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "OTP send failed.");
      setOtpMode(true);
      setLocalError("OTP sent to your email.");
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "OTP send failed.");
    }
  };
  const verifyOtp = async () => {
    const response = await fetch("/api/email/verify-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, code: otp }) });
    const json = await response.json();
    if (!response.ok || !json.ok) throw new Error(json.error || "Wrong OTP.");
  };
  const submit = async () => {
    setLocalError("");
    if (mode === "signup") {
      if (!validUsername(username.trim())) return setLocalError("Username can only use lowercase letters, dot, and underscore.");
      if (emailRequireOtp && !otpMode) return void beginOtp();
      if (emailRequireOtp) {
        try { await verifyOtp(); } catch (error) { return setLocalError(error instanceof Error ? error.message : "Wrong OTP."); }
      }
      const error = await signup(email, username, password, fullName);
      if (error) setLocalError(error);
      return;
    }
    if ((emailRequireOtp || needsTwoFactor) && !otpMode) return void beginOtp();
    if (otpMode && !useTwoFactor) {
      try { await verifyOtp(); } catch (error) { return setLocalError(error instanceof Error ? error.message : "Wrong OTP."); }
    }
    if (otpMode && useTwoFactor && !/^\d{6}$/.test(otp)) return setLocalError("Enter a valid 6 digit authenticator code.");
    const error = await login(email, password);
    if (error) setLocalError(error);
  };
  return <div className="modal-overlay"><div className="modal auth-modal"><button className="modal-close" onClick={close}>x</button><h2>{mode === "login" ? "Log In" : "Create Account"}</h2>{localError && <div className={localError.includes("sent") ? "inline-status success" : "inline-status error"}>{localError}</div>}<label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>{mode === "signup" && <><label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} placeholder="lowercase_letters.only" /></label><label className="field"><span>Full name / nickname</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} /></label></>}<label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>{otpMode && <><label className="field"><span>{useTwoFactor ? "2FA code" : "Email code"}</span><input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>{needsTwoFactor && <button className="btn-ghost" onClick={() => { setUseTwoFactor(!useTwoFactor); setOtp(""); }}>{useTwoFactor ? "Use email verification" : "Try another way: Use 2 Factor Authentication"}</button>}</>}<button className="btn-primary full" onClick={submit}>{otpMode ? "Verify" : mode === "login" ? "Log In" : "Sign Up"}</button><button className="btn-ghost" onClick={switchMode}>{mode === "login" ? "Need an account?" : "Already have an account?"}</button></div></div>;
}

function ImageCropModal({ src, aspect, onDone, onClose }: { src: string; aspect: number; onDone: (url: string) => void; onClose: () => void }) {
  const isGif = src.startsWith("data:image/gif") || src.toLowerCase().includes(".gif");
  const [zoom, setZoom] = useState(1);
  const [x, setX] = useState(50);
  const [y, setY] = useState(50);
  const save = () => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const sourceAspect = img.width / img.height;
      const width = sourceAspect >= aspect ? img.width : Math.round(img.height * aspect);
      const height = Math.round(width / aspect);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const scale = Math.max(width / img.width, height / img.height) * zoom;
      const drawW = img.width * scale;
      const drawH = img.height * scale;
      const dx = (width - drawW) * (x / 100);
      const dy = (height - drawH) * (y / 100);
      ctx.drawImage(img, dx, dy, drawW, drawH);
      onDone(canvas.toDataURL("image/png", 1));
      onClose();
    };
    img.onerror = () => {
      onDone(src);
      onClose();
    };
    img.src = src;
  };
  return <div className="modal-overlay"><div className="modal crop-modal"><button className="modal-close" onClick={onClose}>x</button><h2>Crop image</h2>{isGif && <p className="muted">GIF animation stays perfect if you use original. Cropping converts it to a still PNG.</p>}<div className="crop-frame" style={{ aspectRatio: String(aspect) }}><img src={src} alt="" style={{ transform: `translate(${50 - x}%, ${50 - y}%) scale(${zoom})` }} /></div><label className="field"><span>Zoom</span><input type="range" min="1" max="3" step="0.05" value={zoom} onChange={(e) => setZoom(Number(e.target.value))} /></label><label className="field"><span>Horizontal</span><input type="range" min="0" max="100" value={x} onChange={(e) => setX(Number(e.target.value))} /></label><label className="field"><span>Vertical</span><input type="range" min="0" max="100" value={y} onChange={(e) => setY(Number(e.target.value))} /></label><div className="admin-actions"><button className="btn-primary" onClick={save}>Use Cropped Image</button><button className="btn-outline" onClick={() => { onDone(src); onClose(); }}>Use Original Quality</button></div></div></div>;
}

function CropUpload({ label, aspect = 16 / 9, onDone }: { label: string; aspect?: number; onDone: (url: string) => void }) {
  const [src, setSrc] = useState("");
  const choose = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setSrc(String(reader.result));
    reader.readAsDataURL(file);
  };
  return <><label className="field"><span>{label}</span><input type="file" accept="image/*" onChange={(e) => choose(e.target.files?.[0])} /></label>{src && <ImageCropModal src={src} aspect={aspect} onDone={onDone} onClose={() => setSrc("")} />}</>;
}

function CollectionModal({ data, commit, close, setMessage }: { data: AppData; commit: (d: AppData) => void; close: () => void; setMessage: (v: string) => void }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  return <div className="modal-overlay"><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Create Playlist</h2><label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label><label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label><button className="btn-primary full" onClick={() => { if (!title.trim()) return setMessage("Save changes failed."); commit({ ...data, collections: [...data.collections, { id: makeId("collection"), title, description, animeIds: [] }] }); setMessage("Saved changes successfully."); close(); }}>Create Playlist</button></div></div>;
}

function SaveToCollectionModal({ data, animeId, commit, close, setMessage }: { data: AppData; animeId: string; commit: (d: AppData) => void; close: () => void; setMessage: (v: string) => void }) {
  const anime = data.animes.find((a) => a.id === animeId);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const saveToExisting = (collectionId: string) => {
    const target = data.collections.find((collection) => collection.id === collectionId);
    const alreadySaved = !!target?.animeIds.includes(animeId);
    commit({
      ...data,
      collections: data.collections.map((collection) => collection.id === collectionId
        ? { ...collection, animeIds: alreadySaved ? collection.animeIds.filter((id) => id !== animeId) : Array.from(new Set([...collection.animeIds, animeId])) }
        : collection)
    });
    setMessage(alreadySaved ? "Removed from collection successfully." : "Saved to collection successfully.");
  };
  const createAndSave = () => {
    if (!title.trim()) return;
    commit({ ...data, collections: [...data.collections, { id: makeId("collection"), title, description, animeIds: [animeId] }] });
    setMessage("Created playlist and saved anime.");
    setTitle("");
    setDescription("");
  };
  return <div className="modal-overlay"><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Save to Collection</h2>{anime && <div className="save-anime-preview"><img src={anime.poster} alt="" /><span>{anime.title}</span></div>}{data.collections.length > 0 ? <div className="collection-save-list">{data.collections.map((collection) => <button key={collection.id} className={collection.animeIds.includes(animeId) ? "active-pill" : ""} onClick={() => saveToExisting(collection.id)}>{collection.title}<small>{collection.animeIds.includes(animeId) ? "Saved - click to remove" : "Click to add"}</small></button>)}</div> : <p className="muted">No playlist yet. Create one first.</p>}<h3 className="modal-subtitle">{data.collections.length ? "New Playlist" : "Create Playlist"}</h3><label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label><label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label><button className="btn-primary full" onClick={createAndSave}>Create and Save</button></div></div>;
}

function Gate() {
  return <div className="page-shell empty-state"><h1>Log in required</h1><p>Please log in to use this page.</p></div>;
}

function EmptyContent({ title, text }: { title: string; text: string }) {
  return <div className="page-shell empty-state"><h1>{title}</h1><p>{text}</p></div>;
}

function Footer({ settings, go }: { settings: SiteSettings; go: (p: Page, id?: string) => void }) {
  return <footer className="footer"><span>Copyright 2026 {settings.footerText || `${settings.siteName || "Anisaw"}.com`}</span><div className="footer-basic-links"><button onClick={() => go("terms")}>Terms & Privacy</button></div><div className="footer-socials">{settings.footerLinks.filter((link) => link.enabled && link.url).map((link) => <a key={link.id} href={link.url} target="_blank" rel="noreferrer" aria-label={link.label} title={link.label}><img src={footerIcons[link.id]} alt="" /></a>)}</div></footer>;
}

function InlineMarkdown({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : <span key={index}>{part}</span>)}</>;
}

function MarkdownTerms({ text }: { text: string }) {
  const safeText = text || "# Terms & service\n\n## Account\n**Details**";
  const lines = safeText.trim() ? safeText.split("\n") : ["# Terms & service", "## Account", "**Details**"];
  return <>{lines.map((raw, index) => {
    const line = raw.trim();
    if (!line) return <br key={index} />;
    if (line.startsWith("## ")) return <h2 key={index}><InlineMarkdown text={line.slice(3)} /></h2>;
    if (line.startsWith("# ")) return <h1 key={index}><InlineMarkdown text={line.slice(2)} /></h1>;
    return <p key={index}><InlineMarkdown text={line} /></p>;
  })}</>;
}

function Terms({ settings }: { settings: SiteSettings }) {
  return <div className="page-shell legal-page"><MarkdownTerms text={settings.termsText || ""} /></div>;
}

function Sitemap({ data, go }: { data: AppData; go: (p: Page, id?: string) => void }) {
  return <div className="page-shell legal-page"><h1>Sitemap</h1><div className="sitemap-grid"><button onClick={() => go("home")}>Home</button><button onClick={() => go("catalog")}>Catalog</button><button onClick={() => go("collections")}>Collections</button><button onClick={() => go("news")}>News</button><button onClick={() => go("terms")}>Terms</button>{data.animes.map((anime) => <button key={anime.id} onClick={() => go("anime", anime.id)}>{anime.title}</button>)}{data.collections.map((collection) => <button key={collection.id} onClick={() => { window.history.pushState(null, "", `/collection/${collection.id}`); window.location.reload(); }}>{collection.title}</button>)}</div></div>;
}

function ErrorPage({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="page-shell error-page"><h1>Error 404</h1><p>Page not found.</p><button className="btn-primary" onClick={() => go("home")}>Back to home</button></div>;
}

function AdminDenied({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="page-shell error-page"><h1>You don't have Permission to Access Admin Panel</h1><p>Staff or higher role is required.</p><button className="btn-primary" onClick={() => go("home")}>Back to Home</button></div>;
}

function Admin({ data, commit, currentUser, allowed, setMessage, go, tab, setTab }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null; allowed: boolean; setMessage: (v: string) => void; go: (p: Page, id?: string) => void; tab: AdminTab; setTab: (tab: AdminTab) => void }) {
  const [selectedId, setSelectedId] = useState(data.animes[0]?.id ?? "");
  const [searchAnime, setSearchAnime] = useState("");
  const [draft, setDraft] = useState<Anime>(data.animes.find((a) => a.id === selectedId) ?? blankAnime());
  useEffect(() => { setDraft(data.animes.find((a) => a.id === selectedId) ?? blankAnime()); }, [selectedId, data.animes]);
  if (!allowed) return <AdminDenied go={go} />;
  const saveAnime = () => {
    const cleanDraft = { ...draft, title: draft.title || "Untitled Anime" };
    const previous = data.animes.find((a) => a.id === cleanDraft.id);
    const exists = !!previous;
    const next = { ...data, animes: exists ? data.animes.map((a) => a.id === cleanDraft.id ? cleanDraft : a) : [...data.animes, cleanDraft] };
    commit(withAudit(next, currentUser, exists ? "anime:edit" : "anime:create", cleanDraft.title, `${exists ? "Edited" : "Created"} anime ${cleanDraft.title}`));
    if (!exists && data.discord.announceNewAnime) {
      void announceDiscord(data.discord, { type: "anime", animeName: cleanDraft.title, poster: cleanDraft.poster, url: `${location.origin}/anime/${cleanDraft.id}` });
    }
    if (exists && data.discord.announceNewEpisode && previous && animeEpisodeCount(cleanDraft) > animeEpisodeCount(previous)) {
      const latest = latestEpisodeInfo(cleanDraft);
      if (latest) void announceDiscord(data.discord, { type: "episode", animeName: cleanDraft.title, episodeName: latest.episode.title, episodeNumber: latest.episode.number, season: latest.season.number, poster: cleanDraft.poster, url: `${location.origin}/watch/${cleanDraft.id}/${latest.episode.id}` });
    }
    setSelectedId(cleanDraft.id);
    setTab("anime");
    setMessage("Saved changes successfully.");
  };
  const delAnime = (id = draft.id) => {
    const deleted = data.animes.find((a) => a.id === id);
    const next = data.animes.filter((a) => a.id !== id);
    commit(withAudit({ ...data, animes: next }, currentUser, "anime:delete", deleted?.title ?? id, `Deleted anime ${deleted?.title ?? id}`));
    setSelectedId(next[0]?.id ?? "");
  };
  const makeNewAnime = () => {
    const next = blankAnime();
    next.seasons = [{ id: makeId("season"), title: "Season 1", number: 1, parts: [] }];
    setDraft(next);
    setSelectedId(next.id);
    setTab("add");
  };
  const visibleAnime = data.animes.filter((anime) => anime.title.toLowerCase().includes(searchAnime.toLowerCase()) || anime.genre.toLowerCase().includes(searchAnime.toLowerCase()));
  return <div className="admin-page"><aside className="admin-sidebar"><h1>Admin</h1><small>Secret owner console</small><button className={tab === "dashboard" ? "active" : ""} onClick={() => { setTab("dashboard"); go("admin"); }}>Dashboard</button><button className={tab === "users" ? "active" : ""} onClick={() => { setTab("users"); go("admin", "users"); }}>Users</button><button className={tab === "anime" ? "active" : ""} onClick={() => { setTab("anime"); go("admin", "anime"); }}>Anime List</button><button className={tab === "add" ? "active" : ""} onClick={() => { makeNewAnime(); go("admin", "add"); }}>Add Anime</button><button className={tab === "news" ? "active" : ""} onClick={() => { setTab("news"); go("admin", "news"); }}>News</button><button className={tab === "hero" ? "active" : ""} onClick={() => { setTab("hero"); go("admin", "hero"); }}>Hero Banner</button><button className={tab === "ads" ? "active" : ""} onClick={() => { setTab("ads"); go("admin", "ads"); }}>Ads</button><button className={tab === "database" ? "active" : ""} onClick={() => { setTab("database"); go("admin", "database"); }}>Database</button><button className={tab === "discord" ? "active" : ""} onClick={() => { setTab("discord"); go("admin", "discord"); }}>Discord Bot</button><button className={tab === "email" ? "active" : ""} onClick={() => { setTab("email"); go("admin", "email"); }}>Email</button>{canManageApis(currentUser?.role) && <button className={tab === "api" ? "active" : ""} onClick={() => { setTab("api"); go("admin", "api"); }}>API Keys</button>}<button className={tab === "footer" ? "active" : ""} onClick={() => { setTab("footer"); go("admin", "footer"); }}>Footer</button><button className={tab === "termsAdmin" ? "active" : ""} onClick={() => { setTab("termsAdmin"); go("admin", "terms"); }}>Terms</button><button className={tab === "aniAi" ? "active" : ""} onClick={() => { setTab("aniAi"); go("admin", "ai"); }}>Ani Ai</button><button className={tab === "site" ? "active" : ""} onClick={() => { setTab("site"); go("admin", "site"); }}>Site Settings</button><button className={tab === "audit" ? "active" : ""} onClick={() => { setTab("audit"); go("admin", "audit"); }}>Audit Logs</button></aside><section className="admin-editor">{tab === "dashboard" && <AdminDashboard data={data} />}{tab === "users" && <UsersAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "site" && <SiteSettingsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Site Settings", "Updated site settings"))} setMessage={setMessage} />}{tab === "footer" && <FooterAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Footer", "Updated footer settings"))} setMessage={setMessage} />}{tab === "termsAdmin" && <TermsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Terms", "Updated terms page"))} setMessage={setMessage} />}{tab === "aniAi" && <AniAiAdmin data={data} commit={commit} currentUser={currentUser} setMessage={setMessage} />}{tab === "ads" && <AdsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Ads", "Updated ad settings"))} setMessage={setMessage} />}{tab === "database" && <DatabaseAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Database", "Updated database settings"))} setMessage={setMessage} />}{tab === "discord" && <DiscordAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "discord:edit", "Discord Bot", "Updated Discord bot settings"))} />}{tab === "email" && <EmailAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "email:edit", "Email", "Updated email settings"))} setMessage={setMessage} />}{tab === "api" && <ApiAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "news" && <NewsAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "hero" && <HeroBannerAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Hero Banner", "Updated hero banner"))} setMessage={setMessage} />}{tab === "audit" && <AuditLogsAdmin data={data} />}{tab === "anime" && <><div className="admin-section-head"><div><h2>Anime List</h2><p>Search, edit, or delete titles.</p></div><button className="btn-primary" onClick={() => { makeNewAnime(); go("admin", "add"); }}>Add Anime</button></div><label className="field"><span>Search anime</span><input value={searchAnime} onChange={(e) => setSearchAnime(e.target.value)} placeholder="Title or genre" /></label><div className="admin-anime-layout"><div className="admin-anime-list">{visibleAnime.map((a) => <button key={a.id} className={a.id === draft.id ? "active" : ""} onClick={() => setSelectedId(a.id)}><img src={a.poster} alt="" /><span><strong>{a.title}</strong><small>{(a.genres?.length ? a.genres : [a.genre]).join(", ")} - {a.seasons.length} season(s)</small></span></button>)}</div><div><AnimeForm draft={draft} setDraft={setDraft} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Save Changes</button><button className="danger" onClick={() => delAnime()}>Delete Anime</button></div><SeasonManager anime={draft} setAnime={setDraft} setMessage={setMessage} /></div></div></>}{tab === "add" && <><div className="admin-section-head"><div><h2>Add Anime</h2><p>Use AniList ID for metadata sync, then add streams/seasons as needed.</p></div></div><AnimeForm draft={draft} setDraft={setDraft} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Create Anime</button><button className="btn-outline" onClick={() => { makeNewAnime(); go("admin", "add"); }}>Clear Form</button></div><SeasonManager anime={draft} setAnime={setDraft} setMessage={setMessage} /></>}</section></div>;
}

function SiteSettingsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState<SiteSettings>(data.settings);
  useEffect(() => setDraft(data.settings), [data.settings]);
  const set = (patch: Partial<SiteSettings>) => setDraft({ ...draft, ...patch });
  const save = () => { commit({ ...data, settings: { ...draft, siteName: draft.siteName || "Anisaw", accentColor: draft.accentColor || "#4ade80" } }); setMessage("Saved changes successfully."); };
  return <div><div className="admin-section-head"><div><h2>Site Settings</h2><p>Change the website name, name color, theme color, and favicon anytime.</p></div></div><div className="site-settings-grid"><section className="admin-panel"><h3>Brand</h3><label className="field"><span>Website name</span><input value={draft.siteName} onChange={(e) => set({ siteName: e.target.value })} placeholder="Anisaw" /></label><label className="field"><span>Name color</span><div className="color-row"><input type="color" value={draft.siteNameColor} onChange={(e) => set({ siteNameColor: e.target.value })} /><input value={draft.siteNameColor} onChange={(e) => set({ siteNameColor: e.target.value })} placeholder="#ffffff" /></div></label><label className="field"><span>Theme color</span><div className="color-row"><input type="color" value={draft.accentColor} onChange={(e) => set({ accentColor: e.target.value })} /><input value={draft.accentColor} onChange={(e) => set({ accentColor: e.target.value })} placeholder="#4ade80" /></div></label><label className="field"><span>Favicon link</span><input value={draft.faviconUrl} onChange={(e) => set({ faviconUrl: e.target.value })} placeholder="https://.../favicon.png" /></label><CropUpload label="Upload favicon" aspect={1} onDone={(url) => set({ faviconUrl: url, appIconUrl: draft.appIconUrl || url })} /><label className="field"><span>PWA app icon link</span><input value={draft.appIconUrl} onChange={(e) => set({ appIconUrl: e.target.value })} placeholder="https://.../app-icon.png" /></label><CropUpload label="Upload PWA app icon" aspect={1} onDone={(url) => set({ appIconUrl: url })} /><button className="btn-primary full" onClick={save}>Save Site Settings</button></section><section className="admin-panel"><h3>Preview</h3><div className={`site-preview hero-preview hero-preview-${draft.heroBannerSize || "leaderboard"}`}><div className="site-preview-hero" style={{ backgroundImage: `url(${draft.heroBannerUrl || data.animes.find((anime) => anime.id === draft.heroAnimeId)?.banner || data.animes[0]?.banner || data.animes[0]?.poster || ""})` }} /><div><strong style={{ color: draft.siteNameColor }}>{draft.siteName || "Anisaw"}</strong><span style={{ color: draft.accentColor }}>Live theme preview</span></div></div></section></div></div>;
}

function HeroBannerAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<SiteSettings>({ ...data.settings, heroBanners: data.settings.heroBanners?.length ? data.settings.heroBanners : [{ id: makeId("hero"), animeId: data.settings.heroAnimeId, imageUrl: data.settings.heroBannerUrl }] });
  const [selectedBannerId, setSelectedBannerId] = useState(draft.heroBanners[0]?.id ?? "");
  const [cropSrc, setCropSrc] = useState("");
  useEffect(() => {
    const banners = data.settings.heroBanners?.length ? data.settings.heroBanners : [{ id: makeId("hero"), animeId: data.settings.heroAnimeId, imageUrl: data.settings.heroBannerUrl }];
    setDraft({ ...data.settings, heroBanners: banners });
    setSelectedBannerId((current) => banners.some((banner) => banner.id === current) ? current : banners[0]?.id ?? "");
  }, [data.settings]);
  const visibleAnime = data.animes.filter((anime) => anime.title.toLowerCase().includes(search.toLowerCase()) || anime.genre.toLowerCase().includes(search.toLowerCase()));
  const selectedBanner = draft.heroBanners.find((banner) => banner.id === selectedBannerId) ?? draft.heroBanners[0];
  const selectedAnime = data.animes.find((anime) => anime.id === selectedBanner?.animeId) ?? data.animes.find((anime) => anime.id === draft.heroAnimeId);
  const previewImage = selectedBanner?.imageUrl || selectedAnime?.banner || selectedAnime?.poster || "";
  const updateBanner = (patch: Partial<{ animeId: string; imageUrl: string }>) => setDraft({ ...draft, heroBanners: draft.heroBanners.map((banner) => banner.id === selectedBanner?.id ? { ...banner, ...patch } : banner) });
  const addBanner = () => {
    if (draft.heroBanners.length >= 10) return setMessage("Maximum 10 hero banners allowed.");
    const next = { id: makeId("hero"), animeId: data.animes[0]?.id ?? "", imageUrl: "" };
    setDraft({ ...draft, heroBanners: [...draft.heroBanners, next] });
    setSelectedBannerId(next.id);
  };
  const removeBanner = () => {
    const next = draft.heroBanners.filter((banner) => banner.id !== selectedBanner?.id);
    setDraft({ ...draft, heroBanners: next });
    setSelectedBannerId(next[0]?.id ?? "");
  };
  const save = () => {
    const banners = draft.heroBanners.slice(0, 10);
    const first = banners[0];
    commit({ ...data, settings: { ...draft, heroBanners: banners, heroAnimeId: first?.animeId ?? "", heroBannerUrl: first?.imageUrl ?? "" } });
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Hero Banner</h2><p>Add up to 10 full-width hero banners. They rotate every 3-5 seconds.</p></div><div className="admin-actions"><button className="btn-outline" onClick={addBanner}>Add Banner</button><button className="btn-primary" onClick={save}>Save Hero Banners</button></div></div><div className="admin-anime-layout"><section className="admin-panel"><label className="field"><span>Banner slots</span><select value={selectedBanner?.id ?? ""} onChange={(e) => setSelectedBannerId(e.target.value)}>{draft.heroBanners.map((banner, index) => <option key={banner.id} value={banner.id}>Banner {index + 1}</option>)}</select></label><div className="site-settings-grid"><label className="field"><span>Rotation seconds</span><select value={String(draft.heroRotationSeconds || 4)} onChange={(e) => setDraft({ ...draft, heroRotationSeconds: Number(e.target.value) })}><option value="3">3 seconds</option><option value="4">4 seconds</option><option value="5">5 seconds</option></select></label><label className="field"><span>Brightness</span><input type="range" min="30" max="100" value={draft.heroBrightness ?? 68} onChange={(e) => setDraft({ ...draft, heroBrightness: Number(e.target.value) })} /></label></div><label className="field"><span>Banner height</span><select value={draft.heroBannerSize || "leaderboard"} onChange={(e) => setDraft({ ...draft, heroBannerSize: e.target.value as SiteSettings["heroBannerSize"] })}><option value="leaderboard">Short Hero</option><option value="large-mobile">Mobile Hero</option><option value="medium-rectangle">Medium Hero</option><option value="large-rectangle">Large Hero</option><option value="half-page">Tall Hero</option></select></label><label className="field"><span>Search anime for this banner</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Anime title or genre" /></label><div className="admin-anime-list">{visibleAnime.map((anime) => <button key={anime.id} className={anime.id === selectedBanner?.animeId ? "active" : ""} onClick={() => updateBanner({ animeId: anime.id })}><img src={anime.poster} alt="" /><span><strong>{anime.title}</strong><small>{anime.genre}</small></span></button>)}</div>{draft.heroBanners.length > 1 && <button className="danger full" onClick={removeBanner}>Delete Selected Banner</button>}</section><section className="admin-panel"><h3>{selectedAnime?.title ?? "Hero media"}</h3><label className="field"><span>Image / GIF link</span><input value={selectedBanner?.imageUrl ?? ""} onChange={(e) => updateBanner({ imageUrl: e.target.value })} placeholder="https://.../banner.gif" /></label><CropUpload label="Upload image / GIF" aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} /><button type="button" className={`site-preview hero-preview hero-preview-${draft.heroBannerSize || "leaderboard"}`} onClick={() => previewImage && setCropSrc(previewImage)}><div className="site-preview-hero" style={{ backgroundImage: `url(${previewImage})`, filter: `brightness(${(draft.heroBrightness ?? 68) / 100})` }} /><div><strong>{selectedAnime?.title ?? "No anime selected"}</strong><span>Banner {Math.max(1, draft.heroBanners.findIndex((banner) => banner.id === selectedBanner?.id) + 1)} preview - click to crop</span></div></button>{cropSrc && <ImageCropModal src={cropSrc} aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} onClose={() => setCropSrc("")} />}<p className="muted">Use Original Quality keeps your uploaded file as-is. Cropping keeps the source resolution instead of shrinking to 1200px.</p></section></div></div>;
}
function EmailAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.email);
  useEffect(() => setDraft(data.email), [data.email]);
  return <div><div className="admin-section-head"><div><h2>Email & OTP</h2><p>Configure email validation and OTP security for registration/login. Real sending needs SMTP on the Node server.</p></div></div><section className="admin-panel"><label className="field"><span>Email system</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>Require OTP</span><select value={String(draft.requireOtp)} onChange={(e) => setDraft({ ...draft, requireOtp: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>From email</span><input value={draft.fromEmail} onChange={(e) => setDraft({ ...draft, fromEmail: e.target.value })} /></label><label className="field"><span>SMTP host</span><input value={draft.smtpHost} onChange={(e) => setDraft({ ...draft, smtpHost: e.target.value })} /></label><label className="field"><span>SMTP port</span><input value={draft.smtpPort} onChange={(e) => setDraft({ ...draft, smtpPort: e.target.value })} /></label><label className="field"><span>SMTP username</span><input value={draft.smtpUser} onChange={(e) => setDraft({ ...draft, smtpUser: e.target.value })} /></label><label className="field"><span>SMTP password</span><input type="password" value={draft.smtpPassword} onChange={(e) => setDraft({ ...draft, smtpPassword: e.target.value })} /></label><button className="btn-primary full" onClick={() => { commit({ ...data, email: draft }); setMessage("Saved changes successfully."); }}>Save Email Setup</button></section></div>;
}

function NewsAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
  const [selectedId, setSelectedId] = useState(data.news[0]?.id ?? "");
  const [draft, setDraft] = useState<NewsArticle>(data.news.find((item) => item.id === selectedId) ?? blankNews());
  useEffect(() => setDraft(data.news.find((item) => item.id === selectedId) ?? blankNews()), [data.news, selectedId]);
  const save = () => {
    const clean = { ...draft, title: draft.title || "Untitled News", body: draft.body.filter(Boolean).length ? draft.body.filter(Boolean) : [""] };
    const exists = data.news.some((item) => item.id === clean.id);
    const news = exists ? data.news.map((item) => item.id === clean.id ? clean : clean.pinned ? { ...item, pinned: false } : item) : [clean, ...data.news.map((item) => clean.pinned ? { ...item, pinned: false } : item)];
    commit(withAudit({ ...data, news }, currentUser, exists ? "news:edit" : "news:create", clean.title, `${exists ? "Edited" : "Created"} news ${clean.title}`));
    setSelectedId(clean.id);
  };
  const create = () => {
    const next = blankNews();
    setDraft(next);
    setSelectedId(next.id);
  };
  return <div><div className="admin-section-head"><div><h2>News</h2><p>Add, edit, or delete news articles shown on the News page.</p></div><button className="btn-primary" onClick={create}>Add News</button></div><div className="admin-anime-layout"><div className="admin-anime-list">{data.news.map((item) => <button key={item.id} className={item.id === draft.id ? "active" : ""} onClick={() => setSelectedId(item.id)}><img src={item.image} alt="" /><span><strong>{item.pinned ? "Pinned - " : ""}{item.title}</strong><small>{item.time}</small></span></button>)}</div><section className="admin-panel"><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label><label className="field"><span>Pin this news</span><select value={String(!!draft.pinned)} onChange={(e) => setDraft({ ...draft, pinned: e.target.value === "true" })}><option value="false">No</option><option value="true">Yes, show first</option></select></label><label className="field"><span>Time label</span><input value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} placeholder="Just now" /></label><label className="field"><span>Image link</span><input value={draft.image} onChange={(e) => setDraft({ ...draft, image: e.target.value })} placeholder="https://..." /></label><CropUpload label="Upload image" aspect={16 / 9} onDone={(url) => setDraft({ ...draft, image: url })} /><label className="field"><span>Body</span><textarea value={draft.body.join("\n\n")} onChange={(e) => setDraft({ ...draft, body: e.target.value.split(/\n\s*\n/) })} /></label><div className="admin-actions"><button className="btn-primary" onClick={save}>Save News</button><button className="danger" onClick={() => { commit(withAudit({ ...data, news: data.news.filter((item) => item.id !== draft.id) }, currentUser, "news:delete", draft.title || draft.id, `Deleted news ${draft.title || draft.id}`)); setSelectedId(data.news[0]?.id ?? ""); }}>Delete News</button></div></section></div></div>;
}

function AdminDashboard({ data }: { data: AppData }) {
  const totalEpisodes = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).length;
  const totalSources = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).flatMap((e) => e.sources).length;
  const admins = data.users.filter((u) => roleRank[u.role] >= roleRank.admin).length;
  const airing = data.animes.filter((a) => a.status.toLowerCase().includes("air")).length;
  const mostWatched = [...data.animes].sort((a, b) => data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === b.id).length - data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === a.id).length)[0];
  return <div><div className="admin-section-head"><div><h2>Dashboard</h2><p>Analyze users, anime, ads, revenue, watch activity, and upload coverage.</p></div></div><div className="metric-grid"><div><strong>{data.users.length}</strong><span>All Users</span></div><div><strong>{admins}</strong><span>Admins+</span></div><div><strong>{data.animes.length}</strong><span>Total Anime</span></div><div><strong>{airing}</strong><span>Airing Titles</span></div><div><strong>{totalEpisodes}</strong><span>Episodes</span></div><div><strong>{totalSources}</strong><span>Video Sources</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Ad Completions</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Ad Revenue</span></div><div><strong>{mostWatched?.title ?? "None"}</strong><span>Most Watched</span></div></div><div className="admin-table"><h3>Recent Anime</h3>{data.animes.slice(0, 6).map((a) => <div className="admin-table-row" key={a.id}><span>{a.title}</span><small>{a.genre}</small><small>{a.rating}</small></div>)}</div></div>;
}

function AuditLogsAdmin({ data }: { data: AppData }) {
  const [userFilter, setUserFilter] = useState("All");
  const [actionFilter, setActionFilter] = useState("All");
  const actions = Array.from(new Set((data.auditLogs ?? []).map((log) => log.action)));
  const users = Array.from(new Set((data.auditLogs ?? []).map((log) => log.actorEmail)));
  const visible = (data.auditLogs ?? []).filter((log) =>
    (userFilter === "All" || log.actorEmail === userFilter) &&
    (actionFilter === "All" || log.action === actionFilter)
  );
  return <div><div className="admin-section-head"><div><h2>Audit Logs</h2><p>Track founder, co-founder, admin, and staff actions across users, anime, news, APIs, and settings.</p></div></div><div className="site-settings-grid"><label className="field"><span>Sort by user</span><select value={userFilter} onChange={(e) => setUserFilter(e.target.value)}><option>All</option>{users.map((email) => <option key={email}>{email}</option>)}</select></label><label className="field"><span>Sort by action</span><select value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}><option>All</option>{actions.map((action) => <option key={action}>{action}</option>)}</select></label></div><div className="audit-log-list">{visible.map((log) => <div className="audit-log-row" key={log.id}><img src={log.actorAvatar || gravatar(log.actorEmail)} alt="" /><div><strong>{log.actorUsername}</strong><small>{log.actorEmail} - <RoleBadge role={log.actorRole} compact /></small></div><span>{log.action}</span><p>{log.details}<small>{new Date(log.createdAt).toLocaleString()}</small></p></div>)}</div>{!visible.length && <p className="muted">No audit logs yet.</p>}</div>;
}

function AdsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.ads);
  useEffect(() => setDraft(data.ads), [data.ads]);
  return <div><div className="admin-section-head"><div><h2>Ads</h2><p>Rewarded video ads use per-episode unlock mode for free users only.</p></div><button className="btn-outline" onClick={() => setMessage("Test rewarded ad callback completed.")}>Test Ad</button></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Enable ads globally</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>Ad provider</span><select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value as AdsConfig["provider"] })}>{adProviders.map((provider) => <option key={provider}>{provider}</option>)}</select></label><label className="field"><span>Provider script</span><textarea value={draft.providerScript} onChange={(e) => setDraft({ ...draft, providerScript: e.target.value })} /></label><label className="field"><span>Rewarded ad unit ID</span><input value={draft.rewardedUnitId} onChange={(e) => setDraft({ ...draft, rewardedUnitId: e.target.value })} /></label><label className="field"><span>Ads required before episode unlock</span><input type="number" min="1" max="1" value={draft.adsBeforeEpisode} onChange={(e) => setDraft({ ...draft, adsBeforeEpisode: Number(e.target.value) })} /></label><label className="field"><span>Anti-adblock</span><select value={String(draft.antiAdblock)} onChange={(e) => setDraft({ ...draft, antiAdblock: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><button className="btn-primary full" onClick={() => { commit({ ...data, ads: draft }); setMessage("Saved changes successfully."); }}>Save Ads</button></section><section className="admin-panel"><h3>Analytics</h3><div className="metric-grid"><div><strong>{data.adAnalytics.totalViews}</strong><span>Total Views</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Completions</span></div><div><strong>{data.adAnalytics.failedCompletions}</strong><span>Failed</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Revenue</span></div><div><strong>{data.adAnalytics.rpm}</strong><span>RPM</span></div></div></section></div></div>;
}

function DatabaseAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.database);
  const bytes = (value: unknown) => new Blob([JSON.stringify(value)]).size;
  const fmt = (value: number) => value > 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(2)} MB` : `${(value / 1024).toFixed(1)} KB`;
  const episodeCount = data.animes.flatMap((anime) => anime.seasons).flatMap((season) => season.parts).flatMap((part) => part.episodes).length;
  const sourceCount = data.animes.flatMap((anime) => anime.seasons).flatMap((season) => season.parts).flatMap((part) => part.episodes).flatMap((episode) => episode.sources).length;
  const totalBytes = bytes(data);
  const availableBytes = Math.max(0, 5 * 1024 * 1024 - totalBytes);
  const download = (name: string, value: unknown) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
    a.download = name;
    a.click();
  };
  const importJson = (file: File | undefined, key: "animes" | "users") => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => commit({ ...data, [key]: JSON.parse(String(reader.result)) });
    reader.readAsText(file);
  };
  const commitDatabase = (next: typeof draft) => {
    commit({ ...data, database: next });
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Database</h2><p>LocalStorage mode saves shared website data into server file database.db. MongoDB mode uses your Mongo username and password with the default cluster.</p></div></div><section className="admin-panel"><h3>Storage Usage</h3><div className="metric-grid"><div><strong>{fmt(totalBytes)}</strong><span>Data used</span></div><div><strong>{draft.mode === "MongoDB" ? "Mongo quota" : fmt(availableBytes)}</strong><span>Available data</span></div><div><strong>{fmt(bytes(data.animes))}</strong><span>Anime data</span></div><div><strong>{fmt(bytes(data.users))}</strong><span>User data</span></div><div><strong>{fmt(bytes(data.collections))}</strong><span>Collection data</span></div><div><strong>{data.animes.length}</strong><span>Animes</span></div><div><strong>{episodeCount}</strong><span>Episodes</span></div><div><strong>{sourceCount}</strong><span>Video sources</span></div><div><strong>{data.users.length}</strong><span>Accounts</span></div></div></section><div className="site-settings-grid"><section className="admin-panel"><h3>Import / Export</h3><button className="btn-outline full" onClick={() => download("animes.json", data.animes)}>Export Animes</button><label className="field"><span>Import animes data</span><input type="file" accept="application/json" onChange={(e) => importJson(e.target.files?.[0], "animes")} /></label><button className="btn-outline full" onClick={() => download("users.json", data.users)}>Export Users</button><label className="field"><span>Import users data</span><input type="file" accept="application/json" onChange={(e) => importJson(e.target.files?.[0], "users")} /></label></section><section className="admin-panel"><h3>Database Setup</h3><div className="settings-static-row"><span>Mongo host</span><strong>{draft.mongoHost || "cluster0.fopxnwe.mongodb.net"}</strong></div><div className="settings-static-row"><span>Database name</span><strong>{draft.databaseName || "anisaw"}</strong></div><div className="settings-static-row"><span>Collection prefix</span><strong>{draft.collectionPrefix || "anisaw"}</strong></div><label className="field"><span>Storage mode</span><select value={draft.mode} onChange={(e) => { const next = { ...draft, mode: e.target.value as "LocalStorage" | "MongoDB" }; setDraft(next); commitDatabase(next); }}><option value="LocalStorage">LocalStorage / database.db</option><option value="MongoDB">MongoDB</option></select></label>{draft.mode === "MongoDB" && <><label className="field"><span>Mongo username</span><input value={draft.mongoUsername} onChange={(e) => setDraft({ ...draft, mongoUsername: e.target.value })} placeholder="shadabkan76_db_user" /></label><label className="field"><span>Mongo password</span><input type="password" value={draft.mongoPassword} onChange={(e) => setDraft({ ...draft, mongoPassword: e.target.value })} placeholder="Enter password" /></label></>}{draft.mode === "LocalStorage" && <p className="muted">LocalStorage mode keeps everything in the shared database.db file. Switch back to MongoDB anytime and your username/password stay saved.</p>}<button className="btn-primary full" onClick={() => { commitDatabase(draft); }}>Save Database Setup</button></section></div></div>;
}

function DiscordAdmin({ data, commit }: { data: AppData; commit: (d: AppData) => void }) {
  const [draft, setDraft] = useState(data.discord);
  const [status, setStatus] = useState(data.discord.lastStatus || "Offline");
  useEffect(() => setDraft(data.discord), [data.discord]);
  const saveConfig = (nextStatus = status) => commit({ ...data, discord: { ...draft, lastStatus: nextStatus } });
  const apiCall = async (path: string, loading: string) => {
    saveConfig(loading);
    setStatus(loading);
    try {
      const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
      const json = await response.json();
      const next = json.ok ? (json.status || "OK") : `Failed: ${json.error || "unknown"}`;
      setStatus(next);
      commit({ ...data, discord: { ...draft, lastStatus: next } });
    } catch {
      const next = "Failed: start the Node server after build to send Discord messages.";
      setStatus(next);
      commit({ ...data, discord: { ...draft, lastStatus: next } });
    }
  };
  const role = draft.roleId ? `<@&${draft.roleId}> ` : "";
  const animeText = String(draft.messageTemplate || "{role}{animename} just released {url}").replaceAll("{role}", draft.mentionRoleOnAnime ? role : "").replaceAll("{animename}", "Solo Leveling").replaceAll("{episodename}", "New Anime").replaceAll("{episode}", "1").replaceAll("{episodenumber}", "1").replaceAll("{season}", "1").replaceAll("{url}", `${location.origin}/anime/solo-leveling`);
  const episodeText = String(draft.messageTemplate || "{role}{animename} episode {episode} just released {url}").replaceAll("{role}", draft.mentionRoleOnEpisode ? role : "").replaceAll("{animename}", "Solo Leveling").replaceAll("{episodename}", "Arise").replaceAll("{episode}", "7").replaceAll("{episodenumber}", "7").replaceAll("{season}", "1").replaceAll("{url}", `${location.origin}/watch/solo-leveling/episode-7`);
  return <div><div className="admin-section-head"><div><h2>Discord Bot</h2><p>Only runtime announcement settings live here. Change bot name/avatar in the Discord Developer Portal.</p></div><div className="admin-actions"><button className="btn-outline" onClick={() => apiCall("/api/discord/start", "Starting bot...")}>Start</button><button className="btn-outline" onClick={() => apiCall("/api/discord/restart", "Restarting bot...")}>Restart</button><button className="danger" onClick={() => apiCall("/api/discord/stop", "Stopping bot...")}>Stop</button><button className="btn-outline" onClick={() => apiCall("/api/discord/status", "Checking status...")}>Check Status</button><button className="btn-outline" onClick={() => apiCall("/api/discord/test", "Sending preview...")}>Send Test</button></div></div><div className="discord-admin-grid"><section className="admin-panel"><div className="settings-static-row"><span>Bot status</span><strong>{status}</strong></div><label className="field"><span>Bot token</span><input type="password" value={draft.botToken} onChange={(e) => setDraft({ ...draft, botToken: e.target.value })} /></label><label className="field"><span>Channel ID</span><input value={draft.channelId} onChange={(e) => setDraft({ ...draft, channelId: e.target.value })} /></label><label className="field"><span>Optional role ID</span><input value={draft.roleId} onChange={(e) => setDraft({ ...draft, roleId: e.target.value })} /></label><div className="site-settings-grid"><label className="field"><span>Bot enabled</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="true">Enabled</option><option value="false">Disabled</option></select></label><label className="field"><span>Anime update</span><select value={String(draft.announceNewAnime)} onChange={(e) => setDraft({ ...draft, announceNewAnime: e.target.value === "true" })}><option value="true">Enabled</option><option value="false">Disabled</option></select></label><label className="field"><span>New episode update</span><select value={String(draft.announceNewEpisode)} onChange={(e) => setDraft({ ...draft, announceNewEpisode: e.target.value === "true" })}><option value="true">Enabled</option><option value="false">Disabled</option></select></label><label className="field"><span>Include role mention</span><select value={String(draft.mentionRoleOnAnime || draft.mentionRoleOnEpisode)} onChange={(e) => setDraft({ ...draft, mentionRoleOnAnime: e.target.value === "true", mentionRoleOnEpisode: e.target.value === "true" })}><option value="true">Enabled</option><option value="false">Disabled</option></select></label></div><label className="field"><span>Message</span><textarea value={draft.messageTemplate} onChange={(e) => setDraft({ ...draft, messageTemplate: e.target.value })} /></label><p className="muted">Placeholders: {"{role}"} {"{animename}"} {"{episodename}"} {"{episode}"} {"{episodenumber}"} {"{season}"} {"{url}"}</p><button className="btn-primary full" onClick={() => { saveConfig("Saved. Use Start or Restart to apply."); setStatus("Saved. Use Start or Restart to apply."); }}>Save Discord Settings</button></section><aside className="discord-preview-stack"><section className="discord-message-preview"><h3>Preview</h3><div className="settings-static-row"><span>Online/offline</span><strong>{status.toLowerCase().includes("online") ? "Online" : "Offline"}</strong></div><div className="settings-static-row"><span>Selected channel</span><strong>{draft.channelId || "No channel selected"}</strong></div></section><section className="discord-message-preview"><h3>Anime update preview</h3><p>{animeText}</p></section><section className="discord-message-preview"><h3>New episode preview</h3><p>{episodeText}</p></section></aside></div></div>;
}
function ApiAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
  const allPerms: ApiPermission[] = ["anime:create", "anime:read", "anime:edit", "anime:delete", "user:create", "user:read", "user:edit", "user:delete", "news:create", "news:read", "news:edit", "news:delete", "collections:read"];
  const [name, setName] = useState("");
  const [permissions, setPermissions] = useState<ApiPermission[]>(["anime:read"]);
  const create = () => {
    if (!name.trim()) return;
    commit(withAudit({ ...data, apiKeys: [...data.apiKeys, { id: makeId("api"), name, key: `anisaw_${crypto.randomUUID().replaceAll("-", "")}`, permissions, createdAt: new Date().toISOString() }] }, currentUser, "api:create", name, `Created API key ${name}`));
    setName("");
  };
  return <div><div className="admin-section-head"><div><h2>API Keys</h2><p>Create partner API keys and permission scopes.</p></div></div><section className="admin-panel"><label className="field"><span>API name</span><input value={name} onChange={(e) => setName(e.target.value)} /></label><div className="check-grid">{allPerms.map((perm) => <label key={perm}><input type="checkbox" checked={permissions.includes(perm)} onChange={(e) => setPermissions(e.target.checked ? [...permissions, perm] : permissions.filter((item) => item !== perm))} />{perm}</label>)}</div><button className="btn-primary full" onClick={create}>Create API</button></section><div className="admin-table">{data.apiKeys.map((api) => <div className="admin-table-row" key={api.id}><span>{api.name}<small>{api.key}</small></span><small>{api.permissions.join(", ")}</small><small>{new Date(api.createdAt).toLocaleDateString()}</small><button className="danger" onClick={() => commit(withAudit({ ...data, apiKeys: data.apiKeys.filter((item) => item.id !== api.id) }, currentUser, "api:delete", api.name, `Deleted API key ${api.name}`))}>Delete</button></div>)}</div></div>;
}

function FooterAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.settings);
  useEffect(() => setDraft(data.settings), [data.settings]);
  return <div><div className="admin-section-head"><div><h2>Footer</h2><p>Change footer copyright text and social links anytime.</p></div></div><section className="admin-panel"><label className="field"><span>Footer website text</span><input value={draft.footerText} onChange={(e) => setDraft({ ...draft, footerText: e.target.value })} /></label>{draft.footerLinks.map((link) => <div className="footer-link-editor" key={link.id}><label><input type="checkbox" checked={link.enabled} onChange={(e) => setDraft({ ...draft, footerLinks: draft.footerLinks.map((item) => item.id === link.id ? { ...item, enabled: e.target.checked } : item) })} />{link.label}</label><input value={link.url} onChange={(e) => setDraft({ ...draft, footerLinks: draft.footerLinks.map((item) => item.id === link.id ? { ...item, url: e.target.value } : item) })} placeholder={`${link.label} link`} /></div>)}<button className="btn-primary full" onClick={() => { commit({ ...data, settings: draft }); setMessage("Saved changes successfully."); }}>Save Footer</button></section></div>;
}

function TermsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const defaultTermsText = "# Terms & service\n\n## Account\n**Details**";
  const [termsText, setTermsText] = useState(data.settings.termsText || defaultTermsText);
  useEffect(() => setTermsText(data.settings.termsText || defaultTermsText), [data.settings.termsText]);
  const save = () => {
    commit({ ...data, settings: { ...data.settings, termsText: termsText || defaultTermsText } });
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Terms</h2><p>Write your Terms page manually with simple markdown placeholders.</p></div></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Terms editor</span><textarea className="terms-editor" value={termsText || ""} onChange={(e) => setTermsText(e.target.value)} placeholder={"# Terms & service\n\n## Account\n**Details**"} /></label><p className="muted">Placeholders: # big title, ## small big title, **bold text**</p><button className="btn-primary full" onClick={save}>Save Terms Page</button></section><section className="admin-panel markdown-preview"><h3>Preview</h3><MarkdownTerms text={termsText || defaultTermsText} /></section></div></div>;
}

type AiChatMessage = { role: "user" | "assistant"; content: string };

const withAiDefaults = (ai?: Partial<AppData["ai"]>) => ({ ...defaultAi, ...(ai ?? {}) });

function AniAiAdmin({ data, commit, currentUser, setMessage }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(withAiDefaults(data.ai));
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<AiChatMessage[]>([{ role: "assistant", content: "Ani Ai online. Save your OpenRouter key/model, then ask me about the website or command me to import anime from AniList." }]);
  useEffect(() => setDraft(withAiDefaults(data.ai)), [data.ai]);
  const save = () => {
    commit(withAudit({ ...data, ai: withAiDefaults(draft) }, currentUser, "settings:edit", "Ani Ai", "Updated OpenRouter AI settings"));
    setMessage("Saved changes successfully.");
  };
  const pushAssistant = (content: string) => setMessages((prev) => [...prev, { role: "assistant", content }]);
  const fetchJsonWithRetry = async (url: string, init?: RequestInit, retries = 3) => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetch(url, init);
        if (response.status === 429 || response.status >= 500) throw new Error(`Provider busy (${response.status})`);
        if (!response.ok) throw new Error(`Provider request failed (${response.status})`);
        return await response.json();
      } catch (error) {
        lastError = error;
        if (attempt === retries) break;
        await wait(850 + attempt * 650);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Provider request failed.");
  };
  const fetchAniListPage = async (page = 1, perPage = 50) => {
    const query = `query($page:Int,$perPage:Int){Page(page:$page,perPage:$perPage){pageInfo{currentPage hasNextPage lastPage total}media(type:ANIME,sort:POPULARITY_DESC){id idMal format season seasonYear status title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}}}}}`;
    const json = await fetchJsonWithRetry("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { page, perPage } }) });
    return {
      media: (json?.data?.Page?.media ?? []) as AniListMedia[],
      pageInfo: json?.data?.Page?.pageInfo ?? { hasNextPage: false, total: 0 }
    };
  };
  const fetchMALPage = async (page = 1, limit = 25) => {
    const json = await fetchJsonWithRetry(`https://api.jikan.moe/v4/anime?page=${page}&limit=${limit}&order_by=popularity&sort=asc&sfw=false`);
    return {
      media: (json?.data ?? []) as JikanAnimeMedia[],
      pageInfo: { hasNextPage: !!json?.pagination?.has_next_page, total: json?.pagination?.items?.total ?? 0 }
    };
  };
  const fetchAniListOne = async (id: string) => {
    const query = `query($id:Int){Media(id:$id,type:ANIME){id idMal format season seasonYear status title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}}}}`;
    const response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id) } }) });
    if (!response.ok) throw new Error("AniList fetch failed.");
    return (await response.json()).data.Media as AniListMedia;
  };
  const runLocalCommand = async (command: string) => {
    const lower = command.toLowerCase();
    const founderOnly = /add all anime|add all animes|delete all anime|delete all animes|delete all user|delete all users/i.test(command);
    if (founderOnly && currentUser?.role !== "founder") return "Denied. Only founder accounts can run add-all or delete-all commands.";
    if (/(delete|edit).*(founder)/i.test(command)) return "Denied. Ani Ai cannot edit or delete founder role users.";
    if (/delete all anime|delete all animes/i.test(command)) {
      const next = withAudit({ ...data, animes: [] }, currentUser, "ai:command", "Ani Ai", "Deleted all anime by founder command");
      commit(next);
      return "Done. All anime records were deleted.";
    }
    if (/delete all user|delete all users/i.test(command)) {
      const kept = data.users.filter((user) => user.role === "founder");
      const next = withAudit({ ...data, users: kept }, currentUser, "ai:command", "Ani Ai", "Deleted all non-founder users by founder command");
      commit(next);
      return `Done. Removed ${data.users.length - kept.length} users and kept ${kept.length} founder account(s).`;
    }
    const singleId = command.match(/anilist(?:\s+id)?\s+(\d+)/i)?.[1];
    if (singleId) {
      const media = await fetchAniListOne(singleId);
      const anime = animeFromAniList(media);
      const exists = data.animes.some((item) => item.anilistId === anime.anilistId || item.id === anime.id);
      const animes = exists ? data.animes.map((item) => item.anilistId === anime.anilistId || item.id === anime.id ? { ...item, ...anime, seasons: item.seasons } : item) : [anime, ...data.animes];
      commit(withAudit({ ...data, animes }, currentUser, exists ? "anime:edit" : "anime:create", anime.title, `Ani Ai synced AniList ID ${singleId}`));
      return `${exists ? "Updated" : "Added"} ${anime.title} from AniList.`;
    }
    const importPlan = parseAniAiImportCommand(command);
    if (importPlan) {
      const animeKey = (anime: Pick<Anime, "title" | "year" | "anilistId" | "malId" | "id">) => anime.anilistId || anime.malId || `${anime.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}-${anime.year}`;
      const existingIds = new Set(data.animes.map((anime) => animeKey(anime)));
      const seenIncoming = new Set<string>();
      const collected: Anime[] = [];
      const startedAt = Date.now();
      const sourceOrder = importPlan.source === "mal" ? (["mal"] as const) : importPlan.source === "anilist" ? (["anilist"] as const) : (["anilist", "mal"] as const);
      const matchesGenre = (mediaGenres: string[] | undefined, mediaFormat?: string, mediaStatus?: string) => {
        if (!importPlan.genre) return true;
        const target = normalizeGenreLabel(importPlan.genre).toLowerCase();
        const searchable = new Set<string>([
          ...(mediaGenres ?? []),
          mediaFormat || "",
          mediaStatus || ""
        ].map((value) => value.toLowerCase()));
        return searchable.has(target) || [...searchable].some((value) => value.includes(target) || target.includes(value));
      };

      pushAssistant(importPlan.mode === "all"
        ? `Starting full ${sourceOrder.length > 1 ? "AniList + MyAnimeList" : sourceOrder[0] === "mal" ? "MyAnimeList" : "AniList"} import. I will keep paging until the catalog ends.`
        : `Starting ${sourceOrder.length > 1 ? "AniList + MyAnimeList" : sourceOrder[0] === "mal" ? "MyAnimeList" : "AniList"} import for ${importPlan.limit} anime${importPlan.genre ? ` in ${normalizeGenreLabel(importPlan.genre)}` : ""}. I’ll keep searching until I find enough matches.`);

      for (const source of sourceOrder) {
        let page = 1;
        let hasNextPage = true;
        let providerTotal = 0;
        while (hasNextPage) {
          const batch = source === "mal" ? await fetchMALPage(page, 25) : await fetchAniListPage(page, 50);
          if (!providerTotal && Number(batch.pageInfo?.total)) {
            providerTotal = Number(batch.pageInfo.total);
            const estimatedSeconds = Math.ceil(providerTotal / 50);
            pushAssistant(`Found about ${providerTotal.toLocaleString()} anime in ${source === "mal" ? "MyAnimeList" : "AniList"}. At 50 anime per second, estimated time is about ${estimatedSeconds < 60 ? `${estimatedSeconds} seconds` : `${Math.ceil(estimatedSeconds / 60)} minutes`}.`);
          }
          hasNextPage = !!batch.pageInfo?.hasNextPage;
          const incoming = source === "mal"
            ? (batch.media as JikanAnimeMedia[]).map((media) => animeFromJikan(media))
            : (batch.media as AniListMedia[]).map((media) => animeFromAniList(media));
          for (const anime of incoming) {
            if (!matchesGenre(anime.genres?.length ? anime.genres : [anime.genre], anime.format, anime.status)) continue;
            const key = anime.anilistId || anime.malId || `${anime.title.toLowerCase()}-${anime.year}`;
            if (seenIncoming.has(key)) continue;
            seenIncoming.add(key);
            collected.push(anime);
            if (importPlan.mode === "count" && collected.length >= importPlan.limit) break;
          }
          if (importPlan.mode === "count" && collected.length >= importPlan.limit) break;
          if (importPlan.mode === "all" && !hasNextPage) break;
          page += 1;
          if (page % 20 === 0) pushAssistant(`Still importing ${source === "mal" ? "MyAnimeList" : "AniList"}... ${collected.length.toLocaleString()} anime collected so far.`);
          await wait(source === "mal" ? 700 : 1000);
          if (page > 2000) break;
        }
        if (importPlan.mode === "count" && collected.length >= importPlan.limit) break;
      }

      const selectedMedia = importPlan.mode === "count" ? collected.slice(0, importPlan.limit) : collected;
      const fresh = selectedMedia.filter((anime) => {
        const key = animeKey(anime);
        return !existingIds.has(key);
      });
      const sourceLabel = sourceOrder.length > 1 ? "AniList + MyAnimeList" : sourceOrder[0] === "mal" ? "MyAnimeList" : "AniList";
      const next = withAudit({ ...data, animes: [...fresh, ...data.animes] }, currentUser, "ai:command", "Ani Ai", `Imported ${fresh.length} anime from ${sourceLabel}`);
      commit(next);
      const elapsedSeconds = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      return importPlan.mode === "all"
        ? `Done All Anime added. Imported ${fresh.length.toLocaleString()} new anime from ${sourceLabel} in ${elapsedSeconds < 60 ? `${elapsedSeconds} seconds` : `${Math.ceil(elapsedSeconds / 60)} minutes`} and skipped ${(selectedMedia.length - fresh.length).toLocaleString()} duplicate(s).`
        : `Done All Anime added. Imported ${fresh.length.toLocaleString()} new anime from ${sourceLabel}${importPlan.genre ? ` for ${normalizeGenreLabel(importPlan.genre)}` : ""} in ${elapsedSeconds < 60 ? `${elapsedSeconds} seconds` : `${Math.ceil(elapsedSeconds / 60)} minutes`} and skipped ${(selectedMedia.length - fresh.length).toLocaleString()} duplicate(s).`;
    }
    const deleteUserEmail = command.match(/delete user\s+([^\s]+)/i)?.[1];
    if (deleteUserEmail) {
      const target = data.users.find((user) => user.email.toLowerCase() === deleteUserEmail.toLowerCase());
      if (!target) return "I could not find that user email.";
      if (target.role === "founder") return "Denied. Ani Ai cannot delete founder accounts.";
      commit(withAudit({ ...data, users: data.users.filter((user) => user.id !== target.id) }, currentUser, "user:delete", target.email, "Ani Ai deleted user"));
      return `Deleted user ${target.email}.`;
    }
    return "";
  };
  const callOpenRouter = async (command: string) => {
    if (!(draft.openRouterKey ?? "").trim()) return "Add and save your OpenRouter API key first.";
    const siteContext = `Website: ${data.settings.siteName}. Anime: ${data.animes.length}. Users: ${data.users.length}. News: ${data.news.length}. Current role: ${currentUser?.role || "guest"}. Founder accounts are protected.`;
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${draft.openRouterKey ?? ""}`, "HTTP-Referer": location.origin, "X-Title": data.settings.siteName || "AniSaw" },
      body: JSON.stringify({ model: draft.model || defaultAi.model, messages: [{ role: "system", content: `${draft.systemPrompt || defaultAi.systemPrompt}\n${siteContext}` }, ...messages.slice(-8), { role: "user", content: command }] })
    });
    const json = await response.json();
    if (!response.ok) throw new Error(json?.error?.message || "OpenRouter request failed.");
    return json.choices?.[0]?.message?.content || "No response from model.";
  };
  const send = async () => {
    const command = input.trim();
    if (!command || busy) return;
    setInput("");
    setBusy(true);
    setMessages((prev) => [...prev, { role: "user", content: command }]);
    try {
      const local = await runLocalCommand(command);
      pushAssistant(local || await callOpenRouter(command));
    } catch (error) {
      pushAssistant(error instanceof Error ? `Failed: ${error.message}` : "Failed: Ani Ai command error.");
      setMessage("Save changes failed.");
    } finally {
      setBusy(false);
    }
  };
  return <div><div className="admin-section-head"><div><h2>Ani Ai</h2><p>OpenRouter powered admin agent with AniList import commands and founder-only protection.</p></div><button className="btn-primary" onClick={save}>Save AI Settings</button></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>OpenRouter API key</span><input type="password" value={draft.openRouterKey ?? ""} onChange={(e) => setDraft({ ...draft, openRouterKey: e.target.value })} placeholder="sk-or-..." /></label><label className="field"><span>OpenRouter AI model</span><input value={draft.model ?? defaultAi.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="openai/gpt-4o-mini" /></label><label className="field"><span>System prompt</span><textarea value={draft.systemPrompt ?? defaultAi.systemPrompt} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} /></label><p className="muted">Founder-only commands: add all anime, delete all anime, delete all users. Founder users can never be edited or deleted by Ani Ai.</p></section><section className="admin-panel ai-panel"><div className="ai-chat">{messages.map((message, index) => <div key={index} className={`ai-message ${message.role} ${message.content.startsWith("Done All Anime added") ? "success" : ""}`}><strong>{message.role === "user" ? "You" : "Ani Ai"}</strong><p>{message.content}</p></div>)}</div><div className="ai-input-row"><input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(); }} placeholder="Ask Ani Ai or type: add anilist 21" /><button className="btn-primary" disabled={busy} onClick={send}>{busy ? "Working..." : "Send"}</button></div></section></div></div>;
}

function UsersAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
  const roleOptions = editableRolesFor(currentUser?.role);
  const [draft, setDraft] = useState({ email: "", username: "", password: "", role: "free user" as User["role"] });
  const [editing, setEditing] = useState<User | null>(null);
  const [searchUser, setSearchUser] = useState("");
  const canEditUser = (target: User) => !!currentUser && currentUser.id !== target.id && roleRank[currentUser.role] > roleRank[target.role];
  const canEditRole = (target: User) => canEditUser(target) && roleOptions.length > 0;
  const saveEdit = () => {
    if (!editing) return;
    commit(withAudit({ ...data, users: data.users.map((user) => user.id === editing.id ? { ...editing, role: canEditRole(user) ? editing.role : user.role } : user) }, currentUser, "user:edit", editing.email, `Edited user ${editing.email}`));
    setEditing(null);
  };
  const addUser = async () => {
    if (!draft.email || !draft.password) return;
    const user: User = { id: makeId("user"), email: draft.email, username: draft.username || draft.email.split("@")[0], role: roleOptions.includes(draft.role) ? draft.role : "free user", passwordHash: await sha256(draft.password), avatarUrl: gravatar(draft.email), watching: [], toWatch: [], watched: [], favorites: [], watchHistory: [] };
    commit(withAudit({ ...data, users: [...data.users, user] }, currentUser, "user:create", user.email, `Created user ${user.email}`));
    setDraft({ email: "", username: "", password: "", role: "free user" });
  };
  const deleteUser = (user: User) => {
    if (!canEditUser(user)) return;
    commit(withAudit({ ...data, users: data.users.filter((item) => item.id !== user.id) }, currentUser, "user:delete", user.email, `Deleted user ${user.email}`));
  };
  const visibleUsers = data.users.filter((user) => [user.username, user.email].join(" ").toLowerCase().includes(searchUser.toLowerCase()));
  return <div><div className="admin-section-head"><div><h2>Users</h2><p>Role edits follow the founder/co-founder/owner/admin/staff permission ladder.</p></div></div><label className="field"><span>Search users</span><input value={searchUser} onChange={(e) => setSearchUser(e.target.value)} placeholder="Username or email" /></label><div className="admin-user-grid"><section className="admin-panel"><h3>Add User</h3><label className="field"><span>Email</span><input value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} /></label><label className="field"><span>Username</span><input value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} /></label><label className="field"><span>Password</span><input type="password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} /></label><label className="field"><span>Role</span><select value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as UserRole })}>{roleOptions.map((role) => <option key={role} value={role}>{roleDisplay(role)}</option>)}</select></label><button className="btn-primary full" onClick={addUser}>Add User</button></section><section className="admin-panel"><h3>Edit User</h3>{editing ? <><label className="field"><span>Email</span><input value={editing.email} onChange={(e) => setEditing({ ...editing, email: e.target.value })} disabled={!canEditUser(editing)} /></label><label className="field"><span>Username</span><input value={editing.username} onChange={(e) => setEditing({ ...editing, username: e.target.value })} disabled={!canEditUser(editing)} /></label><label className="field"><span>Role</span><select value={editing.role} onChange={(e) => setEditing({ ...editing, role: e.target.value as UserRole })} disabled={!canEditRole(editing)}>{roleOptions.map((role) => <option key={role} value={role}>{roleDisplay(role)}</option>)}</select></label><button className="btn-primary" onClick={saveEdit}>Save User</button></> : <p className="muted">Select a user to edit.</p>}</section></div><div className="admin-table">{visibleUsers.map((user) => <div className="admin-table-row" key={user.id}><span>{user.username}<small>{canEditUser(user) ? "" : " Protected"}</small></span><small>{user.email}</small><small><RoleBadge role={user.role} compact /></small><button className="btn-outline" onClick={() => setEditing(user)}>Edit</button><button className="danger" disabled={!canEditUser(user)} onClick={() => deleteUser(user)}>Delete</button></div>)}</div></div>;
}

function AnimeForm({ draft, setDraft }: { draft: Anime; setDraft: (a: Anime) => void }) {
  const set = (patch: Partial<Anime>) => setDraft({ ...draft, ...patch });
  const syncAnilist = async () => {
    if (!draft.anilistId) return;
    const query = `query ($id: Int) { Media(id: $id, type: ANIME) { id idMal format season seasonYear startDate { year } episodes duration status title { romaji english native } description coverImage { extraLarge large } bannerImage genres tags { name } averageScore studios(isMain: true) { nodes { name } } } }`;
    const response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(draft.anilistId) } }) });
    const json = await response.json();
    const media = json.data?.Media;
    if (!media) return;
    setDraft({
      ...draft,
      anilistId: String(media.id),
      malId: media.idMal ? String(media.idMal) : draft.malId,
      format: media.format === "MOVIE" ? "MOVIE" : media.format === "OVA" ? "OVA" : media.format === "ONA" ? "ONA" : media.format === "SPECIAL" ? "SPECIAL" : "TV",
      season: media.season ?? "",
      seasonYear: media.seasonYear ?? draft.seasonYear,
      title: media.title.english || media.title.romaji || media.title.native || draft.title,
      year: media.seasonYear ?? media.startDate?.year ?? draft.year,
      studio: media.studios?.nodes?.[0]?.name ?? draft.studio,
      genre: media.genres?.[0] ?? draft.genre,
      genres: media.genres ?? draft.genres,
      tags: media.tags?.slice(0, 12).map((tag: { name: string }) => tag.name) ?? draft.tags,
      rating: media.averageScore ? Number((media.averageScore / 10).toFixed(1)) : draft.rating,
      status: media.status ?? draft.status,
      poster: media.coverImage?.extraLarge || media.coverImage?.large || draft.poster,
      banner: media.bannerImage || draft.banner,
      synopsis: String(media.description ?? draft.synopsis).replace(/<[^>]+>/g, "")
    });
  };
  const toggleGenre = (genre: string, checked: boolean) => {
    const nextGenres = checked ? Array.from(new Set([...(draft.genres ?? []), genre])) : (draft.genres ?? []).filter((item) => item !== genre);
    set({ genres: nextGenres, genre: nextGenres[0] ?? genre });
  };
  return <div className="form-grid"><div className="anime-image-preview wide"><FastImage className="poster-lock" src={draft.poster} alt={draft.title || "Anime poster"} eager /><div><strong>{draft.title || "Poster preview"}</strong><span>Poster stays locked to 2:3 size after refresh. Banner is only used for hero/detail backgrounds.</span></div></div><div className="anime-banner-preview wide"><div className="anime-banner-preview-img" style={{ backgroundImage: `url(${draft.banner || draft.poster || fallbackImage})` }} /><div><strong>Banner preview</strong><span>{draft.banner ? "This is the wide banner image used in hero/detail backgrounds." : "Add a Banner URL or sync AniList metadata to preview the banner."}</span></div></div><label className="field"><span>AniList ID</span><input value={draft.anilistId ?? ""} onChange={(e) => set({ anilistId: e.target.value })} /></label><label className="field"><span>MAL ID</span><input value={draft.malId ?? ""} onChange={(e) => set({ malId: e.target.value })} /></label><button className="btn-outline wide" onClick={syncAnilist}>Sync Metadata From AniList</button><label className="field"><span>Format</span><select value={draft.format} onChange={(e) => set({ format: e.target.value as Anime["format"] })}><option>TV</option><option>MOVIE</option><option>OVA</option><option>ONA</option><option>SPECIAL</option></select></label><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => set({ title: e.target.value })} /></label><label className="field"><span>Studio</span><input value={draft.studio ?? ""} onChange={(e) => set({ studio: e.target.value })} placeholder="MAPPA, Kyoto Animation..." /></label><label className="field"><span>Year</span><input type="number" value={draft.year} onChange={(e) => set({ year: Number(e.target.value) })} /></label><label className="field"><span>Season</span><select value={draft.season ?? ""} onChange={(e) => set({ season: e.target.value as Anime["season"] })}><option value="">None</option><option>WINTER</option><option>SPRING</option><option>SUMMER</option><option>FALL</option></select></label><div className="field wide"><span>Genres</span><div className="genre-pill-grid">{animeGenreOptions.map((genre) => <button type="button" key={genre} className={(draft.genres ?? []).includes(genre) ? "selected" : ""} onClick={() => toggleGenre(genre, !(draft.genres ?? []).includes(genre))}>{genre}</button>)}</div><small className="muted">Selected: {(draft.genres ?? []).join(", ") || "None"}</small></div><label className="field"><span>Tags comma separated</span><input value={(draft.tags ?? []).join(", ")} onChange={(e) => set({ tags: e.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) })} placeholder="gojo, demons, school" /></label><label className="field"><span>Rating</span><input type="number" step="0.1" value={draft.rating} onChange={(e) => set({ rating: Number(e.target.value) })} /></label><label className="field"><span>Status</span><input value={draft.status} onChange={(e) => set({ status: e.target.value })} /></label><label className="field"><span>Poster URL</span><input value={draft.poster} onChange={(e) => set({ poster: e.target.value })} /></label><label className="field"><span>Banner URL</span><input value={draft.banner} onChange={(e) => set({ banner: e.target.value })} /></label><label className="field wide"><span>Synopsis</span><textarea value={draft.synopsis} onChange={(e) => set({ synopsis: e.target.value })} /></label></div>;
}

function SeasonManager({ anime, setAnime, setMessage }: { anime: Anime; setAnime: (a: Anime) => void; setMessage: (v: string) => void }) {
  const updateSeasons = (seasons: Season[]) => setAnime({ ...anime, seasons });
  return <div className="manager"><h2>Add / Edit / Delete Season</h2><button className="btn-outline" onClick={() => updateSeasons([...anime.seasons, { id: makeId("season"), title: `Season ${anime.seasons.length + 1}`, number: anime.seasons.length + 1, parts: [] }])}>Add Season</button>{anime.seasons.map((season) => <SeasonEditor key={season.id} season={season} update={(next) => updateSeasons(anime.seasons.map((s) => s.id === season.id ? next : s))} remove={() => updateSeasons(anime.seasons.filter((s) => s.id !== season.id))} setMessage={setMessage} />)}</div>;
}

function SeasonEditor({ season, update, remove, setMessage }: { season: Season; update: (s: Season) => void; remove: () => void; setMessage: (v: string) => void }) {
  const updateParts = (parts: Part[]) => update({ ...season, parts });
  const addEpisodeWithoutPart = () => {
    const first = season.parts[0] ?? { id: makeId("part"), title: "Episodes", episodes: [] };
    const nextPart = { ...first, episodes: [...first.episodes, blankEpisode(first.episodes.length + 1)] };
    updateParts(season.parts.length ? season.parts.map((part) => part.id === first.id ? nextPart : part) : [nextPart]);
  };
  return <div className="nested-box"><div className="inline-fields"><input value={season.title} onChange={(e) => update({ ...season, title: e.target.value })} /><input type="number" value={season.number} onChange={(e) => update({ ...season, number: Number(e.target.value) })} /><button className="danger" onClick={remove}>Delete Season</button></div><h3>Episodes and Optional Parts</h3><div className="admin-actions"><button className="btn-outline" onClick={addEpisodeWithoutPart}>Add Episode</button><button className="btn-outline" onClick={() => updateParts([...season.parts, { id: makeId("part"), title: `Part ${season.parts.length + 1}`, episodes: [] }])}>Add Part</button></div>{season.parts.map((part) => <PartEditor key={part.id} part={part} update={(next) => updateParts(season.parts.map((p) => p.id === part.id ? next : p))} remove={() => updateParts(season.parts.filter((p) => p.id !== part.id))} setMessage={setMessage} />)}</div>;
}

function PartEditor({ part, update, remove, setMessage }: { part: Part; update: (p: Part) => void; remove: () => void; setMessage: (v: string) => void }) {
  const updateEpisodes = (episodes: Episode[]) => update({ ...part, episodes });
  return <div className="nested-box soft"><div className="inline-fields"><input value={part.title} onChange={(e) => update({ ...part, title: e.target.value })} /><button className="danger" onClick={remove}>Delete Part</button></div><h3>Add / Edit / Delete Episode</h3><button className="btn-outline" onClick={() => updateEpisodes([...part.episodes, blankEpisode(part.episodes.length + 1)])}>Add Episode</button>{part.episodes.map((episode) => <EpisodeEditor key={episode.id} episode={episode} update={(next) => updateEpisodes(part.episodes.map((e) => e.id === episode.id ? next : e))} remove={() => updateEpisodes(part.episodes.filter((e) => e.id !== episode.id))} setMessage={setMessage} />)}</div>;
}

function EpisodeEditor({ episode, update, remove, setMessage }: { episode: Episode; update: (e: Episode) => void; remove: () => void; setMessage: (v: string) => void }) {
  const [newSource, setNewSource] = useState<EpisodeSource>({ language: "Japanese", kind: "external", url: "", quality: "1080p" });
  const addSource = () => {
    if (!newSource.url) return setMessage("Save changes failed. Add a video link or file first.");
    if (episode.sources.some((source) => source.language === newSource.language)) return setMessage(`Episode ${episode.number} ${newSource.language} already exists.`);
    update({ ...episode, sources: [...episode.sources, newSource] });
    setMessage(`Episode ${episode.number} ${newSource.language} added successfully.`);
    setNewSource({ language: "Japanese", kind: "external", url: "", quality: "1080p" });
  };
  const readFile = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setNewSource({ ...newSource, kind: "file", url: String(reader.result), fileName: file.name });
    reader.readAsDataURL(file);
  };
  return <div className="nested-box episode-edit"><div className="form-grid"><label className="field"><span>Episode Title</span><input value={episode.title} onChange={(e) => update({ ...episode, title: e.target.value })} /></label><label className="field"><span>Number</span><input type="number" value={episode.number} onChange={(e) => update({ ...episode, number: Number(e.target.value) })} /></label><label className="field wide"><span>Synopsis</span><textarea value={episode.synopsis} onChange={(e) => update({ ...episode, synopsis: e.target.value })} /></label></div><div className="source-editor"><select value={newSource.language} onChange={(e) => setNewSource({ ...newSource, language: e.target.value as LanguageOption })}>{languageOptions.map((l) => <option key={l}>{l}</option>)}</select><select value={newSource.quality ?? "1080p"} onChange={(e) => setNewSource({ ...newSource, quality: e.target.value })}><option>480p</option><option>720p</option><option>1080p</option></select><select value={newSource.kind} onChange={(e) => setNewSource({ ...newSource, kind: e.target.value as "external" | "file" | "hls", url: "" })}><option value="hls">HLS .m3u8 stream</option><option value="external">External video link</option><option value="file">Upload video file</option></select>{newSource.kind === "file" ? <input type="file" accept="video/*" onChange={(e) => readFile(e.target.files?.[0])} /> : <input placeholder={newSource.kind === "hls" ? "https://stream/master.m3u8" : "https://video-url"} value={newSource.url} onChange={(e) => setNewSource({ ...newSource, url: e.target.value })} />}<button className="btn-primary" onClick={addSource}>Add Source</button></div><label className="field"><span>Subtitle VTT URL optional</span><input placeholder="https://subtitles/en.vtt" onChange={(e) => setNewSource({ ...newSource, subtitles: e.target.value ? [{ label: "Default", language: "en", url: e.target.value }] : [] })} /></label><div className="source-list">{episode.sources.map((s, i) => <button key={`${s.language}-${i}`} onClick={() => update({ ...episode, sources: episode.sources.filter((_, idx) => idx !== i) })}>{s.language} - {s.quality || "Auto"} - {s.kind} - delete</button>)}</div><button className="danger" onClick={remove}>Delete Episode</button></div>;
}













