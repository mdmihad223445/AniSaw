import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { languageOptions } from "./data";
import { generateSecret as otpGenerateSecret, verify as otpVerify } from "otplib";
import { QRCodeSVG } from "qrcode.react";
import Cropper from "cropperjs";
import "cropperjs/dist/cropper.css";
import { cropAnimatedGif } from "./gifCrop";
import type { AdsConfig, Anime, AnimeCredit, ApiPermission, AppData, Episode, EpisodeSource, LanguageOption, NewsArticle, Part, Season, SiteSettings, User, UserRole, AuditAction } from "./types";
import { getSession, gravatar, makeId, saveData, seedData, setSession, sha256 } from "./storage";

type Page = "home" | "catalog" | "news" | "collections" | "collectionView" | "profile" | "settings" | "anime" | "watch" | "article" | "admin" | "terms" | "sitemap" | "error";
type AdminTab = "dashboard" | "users" | "anime" | "add" | "news" | "hero" | "ads" | "database" | "discord" | "email" | "api" | "footer" | "termsAdmin" | "aniAi" | "site" | "audit";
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
  staff: [],
  characters: [],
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
  staff?: { edges?: { role?: string; node?: { id?: number; name?: { full?: string; native?: string }; image?: { large?: string }; description?: string; siteUrl?: string } }[] };
  characters?: { edges?: { role?: string; node?: { id?: number; name?: { full?: string; native?: string }; image?: { large?: string }; description?: string; siteUrl?: string }; voiceActors?: { name?: { full?: string }; image?: { large?: string } }[] }[] };
  isAdult?: boolean;
};

type AniListPageResult = {
  pageInfo: { total?: number; currentPage?: number; lastPage?: number; hasNextPage?: boolean };
  media: AniListMedia[];
};

const stripHtml = (text?: string | null) => String(text || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim();
const compactDescription = (text?: string | null) => stripHtml(text).replace(/\s+/g, " ").slice(0, 220);
const creditKey = (credit: AnimeCredit) => credit.id || `${credit.name}:${credit.role || ""}`;
const normalizedCreditName = (value?: string | null) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const creditPriority = (credit: AnimeCredit) => {
  const role = String(credit.role || "").toLowerCase();
  const name = normalizedCreditName(credit.name);
  const creatorNameBoost = /\b(eiichirou|eiichiro|oda|gege|akutami|tite|kubo|masashi|kishimoto|hajime|isayama|akira|toriyama)\b/.test(name) ? -250000 : 0;
  // No-image penalty is now small (within same role bucket) so credits without images still
  // appear in their role section instead of being buried below all other roles.
  const noImagePenalty = credit.image ? 0 : 1000;
  const base = role.includes("main")
    || role.includes("original creator")
    || role.includes("original character design")
    || role.includes("creator")
    || role.includes("original work")
    || role.includes("story")
    || role.includes("writer")
    || role.includes("writing")
    || role.includes("mangaka")
    || role.includes("author")
    ? 0
    : role.includes("director") || role.includes("series composition") || role.includes("script") || role.includes("screenplay")
      ? 1
      : role.includes("supporting")
        ? 2
        : 3;
  return base * 1000000 + noImagePenalty + creatorNameBoost - (credit.priority || 0);
};
const dedupeCredits = (credits: AnimeCredit[]) => {
  const seen = new Set<string>();
  return credits.filter((credit) => {
    if (!credit.name) return false;
    const key = `${normalizedCreditName(credit.name)}:${String(credit.role || "").toLowerCase().replace(/\s+/g, " ").trim()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => creditPriority(a) - creditPriority(b) || a.name.localeCompare(b.name));
};
const formatMalName = (name?: string | null) => String(name || "").replace(/^(.+),\s*(.+)$/u, "$1 $2").trim();
const animeTitleKey = (title?: string | null) => slugify(String(title || "").replace(/\b(tv|movie|ova|ona|special)\b/gi, ""));
const animeKeys = (anime: Anime) => Array.from(new Set([
  anime.anilistId ? `anilist:${anime.anilistId}` : "",
  anime.malId ? `mal:${anime.malId}` : "",
  anime.title ? `title:${animeTitleKey(anime.title)}` : "",
  anime.title && anime.year ? `titleyear:${animeTitleKey(anime.title)}:${anime.year}` : ""
].filter(Boolean)));
const validUsername = (value: string) => /^[a-z0-9._]+$/.test(value);
const generateUserId = () => `u_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
const fallbackImage = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='480' height='720' viewBox='0 0 480 720'%3E%3Crect width='480' height='720' fill='%23090909'/%3E%3Cpath d='M144 392h192L276 300l-44 58-28-36z' fill='%23222222'/%3E%3Ccircle cx='202' cy='270' r='26' fill='%23333333'/%3E%3Ctext x='240' y='460' text-anchor='middle' fill='%23777777' font-family='Arial' font-size='28' font-weight='700'%3EAniSaw%3C/text%3E%3C/svg%3E";

declare global {
  interface Window {
    jwplayer?: any;
    __jwPromise?: Promise<void>;
  }
}

function animeFromAniList(media: AniListMedia): Anime {
  const genres = media.isAdult
    ? Array.from(new Set([...(media.genres?.length ? media.genres : ["Drama"]), "Hentai"]))
    : media.genres?.length ? media.genres : ["Action"];
  const staff = dedupeCredits((media.staff?.edges ?? []).map((edge) => ({
    id: edge.node?.id ? `anilist-staff-${edge.node.id}` : undefined,
    name: edge.node?.name?.full || "",
    nativeName: edge.node?.name?.native || "",
    role: edge.role || "Staff",
    image: edge.node?.image?.large || "",
    description: compactDescription(edge.node?.description),
    siteUrl: edge.node?.siteUrl || ""
  })));
  const characters = dedupeCredits((media.characters?.edges ?? []).map((edge) => {
    const voiceActor = edge.voiceActors?.[0];
    return {
      id: edge.node?.id ? `anilist-character-${edge.node.id}` : undefined,
      name: edge.node?.name?.full || "",
      nativeName: edge.node?.name?.native || "",
      role: [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""].filter(Boolean).join(" - ") || "Character",
      image: edge.node?.image?.large || "",
      description: compactDescription(edge.node?.description),
      siteUrl: edge.node?.siteUrl || ""
    };
  }));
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
    synopsis: stripHtml(media.description),
    staff,
    characters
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

const allGenreOptions = [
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
  "Harem",
  "Reverse Harem",
  "Supernatural",
  "Historical",
  "Military",
  "Music",
  "Parody",
  "Hentai"
];

const genreAliases = new Map([
  ["science fiction", "Sci-Fi"],
  ["sci fi", "Sci-Fi"],
  ["scifi", "Sci-Fi"],
  ["rom com", "Romance,Comedy"],
  ["romcom", "Romance,Comedy"],
  ["romantic comedy", "Romance,Comedy"],
  ["healing", "Iyashikei"],
  ["iyashikei", "Iyashikei"],
  ["harem reverse harem", "Harem"],
  ["reverse harem", "Reverse Harem"],
  ["slice life", "Slice of Life"]
]);

const iconUrls = {
  settings: "https://img.icons8.com/?size=100&id=83214&format=png&color=000000",
  play: "https://img.icons8.com/?size=100&id=9978&format=png&color=000000",
  pause: "https://img.icons8.com/?size=100&id=9987&format=png&color=000000",
  stop: "https://img.icons8.com/?size=100&id=9984&format=png&color=000000",
  crown: "https://img.icons8.com/?size=100&id=86727&format=png&color=000000",
  members: "https://img.icons8.com/?size=100&id=22392&format=png&color=000000",
  staff: "https://img.icons8.com/?size=100&id=102072&format=png&color=000000",
  premium: "https://img.icons8.com/?size=100&id=61598&format=png&color=000000",
  verified: "https://img.icons8.com/?size=100&id=98A4yZTt9abw&format=png&color=000000",
  admin: "https://img.icons8.com/?size=100&id=ZdthOWHeUPYa&format=png&color=000000"
};

const roleLabel: Record<UserRole, string> = {
  "founder": "Founder",
  "co-founder": "Co Founder",
  "owner": "Owner",
  "admin": "Admin",
  "staff": "Staff",
  "premium user": "Premium User",
  "free user": "Free User"
};

const roleIcon = (role: UserRole) => {
  if (role === "admin") return iconUrls.admin;
  if (role === "staff") return iconUrls.staff;
  if (role === "premium user") return iconUrls.premium;
  if (role === "free user") return iconUrls.members;
  return iconUrls.crown;
};

const elevatedRoyalRoles = new Set<UserRole>(["founder", "co-founder", "owner"]);
const slugify = (value: string) => String(value || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const animeSlug = (anime: Anime) => slugify(anime.title || anime.id) || anime.id;
const animeMatchesSlug = (anime: Anime, value: string) => {
  const decoded = decodeURIComponent(value);
  return anime.id === decoded || animeSlug(anime) === slugify(decoded);
};
const seasonEpisodePath = (anime: Anime, episode?: Episode) => {
  const found = anime.seasons.flatMap((season) => season.parts.flatMap((part) => part.episodes.map((ep) => ({ season, ep })))).find((item) => item.ep.id === episode?.id);
  return found ? `/watch/${encodeURIComponent(animeSlug(anime))}/season-${found.season.number}/episode-${found.ep.number}` : `/watch/${encodeURIComponent(animeSlug(anime))}`;
};
const adminPathForTab: Record<AdminTab, string> = {
  dashboard: "/admin",
  users: "/admin/user",
  anime: "/admin/animelist",
  add: "/admin/addanime",
  news: "/admin/news",
  hero: "/admin/hero",
  ads: "/admin/ads",
  database: "/admin/database",
  discord: "/admin/discord",
  email: "/admin/email",
  api: "/admin/api",
  footer: "/admin/footer",
  termsAdmin: "/admin/terms",
  aniAi: "/admin/ai",
  site: "/admin/site",
  audit: "/admin/logs"
};
const adminTabFromPath = (path = window.location.pathname): AdminTab => {
  const slug = path.split("/")[2]?.toLowerCase() || "";
  if (["user", "users"].includes(slug)) return "users";
  if (["animelist", "anime", "anime-list"].includes(slug)) return "anime";
  if (["addanime", "add-anime", "add"].includes(slug)) return "add";
  if (slug === "ai") return "aniAi";
  if (slug === "terms") return "termsAdmin";
  if (["logs", "audit"].includes(slug)) return "audit";
  if (slug === "site") return "site";
  if (slug in adminPathForTab) return slug as AdminTab;
  return "dashboard";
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
  youtube: "https://img.icons8.com/?size=100&id=NgVx6SS0Wbjb&format=png&color=000000",
  discord: "https://img.icons8.com/?size=100&id=99290&format=png&color=000000",
  telegram: "https://img.icons8.com/?size=100&id=lUktdBVdL4Kb&format=png&color=000000",
  instagram: "https://img.icons8.com/?size=100&id=32309&format=png&color=000000",
  facebook: "https://img.icons8.com/?size=100&id=118467&format=png&color=000000"
};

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

function profilePath(user: User) {
  // Always link to /profile/@username so the URL is shareable and readable.
  const handle = (user.customId || user.username || "").replace(/^@/, "");
  return `/profile/@${encodeURIComponent(handle)}`;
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
  const imageRef = useRef<HTMLImageElement | null>(null);
  const [ready, setReady] = useState(false);
  const [currentSrc, setCurrentSrc] = useState(src || fallbackImage);
  useEffect(() => {
    setReady(false);
    setCurrentSrc(src || fallbackImage);
  }, [src]);
  useEffect(() => {
    const image = imageRef.current;
    if (image?.complete && image.naturalWidth > 0) setReady(true);
  }, [currentSrc]);
  return <img ref={imageRef} className={`${className ?? ""} ${ready ? "loaded" : "loading"}`} src={currentSrc || fallbackImage} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" fetchPriority={eager ? "high" : "auto"} onLoad={() => setReady(true)} onError={() => { setCurrentSrc(fallbackImage); setReady(true); }} />;
}

function RoleBadge({ role, verified = false }: { role: UserRole; verified?: boolean }) {
  const icon = roleIcon(role);
  return <span className={`role-badge role-${role.replace(/\s+/g, "-")}`}>{elevatedRoyalRoles.has(role) && icon !== iconUrls.crown && <img src={iconUrls.crown} alt="" />}<img src={icon} alt="" /><span>{roleLabel[role]}</span>{verified && <img src={iconUrls.verified} alt="Verified" />}</span>;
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
  const [message, setRawMessage] = useState("");
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [animeToSave, setAnimeToSave] = useState("");
  const [smartSearchOpen, setSmartSearchOpen] = useState(false);
  const manifestUrlRef = useRef("");

  useEffect(() => {
    seedData().then((loaded) => {
      setData(loaded);
      setSessionUserId(getSession()?.userId ?? null);
      const sharedCollection = new URLSearchParams(window.location.search).get("collection");
      const path = window.location.pathname;
      const findAnimeBySlug = (value: string) => loaded.animes.find((anime) => animeMatchesSlug(anime, value));
      if (path === "/" || path === "/home") setPage("home");
      else if (path === "/catalog") setPage("catalog");
      else if (path === "/news") setPage("news");
      else if (path === "/collections" || path === "/collection") setPage("collections");
      else if (path === "/admin" || path.startsWith("/admin/")) setPage("admin");
      else if (path.startsWith("/profile/")) {
        // Support /profile/@username and /profile/username and /profile/<customId>
        const raw = decodeURIComponent(path.split("/").pop() || "");
        setActiveId(raw.replace(/^@/, ""));
        setPage("profile");
      } else if (path === "/profile") {
        setPage("profile");
      } else if (path === "/settings") {
        setPage("settings");
      } else if (path.startsWith("/collection/")) {
        setActiveId(decodeURIComponent(path.split("/").pop() || ""));
        setPage("collectionView");
      } else if (path.startsWith("/anime/")) {
        const slug = decodeURIComponent(path.split("/").pop() || "");
        setActiveId(slug);
        setPage(findAnimeBySlug(slug) ? "anime" : "error");
      } else if (path.startsWith("/watch/")) {
        const [, , rawAnimeSlug = "", maybeSeason = "", maybeEpisode = ""] = path.split("/");
        const anime = findAnimeBySlug(rawAnimeSlug);
        const seasonNumber = Number(decodeURIComponent(maybeSeason).replace(/^season-?/i, "")) || undefined;
        const episodeToken = decodeURIComponent(maybeEpisode || maybeSeason).replace(/^episode-?/i, "");
        const episodes = anime?.seasons
          .filter((season) => !seasonNumber || season.number === seasonNumber)
          .flatMap((season) => season.parts)
          .flatMap((part) => part.episodes) ?? [];
        const episode = episodes.find((item) => item.id === decodeURIComponent(maybeEpisode || maybeSeason) || String(item.number) === episodeToken);
        if (anime && episode) {
          setWatchIds({ animeId: anime.id, episodeId: episode.id });
          setPage("watch");
        } else {
          setPage("error");
        }
      } else if (sharedCollection) {
        setActiveId(sharedCollection);
        setPage("collectionView");
      } else if (path === "/terms") setPage("terms");
      else if (path === "/sitemap") setPage("sitemap");
      else {
        const anime = findAnimeBySlug(path.slice(1));
        if (anime) {
          setActiveId(animeSlug(anime));
          setPage("anime");
        } else {
          setPage("error");
        }
      }
    });
  }, []);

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

  // Apply non-color theme configuration as CSS variables so the rest of the
  // site can pick them up (card radius, shadows, density, fonts, animation speed).
  useEffect(() => {
    if (!data) return;
    const s = data.settings;
    const root = document.documentElement;
    // Card corner radius
    const radiusMap = { sharp: "2px", rounded: "8px", soft: "14px", pill: "24px" } as const;
    root.style.setProperty("--card-radius", radiusMap[s.cardCornerRadius] || "8px");
    // Card shadow
    const shadowMap = {
      none: "none",
      subtle: "0 4px 12px rgba(0,0,0,.18)",
      medium: "0 8px 22px rgba(0,0,0,.30)",
      strong: "0 16px 40px rgba(0,0,0,.50)"
    } as const;
    root.style.setProperty("--card-shadow", shadowMap[s.cardShadow] || shadowMap.subtle);
    // Layout density (gaps & padding multipliers)
    const densityMap = { compact: "0.7", comfortable: "1", spacious: "1.35" } as const;
    root.style.setProperty("--density", densityMap[s.layoutDensity] || "1");
    // Animation speed (transition durations)
    const speedMap = { instant: "0ms", fast: "100ms", normal: "200ms", slow: "400ms" } as const;
    root.style.setProperty("--anim-speed", speedMap[s.animationSpeed] || "200ms");
    // Catalog grid columns
    root.style.setProperty("--catalog-cols", String(s.gridColumnsDesktop || 6));
    // Font families (only applied if non-empty; CSS falls back to defaults otherwise)
    const fontStack: Record<string, string> = {
      "DM Sans": '"DM Sans", sans-serif',
      "Inter": '"Inter", sans-serif',
      "Poppins": '"Poppins", sans-serif',
      "System UI": 'system-ui, -apple-system, sans-serif'
    };
    const headingStack: Record<string, string> = {
      "Playfair Display": '"Playfair Display", serif',
      "DM Serif Display": '"DM Serif Display", serif',
      "Inter": '"Inter", sans-serif',
      "System UI": 'system-ui, -apple-system, sans-serif'
    };
    if (s.fontFamily && fontStack[s.fontFamily]) root.style.setProperty("--body-font", fontStack[s.fontFamily]);
    if (s.headingFontFamily && headingStack[s.headingFontFamily]) root.style.setProperty("--heading-font", headingStack[s.headingFontFamily]);
    // Body class for hero overlay style & episode list style
    document.body.classList.toggle("hero-overlay-solid", s.heroOverlayStyle === "solid");
    document.body.classList.toggle("hero-overlay-vignette", s.heroOverlayStyle === "vignette");
    document.body.classList.toggle("hero-overlay-none", s.heroOverlayStyle === "none");
    document.body.classList.toggle("episode-list-grid", s.episodeListStyle === "grid");
    document.body.classList.toggle("hide-rating-badge", !s.showRatingBadge);
    document.body.classList.toggle("hide-year-on-cards", !s.showYearOnCards);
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

  // Toast counter — increments on every setMessage call so the toast re-mounts
  // and re-animates even when the same message is spammed.
  const [toastId, setToastId] = useState(0);
  const setMessage = (value: string) => {
    if (!value) { setRawMessage(""); return; }
    setRawMessage(value);
    setToastId((n) => n + 1);
  };

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setRawMessage(""), 4000);
    return () => window.clearTimeout(timer);
  }, [message, toastId]);

  const currentUser = useMemo(() => data?.users.find((u) => u.id === sessionUserId) ?? null, [data, sessionUserId]);
  const isAdmin = canUseAdmin(currentUser?.role);

  function commit(next: AppData): Promise<{ ok: boolean; bytes?: number; error?: string }> {
    setData(next);
    return saveData(next);
  }

  function go(next: Page, id = "") {
    setPage(next);
    if (id) {
      if (next === "article") setArticleId(id);
      else setActiveId(id);
    }
    const path = next === "home" ? "/home"
      : next === "anime" && id ? `/${encodeURIComponent(animeSlug(data?.animes.find((anime) => anime.id === id || animeMatchesSlug(anime, id)) ?? ({ id, title: id } as Anime)))}`
      : next === "collectionView" && id ? `/collection/${encodeURIComponent(id)}`
      : next === "collections" ? "/collection"
      : next === "profile" && id ? `/profile/${encodeURIComponent(id)}`
      : next === "profile" ? "/profile"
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
    const user = data.users.find((u) => (u.email.toLowerCase() === email.toLowerCase() || u.username.toLowerCase() === email.toLowerCase()) && u.passwordHash === hash);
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
    const existing = currentUser[key] ?? [];
    const isAdded = existing.includes(animeId);
    const next = isAdded
      ? existing.filter((id) => id !== animeId)
      : Array.from(new Set([...existing, animeId]));
    updateUser({ [key]: next } as Partial<User>);
    setMessage(isAdded ? "Removed from your library." : "Saved to your library.");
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

  if (!data) return null;

  const filtered = data.animes.filter((a) => a.title.toLowerCase().includes(search.toLowerCase()));
  const smartResults = search.trim()
    ? data.animes.filter((a) => a.title.toLowerCase().includes(search.toLowerCase())).slice(0, 6)
    : [];
  const activeAnime = data.animes.find((a) => animeMatchesSlug(a, activeId));
  const watchAnime = data.animes.find((a) => a.id === watchIds.animeId);
  const watchEpisode = watchAnime?.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((e) => e.id === watchIds.episodeId);
  const activeArticle = data.news.find((n) => n.id === articleId) ?? data.news[0];
  const profileUser = page === "profile" && activeId ? data.users.find((user) => [user.username, user.customId].filter(Boolean).some((value) => value!.toLowerCase() === activeId.toLowerCase())) ?? currentUser : currentUser;
  const activeCollection = data.collections.find((collection) => collection.id === activeId);

  return (
    <>
      <Nav page={page} go={go} search={search} setSearch={setSearch} smartResults={smartResults} smartSearchOpen={smartSearchOpen} setSmartSearchOpen={setSmartSearchOpen} user={currentUser} settings={data.settings} installApp={installApp} openModal={setModal} logout={logout} />
      {message && <button key={toastId} className={/wrong|failed|fail|canceled|cancelled|locked|early|error|invalid|cannot|denied|not authenticated|not found|too many|rate limit|too large|upgrade required/i.test(message) ? "toast error" : "toast success"} onClick={() => setRawMessage("")}>{message}</button>}
      <main>
        {page === "home" && <Home animes={data.animes} collections={data.collections.filter((c) => !c.ownerId || c.ownerId === currentUser?.id)} settings={data.settings} go={go} addUserList={addUserList} />}
        {page === "catalog" && <Catalog animes={filtered} go={go} settings={data.settings} />}
        {page === "news" && <News articles={data.news} go={go} />}
        {page === "collections" && <Collections data={data} currentUser={currentUser} commit={commit} openModal={setModal} setMessage={setMessage} go={go} />}
        {page === "collectionView" && <CollectionView collection={activeCollection} animes={data.animes} go={go} setMessage={setMessage} />}
        {page === "profile" && <Profile user={profileUser} viewer={currentUser} animes={data.animes} tab={profileTab} setTab={setProfileTab} go={go} logout={logout} setMessage={setMessage} />}
        {page === "settings" && <Settings user={currentUser} emailConfig={data.email} isAdmin={isAdmin} updateUser={updateUser} go={go} logout={logout} setMessage={setMessage} users={data.users} />}
        {page === "anime" && (activeAnime ? <AnimeDetail anime={activeAnime} related={data.animes.filter((a) => a.genre === activeAnime.genre && a.id !== activeAnime.id)} go={go} currentUser={currentUser} addUserList={addUserList} saveToCollection={openSaveCollection} startWatch={(episodeId) => { const episode = activeAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === episodeId); setWatchIds({ animeId: activeAnime.id, episodeId }); window.history.pushState(null, "", seasonEpisodePath(activeAnime, episode)); window.scrollTo(0, 0); }} /> : <EmptyContent title="Empty library" text="No anime has been added yet." centered />)}
        {page === "watch" && <Watch data={data} commit={commit} user={currentUser} anime={watchAnime} episode={watchEpisode} recommendations={getRecommendations(data.animes, currentUser, watchAnime)} startWatch={(episodeId) => { if (!watchAnime) return; const episode = watchAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === episodeId); setWatchIds({ animeId: watchAnime.id, episodeId }); window.history.pushState(null, "", seasonEpisodePath(watchAnime, episode)); window.scrollTo(0, 0); }} go={go} setMessage={setMessage} />}
        {page === "article" && (activeArticle ? <Article article={activeArticle} articles={data.news} go={go} /> : <EmptyContent title="No news added yet" text="Add news from the admin panel first." />)}
        {page === "admin" && (isAdmin ? <Admin data={data} commit={commit} currentUser={currentUser} allowed={isAdmin} setMessage={setMessage} /> : <NoAdminAccess go={go} />)}
        {page === "terms" && <Terms settings={data.settings} />}
        {page === "sitemap" && <Sitemap data={data} go={go} />}
        {page === "error" && <ErrorPage go={go} />}
      </main>
      <Footer settings={data.settings} go={go} />
      {modal === "login" && <AuthModal mode="login" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("signup")} login={login} signup={signup} />}
      {modal === "signup" && <AuthModal mode="signup" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("login")} login={login} signup={signup} />}
      {modal === "collection" && <CollectionModal data={data} commit={commit} close={() => setModal(null)} ownerId={currentUser?.id} />}
      {modal === "saveCollection" && <SaveToCollectionModal data={data} animeId={animeToSave} commit={commit} close={() => setModal(null)} setMessage={setMessage} ownerId={currentUser?.id} />}
    </>
  );
}

function Nav({ page, go, search, setSearch, smartResults, smartSearchOpen, setSmartSearchOpen, user, settings, installApp, openModal, logout }: {
  page: Page; go: (p: Page, id?: string) => void; search: string; setSearch: (v: string) => void; smartResults: Anime[]; smartSearchOpen: boolean; setSmartSearchOpen: (v: boolean) => void; user: User | null; settings: SiteSettings; installApp: () => void; openModal: (m: Modal) => void; logout: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeMobile = () => setMobileOpen(false);
  return (
    <nav className="navbar">
      <button className="logo" style={{ color: settings.siteNameColor || "#fff" }} onClick={() => { go("home"); closeMobile(); }}>{settings.siteName || "Anisaw"}</button>
      <div className="nav-links">
        {(["home", "catalog", "news", "collections"] as Page[]).map((p) => <button key={p} className={page === p ? "active" : ""} onClick={() => go(p)}>{p[0].toUpperCase() + p.slice(1)}</button>)}
      </div>
      <div className="nav-search-wrap"><label className="nav-search"><input value={search} onChange={(e) => { setSearch(e.target.value); setSmartSearchOpen(true); }} placeholder="Search here..." onFocus={() => { go("catalog"); setSmartSearchOpen(true); }} onBlur={() => window.setTimeout(() => setSmartSearchOpen(false), 150)} /></label>{smartSearchOpen && smartResults.length > 0 && <div className="smart-search-popover">{smartResults.map((anime) => <button key={anime.id} onClick={() => go("anime", anime.id)}><img src={anime.poster} alt="" /><span>{anime.title}</span></button>)}</div>}</div>
      <button className="hamburger" onClick={() => setMobileOpen(!mobileOpen)} aria-label="Toggle menu">
        <span style={{ transform: mobileOpen ? "translateY(7px) rotate(45deg)" : "none" }} />
        <span style={{ opacity: mobileOpen ? 0 : 1 }} />
        <span style={{ transform: mobileOpen ? "translateY(-7px) rotate(-45deg)" : "none" }} />
      </button>
      {user ? (
        <div className="nav-user">
          <button className="btn-ghost hide-on-mobile" onClick={() => go("profile")}>My Library</button>
          <button className="btn-primary hide-on-mobile" onClick={installApp}>Install App</button>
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
          <button className="btn-ghost hide-on-mobile" onClick={() => openModal("login")}>Log In</button>
          <button className="btn-primary hide-on-mobile" onClick={() => openModal("signup")}>Get Started</button>
          <button className="btn-outline hide-on-mobile" onClick={installApp}>Install App</button>
        </div>
      )}
      {mobileOpen && <>
        <div className="mobile-overlay" onClick={closeMobile} />
        <div className="mobile-menu">
          <div className="mobile-nav-links">
            {(["home", "catalog", "news", "collections"] as Page[]).map((p) => (
              <button key={p} className={page === p ? "active" : ""} onClick={() => { go(p); closeMobile(); }}>{p[0].toUpperCase() + p.slice(1)}</button>
            ))}
          </div>
          {!user && <div className="mobile-auth">
            <button className="btn-ghost" onClick={() => { openModal("login"); closeMobile(); }}>Log In</button>
            <button className="btn-primary" onClick={() => { openModal("signup"); closeMobile(); }}>Get Started</button>
          </div>}
        </div>
      </>}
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
  // Sort by rating so "Most Popular" actually shows popular first.
  const popularSorted = useMemo(() => [...animes].sort((a, b) => b.rating - a.rating), [animes]);
  // 3 rows on desktop (6 cols × 3 rows = 18 cards) — then Show More.
  const POPULAR_INITIAL = 18;
  const [popularExpanded, setPopularExpanded] = useState(false);
  const popularVisible = popularExpanded ? popularSorted : popularSorted.slice(0, POPULAR_INITIAL);
  if (!hero) return <EmptyContent home title="No anime added yet" text="Use the admin panel to add anime, hero banners, news, and collections." />;
  return (
    <section>
      <div className={`home-hero hero-size-${settings.heroBannerSize || "leaderboard"}`}>
        <div className="home-hero-bg" style={{ backgroundImage: `url(${heroImage})`, filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} />
        <div className="home-hero-overlay" />
        <div className="home-hero-content">
          <h1>{hero.title}</h1>
          <div className="hero-btns">
            <button className="btn-primary" onClick={() => go("anime", hero.id)}>Watch</button>
            <button className="btn-outline" onClick={() => addUserList("toWatch", hero.id)}>To Watch</button>
          </div>
          {slides.length > 1 && <div className="hero-dots">{slides.map((item, index) => <button key={item.id} className={index === slideIndex ? "active" : ""} onClick={() => setSlideIndex(index)} aria-label={`Hero banner ${index + 1}`} />)}</div>}
        </div>
      </div>
      <Rail title="Special For You" animes={animes.slice(1, 7)} go={go} />
      <Rail title="Trending Now" animes={[...animes].sort((a, b) => b.rating - a.rating).slice(0, 8)} go={go} />
      <section className="home-section">
        <h2 className="section-label">Most Popular</h2>
        <div className="anime-grid">{popularVisible.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
        {popularSorted.length > POPULAR_INITIAL && (
            <div className="home-show-more-wrap">
              <button className="home-show-more" onClick={() => popularExpanded ? go("catalog") : setPopularExpanded(true)}>{popularExpanded ? "View All in Catalog" : "Show More"}</button>
            </div>
        )}
      </section>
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

function Catalog({ animes, go, settings }: { animes: Anime[]; go: (p: Page, id?: string) => void; settings: SiteSettings }) {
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
  // Use the site-wide default sort from settings (rating / year / title).
  const sortMode = settings.defaultCatalogSort || "rating";
  const sorted = [...visible].sort((a, b) => {
    if (sortMode === "year") return (b.seasonYear || b.year) - (a.seasonYear || a.year);
    if (sortMode === "title") return a.title.localeCompare(b.title);
    return b.rating - a.rating;
  });
  const sortLabel = sortMode === "year" ? "Sort by year" : sortMode === "title" ? "Sort by title (A → Z)" : "Sort by rating";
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
      <section><div className="catalog-header"><h2>{sorted.length} Titles</h2><span>{sortLabel}</span></div><div className="anime-grid">{sorted.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div></section>
    </div>
  );
}

function News({ articles, go }: { articles: NewsArticle[]; go: (p: Page, id?: string) => void }) {
  if (!articles.length) return <EmptyContent title="No news added yet" text="Add news from the admin panel." />;
  // If an article is pinned, it shows full-width at the top (no "Pinned" text badge).
  // If nothing is pinned, show ALL articles in a 3-column grid (3 per row).
  const pinned = articles.find((a) => a.pinned);
  if (pinned) {
    const cards = articles.filter((a) => a !== pinned);
    return <div className="page-shell"><div className="page-title-section"><h1>News</h1></div><button className="news-hero" onClick={() => go("article", pinned.id)}><img src={pinned.image} alt={pinned.title} /><span><small>{pinned.time}</small><strong>{pinned.title}</strong></span></button><div className="news-grid">{cards.map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
  }
  return <div className="page-shell"><div className="page-title-section"><h1>News</h1></div><div className="news-grid">{articles.map((n) => <button className="news-card" key={n.id} onClick={() => go("article", n.id)}><img src={n.image} alt={n.title} /><span><small>{n.time}</small><strong>{n.title}</strong></span></button>)}</div></div>;
}

function Collections({ data, currentUser, commit, openModal, setMessage, go }: { data: AppData; currentUser: User | null; commit: (d: AppData) => void; openModal: (m: Modal) => void; setMessage: (v: string) => void; go: (p: Page, id?: string) => void }) {
  // Only show collections owned by the current user. Collections without an
  // ownerId (legacy data) are shown to everyone for backwards compat.
  const collections = data.collections.filter((c) => !c.ownerId || c.ownerId === currentUser?.id);
  const [showAll, setShowAll] = useState(false);
  // Per-tile "..." dropdown state — only one dropdown can be open at a time.
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  // Edit modal: when set, shows the edit form pre-filled with this collection.
  const [editingCollection, setEditingCollection] = useState<AppData["collections"][number] | null>(null);
  // Delete confirmation: when set, asks the user to confirm deletion.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Show first 9 by default (3x3 grid like the reference image). Show "Show More" only when there are more than 9.
  const INITIAL_COUNT = 9;
  const visibleCollections = showAll ? collections : collections.slice(0, INITIAL_COUNT);
  const hasMore = collections.length > INITIAL_COUNT;

  // Close any open menu when clicking outside (or pressing Escape).
  useEffect(() => {
    if (!menuOpenId) return;
    const onDoc = () => setMenuOpenId(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuOpenId(null); };
    window.addEventListener("click", onDoc);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("click", onDoc); window.removeEventListener("keydown", onKey); };
  }, [menuOpenId]);

  const shareCollection = async (collection: AppData["collections"][number]) => {
    try {
      await navigator.clipboard.writeText(`${location.origin}/collection/${collection.id}`);
      setMessage("Collection link copied successfully.");
    } catch {
      setMessage("Copy link failed.");
    }
    setMenuOpenId(null);
  };

  const deleteCollection = (id: string) => {
    const target = data.collections.find((c) => c.id === id);
    commit({ ...data, collections: data.collections.filter((c) => c.id !== id) });
    setConfirmDeleteId(null);
    setMenuOpenId(null);
    setMessage(`Deleted playlist "${target?.title || "Untitled"}".`);
  };

  return (
    <div className="collections-page">
      <section className="collections-page-inner">
        <div className="collections-page-header">
          <h1>Featured Collections</h1>
          <button className="btn-primary" onClick={() => currentUser ? openModal("collection") : openModal("login")}>+ Create New</button>
        </div>
        {collections.length === 0 ? (
          <EmptyContent title="No collections yet" text="Create your first playlist to organize your favorite anime." centered />
        ) : (
          <>
            <div className="collections-grid-cards">
              {visibleCollections.map((c) => {
                const posters = c.animeIds
                  .map((id) => data.animes.find((a) => a.id === id)?.poster)
                  .filter(Boolean) as string[];
                return (
                  <div key={c.id} className="collection-tile" onClick={() => go("collectionView", c.id)}>
                    <CollectionCoverflow posters={posters} />
                    <div className="collection-tile-meta">
                      <div className="collection-tile-title-row">
                        <strong>{c.title}</strong>
                        <button
                          type="button"
                          className="collection-tile-menu-btn"
                          aria-label="Playlist actions"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuOpenId(menuOpenId === c.id ? null : c.id);
                          }}
                        >
                          <span></span><span></span><span></span>
                        </button>
                        {menuOpenId === c.id && (
                          <div className="collection-tile-menu" onClick={(e) => e.stopPropagation()}>
                            <button type="button" onClick={() => { setEditingCollection(c); setMenuOpenId(null); }}>
                              <span className="ctm-icon ctm-edit" aria-hidden="true" />
                              Edit Playlist
                            </button>
                            <button type="button" onClick={() => shareCollection(c)}>
                              <span className="ctm-icon ctm-share" aria-hidden="true" />
                              Share Playlist
                            </button>
                            <button type="button" className="danger-item" onClick={() => { setConfirmDeleteId(c.id); setMenuOpenId(null); }}>
                              <span className="ctm-icon ctm-delete" aria-hidden="true" />
                              Delete Playlist
                            </button>
                          </div>
                        )}
                      </div>
                      <span>{c.animeIds.length} anime</span>
                    </div>
                  </div>
                );
              })}
            </div>
            {hasMore && !showAll && (
              <div className="collections-show-more-wrap">
                <button className="collections-show-more" onClick={() => setShowAll(true)}>Show More</button>
              </div>
            )}
          </>
        )}
      </section>

      {editingCollection && (
        <EditCollectionModal
          collection={editingCollection}
          onSave={(title, description) => {
            commit({
              ...data,
              collections: data.collections.map((c) => c.id === editingCollection.id ? { ...c, title, description } : c)
            });
            setEditingCollection(null);
            setMessage("Playlist updated successfully.");
          }}
          onClose={() => setEditingCollection(null)}
        />
      )}

      {confirmDeleteId && (
        <DeleteCollectionModal
          collection={data.collections.find((c) => c.id === confirmDeleteId)}
          onConfirm={() => deleteCollection(confirmDeleteId)}
          onClose={() => setConfirmDeleteId(null)}
        />
      )}
    </div>
  );
}

// Coverflow layout: left poster tilted left, middle straight, right tilted right.
// Matches the reference image (carousel/coverflow style with side items at ~15° angle).
function CollectionCoverflow({ posters }: { posters: string[] }) {
  // Pick the first 3 posters for the coverflow view. If fewer, we still render
  // gracefully — 1 poster = centered, 2 posters = side-by-side, 0 = empty state.
  const display = posters.slice(0, 3);
  return (
    <div className="collection-tile-collage coverflow-stage">
      {display.length === 0 && <div className="collection-tile-empty">No anime</div>}
      {display.length === 1 && (
        <div className="coverflow-item coverflow-center">
          <FastImage src={display[0]} alt="" />
        </div>
      )}
      {display.length === 2 && (
        <>
          <div className="coverflow-item coverflow-left">
            <FastImage src={display[0]} alt="" />
          </div>
          <div className="coverflow-item coverflow-right">
            <FastImage src={display[1]} alt="" />
          </div>
        </>
      )}
      {display.length >= 3 && (
        <>
          <div className="coverflow-item coverflow-left">
            <FastImage src={display[0]} alt="" />
          </div>
          <div className="coverflow-item coverflow-center">
            <FastImage src={display[1]} alt="" />
          </div>
          <div className="coverflow-item coverflow-right">
            <FastImage src={display[2]} alt="" />
          </div>
        </>
      )}
    </div>
  );
}

// Edit-modal: reuses the same look as CollectionModal but pre-fills the fields.
function EditCollectionModal({ collection, onSave, onClose }: { collection: AppData["collections"][number]; onSave: (title: string, description: string) => void; onClose: () => void }) {
  const [title, setTitle] = useState(collection.title);
  const [description, setDescription] = useState(collection.description);
  return (
    <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal">
        <button className="modal-close" onClick={onClose}>x</button>
        <h2>Edit Playlist</h2>
        <label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        <label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label>
        <button className="btn-primary full" onClick={() => { if (!title.trim()) return; onSave(title.trim(), description); }}>Save Changes</button>
      </div>
    </div>
  );
}

// Delete-confirmation modal: prevents accidental destructive action.
function DeleteCollectionModal({ collection, onConfirm, onClose }: { collection?: AppData["collections"][number]; onConfirm: () => void; onClose: () => void }) {
  if (!collection) return null;
  return (
    <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal">
        <button className="modal-close" onClick={onClose}>x</button>
        <h2>Delete Playlist</h2>
        <p className="muted">Are you sure you want to delete <strong style={{ color: "#fff" }}>{collection.title}</strong>? This action cannot be undone.</p>
        <div className="admin-actions">
          <button className="btn-outline" onClick={onClose}>Cancel</button>
          <button className="danger" onClick={onConfirm}>Delete Playlist</button>
        </div>
      </div>
    </div>
  );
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

function CollectionCard({ collection, animes, go }: { collection: AppData["collections"][number]; animes: Anime[]; go: (p: Page, id?: string) => void }) {
  const posters = collection.animeIds
    .slice(0, 3)
    .map((id) => animes.find((a) => a.id === id)?.poster)
    .filter(Boolean) as string[];
  return (
    <button
      type="button"
      className="home-collection-card"
      onClick={() => go("collectionView", collection.id)}
      title={collection.title}
    >
      <h3>{collection.title}</h3>
      <CollectionCoverflow posters={posters} />
    </button>
  );
}

const profileIcons = {
  watching: "https://img.icons8.com/?size=100&id=5XiJ2fH1HjKN&format=png&color=FFFFFF",
  toWatch: "https://img.icons8.com/?size=100&id=25157&format=png&color=FFFFFF",
  watched: "https://img.icons8.com/?size=100&id=98955&format=png&color=FFFFFF",
};
const profileTabLabel: Record<"watching" | "toWatch" | "watched", string> = {
  watching: "Watching",
  toWatch: "To Watch",
  watched: "Watched",
};

function Profile({ user, viewer, animes, tab, setTab, go, logout, setMessage }: { user: User | null; viewer: User | null; animes: Anime[]; tab: "watching" | "toWatch" | "watched"; setTab: (t: "watching" | "toWatch" | "watched") => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void }) {
  if (!user) return <Gate />;
  const ids = user[tab];
  const ownProfile = viewer?.id === user.id;
  const savedAnime = ids.map((id) => animes.find((a) => a.id === id)).filter(Boolean) as Anime[];

  return (
    <div className="profile-page">
      {/* Banner */}
      <div className={`profile-banner profile-banner-${user.bannerSize || "wide"} ${user.bannerUrl ? "" : "empty"}`}>
        {user.bannerUrl ? <img src={user.bannerUrl} alt="" /> : <span>No profile banner</span>}
      </div>

      {/* Overlapping Avatar + Info Section */}
      <div className="profile-info-section">
        <div className="profile-info-left">
          <img className="profile-avatar" src={user.avatarUrl || gravatar(user.email)} alt={user.username} />
          <div className="profile-user-details">
            <h1 className="profile-username">{user.fullName || user.username}</h1>
            <div className="profile-meta-row">
              <span className="profile-at-username">@{user.username}</span>
              <RoleBadge role={(user.role || "free user") as UserRole} verified={!!user.emailVerified} />
            </div>
          </div>
        </div>
      </div>

      {/* Tab Bar */}
      <div className="profile-tabs-bar">
        {(["watching", "toWatch", "watched"] as const).map((t) => (
          <button key={t} className={`profile-tab-btn${tab === t ? " active" : ""}`} onClick={() => setTab(t)}>
            <img src={profileIcons[t]} alt="" className="profile-tab-icon" />
            <span>{profileTabLabel[t]}</span>
            <span className="profile-tab-count">{user[t].length}</span>
          </button>
        ))}
      </div>

      {/* Grid */}
      <div className="profile-grid-wrap">
        {savedAnime.length ? (
          <div className="anime-grid">{savedAnime.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
        ) : (
          <EmptyContent title="Empty library" text="Saved anime will show here." centered />
        )}
        {ownProfile && (
          <div className="profile-bottom-actions">
            <button className="danger" onClick={logout}>Log Out</button>
          </div>
        )}
      </div>
    </div>
  );
}

function Settings({ user, emailConfig, isAdmin, updateUser, go, logout, setMessage, users }: { user: User | null; emailConfig: AppData["email"]; isAdmin: boolean; updateUser: (p: Partial<User>) => void; go: (p: Page, id?: string) => void; logout: () => void; setMessage: (v: string) => void; users: User[] }) {
  const [tab, setTab] = useState<"account" | "security">("account");
  const [username, setUsername] = useState(user?.username ?? "");
  const [fullName, setFullName] = useState(user?.fullName ?? "");
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl ?? "");
  const [bannerUrl, setBannerUrl] = useState(user?.bannerUrl ?? "");
  const [email, setEmail] = useState(user?.email ?? "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordStatus, setPasswordStatus] = useState<{ type: "success" | "error" | ""; msg: string }>({ type: "", msg: "" });
  const [emailCode, setEmailCode] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [disable2FACode, setDisable2FACode] = useState("");
  const [show2FASetup, setShow2FASetup] = useState(false);
  const [showDisable2FA, setShowDisable2FA] = useState(false);
  const [twoFactorSecret, setTwoFactorSecret] = useState(() => {
    const existing = user?.twoFactorSecret || "";
    return /^[A-Z2-7]+=*$/.test(existing) && existing.length >= 16 ? existing : otpGenerateSecret();
  });
  const [verifying2FA, setVerifying2FA] = useState(false);
  const [disabling2FA, setDisabling2FA] = useState(false);
  const otpauthUri = useMemo(() => {
    const issuer = encodeURIComponent("Anisaw");
    const account = encodeURIComponent(user?.email || "user");
    return `otpauth://totp/${issuer}:${account}?secret=${twoFactorSecret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
  }, [twoFactorSecret, user?.email]);
  if (!user) return <Gate />;

  // Premium+ users: 10MB + GIF. Free users: 5MB, no GIF.
  const isPremium = canBypassAds(user.role);
  const maxFileSize = isPremium ? 10 * 1024 * 1024 : 5 * 1024 * 1024;
  const allowedTypes = isPremium ? ["image/png", "image/jpeg", "image/webp", "image/gif"] : ["image/png", "image/jpeg", "image/webp"];

  const [cropSrc, setCropSrc] = useState("");
  const [cropKind, setCropKind] = useState<"avatar" | "banner">("avatar");
  // Compute the crop aspect ratio for the banner based on the user's banner size setting.
  const bannerAspectMap: Record<string, number> = { compact: 320 / 100, wide: 16 / 5, cinema: 21 / 9, full: 16 / 7 };
  const bannerAspect = bannerAspectMap[user?.bannerSize || "wide"] || 16 / 5;
  const chooseFile = (file: File | undefined, kind: "avatar" | "banner") => {
    if (!file) return;
    const isGif = file.type === "image/gif";
    if (!isPremium && isGif) {
      setMessage("You can't use GIF in profile picture/banner. Upgrade to premium for GIF support.");
      return;
    }
    if (file.size > maxFileSize) {
      setMessage(`You can't upload profile/banner more than ${isPremium ? "10MB" : "5MB"}.`);
      return;
    }
    if (!allowedTypes.includes(file.type)) {
      setMessage("Only PNG, JPEG, WebP, or GIF images are allowed.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      // For GIF files, skip crop modal (cropping destroys animation) and use original directly.
      if (isGif) {
        if (kind === "avatar") setAvatarUrl(dataUrl);
        else setBannerUrl(dataUrl);
      } else {
        setCropSrc(dataUrl);
        setCropKind(kind);
      }
    };
    reader.readAsDataURL(file);
  };

  const saveAccount = async () => {
    const cleanUsername = username.trim();
    if (!validUsername(cleanUsername)) return setMessage("Username can only use lowercase letters, dot, and underscore.");
    if (users.some((u) => u.username.toLowerCase() === cleanUsername.toLowerCase() && u.id !== user.id)) {
      return setMessage("Username is Already taken.");
    }
    updateUser({ username: cleanUsername, fullName, avatarUrl, bannerUrl });
    setMessage("Saved changes successfully.");
  };
  const changePassword = async () => {
    setPasswordStatus({ type: "", msg: "" });
    if (password.length <= 8) { setPasswordStatus({ type: "error", msg: "Password needs more than 8 characters." }); return; }
    if (password !== confirmPassword) { setPasswordStatus({ type: "error", msg: "Passwords don't match." }); return; }
    if (await sha256(currentPassword) !== user.passwordHash) { setPasswordStatus({ type: "error", msg: "Wrong password." }); return; }
    updateUser({ passwordHash: await sha256(password) });
    setCurrentPassword(""); setPassword(""); setConfirmPassword("");
    setPasswordStatus({ type: "success", msg: "Password changed successfully." });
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
  const enable2FA = async () => {
    if (!/^\d{6}$/.test(twoFactorCode)) { setMessage("Enter a valid 6 digit authenticator code."); return; }
    setVerifying2FA(true);
    try {
      const response = await fetch("/api/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: twoFactorSecret, token: twoFactorCode })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong authenticator code.");
      updateUser({ twoFactorEnabled: true, twoFactorSecret });
      setMessage("2FA enabled successfully.");
      setTwoFactorCode("");
      setShow2FASetup(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "2FA verify failed.");
    } finally {
      setVerifying2FA(false);
    }
  };
  const disable2FA = async () => {
    if (!/^\d{6}$/.test(disable2FACode)) { setMessage("Enter a valid 6 digit authenticator code to disable 2FA."); return; }
    setDisabling2FA(true);
    try {
      const response = await fetch("/api/2fa/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: twoFactorSecret, token: disable2FACode })
      });
      const json = await response.json();
      if (!response.ok || !json.ok) throw new Error(json.error || "Wrong authenticator code.");
      updateUser({ twoFactorEnabled: false, twoFactorSecret: "" });
      setTwoFactorSecret(otpGenerateSecret());
      setDisable2FACode("");
      setShowDisable2FA(false);
      setMessage("2FA disabled. You can re-enable it anytime.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "2FA disable failed.");
    } finally {
      setDisabling2FA(false);
    }
  };

  return (
    <div className="settings-layout">
      <aside className="settings-sidebar">
        <h1>Settings</h1>
        <button className={tab === "account" ? "active" : ""} onClick={() => setTab("account")}>Account info</button>
        <button className={tab === "security" ? "active" : ""} onClick={() => setTab("security")}>Security info</button>
        {isAdmin && <button onClick={() => go("admin")}>Admin panel</button>}
        <button className="danger-link" onClick={logout}>LogOut</button>
      </aside>
      <section className="settings-content">
        {tab === "account" ? (
          <div className="settings-card">
            <h2>Account info</h2>
            {/* Profile picture */}
            <label className="settings-pfp-upload" title="Click to upload profile picture">
              <img src={avatarUrl || gravatar(user.email)} alt={username} />
              <span className="settings-pfp-overlay">Edit profile</span>
              <input type="file" accept={allowedTypes.join(",")} onChange={(e) => chooseFile(e.target.files?.[0], "avatar")} hidden />
            </label>
            {/* Full-width banner — click to upload/edit, shows exactly how it looks on profile */}
            <label className={`settings-banner-upload-full profile-banner-${user?.bannerSize || "wide"}`} title="Click to upload banner">
              {bannerUrl ? <img src={bannerUrl} alt="Banner preview" /> : <span className="settings-banner-placeholder">No banner</span>}
              <span className="settings-banner-overlay">{bannerUrl ? "Edit banner" : "Add banner"}</span>
              <input type="file" accept={allowedTypes.join(",")} onChange={(e) => chooseFile(e.target.files?.[0], "banner")} hidden />
            </label>
            {cropSrc && <ImageCropModal src={cropSrc} aspect={cropKind === "avatar" ? 1 : bannerAspect} onDone={(url) => { if (cropKind === "avatar") setAvatarUrl(url); else setBannerUrl(url); }} onClose={() => setCropSrc("")} />}
            <p className="muted" style={{ fontSize: 11, marginBottom: 12 }}>
              {isPremium ? "Premium: 10MB max, GIF supported." : "Free: 5MB max, static images only (PNG/JPEG/WebP). No GIF — upgrade to premium."}
            </p>
            <label className="field"><span>Full name</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your display name" /></label>
            <label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} /></label>
            <button className="settings-save-btn" onClick={saveAccount}>Save changes</button>
          </div>
        ) : (
          <div className="settings-card">
            <h2>Security info</h2>

            {/* Change password section */}
            <h3 className="settings-subheading">Change password</h3>
            <label className="field"><span>Current password</span><input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} /></label>
            <label className="field"><span>New password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <label className="field"><span>Confirm password</span><input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} /></label>
            {passwordStatus.msg && (
              <div className={passwordStatus.type === "success" ? "inline-status success" : "inline-status error"}>{passwordStatus.msg}</div>
            )}
            <button className="btn-primary full" onClick={changePassword}>Change password</button>

            {/* Change email section */}
            <h3 className="settings-subheading">Change email</h3>
            <label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <div className="settings-static-row"><span>Email verification</span><strong>{user.emailVerified ? "Verified" : "Not verified"}</strong></div>
            <div className="settings-inline-actions">
              <button className="btn-outline" onClick={sendEmailCode}>Send code</button>
              <input value={emailCode} onChange={(e) => setEmailCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="Email code" />
              <button className="btn-primary" onClick={verifyEmail}>Verify email</button>
            </div>

            {/* 2FA section */}
            <h3 className="settings-subheading">Two-factor authentication (2FA)</h3>
            {user.twoFactorEnabled ? (
              <div className="twofa-enabled-box">
                <div className="settings-static-row"><span>2FA status</span><strong style={{ color: "var(--accent)" }}>Enabled</strong></div>
                <p className="muted">Your account is protected with TOTP 2FA. You will be asked for a 6-digit code at login.</p>
                {!showDisable2FA ? (
                  <button className="danger" onClick={() => setShowDisable2FA(true)}>Disable 2FA</button>
                ) : (
                  <div className="twofa-disable-box">
                    <p className="muted">Enter a 6-digit code from your authenticator app to confirm disabling 2FA.</p>
                    <label className="field"><span>Authenticator code</span><input value={disable2FACode} onChange={(e) => setDisable2FACode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>
                    <div className="admin-actions">
                      <button className="btn-outline" onClick={() => { setShowDisable2FA(false); setDisable2FACode(""); }}>Cancel</button>
                      <button className="danger" disabled={disabling2FA} onClick={disable2FA}>{disabling2FA ? "Disabling..." : "Confirm disable"}</button>
                    </div>
                  </div>
                )}
              </div>
            ) : !show2FASetup ? (
              <button className="btn-primary" onClick={() => { setTwoFactorSecret(otpGenerateSecret()); setShow2FASetup(true); }}>Enable 2FA</button>
            ) : (
              <div className="twofa-setup-box">
                <p className="muted">Scan the QR code with Google Authenticator, Authy, 1Password, or any TOTP app. Then enter the 6-digit code from the app to confirm.</p>
                <div className="twofa-qr"><QRCodeSVG value={otpauthUri} size={180} level="M" includeMargin={true} /></div>
                <label className="field"><span>Manual key (if you can't scan)</span><input readOnly value={twoFactorSecret} /><small className="muted">Type this key into your authenticator app.</small></label>
                <label className="field"><span>Authenticator code</span><input value={twoFactorCode} onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>
                <div className="admin-actions">
                  <button className="btn-outline" onClick={() => { setShow2FASetup(false); setTwoFactorCode(""); }}>Cancel</button>
                  <button className="btn-outline" onClick={() => setTwoFactorSecret(otpGenerateSecret())}>Regenerate key</button>
                  <button className="btn-primary" disabled={verifying2FA} onClick={enable2FA}>{verifying2FA ? "Verifying..." : "Confirm & enable"}</button>
                </div>
              </div>
            )}

            <button className="danger full" style={{ marginTop: 24 }} onClick={logout}>LogOut</button>
          </div>
        )}
      </section>
    </div>
  );
}

function AnimeDetail({ anime, related, go, currentUser, addUserList, saveToCollection, startWatch }: { anime: Anime; related: Anime[]; go: (p: Page, id?: string) => void; currentUser: User | null; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; saveToCollection: (animeId: string) => void; startWatch: (episodeId: string) => void }) {
  const [tab, setTab] = useState<"overview" | "staff" | "characters">("overview");
  const firstEpisode = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes)[0];
  const totalEpisodes = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).length;
  const genreText = (anime.genres?.length ? anime.genres : [anime.genre]).join(", ");
  const staff = anime.staff ?? [];
  const characters = anime.characters ?? [];
  // Live read of the user's saved lists so the buttons reflect real state on every render.
  const isWatching = !!currentUser?.watching.includes(anime.id);
  const isToWatch = !!currentUser?.toWatch.includes(anime.id);
  const isWatched = !!currentUser?.watched.includes(anime.id);
  const detailRows = [
    ["Type", anime.format],
    ["Episodes", String(totalEpisodes || 0)],
    ["Genres", genreText],
    ["Aired", String(anime.seasonYear || anime.year)],
    ["Status", anime.status],
    ["Season", anime.season || "-"],
    ["Studios", anime.studio || "Unknown"],
    ["Rating", String(anime.rating)],
    ["Duration", totalEpisodes ? "Episode length varies" : "-"]
  ];
  return (
    <div className="anime-watch-detail template-detail-page">
      <section className="anime-template-hero">
        <FastImage className="anime-template-bg" src={anime.banner || anime.poster} alt="" eager />
        <div className="anime-template-overlay" />
        <div className="anime-template-hero-content">
          <FastImage className="template-poster" src={anime.poster} alt={anime.title} eager />
          <div className="template-title-block">
            <h1>{anime.title}</h1>
            <div className="template-rating"><span>&#9733;</span><strong>{anime.rating}</strong></div>
            <div className="template-actions template-actions-row">
              <button className="template-watch-left" disabled={!firstEpisode} onClick={() => firstEpisode && startWatch(firstEpisode.id)}>
                <img src={iconUrls.play} alt="" />Watch
              </button>
              <div className="template-status-group">
                <button className={isWatching ? "active" : ""} onClick={() => addUserList("watching", anime.id)}>Watching</button>
                <button className={isToWatch ? "active" : ""} onClick={() => addUserList("toWatch", anime.id)}>To Watch</button>
                <button className={isWatched ? "active" : ""} onClick={() => addUserList("watched", anime.id)}>Watched</button>
              </div>
              <button className="template-collection" onClick={() => saveToCollection(anime.id)}>Add to Collection</button>
            </div>
          </div>
        </div>
      </section>
      <div className="template-poster-spacer" />
      <section className="template-content">
        <div className="detail-tabs template-tabs">{(["overview", "characters", "staff"] as const).map((item) => <button key={item} className={tab === item ? "active" : ""} onClick={() => setTab(item)}>{item === "characters" ? "Characters" : item[0].toUpperCase() + item.slice(1)}</button>)}</div>
        <div className="template-tab-content">
          {tab === "overview" && <div className="template-overview"><aside className="template-details"><h3>Details</h3>{detailRows.map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}</aside><section className="template-description"><h3>Description</h3>{(anime.synopsis || "No description has been added yet.").split(/\n\s*\n/).map((paragraph, index) => <p key={index}>{paragraph}</p>)}</section></div>}
          {tab === "characters" && <TemplateCreditGrid title="Characters" items={characters} empty="No characters synced yet. Use AniList or MAL sync in Admin." />}
          {tab === "staff" && <TemplateCreditGrid title="Staff" items={staff} empty="No staff synced yet. Use AniList or MAL sync in Admin." />}
        </div>
        <RecoRail title="Special For You" animes={related} go={go} />
      </section>
    </div>
  );
}

// Horizontal rail with hidden scrollbar + arrow buttons + hover-to-scroll
function RecoRail({ title, animes, go }: { title: string; animes: Anime[]; go: (p: Page, id?: string) => void }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollByAmount = (dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(280, el.clientWidth * 0.8), behavior: "smooth" });
  };
  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    // Only hijack vertical wheel into horizontal when the cursor is inside this rail
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      const el = scrollRef.current;
      if (el) el.scrollLeft += e.deltaY;
    }
  };
  if (!animes.length) return null;
  return (
    <section className="template-special reco-rail">
      <div className="reco-rail-head">
        <h3>{title}</h3>
        <div className="reco-rail-arrows">
          <button type="button" className="reco-arrow" onClick={() => scrollByAmount(-1)} aria-label="Scroll left">&lt;</button>
          <button type="button" className="reco-arrow" onClick={() => scrollByAmount(1)} aria-label="Scroll right">&gt;</button>
        </div>
      </div>
      <div className="template-carousel reco-scroll" ref={scrollRef} onWheel={onWheel}>
        {animes.map((a) => (
          <button key={a.id} className="template-anime-card" onClick={() => go("anime", a.id)}>
            <FastImage src={a.poster} alt={a.title} />
            <strong>{a.title}</strong>
            <span>{a.year} - {(a.genres?.[0] || a.genre)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

function CreditMini({ credit }: { credit: AnimeCredit }) {
  return <div className="credit-mini"><FastImage src={credit.image || fallbackImage} alt={credit.name} /><span><strong>{credit.name}</strong><small>{credit.role || credit.nativeName || "Credit"}</small></span></div>;
}

function CreditGrid({ title, items, empty }: { title: string; items: AnimeCredit[]; empty: string }) {
  if (!items.length) return <section className="credit-section"><h2>{title}</h2><p className="muted">{empty}</p></section>;
  return <section className="credit-section"><h2>{title}</h2><div className="credit-grid">{items.map((credit) => <article className="credit-card" key={creditKey(credit)}><FastImage src={credit.image || fallbackImage} alt={credit.name} /><div><h3>{credit.name}</h3>{credit.nativeName && <small>{credit.nativeName}</small>}<strong>{credit.role || "Credit"}</strong>{credit.description && <p>{credit.description}</p>}</div></article>)}</div></section>;
}

function useWindowWidth() {
  const [width, setWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1200);
  useEffect(() => {
    const handleResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return width;
}

function TemplateCreditGrid({ title, items, empty }: { title: string; items: AnimeCredit[]; empty: string }) {
  const width = useWindowWidth();
  const cols = width <= 760 ? 3 : width <= 1100 ? 5 : 7;
  const limit = cols * 2;
  const [showAll, setShowAll] = useState(false);
  if (!items.length) return <section className="template-credit-section"><h3>{title}</h3><p className="muted">{empty}</p></section>;
  const visibleItems = showAll ? items : items.slice(0, limit);
  const hasMore = !showAll && items.length > limit;
  return (
    <section className="template-credit-section">
      <h3>{title}</h3>
      <div className="template-credit-grid">
        {visibleItems.map((credit) => (
          <article className="template-credit-card" key={creditKey(credit)}>
            <FastImage src={credit.image || fallbackImage} alt={credit.name} />
            <strong>{credit.name}</strong>
            <span>{credit.role || credit.nativeName || "Credit"}</span>
          </article>
        ))}
      </div>
      {hasMore && (
        <div className="home-show-more-wrap">
          <button className="home-show-more" onClick={() => setShowAll(true)}>Show More</button>
        </div>
      )}
    </section>
  );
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [seasonFilter, setSeasonFilter] = useState<number | "all">("all");
  const [autoNext, setAutoNext] = useState(true);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [adState, setAdState] = useState<"idle" | "required" | "playing" | "completed">("idle");
  const [adSeconds, setAdSeconds] = useState(0);
  const [adblockDetected, setAdblockDetected] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const sources = episode?.sources ?? [];
  const visibleSources = sources.filter((s) => s.language === language);
  const source = sources.find((s) => s.url === sourceUrl) ?? visibleSources[0] ?? sources[0];
  const isEmbed = !!source && (source.url.includes("youtube.com") || source.url.includes("youtu.be") || source.url.includes("bilibili"));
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
  }, [episode?.id, sources, sourceUrl]);
  useEffect(() => {
    if (episode) setSeasonFilter(activeSeasonNumber);
  }, [episode?.id, activeSeasonNumber]);
  useEffect(() => {
    setAdState(adRequired ? "required" : "completed");
    setAdSeconds(0);
    setHasStarted(false);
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
    if (!jwHostRef.current || !source || isEmbed) return;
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
      jwPlayerRef.current.on("complete", () => autoNext && nextEpisode ? setCountdown(5) : setMessage("Finished. No next episode."));
      jwPlayerRef.current.setVolume?.(Number(volume) * 100);
      jwPlayerRef.current.setPlaybackRate?.(Number(speed));
    }).catch(() => setMessage("JW Player failed to load. Check internet or JW library access."));
    return () => {
      canceled = true;
      jwPlayerRef.current?.remove?.();
      jwPlayerRef.current = null;
    };
  }, [isEmbed, source?.url, source?.kind]);
  useEffect(() => {
    if (!jwPlayerRef.current || !source || isEmbed) return;
    jwPlayerRef.current.load?.([{ file: source.url, image: anime?.banner || anime?.poster || "" }]);
  }, [source?.url, isEmbed]);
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
  const savedProgress = user?.watchHistory.find((item) => item.episodeId === episode.id)?.progress ?? 0;
  const startPlayback = () => {
    setHasStarted(true);
    window.setTimeout(() => {
      if (adRequired && adState !== "completed") return;
      if (jwPlayerRef.current) jwPlayerRef.current.play?.();
      else videoRef.current?.play().catch(() => undefined);
    }, 80);
  };
  const togglePlay = () => {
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
          setHasStarted(true);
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
  const settingsMenu = <div className="quality-wrap"><button className="ctrl-btn icon-ctrl" onClick={() => setSettingsOpen(!settingsOpen)} title="Settings"><img src={iconUrls.settings} alt="" /></button>{settingsOpen && <div className="quality-menu"><h4>Quality</h4>{(["Auto", "480p", "720p", "1080p"] as const).map((q) => <button key={q} className={qualityChoice === q || (q !== "Auto" && source?.quality === q) ? "active" : ""} onClick={() => chooseQuality(q)}>{q}</button>)}{qualitySources.length > 0 && <p className="quality-note">Auto uses HLS adaptive streaming when your source is .m3u8. External links use the closest quality you added.</p>}<h4>Source</h4>{playableSources.map((item) => <button key={`${item.language}-${item.url}`} className={item.url === source?.url ? "active" : ""} onClick={() => { setSourceUrl(item.url); setQualityChoice(item.quality || "Auto"); setSettingsOpen(false); }}>{item.quality || "Auto"} - {item.language}</button>)}{!isEmbed && <label><span>Speed</span><select value={speed} onChange={(e) => setSpeed(e.target.value)}><option value="0.5">0.5x</option><option value="1">1x</option><option value="1.25">1.25x</option><option value="1.5">1.5x</option><option value="2">2x</option></select></label>}</div>}</div>;
  return <div className={shouldShowSidebar ? "watch-layout" : "watch-layout cinema"}>{adblockDetected ? <div className="adblock-screen"><h1>Ads help keep the platform online and free for everyone.</h1><p>Please disable your ad blocker or upgrade to Premium.</p><button className="btn-primary" onClick={() => setAdblockDetected(false)}>Retry</button><button className="btn-outline" onClick={() => window.location.reload()}>Refresh Detection</button></div> : <><div className="watch-main"><div className={adRequired && adState !== "completed" ? "player-container crunchy-player locked" : "player-container crunchy-player"} ref={containerRef}>{!sources.length ? <div className="player-placeholder"><div className="player-placeholder-inner"><span className="placeholder-play">Play</span><p>No video sources available</p><p className="sub">Admin can add video sources in the admin panel</p></div></div> : isEmbed ? <><div className="embed-player-wrap"><iframe className="embed-frame" src={hasStarted ? embedUrl : "about:blank"} allowFullScreen allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerPolicy="strict-origin-when-cross-origin" /></div><div className="player-top-shade"><span>{source?.language || "Source"}</span><span>{source?.quality || "Auto"}</span></div><div className="embed-settings-bar">{settingsMenu}<button className="ctrl-btn" onClick={fullScreen} title="Fullscreen">FS</button></div></> : <><div ref={jwHostRef} className="jw-player-host main-video" onDoubleClick={handleVideoDoubleClick} /><div className="player-top-shade"><span>{source?.language || "Source"}</span><span>{qualityChoice === "Auto" ? "Auto" : source?.quality || "Auto"}</span></div>{adRequired && adState !== "completed" && <div className="reward-ad-modal"><h2>Rewarded Video Ad</h2><p>Watch the full ad to unlock this episode.</p>{adState === "playing" ? <><div className="ad-progress"><span style={{ width: `${(adSeconds / 25) * 100}%` }} /></div><strong>{25 - adSeconds}s remaining</strong><button className="danger icon-text-btn" onClick={closeAdEarly}><img src={iconUrls.stop} alt="" />Close Ad</button></> : <button className="btn-primary" onClick={startRewardAd}>Watch Ad</button>}</div>}{countdown !== null && <div className="next-countdown"><div><div className="countdown-label">Next episode in</div><div className="countdown-row"><span className="countdown-num">{countdown}</span><span>seconds</span></div></div><button onClick={() => setCountdown(null)}>Cancel</button></div>}<div className="custom-player-controls"><div className="progress-bar" role="slider" onClick={seekToPointer}><div className="progress-buffered" style={{ width: `${buffered}%` }} /><div className="progress-fill" style={{ width: `${duration ? (currentTime / duration) * 100 : 0}%` }}><div className="progress-thumb" /></div></div><div className="controls-row"><button className="ctrl-btn play-btn icon-ctrl" onClick={togglePlay} title={isPlaying ? "Pause" : "Play"}><img src={isPlaying ? iconUrls.pause : iconUrls.play} alt="" /></button><button className="ctrl-btn" onClick={() => seekBy(-10)} title="Back 10s">-10</button><button className="ctrl-btn" onClick={() => seekBy(10)} title="Forward 10s">+10</button><span className="time-display">{formatTime(currentTime)} / {formatTime(duration)}</span><div className="volume-wrap"><button className="ctrl-btn" onClick={toggleMute} title="Mute">{volume === "0" ? "Muted" : "Vol"}</button><input type="range" className="volume-slider" min="0" max="1" step="0.05" value={volume} onChange={(e) => setVolume(e.target.value)} /></div><div className="controls-right">{nextEpisode && <label className="auto-next-toggle"><input type="checkbox" checked={autoNext} onChange={(e) => setAutoNext(e.target.checked)} /> Auto-next</label>}{settingsMenu}<button className="ctrl-btn" onClick={fullScreen} title="Fullscreen">FS</button></div></div></div></>}{!hasStarted && !adRequired && <button className="preplay-overlay" onClick={startPlayback} style={{ backgroundImage: `url(${anime.banner || anime.poster})` }}><span className="preplay-bg" /><span className="preplay-action"><img src={iconUrls.play} alt="" />{savedProgress > 5 ? "Resume" : "Play"}</span></button>}</div><div className="watch-info"><h1 className="watch-title">{anime.title}</h1><p className="watch-ep-subtitle">{anime.format} - Episode {episode.number} - {episode.title}</p><div className="watch-nav">{prevEpisode && <button className="btn-ep-nav" onClick={() => startWatch(prevEpisode.id)}>Previous</button>}{nextEpisode && <button className="btn-ep-nav primary" onClick={() => startWatch(nextEpisode.id)}>Next Episode</button>}</div>{episode.synopsis && <p className="watch-description">{episode.synopsis}</p>}</div><section className="you-may-like"><h2 className="section-label">You May Also Like</h2><div className="anime-grid">{recommendations.map((item) => <AnimeCard key={item.id} anime={item} go={go} />)}</div></section></div>{shouldShowSidebar && <aside className="episode-sidebar"><div className="sidebar-header"><h3>{anime.title}</h3><button className="sidebar-anime-link"><img src={anime.poster} alt="" /><span>{episode.title}</span></button></div><section className="sidebar-languages"><h4>Languages</h4><label className="field language-select"><span>Language</span><select value={language} onChange={(e) => { const nextLanguage = e.target.value as LanguageOption; const nextSource = sources.find((item) => item.language === nextLanguage && (qualityChoice === "Auto" || item.quality === qualityChoice)) ?? sources.find((item) => item.language === nextLanguage); setLanguage(nextLanguage); if (nextSource) setSourceUrl(nextSource.url); }}>{languageSources.map((item) => <option key={item}>{item}</option>)}</select></label></section>{seasons.length > 1 && <div className="season-switcher"><button className={seasonFilter === "all" ? "active" : ""} onClick={() => setSeasonFilter("all")}>All</button>{seasons.map((season) => <button key={season.id} className={seasonFilter === season.number ? "active" : ""} onClick={() => setSeasonFilter(season.number)}>S{season.number}</button>)}</div>}<div className="ep-sidebar-list">{shownEpisodes.map((ep) => <button className={ep.id === episode.id ? "ep-sidebar-item current" : "ep-sidebar-item"} key={ep.id} onClick={() => startWatch(ep.id)}><div className="ep-sidebar-num">{ep.number}</div><div className="ep-sidebar-info"><span className="ep-sidebar-title">{ep.title || `Episode ${ep.number}`}</span><small>{ep.season.title}{ep.part.title !== "Episodes" ? ` - ${ep.part.title}` : ""}</small></div>{ep.id === episode.id && <div className="ep-current-dot" />}</button>)}</div></aside>}</>}</div>;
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
  const needsTwoFactor = mode === "login" && users.find((user) => user.email.toLowerCase() === email.toLowerCase() || user.username.toLowerCase() === email.toLowerCase())?.twoFactorEnabled;
  const usernameTaken = mode === "signup" && username.trim().length > 0 && users.some((u) => u.username.toLowerCase() === username.trim().toLowerCase());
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
      if (!validUsername(username.trim())) return setLocalError("Username can only use lowercase letters, numbers, dot, and underscore.");
      if (usernameTaken) return setLocalError("Username is Already Taken.");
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
    if (otpMode && useTwoFactor) {
      if (!/^\d{6}$/.test(otp)) return setLocalError("Enter a valid 6 digit authenticator code.");
      // Verify the TOTP code against the user's stored secret via the server.
      const targetUser = users.find((u) => u.email.toLowerCase() === email.toLowerCase() || u.username.toLowerCase() === email.toLowerCase());
      const secret = targetUser?.twoFactorSecret || "";
      if (!secret) return setLocalError("2FA is not set up for this account.");
      try {
        const response = await fetch("/api/2fa/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret, token: otp })
        });
        const json = await response.json();
        if (!response.ok || !json.ok) throw new Error(json.error || "Wrong authenticator code.");
      } catch (error) {
        return setLocalError(error instanceof Error ? error.message : "2FA verify failed.");
      }
    }
    const error = await login(email, password);
    if (error) setLocalError(error);
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal auth-modal"><button className="modal-close" onClick={close}>x</button><h2>{mode === "login" ? "Log In" : "Create Account"}</h2>{localError && <div className={localError.includes("sent") ? "inline-status success" : "inline-status error"}>{localError}</div>}{mode === "signup" ? <><label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label><label className="field"><span>Full name</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your display name" /></label><label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} placeholder="letters, numbers, dots only" />{usernameTaken && <span style={{ color: "#ef4444", fontSize: "12px", marginTop: "4px", display: "block" }}>Username is Already Taken</span>}</label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></> : <><label className="field"><span>Email/username</span><input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com or your_username" /></label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></>}{otpMode && <><label className="field"><span>{useTwoFactor ? "2FA code" : "Email code"}</span><input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>{needsTwoFactor && <button className="btn-ghost" onClick={() => { setUseTwoFactor(!useTwoFactor); setOtp(""); }}>{useTwoFactor ? "Use email verification" : "Try another way: Use 2 Factor Authentication"}</button>}</>}<button className="btn-primary full" onClick={submit}>{otpMode ? "Verify" : mode === "login" ? "Log In" : "Sign Up"}</button><button className="btn-ghost" onClick={switchMode}>{mode === "login" ? "Need an account?" : "Already have an account?"}</button></div></div>;
}

function ImageCropModal({ src, aspect, onDone, onClose }: { src: string; aspect: number; onDone: (url: string) => void; onClose: () => void }) {
  const imageRef = useRef<HTMLImageElement | null>(null);
  const cropperRef = useRef<any | null>(null);
  const isGif = src.startsWith("data:image/gif") || src.toLowerCase().includes(".gif");
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!imageRef.current) return;
    let canceled = false;
    // Destroy any previous instance so we can re-init cleanly when src changes.
    try { cropperRef.current?.destroy?.(); } catch {}
    cropperRef.current = null;
    setReady(false);

    const cropper = new Cropper(imageRef.current, {
      aspectRatio: aspect,
      viewMode: 1,
      background: false,
      autoCropArea: 0.9,
      responsive: true,
      restore: false,
      guides: false,
      highlight: false,
      movable: true,
      zoomable: true,
      rotatable: false,
      scalable: false,
      ready: () => { if (!canceled) setReady(true); }
    });
    cropperRef.current = cropper;

    return () => {
      canceled = true;
      try { cropper.destroy?.(); } catch {}
      cropperRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, aspect]);

  const save = async () => {
    setSaving(true);
    try {
      const cropper = cropperRef.current;
      if (!cropper) {
        onDone(src);
        onClose();
        return;
      }

      // Animated GIF: re-encode a cropped animated GIF so animation is preserved.
      if (isGif) {
        try {
          const data = cropper.getData(); // natural-pixel crop rect
          const croppedUrl = await cropAnimatedGif(src, {
            x: data.x,
            y: data.y,
            width: data.width,
            height: data.height,
          });
          onDone(croppedUrl);
          onClose();
          return;
        } catch (err) {
          console.error("GIF crop failed, falling back to original", err);
          onDone(src);
          onClose();
          return;
        }
      }

      const maxWidth = 1600;
      const canvas = cropper.getCroppedCanvas({ maxWidth, imageSmoothingEnabled: true, imageSmoothingQuality: "high" });
      if (canvas && canvas instanceof HTMLCanvasElement) {
        const dataUrl = canvas.toDataURL("image/png");
        onDone(dataUrl);
        onClose();
      } else {
        onDone(src);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-overlay crop-modal-overlay-premium" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal crop-modal crop-modal-premium">
        <button className="modal-close" onClick={onClose}>x</button>
        <h2>Crop image</h2>
        {isGif && <p className="muted crop-modal-note">Animated GIF detected — the cropped GIF will keep its animation.</p>}
        <div className="crop-premium-frame">
          {/* The source img is hidden via .crop-premium-source-img (opacity:0) BEFORE cropperjs
              initializes. Once cropperjs wraps it, the original is moved inside .cropper-container
              and cropperjs adds its own .cropper-hide class. The new visible image inside
              .cropper-canvas is NOT a direct child of .crop-premium-frame, so the opacity:0
              rule below does NOT affect it. */}
          <img ref={imageRef} src={src} alt="" className="crop-premium-source-img" />
        </div>
        <div className="admin-actions">
          <button className="crop-premium-cut-btn" disabled={!ready || saving} onClick={save}>{saving ? "Saving..." : "Cut Image"}</button>
          <button className="btn-outline" onClick={() => { onDone(src); onClose(); }}>Use Original Quality</button>
        </div>
      </div>
    </div>
  );
}

function CropUpload({ label, aspect = 16 / 9, onDone }: { label: string; aspect?: number; onDone: (url: string) => void }) {
  const [src, setSrc] = useState("");
  const choose = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      // Both static images and animated GIFs go through the crop modal.
      // For GIFs, the modal preserves animation by re-encoding the cropped GIF.
      setSrc(dataUrl);
    };
    reader.readAsDataURL(file);
  };
  return <><label className="field"><span>{label}</span><input type="file" accept="image/*,image/gif" onChange={(e) => choose(e.target.files?.[0])} /></label>{src && <ImageCropModal src={src} aspect={aspect} onDone={onDone} onClose={() => setSrc("")} />}</>;
}

function CollectionModal({ data, commit, close, ownerId }: { data: AppData; commit: (d: AppData) => void; close: () => void; ownerId?: string }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Create Playlist</h2><label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label><label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label><button className="btn-primary full" onClick={() => { if (!title.trim()) return; commit({ ...data, collections: [...data.collections, { id: makeId("collection"), title, description, animeIds: [], ownerId }] }); close(); }}>Create Playlist</button></div></div>;
}

function SaveToCollectionModal({ data, animeId, commit, close, setMessage, ownerId }: { data: AppData; animeId: string; commit: (d: AppData) => void; close: () => void; setMessage: (v: string) => void; ownerId?: string }) {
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
    commit({ ...data, collections: [...data.collections, { id: makeId("collection"), title, description, animeIds: [animeId], ownerId }] });
    setMessage("Created playlist and saved anime.");
    setTitle("");
    setDescription("");
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Save to Collection</h2>{anime && <div className="save-anime-preview"><img src={anime.poster} alt="" /><span>{anime.title}</span></div>}{data.collections.length > 0 ? <div className="collection-save-list">{data.collections.map((collection) => <button key={collection.id} className={collection.animeIds.includes(animeId) ? "active-pill" : ""} onClick={() => saveToExisting(collection.id)}>{collection.title}<small>{collection.animeIds.includes(animeId) ? "Saved - click to remove" : "Click to add"}</small></button>)}</div> : <p className="muted">No playlist yet. Create one first.</p>}<h3 className="modal-subtitle">{data.collections.length ? "New Playlist" : "Create Playlist"}</h3><label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label><label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label><button className="btn-primary full" onClick={createAndSave}>Create and Save</button></div></div>;
}

function Gate() {
  return <div className="page-shell empty-state"><h1>Log in required</h1><p>Please log in to use this page.</p></div>;
}

function EmptyContent({ title, text, centered = false, home = false }: { title: string; text: string; centered?: boolean; home?: boolean }) {
  if (home) {
    return <div className="home-empty-state"><h1>{title}</h1><p>{text}</p></div>;
  }
  return <div className={`${centered ? "empty-center" : "page-shell"} empty-state`}><h1>{title}</h1><p>{text}</p></div>;
}

function NoAdminAccess({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="no-access-page"><div className="empty-state"><h1>You don't have Permission to Access Admin Panel</h1><button className="btn-primary" onClick={() => go("home")}>Back to Home</button></div></div>;
}

function Footer({ settings, go }: { settings: SiteSettings; go: (p: Page, id?: string) => void }) {
  return <footer className="footer"><span>Copyright 2026 {settings.footerText || `${settings.siteName || "Anisaw"}.com`}</span><div className="footer-basic-links"><button onClick={() => go("terms")}>Terms & Privacy</button></div><div className="footer-socials">{settings.footerLinks.filter((link) => link.enabled && link.url).map((link) => <a key={link.id} href={link.url} target="_blank" aria-label={link.label} title={link.label}><img src={footerIcons[link.id]} alt="" /></a>)}</div></footer>;
}

function InlineMarkdown({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : <span key={index}>{part}</span>)}</>;
}

function MarkdownTerms({ text }: { text: string }) {
  const lines = text.trim() ? text.split("\n") : ["# Terms & service", "## Account", "**Details**"];
  return <>{lines.map((raw, index) => {
    const line = raw.trim();
    if (!line) return <br key={index} />;
    if (line.startsWith("## ")) return <h2 key={index}><InlineMarkdown text={line.slice(3)} /></h2>;
    if (line.startsWith("# ")) return <h1 key={index}><InlineMarkdown text={line.slice(2)} /></h1>;
    return <p key={index}><InlineMarkdown text={line} /></p>;
  })}</>;
}

function Terms({ settings }: { settings: SiteSettings }) {
  return <div className="page-shell legal-page"><MarkdownTerms text={settings.termsText} /></div>;
}

function Sitemap({ data, go }: { data: AppData; go: (p: Page, id?: string) => void }) {
  return <div className="page-shell legal-page"><h1>Sitemap</h1><div className="sitemap-grid"><button onClick={() => go("home")}>Home</button><button onClick={() => go("catalog")}>Catalog</button><button onClick={() => go("collections")}>Collections</button><button onClick={() => go("news")}>News</button><button onClick={() => go("terms")}>Terms</button>{data.animes.map((anime) => <button key={anime.id} onClick={() => go("anime", anime.id)}>{anime.title}</button>)}{data.collections.map((collection) => <button key={collection.id} onClick={() => { window.history.pushState(null, "", `/collection/${collection.id}`); window.location.reload(); }}>{collection.title}</button>)}</div></div>;
}

function ErrorPage({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="page-shell error-page"><h1>Error 404</h1><p>Page not found.</p><button className="btn-primary" onClick={() => go("home")}>Back to home</button></div>;
}

function Admin({ data, commit, currentUser, allowed, setMessage }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null; allowed: boolean; setMessage: (v: string) => void }) {
  const [tab, setTab] = useState<AdminTab>(() => adminTabFromPath());
  const [selectedId, setSelectedId] = useState(data.animes[0]?.id ?? "");
  const [searchAnime, setSearchAnime] = useState("");
  const [draft, setDraft] = useState<Anime>(data.animes.find((a) => a.id === selectedId) ?? blankAnime());
  const openAdminTab = (next: AdminTab) => {
    setTab(next);
    window.history.pushState(null, "", adminPathForTab[next]);
    window.scrollTo(0, 0);
  };
  useEffect(() => { setDraft(data.animes.find((a) => a.id === selectedId) ?? blankAnime()); }, [selectedId, data.animes]);
  if (!allowed) return <div className="page-shell empty-state"><h1>You don't have permission to access this panel.</h1><p>Staff or higher role is required.</p></div>;
  const saveAnime = () => {
    const cleanDraft = { ...draft, title: draft.title || "Untitled Anime" };
    const previous = data.animes.find((a) => a.id === cleanDraft.id);
    const exists = !!previous;
    const next = { ...data, animes: exists ? data.animes.map((a) => a.id === cleanDraft.id ? cleanDraft : a) : [...data.animes, cleanDraft] };
    commit(withAudit(next, currentUser, exists ? "anime:edit" : "anime:create", cleanDraft.title, `${exists ? "Edited" : "Created"} anime ${cleanDraft.title}`));
    if (!exists && data.discord.announceNewAnime) {
      void announceDiscord(data.discord, { type: "anime", animeName: cleanDraft.title, poster: cleanDraft.poster, url: `${location.origin}/${animeSlug(cleanDraft)}` });
    }
    if (exists && data.discord.announceNewEpisode && previous && animeEpisodeCount(cleanDraft) > animeEpisodeCount(previous)) {
      const latest = latestEpisodeInfo(cleanDraft);
      if (latest) void announceDiscord(data.discord, { type: "episode", animeName: cleanDraft.title, episodeName: latest.episode.title, episodeNumber: latest.episode.number, season: latest.season.number, poster: cleanDraft.poster, url: `${location.origin}${seasonEpisodePath(cleanDraft, latest.episode)}` });
    }
    setSelectedId(cleanDraft.id);
    openAdminTab("anime");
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
    openAdminTab("add");
  };
  const visibleAnime = data.animes.filter((anime) => anime.title.toLowerCase().includes(searchAnime.toLowerCase()) || anime.genre.toLowerCase().includes(searchAnime.toLowerCase()));
  return <div className="admin-page"><aside className="admin-sidebar"><h1>Admin</h1><small>Secret owner console</small><button className={tab === "dashboard" ? "active" : ""} onClick={() => openAdminTab("dashboard")}>Dashboard</button><button className={tab === "users" ? "active" : ""} onClick={() => openAdminTab("users")}>Users</button><button className={tab === "anime" ? "active" : ""} onClick={() => openAdminTab("anime")}>Anime List</button><button className={tab === "add" ? "active" : ""} onClick={makeNewAnime}>Add Anime</button><button className={tab === "news" ? "active" : ""} onClick={() => openAdminTab("news")}>News</button><button className={tab === "hero" ? "active" : ""} onClick={() => openAdminTab("hero")}>Hero Banner</button><button className={tab === "ads" ? "active" : ""} onClick={() => openAdminTab("ads")}>Ads</button><button className={tab === "database" ? "active" : ""} onClick={() => openAdminTab("database")}>Database</button><button className={tab === "discord" ? "active" : ""} onClick={() => openAdminTab("discord")}>Discord Bot</button><button className={tab === "email" ? "active" : ""} onClick={() => openAdminTab("email")}>Email</button>{canManageApis(currentUser?.role) && <button className={tab === "api" ? "active" : ""} onClick={() => openAdminTab("api")}>API Keys</button>}<button className={tab === "footer" ? "active" : ""} onClick={() => openAdminTab("footer")}>Footer</button><button className={tab === "termsAdmin" ? "active" : ""} onClick={() => openAdminTab("termsAdmin")}>Terms</button><button className={tab === "aniAi" ? "active" : ""} onClick={() => openAdminTab("aniAi")}>Ani Ai</button><button className={tab === "site" ? "active" : ""} onClick={() => openAdminTab("site")}>Site Settings</button><button className={tab === "audit" ? "active" : ""} onClick={() => openAdminTab("audit")}>Audit Logs</button></aside><section className="admin-editor">{tab === "dashboard" && <AdminDashboard data={data} />}{tab === "users" && <UsersAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "site" && <SiteSettingsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Site Settings", "Updated site settings"))} setMessage={setMessage} />}{tab === "footer" && <FooterAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Footer", "Updated footer settings"))} setMessage={setMessage} />}{tab === "termsAdmin" && <TermsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Terms", "Updated terms page"))} setMessage={setMessage} />}{tab === "aniAi" && <AniAiAdmin data={data} commit={commit} currentUser={currentUser} setMessage={setMessage} />}{tab === "ads" && <AdsAdmin data={data} commit={(next) => { void commit(withAudit(next, currentUser, "settings:edit", "Ads", "Updated ad settings")); setMessage("Saved changes successfully."); }} />}{tab === "database" && <DatabaseAdmin data={data} commit={(next) => { void commit(withAudit(next, currentUser, "settings:edit", "Database", "Updated database settings")); setMessage("Saved changes successfully."); }} />}{tab === "discord" && <DiscordAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "discord:edit", "Discord Bot", "Updated Discord bot settings"))} />}{tab === "email" && <EmailAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "email:edit", "Email", "Updated email settings"))} setMessage={setMessage} />}{tab === "api" && <ApiAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "news" && <NewsAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "hero" && <HeroBannerAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Hero Banner", "Updated hero banner"))} setMessage={setMessage} />}{tab === "audit" && <AuditLogsAdmin data={data} />}{tab === "anime" && <><div className="admin-section-head"><div><h2>Anime List</h2><p>Search, edit, or delete titles.</p></div><button className="btn-primary" onClick={makeNewAnime}>Add Anime</button></div><label className="field"><span>Search anime</span><input value={searchAnime} onChange={(e) => setSearchAnime(e.target.value)} placeholder="Title or genre" /></label><div className="admin-anime-layout"><div className="admin-anime-list">{visibleAnime.map((a) => <button key={a.id} className={a.id === draft.id ? "active" : ""} onClick={() => setSelectedId(a.id)}><img src={a.poster} alt="" /><span><strong>{a.title}</strong><small>{(a.genres?.length ? a.genres : [a.genre]).join(", ")} - {a.seasons.length} season(s)</small></span></button>)}</div><div><AnimeForm draft={draft} setDraft={setDraft} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Save Changes</button><button className="danger" onClick={() => delAnime()}>Delete Anime</button></div><SeasonManager anime={draft} setAnime={setDraft} /></div></div></>}{tab === "add" && <><div className="admin-section-head"><div><h2>Add Anime</h2><p>Use AniList ID for metadata sync, then add streams/seasons as needed.</p></div></div><AnimeForm draft={draft} setDraft={setDraft} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Create Anime</button><button className="btn-outline" onClick={makeNewAnime}>Clear Form</button></div><SeasonManager anime={draft} setAnime={setDraft} /></>}</section></div>;
}

// Theme color presets removed — site settings no longer exposes color pickers.
// All theme configuration is now non-color (fonts, layout, spacing, shadows, etc.).

function SiteSettingsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState<SiteSettings>(data.settings);
  useEffect(() => setDraft(data.settings), [data.settings]);
  const set = (patch: Partial<SiteSettings>) => setDraft({ ...draft, ...patch });
  const save = () => { commit({ ...data, settings: { ...draft, siteName: draft.siteName || "Anisaw" } }); setMessage("Saved changes successfully."); };
  const heroImage = draft.heroBannerUrl
    || data.animes.find((anime) => anime.id === draft.heroAnimeId)?.banner
    || data.animes[0]?.banner
    || data.animes[0]?.poster
    || "";
  const heroAnime = data.animes.find((anime) => anime.id === draft.heroAnimeId) ?? data.animes[0];
  return (
    <div>
      <div className="admin-section-head">
        <div>
          <h2>Site Settings</h2>
          <p>Change the website name, brand assets, and configure the theme layout (no colors).</p>
        </div>
      </div>
      <div className="site-settings-grid">
        <section className="admin-panel">
          <h3>Brand</h3>
          <label className="field"><span>Website name</span><input value={draft.siteName} onChange={(e) => set({ siteName: e.target.value })} placeholder="Anisaw" /></label>
          <label className="field"><span>Favicon link</span><input value={draft.faviconUrl} onChange={(e) => set({ faviconUrl: e.target.value })} placeholder="https://.../favicon.png" /></label>
          <CropUpload label="Upload favicon" aspect={1} onDone={(url) => set({ faviconUrl: url, appIconUrl: draft.appIconUrl || url })} />
          <label className="field"><span>PWA app icon link</span><input value={draft.appIconUrl} onChange={(e) => set({ appIconUrl: e.target.value })} placeholder="https://.../app-icon.png" /></label>
          <CropUpload label="Upload PWA app icon" aspect={1} onDone={(url) => set({ appIconUrl: url })} />
          <button className="btn-primary full" onClick={save}>Save Site Settings</button>
        </section>
        <section className="admin-panel">
          <h3>Theme Configuration</h3>
          <p className="muted" style={{ marginBottom: 14 }}>Set the brand colors for the site name and theme accent.</p>

          <label className="field">
            <span>Website name color</span>
            <input
              type="color"
              value={draft.siteNameColor || "#ffffff"}
              onChange={(e) => set({ siteNameColor: e.target.value })}
            />
          </label>

          <label className="field">
            <span>Theme color</span>
            <input
              type="color"
              value={draft.accentColor || "#4ade80"}
              onChange={(e) => set({ accentColor: e.target.value })}
            />
          </label>

          <button className="btn-primary full" onClick={save}>OK</button>
        </section>
        <section className="admin-panel">
          <h3>Preview</h3>
          <div className="admin-preview-wrap">
            <div className={`home-hero hero-size-${draft.heroBannerSize || "leaderboard"} admin-hero-preview`}>
              <div className="home-hero-bg" style={{ backgroundImage: `url(${heroImage})`, filter: `brightness(${(draft.heroBrightness ?? 68) / 100})` }} />
              <div className="home-hero-overlay" />
              <div className="home-hero-content">
                <h1>{heroAnime?.title || (draft.siteName || "Anisaw")}</h1>
                <div className="hero-btns">
                  <button className="btn-primary">Watch</button>
                  <button className="btn-outline">To Watch</button>
                </div>
              </div>
            </div>
            <div className="admin-preview-meta">
              <strong>{draft.siteName || "Anisaw"}</strong>
              <span>Density: {draft.layoutDensity} · Radius: {draft.cardCornerRadius} · Cols: {draft.gridColumnsDesktop}</span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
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
  return <div><div className="admin-section-head"><div><h2>Hero Banner</h2><p>Add up to 10 full-width hero banners. They rotate every 3-5 seconds.</p></div><div className="admin-actions"><button className="btn-outline" onClick={addBanner}>Add Banner</button><button className="btn-primary" onClick={save}>Save Hero Banners</button></div></div><div className="admin-anime-layout"><section className="admin-panel"><label className="field"><span>Banner slots</span><select value={selectedBanner?.id ?? ""} onChange={(e) => setSelectedBannerId(e.target.value)}>{draft.heroBanners.map((banner, index) => <option key={banner.id} value={banner.id}>Banner {index + 1}</option>)}</select></label><div className="site-settings-grid"><label className="field"><span>Rotation seconds</span><select value={String(draft.heroRotationSeconds || 4)} onChange={(e) => setDraft({ ...draft, heroRotationSeconds: Number(e.target.value) })}><option value="3">3 seconds</option><option value="4">4 seconds</option><option value="5">5 seconds</option></select></label><label className="field"><span>Brightness</span><input type="range" min="30" max="100" value={draft.heroBrightness ?? 68} onChange={(e) => setDraft({ ...draft, heroBrightness: Number(e.target.value) })} /></label></div><label className="field"><span>Banner height</span><select value={draft.heroBannerSize || "leaderboard"} onChange={(e) => setDraft({ ...draft, heroBannerSize: e.target.value as SiteSettings["heroBannerSize"] })}><option value="leaderboard">Short Hero</option><option value="large-mobile">Mobile Hero</option><option value="medium-rectangle">Medium Hero</option><option value="large-rectangle">Large Hero</option><option value="half-page">Tall Hero</option></select></label><label className="field"><span>Search anime for this banner</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Anime title or genre" /></label><div className="admin-anime-list">{visibleAnime.map((anime) => <button key={anime.id} className={anime.id === selectedBanner?.animeId ? "active" : ""} onClick={() => updateBanner({ animeId: anime.id })}><img src={anime.poster} alt="" /><span><strong>{anime.title}</strong><small>{anime.genre}</small></span></button>)}</div>{draft.heroBanners.length > 1 && <button className="danger full" onClick={removeBanner}>Delete Selected Banner</button>}</section><section className="admin-panel"><h3>{selectedAnime?.title ?? "Hero media"}</h3><label className="field"><span>Image / GIF link</span><input value={selectedBanner?.imageUrl ?? ""} onChange={(e) => updateBanner({ imageUrl: e.target.value })} placeholder="https://.../banner.gif" /></label><CropUpload label="Upload image / GIF" aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} /><HeroPreview banners={draft.heroBanners} animes={data.animes} settings={draft} onPreviewClick={() => previewImage && setCropSrc(previewImage)} />{cropSrc && <ImageCropModal src={cropSrc} aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} onClose={() => setCropSrc("")} />}<p className="muted">Use Original Quality keeps your uploaded file as-is. The preview above is rendered with the exact same hero height, brightness and rotation that visitors see on the homepage.</p></section></div></div>;
}

// Hero preview that mirrors the Home hero exactly: same .home-hero / .hero-size-* layout, real rotation, real dots.
function HeroPreview({ banners, animes, settings, onPreviewClick }: { banners: { id: string; animeId: string; imageUrl: string }[]; animes: Anime[]; settings: SiteSettings; onPreviewClick: () => void }) {
  const valid = banners.filter((b) => b.imageUrl || animes.some((a) => a.id === b.animeId));
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (valid.length <= 1) return;
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % valid.length), Math.max(3, Math.min(5, settings.heroRotationSeconds || 4)) * 1000);
    return () => window.clearInterval(timer);
  }, [valid.length, settings.heroRotationSeconds]);
  if (!valid.length) {
    return <div className={`home-hero hero-size-${settings.heroBannerSize || "leaderboard"} admin-hero-preview`}><div className="home-hero-bg" style={{ filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} /><div className="home-hero-overlay" /><div className="home-hero-content"><h1>No banner selected</h1><div className="hero-btns"><button className="btn-outline">Pick an anime on the left</button></div></div></div>;
  }
  const banner = valid[index] ?? valid[0];
  const anime = animes.find((a) => a.id === banner.animeId);
  const imageUrl = banner.imageUrl || anime?.banner || anime?.poster || "";
  return (
    <div className="admin-hero-preview-wrap">
      <div className={`home-hero hero-size-${settings.heroBannerSize || "leaderboard"} admin-hero-preview`} onClick={onPreviewClick} style={{ cursor: imageUrl ? "pointer" : "default" }}>
        <div className="home-hero-bg" style={{ backgroundImage: `url(${imageUrl})`, filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} />
        <div className="home-hero-overlay" />
        <div className="home-hero-content">
          <h1>{anime?.title || "Untitled banner"}</h1>
          <div className="hero-btns">
            <button className="btn-primary">Watch</button>
            <button className="btn-outline">To Watch</button>
          </div>
          {valid.length > 1 && <div className="hero-dots">{valid.map((item, i) => <button key={item.id} className={i === index ? "active" : ""} onClick={(e) => { e.stopPropagation(); setIndex(i); }} aria-label={`Banner ${i + 1}`} />)}</div>}
        </div>
      </div>
      <p className="muted" style={{ marginTop: 8, fontSize: 12 }}>Showing banner {index + 1} of {valid.length}. Click the banner image to crop.</p>
    </div>
  );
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
    commit(withAudit({ ...data, news: exists ? data.news.map((item) => item.id === clean.id ? clean : item) : [...data.news, clean] }, currentUser, exists ? "news:edit" : "news:create", clean.title, `${exists ? "Edited" : "Created"} news ${clean.title}`));
    setSelectedId(clean.id);
  };
  const create = () => {
    const next = blankNews();
    setDraft(next);
    setSelectedId(next.id);
  };
  // Pin/unpin the currently-selected news article. Only one can be pinned at a time.
  // The pinned article shows full-width at the top of the News page (no visible badge).
  const togglePin = () => {
    if (!draft.id) return;
    const isCurrentlyPinned = !!data.news.find((n) => n.id === draft.id)?.pinned;
    const nextNews = data.news.map((n) => ({ ...n, pinned: n.id === draft.id ? !isCurrentlyPinned : false }));
    commit(withAudit({ ...data, news: nextNews }, currentUser, "news:edit", draft.title, `${!isCurrentlyPinned ? "Pinned" : "Unpinned"} news ${draft.title}`));
    setDraft({ ...draft, pinned: !isCurrentlyPinned });
  };
  const isSelectedPinned = !!data.news.find((n) => n.id === draft.id)?.pinned;
  return <div><div className="admin-section-head"><div><h2>News</h2><p>Add, edit, or delete news articles. Pin one to show it full-width at the top of the News page.</p></div><button className="btn-primary" onClick={create}>Add News</button></div><div className="admin-anime-layout"><div className="admin-anime-list">{data.news.map((item) => <button key={item.id} className={item.id === draft.id ? "active" : ""} onClick={() => setSelectedId(item.id)}><img src={item.image} alt="" /><span><strong>{item.title}</strong><small>{item.time}{item.pinned ? " · Pinned" : ""}</small></span></button>)}</div><section className="admin-panel"><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label><label className="field"><span>Time label</span><input value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} placeholder="Just now" /></label><label className="field"><span>Image link</span><input value={draft.image} onChange={(e) => setDraft({ ...draft, image: e.target.value })} placeholder="https://..." /></label><CropUpload label="Upload image" aspect={16 / 9} onDone={(url) => setDraft({ ...draft, image: url })} /><label className="field"><span>Body</span><textarea value={draft.body.join("\n\n")} onChange={(e) => setDraft({ ...draft, body: e.target.value.split(/\n\s*\n/) })} /></label><div className="admin-actions"><button className="btn-primary" onClick={save}>Save News</button><button className="btn-outline" onClick={togglePin} style={isSelectedPinned ? { background: "var(--accent)", color: "#000", borderColor: "var(--accent)" } : undefined}>{isSelectedPinned ? "Unpin from top" : "Pin to top"}</button><button className="danger" onClick={() => { commit(withAudit({ ...data, news: data.news.filter((item) => item.id !== draft.id) }, currentUser, "news:delete", draft.title || draft.id, `Deleted news ${draft.title || draft.id}`)); setSelectedId(data.news[0]?.id ?? ""); }}>Delete News</button></div></section></div></div>;
}

function AdminDashboard({ data }: { data: AppData }) {
  const { stats } = useDbStats(3000);
  const totalEpisodes = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).length;
  const totalSources = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).flatMap((e) => e.sources).length;
  const admins = data.users.filter((u) => roleRank[u.role] >= roleRank.admin).length;
  const airing = data.animes.filter((a) => a.status.toLowerCase().includes("air")).length;
  const mostWatched = [...data.animes].sort((a, b) => data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === b.id).length - data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === a.id).length)[0];
  const fmt = (v: number) => v && v > 0 ? `${(v / 1024 / 1024).toFixed(2)} MB` : "0 MB";
  return <div><div className="admin-section-head"><div><h2>Dashboard</h2><p>Analyze users, anime, ads, revenue, watch activity, and database storage.</p></div><div className="db-status-pill"><DbStatusDot connected={Boolean(stats?.connected)} label={stats?.connected ? `Connected - ${stats.latencyMs ?? 0}ms` : (stats?.error || "Not connected")} /><span>{stats?.connected ? `Turso Connected (${stats.latencyMs ?? 0}ms)` : "Turso Disconnected"}</span></div></div><div className="metric-grid"><div><strong>{data.users.length}</strong><span>All Users</span></div><div><strong>{admins}</strong><span>Admins+</span></div><div><strong>{data.animes.length}</strong><span>Total Anime</span></div><div><strong>{airing}</strong><span>Airing Titles</span></div><div><strong>{totalEpisodes}</strong><span>Episodes</span></div><div><strong>{totalSources}</strong><span>Video Sources</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Ad Completions</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Ad Revenue</span></div><div><strong>{mostWatched?.title ?? "None"}</strong><span>Most Watched</span></div><div><strong>{fmt(stats?.usedBytes ?? 0)}</strong><span>DB Used</span></div><div><strong>{fmt(stats?.availableBytes ?? 0)}</strong><span>DB Available</span></div><div><strong>{fmt(stats?.totalBytes ?? 0)}</strong><span>DB Total</span></div></div><div className="admin-table"><h3>Recent Anime</h3>{data.animes.slice(0, 6).map((a) => <div className="admin-table-row" key={a.id}><span>{a.title}</span><small>{a.genre}</small><small>{a.rating}</small></div>)}</div></div>;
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
  return <div><div className="admin-section-head"><div><h2>Audit Logs</h2><p>Track founder, co-founder, admin, and staff actions across users, anime, news, APIs, and settings.</p></div></div><div className="site-settings-grid"><label className="field"><span>Sort by user</span><select value={userFilter} onChange={(e) => setUserFilter(e.target.value)}><option>All</option>{users.map((email) => <option key={email}>{email}</option>)}</select></label><label className="field"><span>Sort by action</span><select value={actionFilter} onChange={(e) => setActionFilter(e.target.value)}><option>All</option>{actions.map((action) => <option key={action}>{action}</option>)}</select></label></div><div className="audit-log-list">{visible.map((log) => <div className="audit-log-row" key={log.id}><img src={log.actorAvatar || gravatar(log.actorEmail)} alt="" /><div><strong>{log.actorUsername}</strong><small>{log.actorEmail} - {log.actorRole}</small></div><span>{log.action}</span><p>{log.details}<small>{new Date(log.createdAt).toLocaleString()}</small></p></div>)}</div>{!visible.length && <p className="muted">No audit logs yet.</p>}</div>;
}

function AdsAdmin({ data, commit }: { data: AppData; commit: (d: AppData) => void }) {
  const [draft, setDraft] = useState(data.ads);
  useEffect(() => setDraft(data.ads), [data.ads]);
  return <div><div className="admin-section-head"><div><h2>Ads</h2><p>Rewarded video ads use per-episode unlock mode for free users only.</p></div><button className="btn-outline" onClick={() => alert("Test rewarded ad callback completed.")}>Test Ad</button></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Enable ads globally</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>Ad provider</span><select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value as AdsConfig["provider"] })}>{adProviders.map((provider) => <option key={provider}>{provider}</option>)}</select></label><label className="field"><span>Provider script</span><textarea value={draft.providerScript} onChange={(e) => setDraft({ ...draft, providerScript: e.target.value })} /></label><label className="field"><span>Rewarded ad unit ID</span><input value={draft.rewardedUnitId} onChange={(e) => setDraft({ ...draft, rewardedUnitId: e.target.value })} /></label><label className="field"><span>Ads required before episode unlock</span><input type="number" min="1" max="1" value={draft.adsBeforeEpisode} onChange={(e) => setDraft({ ...draft, adsBeforeEpisode: Number(e.target.value) })} /></label><label className="field"><span>Anti-adblock</span><select value={String(draft.antiAdblock)} onChange={(e) => setDraft({ ...draft, antiAdblock: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><button className="btn-primary full" onClick={() => commit({ ...data, ads: draft })}>Save Ads</button></section><section className="admin-panel"><h3>Analytics</h3><div className="metric-grid"><div><strong>{data.adAnalytics.totalViews}</strong><span>Total Views</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Completions</span></div><div><strong>{data.adAnalytics.failedCompletions}</strong><span>Failed</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Revenue</span></div><div><strong>{data.adAnalytics.rpm}</strong><span>RPM</span></div></div></section></div></div>;
}

type DbStats = {
  connected: boolean;
  error?: string | null;
  latencyMs?: number | null;
  usedBytes: number;
  totalBytes: number;
  availableBytes: number;
  animeBytes: number;
  userBytes: number;
  siteBytes: number;
  animeCount: number;
  userCount: number;
  episodeCount: number;
  sourceCount: number;
  collectionCount: number;
  newsCount: number;
  updatedAt: string | null;
};

function useDbStats(pollMs = 2000) {
  const [stats, setStats] = useState<DbStats | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await fetch("/api/db/stats", { cache: "no-store" });
        if (res.ok) {
          const json = await res.json() as DbStats;
          if (alive) { setStats(json); setLoading(false); }
        }
      } catch {
        // ignore transient network errors
      }
    };
    tick();
    const id = setInterval(tick, pollMs);
    return () => { alive = false; clearInterval(id); };
  }, [pollMs]);
  return { stats, loading };
}

function DbStatusDot({ connected, label }: { connected: boolean; label?: string }) {
  return <span className={`db-dot ${connected ? "db-dot-ok" : "db-dot-bad"}`} title={label || (connected ? "Connected to Turso" : "Not connected")}>
    <span className="db-dot-pulse" />
    <span className="db-dot-core" />
  </span>;
}

// Turso plan -> storage quota in bytes (per https://turso.tech/pricing)
// Free = 5 GB total, Developer = 9 GB, Scaler = 24 GB, Pro = 50 GB
const TURSO_PLANS = [
  { id: "free",      label: "Free",      quotaBytes: 5  * 1024 * 1024 * 1024 },
  { id: "developer", label: "Developer", quotaBytes: 9  * 1024 * 1024 * 1024 },
  { id: "scaler",    label: "Scaler",    quotaBytes: 24 * 1024 * 1024 * 1024 },
  { id: "pro",       label: "Pro",       quotaBytes: 50 * 1024 * 1024 * 1024 }
] as const;

function planIdFromQuota(quotaBytes: number): string {
  const match = TURSO_PLANS.find((p) => p.quotaBytes === quotaBytes);
  if (match) return match.id;
  // Legacy custom value (e.g. old 1 GB default) -> show as custom
  return "custom";
}

function DatabaseAdmin({ data, commit }: { data: AppData; commit: (d: AppData) => void }) {
  const { stats } = useDbStats(2000);
  const [draft, setDraft] = useState(data.database);
  const [serverCfg, setServerCfg] = useState<{ tursoUrl: string; hasToken: boolean; tursoTokenMasked: string; totalQuotaBytes: number } | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [planId, setPlanId] = useState<string>(planIdFromQuota(data.database.totalQuotaBytes));
  // Always show sizes in MB (rounded to 2 decimals). No KB, no GB.
  const fmtMb = (value: number) => {
    if (!value || value <= 0) return "0 MB";
    return `${(value / 1024 / 1024).toFixed(2)} MB`;
  };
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
  const onPlanChange = (id: string) => {
    setPlanId(id);
    const plan = TURSO_PLANS.find((p) => p.id === id);
    if (plan) setDraft((prev) => ({ ...prev, totalQuotaBytes: plan.quotaBytes }));
  };
  const refreshServerCfg = () => {
    fetch("/api/db/config", { cache: "no-store" }).then((r) => r.json()).then((cfg) => {
      setServerCfg(cfg);
      setDraft((prev) => ({
        ...prev,
        // FIX: Only pull tursoUrl from server if prev is empty, so typing in the
        // field doesn't get overwritten by a stale server value mid-edit.
        tursoUrl: prev.tursoUrl || cfg.tursoUrl || "",
        totalQuotaBytes: cfg.totalQuotaBytes || prev.totalQuotaBytes
      }));
      setPlanId(planIdFromQuota(cfg.totalQuotaBytes || data.database.totalQuotaBytes));
    }).catch(() => undefined);
  };
  // FIX: Only update draft from external data changes when the incoming value is
  // actually populated - prevents watchHistory/episode commits from wiping the URL
  // the user typed in the field before they hit Save.
  useEffect(() => {
    setDraft((prev) => ({
      ...prev,
      // Only overwrite if the new value is non-empty or we have nothing yet
      tursoUrl: data.database.tursoUrl || prev.tursoUrl,
      tursoToken: data.database.tursoToken || prev.tursoToken,
      totalQuotaBytes: data.database.totalQuotaBytes || prev.totalQuotaBytes,
      mode: data.database.mode || prev.mode,
    }));
  }, [data.database]);
  useEffect(() => { refreshServerCfg(); }, []);
  const saveAndTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await fetch("/api/db/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tursoUrl: draft.tursoUrl,
          tursoToken: tokenInput || undefined,
          totalQuotaBytes: draft.totalQuotaBytes
        })
      });
      const json = await res.json() as { ok: boolean; connected: boolean; error?: string; latencyMs?: number };
      setTestResult({ ok: json.connected, message: json.connected ? `Connected (${json.latencyMs ?? 0}ms)` : (json.error || "Connection failed") });
      commit({ ...data, database: { ...draft, tursoToken: tokenInput || draft.tursoToken } });
      setTokenInput("");
      // Re-fetch server config so hasToken/masked token placeholder updates immediately.
      refreshServerCfg();
    } catch (err: any) {
      setTestResult({ ok: false, message: err?.message || "Save failed" });
    } finally {
      setTesting(false);
    }
  };
  const usedPct = stats && stats.totalBytes > 0 ? Math.min(100, (stats.usedBytes / stats.totalBytes) * 100) : 0;
  return <div>
    <div className="admin-section-head">
      <div>
        <h2>Database <DbStatusDot connected={Boolean(stats?.connected)} label={stats?.connected ? `Connected - ${stats.latencyMs ?? 0}ms` : (stats?.error || "Not connected")} /></h2>
        <p>Turso (libSQL) is the only storage backend. LocalStorage, MongoDB, and database.db have been removed. All user, anime, and site data is saved in Turso.</p>
      </div>
      <div className="db-status-pill">
        <DbStatusDot connected={Boolean(stats?.connected)} />
        <span>{stats?.connected ? "Connected" : "Disconnected"}</span>
      </div>
    </div>

    <section className="admin-panel">
      <h3>Storage Usage</h3>
      <div className="metric-grid">
        <div><strong>{fmtMb(stats?.usedBytes ?? 0)}</strong><span>Used data</span></div>
        <div><strong>{fmtMb(stats?.availableBytes ?? 0)}</strong><span>Available data</span></div>
        <div><strong>{fmtMb(stats?.totalBytes ?? 0)}</strong><span>Total data</span></div>
        <div><strong>{fmtMb(stats?.animeBytes ?? 0)}</strong><span>Anime data</span></div>
        <div><strong>{fmtMb(stats?.userBytes ?? 0)}</strong><span>User data</span></div>
        <div><strong>{fmtMb(stats?.siteBytes ?? 0)}</strong><span>Site data</span></div>
        <div><strong>{stats?.animeCount ?? 0}</strong><span>Animes</span></div>
        <div><strong>{stats?.episodeCount ?? 0}</strong><span>Episodes</span></div>
        <div><strong>{stats?.sourceCount ?? 0}</strong><span>Video sources</span></div>
        <div><strong>{stats?.collectionCount ?? 0}</strong><span>Collections</span></div>
        <div><strong>{stats?.userCount ?? 0}</strong><span>Accounts</span></div>
        <div><strong>{stats?.newsCount ?? 0}</strong><span>News articles</span></div>
      </div>
      <div className="db-usage-bar">
        <div className="db-usage-bar-fill" style={{ width: `${usedPct}%` }} />
        <span className="db-usage-bar-label">{usedPct.toFixed(2)}% used</span>
      </div>
      {!stats?.connected && stats?.error && <p className="muted" style={{ color: "var(--danger)" }}>{stats.error}</p>}
    </section>

    <div className="site-settings-grid">
      <section className="admin-panel">
        <h3>Turso Connection</h3>
        <label className="field">
          <span>Turso database URL</span>
          <input value={draft.tursoUrl} onChange={(e) => setDraft({ ...draft, tursoUrl: e.target.value })} placeholder="libsql://your-db.turso.io" />
        </label>
        <label className="field">
          <span>Turso auth token {serverCfg?.hasToken ? <em style={{ color: "var(--accent)" }}>(saved on server: {serverCfg.tursoTokenMasked})</em> : <em style={{ color: "var(--danger)" }}>(not set)</em>}</span>
          <input type="password" value={tokenInput} onChange={(e) => setTokenInput(e.target.value)} placeholder={serverCfg?.hasToken ? "Token saved - leave blank to keep, or paste new to replace" : "Paste your Turso auth token"} />
        </label>
        <label className="field">
          <span>Turso plan</span>
          <select value={planId} onChange={(e) => onPlanChange(e.target.value)}>
            {TURSO_PLANS.map((p) => <option key={p.id} value={p.id}>{p.label} - {(p.quotaBytes / 1024 / 1024 / 1024).toFixed(0)} GB total</option>)}
            {planId === "custom" && <option value="custom">Custom</option>}
          </select>
          <small className="muted">Quota auto-set from plan: <strong>{fmtMb(draft.totalQuotaBytes)}</strong>. Available data on the dashboard updates from this.</small>
        </label>
        <button className="btn-primary full" disabled={testing} onClick={saveAndTest}>
          {testing ? "Saving and testing..." : "Save and Test Connection"}
        </button>
        {testResult && <p className="muted" style={{ color: testResult.ok ? "var(--accent)" : "var(--danger)" }}>{testResult.ok ? "✓ " : "✗ "}{testResult.message}</p>}
      </section>
      <section className="admin-panel">
        <h3>Import / Export</h3>
        <button className="btn-outline full" onClick={() => download("animes.json", data.animes)}>Export Animes</button>
        <label className="field"><span>Import animes data</span><input type="file" accept="application/json" onChange={(e) => importJson(e.target.files?.[0], "animes")} /></label>
        <button className="btn-outline full" onClick={() => download("users.json", data.users)}>Export Users</button>
        <label className="field"><span>Import users data</span><input type="file" accept="application/json" onChange={(e) => importJson(e.target.files?.[0], "users")} /></label>
      </section>
    </div>
  </div>;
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
  const [termsText, setTermsText] = useState(data.settings.termsText);
  useEffect(() => setTermsText(data.settings.termsText), [data.settings.termsText]);
  const save = () => {
    commit({ ...data, settings: { ...data.settings, termsText } });
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Terms</h2><p>Write your Terms page manually with simple markdown placeholders.</p></div></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Terms editor</span><textarea className="terms-editor" value={termsText} onChange={(e) => setTermsText(e.target.value)} placeholder={"# Terms & service\n\n## Account\n**Details**"} /></label><p className="muted">Placeholders: # big title, ## small big title, **bold text**</p><button className="btn-primary full" onClick={save}>Save Terms Page</button></section><section className="admin-panel markdown-preview"><h3>Preview</h3><MarkdownTerms text={termsText} /></section></div></div>;
}

type AiChatMessage = { role: "user" | "assistant"; content: string };

function AniAiAdmin({ data, commit, currentUser, setMessage }: { data: AppData; commit: (d: AppData) => Promise<{ ok: boolean; bytes?: number; error?: string }> | void; currentUser: User | null; setMessage: (v: string) => void }) {
  // Normalize commit to always return a Promise so we can await save results.
  const safeCommit = (next: AppData): Promise<{ ok: boolean; bytes?: number; error?: string }> => {
    const result = commit(next);
    if (result && typeof (result as any).then === "function") return result as Promise<{ ok: boolean; bytes?: number; error?: string }>;
    return Promise.resolve({ ok: true });
  };
  const [draft, setDraft] = useState(data.ai);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [messages, setMessages] = useState<AiChatMessage[]>([{ role: "assistant", content: "Ani Ai online. Save your OpenRouter key/model, then ask me about the website or command me to import anime from AniList." }]);
  useEffect(() => setDraft(data.ai), [data.ai]);
  const save = () => {
    const result = commit(withAudit({ ...data, ai: draft }, currentUser, "settings:edit", "Ani Ai", "Updated OpenRouter AI settings"));
    if (result && typeof (result as any).then === "function") {
      (result as Promise<{ ok: boolean; bytes?: number; error?: string }>).then((res) => {
        if (res.ok) setMessage("Saved changes successfully.");
        else setMessage("Save changes unsuccessful.");
      });
    }
  };
  const pushAssistant = (content: string) => setMessages((prev) => [...prev, { role: "assistant", content }]);
  const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const formatElapsed = (ms: number) => {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
    const minutes = Math.floor(seconds / 60);
    const rest = seconds % 60;
    return `${minutes} minute${minutes === 1 ? "" : "s"} ${rest} second${rest === 1 ? "" : "s"}`;
  };
  const normalizeGenre = (value?: string | null) => {
    const cleaned = String(value || "").toLowerCase().replace(/[()/-]/g, " ").replace(/\s+/g, " ").trim();
    return genreAliases.get(cleaned) ?? allGenreOptions.find((genre) => genre.toLowerCase() === cleaned) ?? "";
  };
  const parseRequestedGenres = (command: string) => {
    const lower = command.toLowerCase().replace(/\+/g, " ");
    const found = new Set<string>();
    for (const [alias, target] of genreAliases.entries()) {
      if (lower.includes(alias)) target.split(",").forEach((item) => found.add(item));
    }
    for (const genre of allGenreOptions) {
      if (lower.includes(genre.toLowerCase())) found.add(genre);
    }
    return [...found];
  };
  const dedupeAnime = (items: Anime[]) => {
    const seen = new Set<string>();
    return items.filter((anime) => {
      const keys = animeKeys(anime);
      if (keys.some((key) => seen.has(key))) return false;
      keys.forEach((key) => seen.add(key));
      return true;
    });
  };
  const mergeAnime = (incoming: Anime[]) => {
    const byKey = new Map<string, Anime>();
    for (const anime of data.animes) {
      animeKeys(anime).forEach((key) => byKey.set(key, anime));
    }
    const fresh: Anime[] = [];
    const updated: Anime[] = [];
    const changed = new Map<string, Anime>();
    for (const anime of dedupeAnime(incoming)) {
      const keys = animeKeys(anime);
      const existing = keys.map((key) => byKey.get(key)).find(Boolean);
      if (existing) {
        const merged = { ...existing, ...anime, seasons: existing.seasons, staff: anime.staff?.length ? anime.staff : existing.staff, characters: anime.characters?.length ? anime.characters : existing.characters };
        keys.forEach((key) => byKey.set(key, merged));
        animeKeys(existing).forEach((key) => byKey.set(key, merged));
        changed.set(existing.id, merged);
        updated.push(anime);
      } else {
        fresh.push(anime);
        keys.forEach((key) => byKey.set(key, anime));
      }
    }
    const collapsedExisting = dedupeAnime(data.animes.map((anime) => changed.get(anime.id) ?? anime));
    return { animes: [...fresh, ...collapsedExisting], fresh: fresh.length, updated: updated.filter((anime) => animeKeys(anime).some((key) => byKey.has(key))).length, duplicatesRemoved: data.animes.length - collapsedExisting.length };
  };
  const fetchAniListPage = async (page = 1, perPage = 50, genre = ""): Promise<AniListPageResult> => {
    const query = `query($page:Int,$perPage:Int,$genre:[String],$isAdult:Boolean){Page(page:$page,perPage:$perPage){pageInfo{total currentPage lastPage hasNextPage}media(type:ANIME,genre_in:$genre,isAdult:$isAdult,sort:POPULARITY_DESC){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}} staff(page:1,perPage:50,sort:RELEVANCE){edges{role node{id name{full native} image{large} description siteUrl}}} characters(page:1,perPage:50,sort:[ROLE,RELEVANCE,ID]){edges{role node{id name{full native} image{large} description siteUrl} voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}}}}}`;
    const variables = { page, perPage, genre: genre && genre !== "Hentai" ? [genre] : undefined, isAdult: genre === "Hentai" ? true : undefined };
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) }).catch(() => null);
    if (!response?.ok) {
      response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    }
    if (!response.ok) throw new Error(`AniList import failed (${response.status}).`);
    const json = await response.json();
    return json.data.Page as AniListPageResult;
  };
  const fetchAniListPageWithRetry = async (page = 1, perPage = 50, genre = "", retries = 4): Promise<AniListPageResult> => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetchAniListPage(page, perPage, genre);
      } catch (error) {
        if (attempt === retries) throw error;
        await sleep(1000 + attempt * 1500);
      }
    }
    throw new Error("AniList import failed.");
  };
  const fetchAniListOne = async (id: string) => {
    const query = `query($id:Int){Media(id:$id,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}} staff(page:1,perPage:50,sort:RELEVANCE){edges{role node{id name{full native} image{large} description siteUrl}}} characters(page:1,perPage:50,sort:[ROLE,RELEVANCE,ID]){edges{role node{id name{full native} image{large} description siteUrl} voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}}}}`;
    const variables = { id: Number(id) };
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) }).catch(() => null);
    if (!response?.ok) {
      response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    }
    if (!response.ok) throw new Error(`AniList fetch failed (${response.status}).`);
    return (await response.json()).data.Media as AniListMedia;
  };
  const fetchAniListSearch = async (search: string) => {
    const query = `query($search:String){Page(page:1,perPage:1){media(type:ANIME,search:$search,sort:SEARCH_MATCH){id}}}`;
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { search } }) }).catch(() => null);
    if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { search } }) });
    if (!response.ok) throw new Error(`AniList search failed (${response.status}).`);
    return (await response.json()).data?.Page?.media?.[0]?.id as number | undefined;
  };
  const fetchJikanSearch = async (search: string) => {
    const params = { q: search, page: "1", limit: "1", sfw: "false", order_by: "popularity", sort: "asc" };
    let response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "/anime", params }) }).catch(() => null);
    if (!response?.ok) response = await fetch(`https://api.jikan.moe/v4/anime?${new URLSearchParams(params).toString()}`);
    if (!response.ok) throw new Error(`MAL search failed (${response.status}).`);
    return (await response.json()).data?.[0] as any | undefined;
  };
  const fetchFullAniListCredits = async (id: string) => {
    const query = `query($id:Int,$page:Int,$perPage:Int){Media(id:$id,type:ANIME){staff(page:$page,perPage:$perPage,sort:RELEVANCE){pageInfo{hasNextPage}edges{role node{id name{full native} image{large} description siteUrl}}}characters(page:$page,perPage:$perPage,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage}edges{role node{id name{full native} image{large} description siteUrl}voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}}}}`;
    const staff: AnimeCredit[] = [];
    const characters: AnimeCredit[] = [];
    const perPage = 50;
    // Page cap raised from 40 to 200 (= 10,000 staff + 10,000 characters) so we never truncate.
    for (let page = 1; page <= 200; page++) {
      let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage } }) }).catch(() => null);
      if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage } }) });
      if (!response.ok) break;
      const media = (await response.json()).data?.Media;
      staff.push(...((media?.staff?.edges ?? []).map((edge: any) => ({
        id: edge.node?.id ? `anilist-staff-${edge.node.id}` : undefined,
        name: edge.node?.name?.full || "",
        nativeName: edge.node?.name?.native || "",
        role: edge.role || "Staff",
        image: edge.node?.image?.large || "",
        description: compactDescription(edge.node?.description),
        siteUrl: edge.node?.siteUrl || ""
      }))));
      characters.push(...((media?.characters?.edges ?? []).map((edge: any) => {
        const voiceActor = edge.voiceActors?.[0];
        return {
          id: edge.node?.id ? `anilist-character-${edge.node.id}` : undefined,
          name: edge.node?.name?.full || "",
          nativeName: edge.node?.name?.native || "",
          role: [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""].filter(Boolean).join(" - ") || "Character",
          image: edge.node?.image?.large || "",
          description: compactDescription(edge.node?.description),
          siteUrl: edge.node?.siteUrl || ""
        };
      })));
      if (!media?.staff?.pageInfo?.hasNextPage && !media?.characters?.pageInfo?.hasNextPage) break;
      await sleep(80);
    }
    return { staff: dedupeCredits(staff), characters: dedupeCredits(characters) };
  };
  const fetchFullMalCredits = async (malId: string) => {
    const fetchJikanPath = async (path: string) => {
      const response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
      if (!response.ok) throw new Error("MAL credit sync failed.");
      return response.json();
    };
    const [characterJson, staffJson] = await Promise.all([
      fetchJikanPath(`/anime/${Number(malId)}/characters`).catch(() => ({ data: [] })),
      fetchJikanPath(`/anime/${Number(malId)}/staff`).catch(() => ({ data: [] }))
    ]);
    const characters = dedupeCredits((characterJson.data ?? []).map((entry: any) => {
      const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "Japanese")?.person ?? entry.voice_actors?.[0]?.person;
      return {
        id: entry.character?.mal_id ? `mal-character-${entry.character.mal_id}` : undefined,
        name: formatMalName(entry.character?.name),
        role: [entry.role, voiceActor?.name ? `VA: ${formatMalName(voiceActor.name)}` : ""].filter(Boolean).join(" - ") || "Character",
        image: entry.character?.images?.jpg?.image_url || "",
        siteUrl: entry.character?.url || "",
        priority: Number(entry.favorites || 0)
      };
    }));
    const staff = dedupeCredits((staffJson.data ?? []).flatMap((entry: any) => (entry.positions?.length ? entry.positions : ["Staff"]).map((position: string) => ({
      id: entry.person?.mal_id ? `mal-staff-${entry.person.mal_id}-${position}` : undefined,
      name: formatMalName(entry.person?.name),
      role: position,
      image: entry.person?.images?.jpg?.image_url || "",
      siteUrl: entry.person?.url || ""
    }))));
    return { staff, characters };
  };
  const enrichAniListAnime = async (anime: Anime) => {
    if (!anime.anilistId) return anime;
    const credits = await fetchFullAniListCredits(anime.anilistId).catch(() => ({ staff: anime.staff ?? [], characters: anime.characters ?? [] }));
    const malCredits = anime.malId ? await fetchFullMalCredits(anime.malId).catch(() => null) : null;
    const combinedStaff = dedupeCredits([...(credits.staff ?? []), ...(malCredits?.staff ?? [])]);
    return {
      ...anime,
      staff: combinedStaff.length ? combinedStaff : anime.staff,
      characters: malCredits?.characters.length ? malCredits.characters : credits.characters.length ? credits.characters : anime.characters
    };
  };
  // Batch-enrich an array of anime with full staff/character credits from AniList + MAL.
  // Processes `concurrency` anime at a time so we don't hammer AniList's rate limit.
  const enrichAnimeBatch = async (animes: Anime[], concurrency = 3, onProgress?: (done: number, total: number) => void) => {
    const queue = [...animes];
    const out: Anime[] = [];
    let done = 0;
    const total = queue.length;
    const worker = async () => {
      while (queue.length) {
        const anime = queue.shift();
        if (!anime) return;
        try {
          const enriched = await enrichAniListAnime(anime);
          out.push(enriched);
        } catch {
          out.push(anime);
        }
        done++;
        onProgress?.(done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
    return out;
  };
  const fetchJikanPage = async (page = 1, limit = 25, genre = "") => {
    const genreId: Record<string, number> = { Action: 1, Adventure: 2, Comedy: 4, Drama: 8, Fantasy: 10, Horror: 14, Mystery: 7, Romance: 22, "Sci-Fi": 24, Sports: 30, Supernatural: 37, Thriller: 41, Hentai: 12 };
    const params = new URLSearchParams({ page: String(page), limit: String(limit), sfw: "false", order_by: "popularity", sort: "asc" });
    if (genre && genreId[genre]) params.set("genres", String(genreId[genre]));
    const paramObject = Object.fromEntries(params.entries());
    let response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ params: paramObject }) }).catch(() => null);
    if (!response?.ok) {
      response = await fetch(`https://api.jikan.moe/v4/anime?${params.toString()}`);
    }
    if (!response.ok) throw new Error(`MAL/Jikan import failed (${response.status}).`);
    return await response.json() as { pagination?: { last_visible_page?: number; has_next_page?: boolean; items?: { total?: number } }; data?: any[] };
  };
  const fetchJikanPageWithRetry = async (page = 1, limit = 25, genre = "", retries = 4) => {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetchJikanPage(page, limit, genre);
      } catch (error) {
        if (attempt === retries) throw error;
        await sleep(1400 + attempt * 1800);
      }
    }
    throw new Error("MAL/Jikan import failed.");
  };
  const animeFromJikan = (item: any): Anime => {
    const genres = [item.genres, item.explicit_genres, item.themes, item.demographics].flat().filter(Boolean).map((genre: any) => normalizeGenre(genre.name || "") || genre.name).filter(Boolean);
    const uniqueGenres = Array.from(new Set(genres.length ? genres : ["Action"]));
    return {
      ...blankAnime(),
      id: `mal-${item.mal_id}`,
      malId: String(item.mal_id),
      format: item.type === "Movie" ? "MOVIE" : item.type === "OVA" ? "OVA" : item.type === "ONA" ? "ONA" : item.type === "Special" ? "SPECIAL" : "TV",
      title: item.title_english || item.title || item.title_japanese || `MAL ${item.mal_id}`,
      year: item.year || item.aired?.prop?.from?.year || new Date().getFullYear(),
      studio: item.studios?.[0]?.name || "",
      genre: uniqueGenres[0],
      genres: uniqueGenres,
      tags: Array.from(new Set([...(item.themes ?? []), ...(item.demographics ?? [])].map((tag: any) => tag.name).filter(Boolean))).slice(0, 10),
      rating: item.score || 0,
      status: item.status || "Unknown",
      poster: item.images?.jpg?.large_image_url || item.images?.webp?.large_image_url || "",
      banner: item.trailer?.images?.maximum_image_url || item.images?.jpg?.large_image_url || "",
      synopsis: item.synopsis || "",
      seasons: []
    };
  };
  const hasEveryGenre = (anime: Anime, genres: string[]) => genres.every((genre) => (anime.genres ?? []).some((item) => item.toLowerCase() === genre.toLowerCase()));
  const describeGenres = (genres: string[]) => genres.length ? genres.join(" + ") : "all";
  const removeAnimeByFilter = (count: number | "all", genres: string[]) => {
    const matches = data.animes.filter((anime) => !genres.length || hasEveryGenre(anime, genres));
    const removeSet = new Set((count === "all" ? matches : matches.slice(0, count)).map((anime) => anime.id));
    const nextAnimes = data.animes.filter((anime) => !removeSet.has(anime.id));
    commit(withAudit({ ...data, animes: nextAnimes }, currentUser, "ai:command", "Ani Ai", `Removed ${removeSet.size} ${describeGenres(genres)} anime`));
    setMessage("Done Anime removed");
    return `Done Anime removed. Removed ${removeSet.size} ${describeGenres(genres)} anime. Remaining anime: ${nextAnimes.length}.`;
  };
  const runLocalCommand = async (command: string) => {
    const lower = command.toLowerCase();
    const founderOnly = /add all|import all|delete all|remove all|delete \d+|remove \d+|delete all user|delete all users/i.test(command);
    if (founderOnly && currentUser?.role !== "founder") return "Denied. Only founder accounts can run add-all or delete-all commands.";
    if (/(delete|edit).*(founder)/i.test(command)) return "Denied. Ani Ai cannot edit or delete founder role users.";
    const removeAllMatch = command.match(/(?:remove|delete)\s+all(?:\s+(.+?))?\s+(?:anime|animes|titles)\b/i);
    if (removeAllMatch) {
      const genres = parseRequestedGenres(removeAllMatch[1] || "");
      return removeAnimeByFilter("all", genres);
    }
    const removeCountMatch = command.match(/(?:remove|delete)\s+(\d+)(?:\s+(.+?))?\s+(?:anime|animes|titles)\b/i);
    if (removeCountMatch) {
      const genres = parseRequestedGenres(removeCountMatch[2] || "");
      return removeAnimeByFilter(Number(removeCountMatch[1]), genres);
    }
    if (/(?:delete|remove) all anime|(?:delete|remove) all animes/i.test(command)) {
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
      const anime = await enrichAniListAnime(animeFromAniList(media));
      const merged = mergeAnime([anime]);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, merged.fresh ? "anime:create" : "anime:edit", anime.title, `Ani Ai synced AniList ID ${singleId}`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to Turso: ${saveResult?.error || "unknown error"}. Found AniList ID ${singleId} but could not persist it. Check the Database tab and make sure Turso is connected.`;
      }
      return `${merged.fresh ? "Added" : "Updated"} ${anime.title} from AniList with ${anime.characters?.length ?? 0} character(s) and ${anime.staff?.length ?? 0} staff member(s).`;
    }
    const titleImport = command.match(/^(?:add|import)\s+(.+?)(?:\s+anime| animes)?$/i);
    if (titleImport && !/\b(all|\d+|anilist|mal|myanimelist)\b/i.test(titleImport[1])) {
      const title = titleImport[1].trim();
      const started = Date.now();
      pushAssistant(`Found command: add ${title}. Searching AniList and MyAnimeList/MAL.`);
      const [foundId, malItem] = await Promise.all([
        fetchAniListSearch(title).catch(() => undefined),
        fetchJikanSearch(title).catch(() => undefined)
      ]);
      if (!foundId && !malItem) return `I could not find ${title} on AniList or MyAnimeList/MAL.`;
      let anime: Anime;
      if (foundId) {
        const media = await fetchAniListOne(String(foundId));
        anime = await enrichAniListAnime(animeFromAniList({ ...media, idMal: media.idMal || malItem?.mal_id }));
      } else {
        const base = animeFromJikan(malItem);
        const malCredits = await fetchFullMalCredits(base.malId || String(malItem.mal_id)).catch(() => ({ staff: [], characters: [] }));
        anime = { ...base, staff: malCredits.staff, characters: malCredits.characters };
      }
      const merged = mergeAnime([anime]);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, merged.fresh ? "anime:create" : "anime:edit", anime.title, `Ani Ai added ${title} from AniList/MAL search`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to Turso: ${saveResult?.error || "unknown error"}. Found ${anime.title} but could not persist it. Check the Database tab and make sure Turso is connected.`;
      }
      setMessage("Done Anime added");
      return `${merged.fresh ? "Added" : "Updated"} ${anime.title}. Searched AniList and MAL. Synced ${anime.characters?.length ?? 0} character(s) and ${anime.staff?.length ?? 0} staff member(s). Time: ${formatElapsed(Date.now() - started)}.`;
    }
    const limitedImport = command.match(/(?:add|import)\s+(\d+)(?:\s+(.+?))?\s+(?:anime|animes|titles)\b/i);
    if (limitedImport) {
      const requested = Math.min(Math.max(Number(limitedImport[1]), 1), 10000);
      const genres = parseRequestedGenres(limitedImport[2] || "");
      const primaryGenre = genres.includes("Hentai") ? "Hentai" : genres[0] || "";
      const started = Date.now();
      const perPage = 50;
      const pages = Math.ceil(requested / perPage);
      // More accurate estimate:
      //  - Each AniList page ~1.2s (network + 180ms sleep + possible retry)
      //  - Each MAL fill page ~1.6s (350ms sleep + Jikan rate limit)
      //  - Each anime enrichment ~2.5s (paginated staff/characters from AniList + MAL staff/characters)
      //    at concurrency 3 -> effective ~1s per anime
      const estAniListSec = Math.max(2, Math.ceil(pages * 1.2));
      const estMalFillSec = Math.max(0, Math.ceil(Math.ceil(Math.max(requested - pages * perPage, 0) / 25) * 1.6));
      const estEnrichSec = Math.ceil(requested * 1.0);
      pushAssistant(`Found command: add ${requested}${genres.length ? ` ${describeGenres(genres)}` : ""} anime. Estimated time: about ${Math.max(4, estAniListSec + estMalFillSec + estEnrichSec)} seconds (including full staff/character sync from AniList + MAL). I'll report the real elapsed time when done.`);
      const incoming: Anime[] = [];
      const failedAniListPages: number[] = [];
      const failedMalPages: number[] = [];
      for (let page = 1; page <= pages; page++) {
        try {
          const result = await fetchAniListPageWithRetry(page, perPage, primaryGenre);
          incoming.push(...result.media.map(animeFromAniList).filter((anime) => hasEveryGenre(anime, genres)));
          if (result.pageInfo.hasNextPage === false) break;
        } catch {
          failedAniListPages.push(page);
          if (failedAniListPages.length <= 3) pushAssistant(`AniList page ${page} failed after retries. Continuing and filling from MAL/Jikan.`);
        }
        if (dedupeAnime(incoming).length >= requested) break;
        if (page % 20 === 0) pushAssistant(`Import progress: ${dedupeAnime(incoming).length}/${requested} fetched.`);
        await sleep(180);
      }
      if (dedupeAnime(incoming).length < requested) {
        const needed = requested - dedupeAnime(incoming).length;
        const jikanPages = Math.min(500, Math.max(Math.ceil(needed / 25) + 20, Math.ceil(requested / 25)));
        pushAssistant(`AniList found ${dedupeAnime(incoming).length}/${requested}. Filling the rest from MyAnimeList/MAL.`);
        for (let page = 1; page <= jikanPages; page++) {
          try {
            const result = await fetchJikanPageWithRetry(page, 25, primaryGenre);
            incoming.push(...(result.data ?? []).map(animeFromJikan).filter((anime) => hasEveryGenre(anime, genres)));
            if (result.pagination?.has_next_page === false) break;
          } catch {
            failedMalPages.push(page);
            if (failedMalPages.length <= 3) pushAssistant(`MAL page ${page} failed after retries. Continuing with next page.`);
          }
          if (dedupeAnime(incoming).length >= requested) break;
          if (page % 25 === 0) pushAssistant(`MAL fill progress: ${dedupeAnime(incoming).length}/${requested} fetched.`);
          await sleep(350);
        }
      }
      const selected = dedupeAnime(incoming).slice(0, requested);
      // Enrich every selected anime with full staff + characters from AniList AND MAL.
      pushAssistant(`Syncing full staff & characters for ${selected.length} anime from AniList and MyAnimeList/MAL. This is the slow part - no limit on count, all credits are fetched.`);
      const enriched = await enrichAnimeBatch(selected, 3, (done, total) => {
        if (done % 5 === 0 || done === total) pushAssistant(`Credit sync progress: ${done}/${total} anime enriched.`);
      });
      const merged = mergeAnime(enriched);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, "ai:command", "Ani Ai", `Imported ${merged.fresh} ${describeGenres(genres)} anime`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to Turso: ${saveResult?.error || "unknown error"}. The anime were fetched but not persisted. Check the Database tab and make sure Turso is connected.`;
      }
      setMessage("Done Anime added");
      const foundUnique = dedupeAnime(incoming).length;
      const totalStaff = merged.animes.reduce((sum, a) => sum + (a.staff?.length ?? 0), 0);
      const totalChars = merged.animes.reduce((sum, a) => sum + (a.characters?.length ?? 0), 0);
      const notEnough = foundUnique < requested ? `${requested}${genres.length ? ` ${describeGenres(genres)}` : ""} anime do not exist in the fetched AniList/MAL results. I found ${foundUnique}, so I added all unique titles I found. ` : "";
      return `Done Anime added. ${notEnough}Requested ${requested}${genres.length ? ` ${describeGenres(genres)}` : ""} anime, found ${foundUnique}, added ${merged.fresh}, updated ${merged.updated}, skipped ${selected.length - merged.fresh} duplicate(s). Synced ${totalStaff} staff and ${totalChars} characters across all anime. Failed pages after retries: AniList ${failedAniListPages.length}, MAL ${failedMalPages.length}. Time: ${formatElapsed(Date.now() - started)}.`;
    }
    const addAllMatch = command.match(/(?:add|import)\s+all(?:\s+(.+?))?\s+(?:anime|animes|titles)\b/i);
    if (addAllMatch || /from anilist|from myanimelist|from mal/i.test(command)) {
      const genres = parseRequestedGenres(addAllMatch?.[1] || command);
      const primaryGenre = genres.includes("Hentai") ? "Hentai" : genres[0] || "";
      const started = Date.now();
      const fullImport = /all/i.test(command);
      const requested = Number(command.match(/(\d+)\s*(anime|animes|titles|records)?/i)?.[1] || 0);
      const perPage = 50;
      const failedAniListPages: number[] = [];
      const failedMalPages: number[] = [];
      let firstAniList: AniListPageResult | null = null;
      try {
        firstAniList = await fetchAniListPageWithRetry(1, perPage, primaryGenre);
      } catch {
        failedAniListPages.push(1);
      }
      const aniListTotal = firstAniList?.pageInfo.total || firstAniList?.media.length || 0;
      const aniListPages = firstAniList ? (fullImport ? (firstAniList.pageInfo.lastPage || Math.ceil(aniListTotal / perPage)) : Math.ceil(Math.max(requested || 1500, 50) / perPage)) : 0;
      let firstJikan: Awaited<ReturnType<typeof fetchJikanPageWithRetry>> | null = null;
      try {
        firstJikan = /mal|myanimelist|all/i.test(command) ? await fetchJikanPageWithRetry(1, 25, primaryGenre) : null;
      } catch {
        failedMalPages.push(1);
      }
      const malTotal = firstJikan?.pagination?.items?.total || 0;
      const malPages = firstJikan ? (fullImport ? (firstJikan.pagination?.last_visible_page || Math.ceil(malTotal / 25)) : Math.ceil(Math.max(requested || 1500, 25) / 25)) : 0;
      const estimatedSeconds = Math.ceil((aniListPages * 0.8) + (malPages * 0.45));
      pushAssistant(`I found about ${aniListTotal}${genres.length ? ` ${describeGenres(genres)}` : ""} anime in AniList and ${malTotal || "unknown"} in MyAnimeList/MAL. Estimated import time: ${formatElapsed(estimatedSeconds * 1000)}. Starting import now.`);
      const incoming: Anime[] = firstAniList ? firstAniList.media.map(animeFromAniList).filter((anime) => hasEveryGenre(anime, genres)) : [];
      for (let page = 2; page <= aniListPages; page++) {
        try {
          const result = await fetchAniListPageWithRetry(page, perPage, primaryGenre);
          incoming.push(...result.media.map(animeFromAniList).filter((anime) => hasEveryGenre(anime, genres)));
          if (result.pageInfo.hasNextPage === false) break;
        } catch {
          failedAniListPages.push(page);
          pushAssistant(`AniList page ${page} failed after retries. Continuing with next page.`);
        }
        if (page % 25 === 0) pushAssistant(`AniList progress: ${incoming.length}/${aniListTotal || "unknown"} fetched.`);
        await sleep(250);
      }
      if (firstJikan) {
        incoming.push(...(firstJikan.data ?? []).map(animeFromJikan).filter((anime) => hasEveryGenre(anime, genres)));
        for (let page = 2; page <= malPages; page++) {
          try {
            const result = await fetchJikanPageWithRetry(page, 25, primaryGenre);
            incoming.push(...(result.data ?? []).map(animeFromJikan).filter((anime) => hasEveryGenre(anime, genres)));
          } catch {
            failedMalPages.push(page);
            pushAssistant(`MAL page ${page} failed after retries. Continuing with next page.`);
          }
          if (page % 50 === 0) pushAssistant(`MAL progress: page ${page}/${malPages}. Total fetched from both sources: ${incoming.length}.`);
          await sleep(450);
        }
      }
      const selected = fullImport ? dedupeAnime(incoming) : dedupeAnime(incoming).slice(0, requested || 1500);
      // Enrich every selected anime with full staff + characters from AniList AND MAL.
      pushAssistant(`Syncing full staff & characters for ${selected.length} anime from AniList and MyAnimeList/MAL. This is the slow part - no limit on count, all credits are fetched. Save happens after.`);
      const enriched = await enrichAnimeBatch(selected, 3, (done, total) => {
        if (done % 25 === 0 || done === total) pushAssistant(`Credit sync progress: ${done}/${total} anime enriched.`);
      });
      const merged = mergeAnime(enriched);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, "ai:command", "Ani Ai", `Imported ${merged.fresh} anime from AniList/MAL`));
      const elapsed = formatElapsed(Date.now() - started);
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to Turso: ${saveResult?.error || "unknown error"}. The anime were fetched but not persisted. Check the Database tab and make sure Turso is connected.`;
      }
      setMessage("Done All Anime added");
      const totalStaff = merged.animes.reduce((sum, a) => sum + (a.staff?.length ?? 0), 0);
      const totalChars = merged.animes.reduce((sum, a) => sum + (a.characters?.length ?? 0), 0);
      return `Done All Anime added. I found ${aniListTotal} anime in AniList and ${malTotal || "unknown"} anime in MyAnimeList/MAL. Added ${merged.fresh}, updated ${merged.updated}, skipped ${selected.length - merged.fresh} duplicate(s). Synced ${totalStaff} staff and ${totalChars} characters across all anime. Failed pages after retries: AniList ${failedAniListPages.length}, MAL ${failedMalPages.length}. It took ${elapsed}.`;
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
    if (!draft.openRouterKey.trim()) return "Add and save your OpenRouter API key first.";
    const siteContext = `Website: ${data.settings.siteName}. Anime: ${data.animes.length}. Users: ${data.users.length}. News: ${data.news.length}. Current role: ${currentUser?.role || "guest"}. Founder accounts are protected. Supported local commands include: add 10 adventure anime, add 25 Sci-Fi anime, add anilist 21, add all anime from AniList and MyAnimeList/MAL. Genres: ${allGenreOptions.join(", ")}.`;
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${draft.openRouterKey}`, "HTTP-Referer": location.origin, "X-Title": data.settings.siteName || "AniSaw" },
      body: JSON.stringify({ model: draft.model, messages: [{ role: "system", content: `${draft.systemPrompt}\n${siteContext}` }, ...messages.slice(-8), { role: "user", content: command }] })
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
  return <div><div className="admin-section-head"><div><h2>Ani Ai</h2><p>OpenRouter powered admin agent with AniList, MAL, genre import, and founder-only bulk protection.</p></div><button className="btn-primary" onClick={save}>Save AI Settings</button></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>OpenRouter API key</span><input type="password" value={draft.openRouterKey} onChange={(e) => setDraft({ ...draft, openRouterKey: e.target.value })} placeholder="sk-or-..." /></label><label className="field"><span>OpenRouter AI model</span><input value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="openai/gpt-4o-mini" /></label><label className="field"><span>System prompt</span><textarea value={draft.systemPrompt} onChange={(e) => setDraft({ ...draft, systemPrompt: e.target.value })} /></label><p className="muted">Commands: add 10 adventure anime, add 25 Sci-Fi anime, add anilist 21, add all anime from AniList and MAL. Full imports are founder-only and can take several minutes.</p></section><section className="admin-panel ai-panel"><div className="ai-chat">{messages.map((message, index) => <div key={index} className={`ai-message ${message.role} ${/^Done/i.test(message.content) ? "success" : ""}`}><strong>{message.role === "user" ? "You" : "Ani Ai"}</strong><p>{message.content}</p></div>)}</div><div className="ai-input-row"><input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(); }} placeholder="Try: add 10 adventure anime" /><button className="btn-primary" disabled={busy} onClick={send}>{busy ? "Working..." : "Send"}</button></div></section></div></div>;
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
  return <div><div className="admin-section-head"><div><h2>Users</h2><p>Role edits follow the Founder/Co Founder/Owner/Admin/Staff permission ladder.</p></div></div><label className="field"><span>Search users</span><input value={searchUser} onChange={(e) => setSearchUser(e.target.value)} placeholder="Username or email" /></label><div className="admin-user-grid"><section className="admin-panel"><h3>Add User</h3><label className="field"><span>Email</span><input value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} /></label><label className="field"><span>Username</span><input value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} /></label><label className="field"><span>Password</span><input type="password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} /></label><label className="field"><span>Role</span><select value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as UserRole })}>{roleOptions.map((role) => <option key={role} value={role}>{roleLabel[role]}</option>)}</select></label><button className="btn-primary full" onClick={addUser}>Add User</button></section><section className="admin-panel"><h3>Edit User</h3>{editing ? <><label className="field"><span>Email</span><input value={editing.email} onChange={(e) => setEditing({ ...editing, email: e.target.value })} disabled={!canEditUser(editing)} /></label><label className="field"><span>Username</span><input value={editing.username} onChange={(e) => setEditing({ ...editing, username: e.target.value })} disabled={!canEditUser(editing)} /></label><label className="field"><span>Role</span><select value={editing.role} onChange={(e) => setEditing({ ...editing, role: e.target.value as UserRole })} disabled={!canEditRole(editing)}>{roleOptions.map((role) => <option key={role} value={role}>{roleLabel[role]}</option>)}</select></label><button className="btn-primary" onClick={saveEdit}>Save User</button></> : <p className="muted">Select a user to edit.</p>}</section></div><div className="admin-table">{visibleUsers.map((user) => <div className="admin-table-row" key={user.id}><span>{user.username}<small>{canEditUser(user) ? "" : "Protected"}</small></span><small>{user.email}</small><RoleBadge role={user.role} verified={!!user.emailVerified} /><button className="btn-outline" onClick={() => setEditing(user)}>Edit</button><button className="danger" disabled={!canEditUser(user)} onClick={() => deleteUser(user)}>Delete</button></div>)}</div></div>;
}

function AnimeForm({ draft, setDraft }: { draft: Anime; setDraft: (a: Anime) => void }) {
  const set = (patch: Partial<Anime>) => setDraft({ ...draft, ...patch });
  const fetchFullAniListCreditsForForm = async (id: string) => {
    const query = `query($id:Int,$page:Int,$perPage:Int){Media(id:$id,type:ANIME){staff(page:$page,perPage:$perPage,sort:RELEVANCE){pageInfo{hasNextPage}edges{role node{id name{full native} image{large} description siteUrl}}}characters(page:$page,perPage:$perPage,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage}edges{role node{id name{full native} image{large} description siteUrl}voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}}}}`;
    const staff: AnimeCredit[] = [];
    const characters: AnimeCredit[] = [];
    for (let page = 1; page <= 200; page++) {
      let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage: 50 } }) }).catch(() => null);
      if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage: 50 } }) });
      if (!response.ok) break;
      const media = (await response.json()).data?.Media;
      staff.push(...((media?.staff?.edges ?? []).map((edge: any) => ({
        id: edge.node?.id ? `anilist-staff-${edge.node.id}` : undefined,
        name: edge.node?.name?.full || "",
        nativeName: edge.node?.name?.native || "",
        role: edge.role || "Staff",
        image: edge.node?.image?.large || "",
        description: compactDescription(edge.node?.description),
        siteUrl: edge.node?.siteUrl || ""
      }))));
      characters.push(...((media?.characters?.edges ?? []).map((edge: any) => {
        const voiceActor = edge.voiceActors?.[0];
        return {
          id: edge.node?.id ? `anilist-character-${edge.node.id}` : undefined,
          name: edge.node?.name?.full || "",
          nativeName: edge.node?.name?.native || "",
          role: [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""].filter(Boolean).join(" - ") || "Character",
          image: edge.node?.image?.large || "",
          description: compactDescription(edge.node?.description),
          siteUrl: edge.node?.siteUrl || ""
        };
      })));
      if (!media?.staff?.pageInfo?.hasNextPage && !media?.characters?.pageInfo?.hasNextPage) break;
      await new Promise((resolve) => window.setTimeout(resolve, 350));
    }
    return { staff: dedupeCredits(staff), characters: dedupeCredits(characters) };
  };
  const fetchFullMalCreditsForForm = async (malId: string) => {
    const fetchJikanPath = async (path: string) => {
      const response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
      if (!response.ok) throw new Error("MAL sync failed.");
      return response.json();
    };
    const [characterJson, staffJson] = await Promise.all([
      fetchJikanPath(`/anime/${Number(malId)}/characters`).catch(() => ({ data: [] })),
      fetchJikanPath(`/anime/${Number(malId)}/staff`).catch(() => ({ data: [] }))
    ]);
    const characters = dedupeCredits((characterJson.data ?? []).map((entry: any) => {
      const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "Japanese")?.person ?? entry.voice_actors?.[0]?.person;
      return {
        id: entry.character?.mal_id ? `mal-character-${entry.character.mal_id}` : undefined,
        name: formatMalName(entry.character?.name),
        role: [entry.role, voiceActor?.name ? `VA: ${formatMalName(voiceActor.name)}` : ""].filter(Boolean).join(" - ") || "Character",
        image: entry.character?.images?.jpg?.image_url || "",
        siteUrl: entry.character?.url || "",
        priority: Number(entry.favorites || 0)
      };
    }));
    const staff = dedupeCredits((staffJson.data ?? []).flatMap((entry: any) => (entry.positions?.length ? entry.positions : ["Staff"]).map((position: string) => ({
      id: entry.person?.mal_id ? `mal-staff-${entry.person.mal_id}-${position}` : undefined,
      name: formatMalName(entry.person?.name),
      role: position,
      image: entry.person?.images?.jpg?.image_url || "",
      siteUrl: entry.person?.url || ""
    }))));
    return { staff, characters };
  };
  const syncAnilist = async () => {
    if (!draft.anilistId) return;
    const query = `query($id:Int){Media(id:$id,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}} staff(page:1,perPage:50,sort:RELEVANCE){edges{role node{id name{full native} image{large} description siteUrl}}} characters(page:1,perPage:50,sort:[ROLE,RELEVANCE,ID]){edges{role node{id name{full native} image{large} description siteUrl} voiceActors(language:JAPANESE,sort:RELEVANCE){name{full} image{large}}}}}}`;
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(draft.anilistId) } }) }).catch(() => null);
    if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(draft.anilistId) } }) });
    const json = await response.json();
    const media = json.data?.Media;
    if (!media) return;
    const synced = animeFromAniList(media);
    const credits = await fetchFullAniListCreditsForForm(String(media.id)).catch(() => ({ staff: synced.staff ?? [], characters: synced.characters ?? [] }));
    const malCredits = synced.malId ? await fetchFullMalCreditsForForm(synced.malId).catch(() => null) : null;
    setDraft({
      ...draft,
      ...synced,
      id: draft.id,
      seasons: draft.seasons,
      anilistId: synced.anilistId || draft.anilistId,
      malId: synced.malId || draft.malId,
      staff: malCredits?.staff.length ? malCredits.staff : credits.staff.length ? credits.staff : synced.staff,
      characters: malCredits?.characters.length ? malCredits.characters : credits.characters.length ? credits.characters : synced.characters
    });
  };
  const syncMal = async () => {
    if (!draft.malId) return;
    const malId = Number(draft.malId);
    const fetchJikanPath = async (path: string) => {
      const response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) });
      if (!response.ok) throw new Error("MAL sync failed.");
      return response.json();
    };
    const [baseJson, characterJson, staffJson] = await Promise.all([
      fetchJikanPath(`/anime/${malId}/full`),
      fetchJikanPath(`/anime/${malId}/characters`).catch(() => ({ data: [] })),
      fetchJikanPath(`/anime/${malId}/staff`).catch(() => ({ data: [] }))
    ]);
    const item = baseJson.data;
    if (!item) return;
    const genres = [item.genres, item.explicit_genres, item.themes, item.demographics].flat().filter(Boolean).map((genre: any) => genre.name).filter(Boolean);
    const staff = dedupeCredits((staffJson.data ?? []).flatMap((entry: any) => (entry.positions?.length ? entry.positions : ["Staff"]).map((position: string) => ({
      id: entry.person?.mal_id ? `mal-staff-${entry.person.mal_id}` : undefined,
      name: formatMalName(entry.person?.name),
      role: position,
      image: entry.person?.images?.jpg?.image_url || "",
      siteUrl: entry.person?.url || ""
    }))));
    const characters = dedupeCredits((characterJson.data ?? []).map((entry: any) => {
      const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "Japanese")?.person ?? entry.voice_actors?.[0]?.person;
      return {
        id: entry.character?.mal_id ? `mal-character-${entry.character.mal_id}` : undefined,
        name: formatMalName(entry.character?.name),
        role: [entry.role, voiceActor?.name ? `VA: ${formatMalName(voiceActor.name)}` : ""].filter(Boolean).join(" - ") || "Character",
        image: entry.character?.images?.jpg?.image_url || "",
        description: compactDescription(entry.character?.about),
        siteUrl: entry.character?.url || "",
        priority: Number(entry.favorites || 0)
      };
    }));
    setDraft({
      ...draft,
      malId: String(item.mal_id || malId),
      title: item.title_english || item.title || item.title_japanese || draft.title,
      format: item.type === "Movie" ? "MOVIE" : item.type === "OVA" ? "OVA" : item.type === "ONA" ? "ONA" : item.type === "Special" ? "SPECIAL" : "TV",
      year: item.year || item.aired?.prop?.from?.year || draft.year,
      studio: item.studios?.[0]?.name || draft.studio,
      genre: genres[0] || draft.genre,
      genres: genres.length ? Array.from(new Set(genres)) : draft.genres,
      tags: Array.from(new Set([...(item.themes ?? []), ...(item.demographics ?? [])].map((tag: any) => tag.name).filter(Boolean))).slice(0, 12),
      rating: item.score || draft.rating,
      status: item.status || draft.status,
      poster: item.images?.jpg?.large_image_url || item.images?.webp?.large_image_url || draft.poster,
      banner: item.trailer?.images?.maximum_image_url || item.images?.jpg?.large_image_url || draft.banner,
      synopsis: item.synopsis || draft.synopsis,
      staff,
      characters
    });
  };
  const genreOptions = allGenreOptions;
  const toggleGenre = (genre: string, checked: boolean) => {
    const nextGenres = checked ? Array.from(new Set([...(draft.genres ?? []), genre])) : (draft.genres ?? []).filter((item) => item !== genre);
    set({ genres: nextGenres, genre: nextGenres[0] ?? genre });
  };
  return <div className="form-grid"><div className="anime-image-preview wide"><FastImage src={draft.banner || draft.poster} alt={draft.title || "Anime banner"} eager /><FastImage src={draft.poster} alt={draft.title || "Anime poster"} eager /><div><strong>{draft.title || "Image preview"}</strong><span>Poster, banner, staff, and characters show here after AniList/MAL sync.</span></div></div><label className="field"><span>AniList ID</span><input value={draft.anilistId ?? ""} onChange={(e) => set({ anilistId: e.target.value })} /></label><label className="field"><span>MAL ID</span><input value={draft.malId ?? ""} onChange={(e) => set({ malId: e.target.value })} /></label><button className="btn-outline" onClick={syncAnilist}>Sync From AniList</button><button className="btn-outline" onClick={syncMal}>Sync From MAL</button><label className="field"><span>Format</span><select value={draft.format} onChange={(e) => set({ format: e.target.value as Anime["format"] })}><option>TV</option><option>MOVIE</option><option>OVA</option><option>ONA</option><option>SPECIAL</option></select></label><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => set({ title: e.target.value })} /></label><label className="field"><span>Studio</span><input value={draft.studio ?? ""} onChange={(e) => set({ studio: e.target.value })} placeholder="MAPPA, Kyoto Animation..." /></label><label className="field"><span>Year</span><input type="number" value={draft.year} onChange={(e) => set({ year: Number(e.target.value) })} /></label><label className="field"><span>Season</span><select value={draft.season ?? ""} onChange={(e) => set({ season: e.target.value as Anime["season"] })}><option value="">None</option><option>WINTER</option><option>SPRING</option><option>SUMMER</option><option>FALL</option></select></label><div className="field wide"><span>Genres</span><div className="genre-pill-grid">{genreOptions.map((genre) => <button type="button" key={genre} className={(draft.genres ?? []).includes(genre) ? "selected" : ""} onClick={() => toggleGenre(genre, !(draft.genres ?? []).includes(genre))}>{genre}</button>)}</div><small className="muted">Selected: {(draft.genres ?? []).join(", ") || "None"}</small></div><label className="field"><span>Tags comma separated</span><input value={(draft.tags ?? []).join(", ")} onChange={(e) => set({ tags: e.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) })} placeholder="gojo, demons, school" /></label><label className="field"><span>Rating</span><input type="number" step="0.1" value={draft.rating} onChange={(e) => set({ rating: Number(e.target.value) })} /></label><label className="field"><span>Status</span><input value={draft.status} onChange={(e) => set({ status: e.target.value })} /></label><label className="field"><span>Poster URL</span><input value={draft.poster} onChange={(e) => set({ poster: e.target.value })} /></label><label className="field"><span>Banner URL</span><input value={draft.banner} onChange={(e) => set({ banner: e.target.value })} /></label><label className="field wide"><span>Synopsis</span><textarea value={draft.synopsis} onChange={(e) => set({ synopsis: e.target.value })} /></label></div>;
}

function SeasonManager({ anime, setAnime }: { anime: Anime; setAnime: (a: Anime) => void }) {
  const updateSeasons = (seasons: Season[]) => setAnime({ ...anime, seasons });
  return <div className="manager"><h2>Add / Edit / Delete Season</h2><button className="btn-outline" onClick={() => updateSeasons([...anime.seasons, { id: makeId("season"), title: `Season ${anime.seasons.length + 1}`, number: anime.seasons.length + 1, parts: [] }])}>Add Season</button>{anime.seasons.map((season) => <SeasonEditor key={season.id} season={season} update={(next) => updateSeasons(anime.seasons.map((s) => s.id === season.id ? next : s))} remove={() => updateSeasons(anime.seasons.filter((s) => s.id !== season.id))} />)}</div>;
}

function SeasonEditor({ season, update, remove }: { season: Season; update: (s: Season) => void; remove: () => void }) {
  const updateParts = (parts: Part[]) => update({ ...season, parts });
  const addEpisodeWithoutPart = () => {
    const first = season.parts[0] ?? { id: makeId("part"), title: "Episodes", episodes: [] };
    const nextPart = { ...first, episodes: [...first.episodes, blankEpisode(first.episodes.length + 1)] };
    updateParts(season.parts.length ? season.parts.map((part) => part.id === first.id ? nextPart : part) : [nextPart]);
  };
  return <div className="nested-box"><div className="inline-fields"><input value={season.title} onChange={(e) => update({ ...season, title: e.target.value })} /><input type="number" value={season.number} onChange={(e) => update({ ...season, number: Number(e.target.value) })} /><button className="danger" onClick={remove}>Delete Season</button></div><h3>Episodes and Optional Parts</h3><div className="admin-actions"><button className="btn-outline" onClick={addEpisodeWithoutPart}>Add Episode</button><button className="btn-outline" onClick={() => updateParts([...season.parts, { id: makeId("part"), title: `Part ${season.parts.length + 1}`, episodes: [] }])}>Add Part</button></div>{season.parts.map((part) => <PartEditor key={part.id} part={part} update={(next) => updateParts(season.parts.map((p) => p.id === part.id ? next : p))} remove={() => updateParts(season.parts.filter((p) => p.id !== part.id))} />)}</div>;
}

function PartEditor({ part, update, remove }: { part: Part; update: (p: Part) => void; remove: () => void }) {
  const updateEpisodes = (episodes: Episode[]) => update({ ...part, episodes });
  return <div className="nested-box soft"><div className="inline-fields"><input value={part.title} onChange={(e) => update({ ...part, title: e.target.value })} /><button className="danger" onClick={remove}>Delete Part</button></div><h3>Add / Edit / Delete Episode</h3><button className="btn-outline" onClick={() => updateEpisodes([...part.episodes, blankEpisode(part.episodes.length + 1)])}>Add Episode</button>{part.episodes.map((episode) => <EpisodeEditor key={episode.id} episode={episode} update={(next) => updateEpisodes(part.episodes.map((e) => e.id === episode.id ? next : e))} remove={() => updateEpisodes(part.episodes.filter((e) => e.id !== episode.id))} />)}</div>;
}

function EpisodeEditor({ episode, update, remove }: { episode: Episode; update: (e: Episode) => void; remove: () => void }) {
  const [newSource, setNewSource] = useState<EpisodeSource>({ language: "Japanese", kind: "external", url: "", quality: "1080p" });
  const addSource = () => { if (!newSource.url) return; update({ ...episode, sources: [...episode.sources, newSource] }); setNewSource({ language: "Japanese", kind: "external", url: "", quality: "1080p" }); };
  const readFile = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setNewSource({ ...newSource, kind: "file", url: String(reader.result), fileName: file.name });
    reader.readAsDataURL(file);
  };
  return <div className="nested-box episode-edit"><div className="form-grid"><label className="field"><span>Episode Title</span><input value={episode.title} onChange={(e) => update({ ...episode, title: e.target.value })} /></label><label className="field"><span>Number</span><input type="number" value={episode.number} onChange={(e) => update({ ...episode, number: Number(e.target.value) })} /></label><label className="field wide"><span>Synopsis</span><textarea value={episode.synopsis} onChange={(e) => update({ ...episode, synopsis: e.target.value })} /></label></div><div className="source-editor"><select value={newSource.language} onChange={(e) => setNewSource({ ...newSource, language: e.target.value as LanguageOption })}>{languageOptions.map((l) => <option key={l}>{l}</option>)}</select><select value={newSource.quality ?? "1080p"} onChange={(e) => setNewSource({ ...newSource, quality: e.target.value })}><option>480p</option><option>720p</option><option>1080p</option></select><select value={newSource.kind} onChange={(e) => setNewSource({ ...newSource, kind: e.target.value as "external" | "file" | "hls", url: "" })}><option value="hls">HLS .m3u8 stream</option><option value="external">External video link</option><option value="file">Upload video file</option></select>{newSource.kind === "file" ? <input type="file" accept="video/*" onChange={(e) => readFile(e.target.files?.[0])} /> : <input placeholder={newSource.kind === "hls" ? "https://stream/master.m3u8" : "https://video-url"} value={newSource.url} onChange={(e) => setNewSource({ ...newSource, url: e.target.value })} />}<button className="btn-primary" onClick={addSource}>Add Source</button></div><label className="field"><span>Subtitle VTT URL optional</span><input placeholder="https://subtitles/en.vtt" onChange={(e) => setNewSource({ ...newSource, subtitles: e.target.value ? [{ label: "Default", language: "en", url: e.target.value }] : [] })} /></label><div className="source-list">{episode.sources.map((s, i) => <button key={`${s.language}-${i}`} onClick={() => update({ ...episode, sources: episode.sources.filter((_, idx) => idx !== i) })}>{s.language} - {s.quality || "Auto"} - {s.kind} - delete</button>)}</div><button className="danger" onClick={remove}>Delete Episode</button></div>;
}












