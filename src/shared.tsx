import { useEffect, useMemo, useRef, useState } from "react";
import { languageOptions } from "./data";
import { generateSecret as otpGenerateSecret, verify as otpVerify } from "otplib";
import { QRCodeSVG } from "qrcode.react";
import Cropper from "cropperjs";
import "cropperjs/dist/cropper.css";
import { cropAnimatedGif } from "./gifCrop";
import type { AdsConfig, Anime, AnimeCredit, ApiPermission, AppData, Episode, EpisodeSource, LanguageOption, NewsArticle, Part, Season, SiteSettings, Sponsor, User, UserRole, AuditAction, UserDevice } from "./types";
import { getSession, gravatar, makeId, saveData, seedData, setSession, sha256, verifySession, loginPersistent, logoutPersistent, listUserDevices, getClientIp, updateDeviceMac, getDeviceFingerprint, createDefaultData } from "./storage";

export type Page = "home" | "catalog" | "news" | "collections" | "collectionView" | "profile" | "settings" | "anime" | "watch" | "article" | "admin" | "terms" | "sitemap" | "error";
export type AdminTab = "dashboard" | "users" | "anime" | "add" | "news" | "hero" | "ads" | "sponsor" | "database" | "discord" | "email" | "api" | "footer" | "termsAdmin" | "aniAi" | "site" | "audit" | "autoAdd";
export type Modal = "login" | "signup" | "collection" | "saveCollection" | null;

export type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

export const blankAnime = (): Anime => ({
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

// v17: AniListMedia type expanded to mirror ALL fields the scraper
// queries. This ensures the frontend's AniList imports and the server's
// scraper see the same shape — no silent field loss when an import comes
// through the frontend's addAnimeByAniList path instead of the server's
// /api/scraper/add path.
export type AniListMedia = {
  id: number;
  idMal?: number;
  format?: Anime["format"];
  season?: Anime["season"];
  seasonYear?: number;
  startDate?: { year?: number; month?: number; day?: number };
  endDate?: { year?: number; month?: number; day?: number };
  status?: string;
  title?: { english?: string; romaji?: string; native?: string };
  description?: string;
  coverImage?: { large?: string; extraLarge?: string; medium?: string; color?: string };
  bannerImage?: string;
  episodes?: number;
  duration?: number;
  source?: string;
  genres?: string[];
  tags?: { name: string }[];
  averageScore?: number;
  studios?: { nodes?: { name: string }[] };
  staff?: {
    pageInfo?: { hasNextPage?: boolean; total?: number; currentPage?: number; lastPage?: number };
    edges?: {
      role?: string;
      node?: {
        id?: number;
        name?: { first?: string; middle?: string; last?: string; full?: string; native?: string; alternative?: string[] };
        image?: { large?: string; medium?: string };
        description?: string;
        siteUrl?: string;
        gender?: string;
        age?: string;
        bloodType?: string;
        dateOfBirth?: { year?: number; month?: number; day?: number };
        dateOfDeath?: { year?: number; month?: number; day?: number };
        favourites?: number;
        yearsActive?: number[];
        homeTown?: string;
        primaryOccupations?: string[];
      };
    }[];
  };
  characters?: {
    pageInfo?: { hasNextPage?: boolean; total?: number; currentPage?: number; lastPage?: number };
    edges?: {
      role?: string;
      node?: {
        id?: number;
        name?: { first?: string; middle?: string; last?: string; full?: string; native?: string; alternative?: string[] };
        image?: { large?: string; medium?: string };
        description?: string;
        siteUrl?: string;
        gender?: string;
        age?: string;
        bloodType?: string;
        dateOfBirth?: { year?: number; month?: number; day?: number };
        dateOfDeath?: { year?: number; month?: number; day?: number };
        favourites?: number;
      };
      voiceActors?: {
        id?: number;
        name?: { first?: string; middle?: string; last?: string; full?: string; native?: string };
        image?: { large?: string };
        language?: string;
        description?: string;
        siteUrl?: string;
        gender?: string;
        dateOfBirth?: { year?: number; month?: number; day?: number };
        dateOfDeath?: { year?: number; month?: number; day?: number };
        favourites?: number;
        yearsActive?: number[];
        homeTown?: string;
        primaryOccupations?: string[];
      }[];
    }[];
  };
  isAdult?: boolean;
};

export type AniListPageResult = {
  pageInfo: { total?: number; currentPage?: number; lastPage?: number; hasNextPage?: boolean };
  media: AniListMedia[];
};

// Fix: AniList's GraphQL endpoint returns HTTP 200 even when a query fails
// (invalid id, media not found, malformed variables, etc). It reports the
// failure inside a `errors` array in the JSON body instead. The old code
// only checked `response.ok`, so these failures were silently ignored and
// produced empty/undefined staff+character data with no visibility into
// why. This helper is now used everywhere we parse an AniList response.
export const parseAniListJson = (json: any): any => {
  if (json?.errors?.length) {
    const message = json.errors.map((e: any) => e?.message || "Unknown AniList error").join("; ");
    throw new Error(`AniList error: ${message}`);
  }
  return json?.data;
};
export const stripHtml = (text?: string | null) => String(text || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim();
// v17: compactDescription NO LONGER TRUNCATES. The old `.slice(0, 220)` was
// silently discarding ~80% of every character/staff bio. AniList is the
// source of truth — we store the FULL description. The function name is kept
// for backwards-compat with existing callers.
export const compactDescription = (text?: string | null) => stripHtml(text).replace(/\s+/g, " ").trim();
export const creditKey = (credit: AnimeCredit) => credit.id || `${credit.name}:${credit.role || ""}`;
export const normalizedCreditName = (value?: string | null) => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export const creditPriority = (credit: AnimeCredit) => {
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
// v17: dedupeCredits now dedupes by AniList ID FIRST (the authoritative
// identifier), falling back to name+role only when no AniList ID is present
// (e.g. for legacy MAL-synced credits). The old logic deduped by name+role
// only, which meant:
//   - If AniList returned the same character twice (rare pagination overlap),
//     both copies were kept.
//   - If two different characters happened to share the same name (e.g.
//     "Akira" for different characters), one was wrongly dropped.
// Deduping by AniList ID fixes both issues — every character/staff has a
// unique numeric ID on AniList, so this is the correct primary key.
export const dedupeCredits = (credits: AnimeCredit[]) => {
  const seenIds = new Set<string>();
  const seenNameRole = new Set<string>();
  return credits.filter((credit) => {
    if (!credit.name) return false;
    // Prefer AniList ID dedup when available.
    if (credit.anilistId) {
      if (seenIds.has(credit.anilistId)) return false;
      seenIds.add(credit.anilistId);
      return true;
    }
    // Fall back to legacy id field (e.g. "anilist-staff-12345").
    if (credit.id) {
      if (seenIds.has(credit.id)) return false;
      seenIds.add(credit.id);
      return true;
    }
    // No IDs available — dedupe by normalized name+role (legacy behaviour).
    const key = `${normalizedCreditName(credit.name)}:${String(credit.role || "").toLowerCase().replace(/\s+/g, " ").trim()}`;
    if (seenNameRole.has(key)) return false;
    seenNameRole.add(key);
    return true;
  }).sort((a, b) => creditPriority(a) - creditPriority(b) || a.name.localeCompare(b.name));
};
export const formatMalName = (name?: string | null) => String(name || "").replace(/^(.+),\s*(.+)$/u, "$1 $2").trim();
export const animeTitleKey = (title?: string | null) => slugify(String(title || "").replace(/\b(tv|movie|ova|ona|special)\b/gi, ""));
export const animeKeys = (anime: Anime) => Array.from(new Set([
  anime.anilistId ? `anilist:${anime.anilistId}` : "",
  anime.malId ? `mal:${anime.malId}` : "",
  anime.title ? `title:${animeTitleKey(anime.title)}` : "",
  anime.title && anime.year ? `titleyear:${animeTitleKey(anime.title)}:${anime.year}` : "",
  // Multi-season anime: also key by every season's MAL/AniList ID so that
  // "add Solo Leveling" and "add Solo Leveling Season 2" both resolve to the
  // same catalog entry (they share season MAL IDs even though the base MAL
  // ID differs).
  ...(anime.seasons || []).map((s) => s.malId ? `mal:${s.malId}` : "").filter(Boolean),
  ...(anime.seasons || []).map((s) => s.anilistId ? `anilist:${s.anilistId}` : "").filter(Boolean)
].filter(Boolean)));
export const validUsername = (value: string) => /^[a-z0-9._]+$/.test(value);
export const generateUserId = () => `u_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
export const fallbackImage = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='480' height='720' viewBox='0 0 480 720'%3E%3Crect width='480' height='720' fill='%23090909'/%3E%3Cpath d='M144 392h192L276 300l-44 58-28-36z' fill='%23222222'/%3E%3Ccircle cx='202' cy='270' r='26' fill='%23333333'/%3E%3Ctext x='240' y='460' text-anchor='middle' fill='%23777777' font-family='Arial' font-size='28' font-weight='700'%3EAniSaw%3C/text%3E%3C/svg%3E";

// v17: Helper to format an AniList date object {year, month, day} into
// an ISO date string "YYYY-MM-DD". Missing parts are left empty, so a date
// with only a year becomes "2020--" (we strip trailing dashes for cleanliness).
// Returns undefined when no date parts are present.
const formatAniListDate = (d?: { year?: number; month?: number; day?: number }): string | undefined => {
  if (!d || (!d.year && !d.month && !d.day)) return undefined;
  const y = d.year ? String(d.year) : "";
  const m = d.month ? String(d.month).padStart(2, "0") : "";
  const day = d.day ? String(d.day).padStart(2, "0") : "";
  const s = `${y}-${m}-${day}`.replace(/-+$/, "").replace(/^-+/, "");
  return s || undefined;
};

// v17: Map an AniList character edge to the expanded AnimeCredit shape.
// Queries ENGLISH voice actors first (user preference); if the character
// has no English VA, the voice actor fields are left empty (the server-side
// scraper has a Japanese-VA fallback pass that fills these in for anime
// imported via Auto-Add; frontend imports skip the fallback for speed).
//
// NOTE: AniList's Character type does NOT have dateOfDeath, yearsActive,
// homeTown, or primaryOccupations — those are Staff-only. We only set
// these on the voice actor (who IS a Staff node).
const mapAniListCharacterEdge = (edge: NonNullable<NonNullable<AniListMedia["characters"]>["edges"]>[number]): AnimeCredit => {
  const node = edge.node || {};
  const voiceActor = edge.voiceActors?.[0];
  const alternatives = Array.isArray(node.name?.alternative)
    ? node.name!.alternative!.filter(Boolean)
    : [];
  return {
    id: node.id ? `anilist-character-${node.id}` : undefined,
    anilistId: node.id ? String(node.id) : undefined,
    name: node.name?.full || node.name?.native || "",
    nativeName: node.name?.native || "",
    alternativeNames: alternatives,
    role: [edge.role, voiceActor?.name?.full ? `VA: ${voiceActor.name.full}` : ""].filter(Boolean).join(" - ") || "Character",
    image: node.image?.large || "",
    description: compactDescription(node.description),
    siteUrl: node.siteUrl || "",
    gender: node.gender || undefined,
    age: node.age || undefined,
    bloodType: node.bloodType || undefined,
    dateOfBirth: formatAniListDate(node.dateOfBirth),
    // No dateOfDeath on Character type (Staff-only field).
    favourites: typeof node.favourites === "number" ? node.favourites : undefined,
    // Voice actor (Staff node) — has all Staff fields.
    voiceActorId: voiceActor?.id ? `anilist-staff-${voiceActor.id}` : undefined,
    voiceActorAnilistId: voiceActor?.id ? String(voiceActor.id) : undefined,
    voiceActorName: voiceActor?.name?.full || "",
    voiceActorNativeName: voiceActor?.name?.native || "",
    voiceActorImage: voiceActor?.image?.large || "",
    voiceActorLanguage: voiceActor?.language
      ? (voiceActor.language.charAt(0).toUpperCase() + voiceActor.language.slice(1).toLowerCase())
      : (voiceActor ? "English" : ""),
    voiceActorSiteUrl: voiceActor?.siteUrl || "",
    voiceActorGender: voiceActor?.gender || undefined,
    voiceActorDescription: compactDescription(voiceActor?.description),
    voiceActorFavourites: typeof voiceActor?.favourites === "number" ? voiceActor.favourites : undefined,
    voiceActorDateOfBirth: formatAniListDate(voiceActor?.dateOfBirth),
    voiceActorDateOfDeath: formatAniListDate(voiceActor?.dateOfDeath),
    voiceActorYearsActive: Array.isArray(voiceActor?.yearsActive) ? voiceActor!.yearsActive! : (voiceActor?.yearsActive ? [voiceActor.yearsActive] : []),
    voiceActorHomeTown: voiceActor?.homeTown || undefined,
    voiceActorPrimaryOccupations: Array.isArray(voiceActor?.primaryOccupations) ? voiceActor!.primaryOccupations! : [],
  };
};

const mapAniListStaffEdge = (edge: NonNullable<NonNullable<AniListMedia["staff"]>["edges"]>[number]): AnimeCredit => {
  const node = edge.node || {};
  const alternatives = Array.isArray(node.name?.alternative)
    ? node.name!.alternative!.filter(Boolean)
    : [];
  return {
    id: node.id ? `anilist-staff-${node.id}` : undefined,
    anilistId: node.id ? String(node.id) : undefined,
    name: node.name?.full || node.name?.native || "",
    nativeName: node.name?.native || "",
    alternativeNames: alternatives,
    role: edge.role || "Staff",
    image: node.image?.large || "",
    description: compactDescription(node.description),
    siteUrl: node.siteUrl || "",
    gender: node.gender || undefined,
    age: node.age || undefined,
    bloodType: node.bloodType || undefined,
    dateOfBirth: formatAniListDate(node.dateOfBirth),
    dateOfDeath: formatAniListDate(node.dateOfDeath),
    favourites: typeof node.favourites === "number" ? node.favourites : undefined,
    yearsActive: Array.isArray(node.yearsActive) ? node.yearsActive : (node.yearsActive ? [node.yearsActive] : []),
    homeTown: node.homeTown || undefined,
    primaryOccupations: Array.isArray(node.primaryOccupations) ? node.primaryOccupations : [],
  };
};

export function animeFromAniList(media: AniListMedia): Anime {
  const genres = media.isAdult
    ? Array.from(new Set([...(media.genres?.length ? media.genres : ["Drama"]), "Hentai"]))
    : media.genres?.length ? media.genres : ["Action"];
  // v17: Map ALL expanded fields. dedupeCredits now dedupes by AniList ID,
  // so pagination overlap (same character returned twice) is correctly
  // collapsed without losing any unique character.
  const staff = dedupeCredits((media.staff?.edges ?? []).map(mapAniListStaffEdge));
  const characters = dedupeCredits((media.characters?.edges ?? []).map(mapAniListCharacterEdge));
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

export const roleRank: Record<UserRole, number> = {
  "founder": 7,
  "co-founder": 6,
  "owner": 5,
  "admin": 4,
  "staff": 3,
  "premium user": 2,
  "free user": 1
};

export const allGenreOptions = [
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

export const genreAliases = new Map([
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

export const iconUrls = {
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

export const roleLabel: Record<UserRole, string> = {
  "founder": "Founder",
  "co-founder": "Co Founder",
  "owner": "Owner",
  "admin": "Admin",
  "staff": "Staff",
  "premium user": "Premium User",
  "free user": "Free User"
};

export const roleIcon = (role: UserRole) => {
  if (role === "admin") return iconUrls.admin;
  if (role === "staff") return iconUrls.staff;
  if (role === "premium user") return iconUrls.premium;
  if (role === "free user") return iconUrls.members;
  return iconUrls.crown;
};

export const elevatedRoyalRoles = new Set<UserRole>(["founder", "co-founder", "owner"]);
export const slugify = (value: string) => String(value || "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const animeSlug = (anime: Anime) => slugify(anime.title || anime.id) || anime.id;
export const animeMatchesSlug = (anime: Anime, value: string) => {
  const decoded = decodeURIComponent(value);
  return anime.id === decoded || animeSlug(anime) === slugify(decoded);
};
export const seasonEpisodePath = (anime: Anime, _episode?: Episode) => {
  // Watch URLs are short: /watch/{slug}. The episode is chosen from the
  // sidebar (or from the user's saved watch history). We never force a
  // specific season/episode in the URL anymore.
  return `/watch/${encodeURIComponent(animeSlug(anime))}`;
};
export const adminPathForTab: Record<AdminTab, string> = {
  dashboard: "/admin",
  users: "/admin/user",
  anime: "/admin/animelist",
  add: "/admin/addanime",
  news: "/admin/news",
  hero: "/admin/hero",
  ads: "/admin/ads",
  sponsor: "/admin/sponsor",
  database: "/admin/database",
  discord: "/admin/discord",
  email: "/admin/email",
  api: "/admin/api",
  footer: "/admin/footer",
  termsAdmin: "/admin/terms",
  aniAi: "/admin/ai",
  site: "/admin/site",
  audit: "/admin/logs",
  autoAdd: "/admin/auto-add"
};
export const adminTabFromPath = (path = window.location.pathname): AdminTab => {
  const slug = path.split("/")[2]?.toLowerCase() || "";
  if (["user", "users"].includes(slug)) return "users";
  if (["animelist", "anime", "anime-list"].includes(slug)) return "anime";
  if (["addanime", "add-anime", "add"].includes(slug)) return "add";
  if (slug === "ai") return "aniAi";
  if (slug === "terms") return "termsAdmin";
  if (["logs", "audit"].includes(slug)) return "audit";
  if (slug === "site") return "site";
  if (slug === "sponsor") return "sponsor";
  if (["auto-add", "autoadd", "auto-add-anime"].includes(slug)) return "autoAdd";
  if (slug in adminPathForTab) return slug as AdminTab;
  return "dashboard";
};

export const canBypassAds = (role?: UserRole) => !!role && roleRank[role] >= roleRank["premium user"];
export const canUseAdmin = (role?: UserRole) => !!role && roleRank[role] >= roleRank.staff;
export const canManageApis = (role?: UserRole) => !!role && roleRank[role] >= roleRank.admin;

// ─── Premium role time helpers ───────────────────────────────────────
// All times are stored as ISO UTC strings in the DB. The admin UI and the
// user profile render them in Asia/Kolkata (IST, UTC+5:30) per the site
// owner's request. These helpers centralise the formatting so every screen
// shows the same timezone.

export const KOLKATA_TZ = "Asia/Kolkata";

// Format an ISO timestamp as "DD MMM YYYY, hh:mm:ss AM/PM IST" in Asia/Kolkata.
// Returns "" for falsy/invalid input.
export function formatIst(iso?: string | null): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: KOLKATA_TZ,
      day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
      hour12: true,
      timeZoneName: "short",
    }).format(new Date(ms));
  } catch {
    return String(iso);
  }
}

// Decompose a millisecond duration into days / hours / minutes / seconds.
// Used by the admin "grant premium" preview AND by the live countdown on
// the user profile. Negative durations clamp to all-zeros.
export function breakdownDuration(ms: number): { days: number; hours: number; minutes: number; seconds: number } {
  const clamped = Math.max(0, Math.floor(ms));
  const days = Math.floor(clamped / 86_400_000);
  const hours = Math.floor((clamped % 86_400_000) / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  return { days, hours, minutes, seconds };
}

// Build an ISO timestamp `days/hours/minutes/seconds` from now.
export function computePremiumExpiry(days: number, hours: number, minutes: number, seconds: number): string {
  const ms = (Math.max(0, Number(days) || 0)) * 86_400_000
           + (Math.max(0, Number(hours) || 0)) * 3_600_000
           + (Math.max(0, Number(minutes) || 0)) * 60_000
           + (Math.max(0, Number(seconds) || 0)) * 1000;
  return new Date(Date.now() + ms).toISOString();
}
export const editableRolesFor = (role?: UserRole): UserRole[] => {
  if (role === "founder") return ["founder", "co-founder", "owner", "admin", "staff", "premium user", "free user"];
  if (role === "co-founder") return ["owner", "admin", "staff", "premium user", "free user"];
  if (role === "owner") return ["admin", "staff", "premium user", "free user"];
  if (role === "admin") return ["staff", "premium user", "free user"];
  return [];
};

export function animeEpisodeCount(anime: Anime) {
  return anime.seasons.flatMap((season) => season.parts).flatMap((part) => part.episodes).length;
}

export function latestEpisodeInfo(anime: Anime) {
  for (const season of [...anime.seasons].sort((a, b) => b.number - a.number)) {
    const episodes = season.parts.flatMap((part) => part.episodes).sort((a, b) => b.number - a.number);
    if (episodes[0]) return { season, episode: episodes[0] };
  }
  return null;
}

export async function announceDiscord(config: AppData["discord"], sample: Record<string, unknown>) {
  if (!config.enabled || !config.botToken || !config.channelId) return;
  await fetch("/api/discord/announce", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ config, sample })
  }).catch(() => {});
}

export const blankEpisode = (number: number): Episode => ({
  id: makeId("episode"),
  title: `Episode ${number}`,
  number,
  synopsis: "",
  sources: []
});

export const blankNews = (): NewsArticle => ({
  id: makeId("news"),
  title: "",
  time: "Just now",
  image: "",
  body: [""]
});

export const footerIcons: Record<SiteSettings["footerLinks"][number]["id"], string> = {
  youtube: "https://img.icons8.com/?size=100&id=NgVx6SS0Wbjb&format=png&color=000000",
  discord: "https://img.icons8.com/?size=100&id=99290&format=png&color=000000",
  telegram: "https://img.icons8.com/?size=100&id=lUktdBVdL4Kb&format=png&color=000000",
  instagram: "https://img.icons8.com/?size=100&id=32309&format=png&color=000000",
  facebook: "https://img.icons8.com/?size=100&id=118467&format=png&color=000000"
};

export const adProviders: AdsConfig["provider"][] = ["Google Ad Manager", "Adsterra", "Monetag", "PropellerAds", "Unity Ads", "AppLovin", "IronSource", "Vungle", "Start.io"];

export function withCacheBust(url: string) {
  if (!url || url.startsWith("data:") || url.startsWith("blob:")) return url;
  const joiner = url.includes("?") ? "&" : "?";
  return `${url}${joiner}v=${Date.now()}`;
}

export function readUpload(file: File, onLoad: (url: string) => void) {
  const reader = new FileReader();
  reader.onload = () => onLoad(String(reader.result));
  reader.readAsDataURL(file);
}

export function profilePath(user: User) {
  // Always link to /profile/@username so the URL is shareable and readable.
  const handle = (user.customId || user.username || "").replace(/^@/, "");
  return `/profile/@${encodeURIComponent(handle)}`;
}

export function withAudit(data: AppData, actor: User | null, action: AuditAction, target: string, details: string): AppData {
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

export function getRecommendations(animes: Anime[], user: User | null, current?: Anime) {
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

export function preloadImage(src?: string) {
  if (!src) return;
  const img = new Image();
  img.decoding = "async";
  img.loading = "eager";
  img.src = src;
}

// JW Player has been removed. The watch page now renders only the MegaPlay
// (or any external embed) iframe — no custom HTML5 / video.js / HLS.js player.

export function FastImage({ src, alt, className, eager = false }: { src?: string; alt: string; className?: string; eager?: boolean }) {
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

export function RoleBadge({ role, verified = false }: { role: UserRole; verified?: boolean }) {
  const icon = roleIcon(role);
  return <span className={`role-badge role-${role.replace(/\s+/g, "-")}`}>{elevatedRoyalRoles.has(role) && icon !== iconUrls.crown && <img src={iconUrls.crown} alt="" />}<img src={icon} alt="" /><span>{roleLabel[role]}</span>{verified && <img src={iconUrls.verified} alt="Verified" />}</span>;
}

export function Nav({ page, go, search, setSearch, smartResults, smartSearchOpen, setSmartSearchOpen, user, settings, installApp, openModal, logout }: {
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

export function Rail({ title, animes, go }: { title: string; animes: Anime[]; go: (p: Page, id?: string) => void }) {
  return <section className="home-section"><h2 className="section-label">{title}</h2><div className="carousel-scroll">{animes.map((a) => <AnimeCard key={a.id} anime={a} go={go} compact />)}</div></section>;
}

export function AnimeCard({ anime, go, compact = false }: { anime: Anime; go: (p: Page, id?: string) => void; compact?: boolean }) {
  return (
    <button className={compact ? "carousel-item" : "anime-card"} onClick={() => go("anime", anime.id)}>
      <FastImage src={anime.poster} alt={anime.title} eager={compact} />
      <span className="card-info"><strong>{anime.title}</strong><small>{anime.year}, {(anime.genres?.length ? anime.genres : [anime.genre]).slice(0, 3).join(", ")}</small></span>
    </button>
  );
}

export function CollectionCoverflow({ posters }: { posters: string[] }) {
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

export function EditCollectionModal({ collection, onSave, onClose }: { collection: AppData["collections"][number]; onSave: (title: string, description: string) => void; onClose: () => void }) {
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

export function DeleteCollectionModal({ collection, onConfirm, onClose }: { collection?: AppData["collections"][number]; onConfirm: () => void; onClose: () => void }) {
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

export function CollectionCard({ collection, animes, go }: { collection: AppData["collections"][number]; animes: Anime[]; go: (p: Page, id?: string) => void }) {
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

export const profileIcons = {
  watching: "https://img.icons8.com/?size=100&id=5XiJ2fH1HjKN&format=png&color=FFFFFF",
  toWatch: "https://img.icons8.com/?size=100&id=25157&format=png&color=FFFFFF",
  watched: "https://img.icons8.com/?size=100&id=98955&format=png&color=FFFFFF",
};
export const profileTabLabel: Record<"watching" | "toWatch" | "watched", string> = {
  watching: "Watching",
  toWatch: "To Watch",
  watched: "Watched",
};

export function RecoRail({ title, animes, go }: { title: string; animes: Anime[]; go: (p: Page, id?: string) => void }) {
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

export function CreditMini({ credit }: { credit: AnimeCredit }) {
  return <div className="credit-mini"><FastImage src={credit.image || fallbackImage} alt={credit.name} /><span><strong>{credit.name}</strong><small>{credit.role || credit.nativeName || "Credit"}</small></span></div>;
}

export function CreditGrid({ title, items, empty }: { title: string; items: AnimeCredit[]; empty: string }) {
  if (!items.length) return <section className="credit-section"><h2>{title}</h2><p className="muted">{empty}</p></section>;
  return <section className="credit-section"><h2>{title}</h2><div className="credit-grid">{items.map((credit) => <article className="credit-card" key={creditKey(credit)}><FastImage src={credit.image || fallbackImage} alt={credit.name} /><div><h3>{credit.name}</h3>{credit.nativeName && <small>{credit.nativeName}</small>}<strong>{credit.role || "Credit"}</strong>{credit.description && <p>{credit.description}</p>}</div></article>)}</div></section>;
}

export function useWindowWidth() {
  const [width, setWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1200);
  useEffect(() => {
    const handleResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);
  return width;
}

export function TemplateCreditGrid({ title, items, empty }: { title: string; items: AnimeCredit[]; empty: string }) {
  const width = useWindowWidth();
  const cols = width <= 760 ? 3 : width <= 1100 ? 5 : 7;
  // v16: Initial = 2 rows. Each "Show More" click loads 2 more rows.
  const INITIAL_ROWS = 2;
  const ROWS_PER_CLICK = 2;
  const [extraRows, setExtraRows] = useState(0);
  const visibleCount = cols * (INITIAL_ROWS + extraRows * ROWS_PER_CLICK);
  if (!items.length) return <section className="template-credit-section"><h3>{title}</h3><p className="muted">{empty}</p></section>;
  const visibleItems = items.slice(0, visibleCount);
  const hasMore = items.length > visibleCount;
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
          <button className="home-show-more" onClick={() => setExtraRows((r) => r + 1)}>Show More</button>
        </div>
      )}
    </section>
  );
}

export function EpisodeList({ anime, startWatch }: { anime: Anime; startWatch: (episodeId: string) => void }) {
  return <div className="episode-stack">{anime.seasons.map((s) => <div key={s.id} className="episode-season"><h3>{s.title}</h3>{s.parts.map((p) => <div key={p.id}><h4>{p.title}</h4>{p.episodes.map((e) => <button className="episode-row" key={e.id} onClick={() => startWatch(e.id)}><span>{e.number}. {e.title}</span><small>{e.sources.length} source(s)</small></button>)}</div>)}</div>)}</div>;
}

export const langFlagMap: Record<string, string> = {
  Japanese: "\uD83C\uDDEF\uD83C\uDDF5",
  English: "\uD83C\uDDFA\uD83C\uDDF8",
  Hindi: "\uD83C\uDDEE\uD83C\uDDF3",
  Bangla: "\uD83C\uDDE7\uD83C\uDDE9",
  "Hindi fan dub": "\uD83C\uDDEE\uD83C\uDDF3",
  "Bangla fan dub": "\uD83C\uDDE7\uD83C\uDDE9",
};
export const langFlag = (lang: string) => langFlagMap[lang] || "\uD83C\uDF10";

export function AuthModal({ mode, users, emailConfig, close, switchMode, login, signup }: { mode: "login" | "signup"; users: User[]; emailConfig: AppData["email"]; close: () => void; switchMode: () => void; login: (e: string, p: string) => Promise<string | void>; signup: (e: string, u: string, p: string, f?: string) => Promise<string | void> }) {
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
  // v12.4: Live validation hint — show red text under the username field if
  // the format is invalid (only when the user has typed something).
  const usernameInvalid = mode === "signup" && username.trim().length > 0 && !validUsername(username.trim());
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
      if (!validUsername(username.trim())) return setLocalError("Username is wrong.");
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
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal auth-modal"><button className="modal-close" onClick={close}>x</button><h2>{mode === "login" ? "Log In" : "Create Account"}</h2>{localError && <div className={localError.includes("sent") ? "inline-status success" : "inline-status error"}>{localError}</div>}{mode === "signup" ? <><label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label><label className="field"><span>Full name</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your display name" /></label><label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} placeholder="letters, numbers, dots only" />{usernameInvalid && <span style={{ color: "#ef4444", fontSize: "12px", marginTop: "4px", display: "block" }}>Username can only use letter, number, ., _</span>}{usernameTaken && <span style={{ color: "#ef4444", fontSize: "12px", marginTop: "4px", display: "block" }}>Username is Already Taken</span>}</label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></> : <><label className="field"><span>Email/username</span><input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com or your_username" /></label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></>}{otpMode && <><label className="field"><span>{useTwoFactor ? "2FA code" : "Email code"}</span><input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>{needsTwoFactor && <button className="btn-ghost" onClick={() => { setUseTwoFactor(!useTwoFactor); setOtp(""); }}>{useTwoFactor ? "Use email verification" : "Try another way: Use 2 Factor Authentication"}</button>}</>}<button className="btn-primary full" onClick={submit}>{otpMode ? "Verify" : mode === "login" ? "Log In" : "Sign Up"}</button><button className="btn-ghost" onClick={switchMode}>{mode === "login" ? "Need an account?" : "Already have an account?"}</button></div></div>;
}

export function ImageCropModal({ src, aspect, onDone, onClose }: { src: string; aspect: number; onDone: (url: string) => void; onClose: () => void }) {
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

export function CropUpload({ label, aspect = 16 / 9, onDone }: { label: string; aspect?: number; onDone: (url: string) => void }) {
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

export function CollectionModal({ data, commit, close, ownerId }: { data: AppData; commit: (d: AppData) => void; close: () => void; ownerId?: string }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Create Playlist</h2><label className="field"><span>Title</span><input value={title} onChange={(e) => setTitle(e.target.value)} /></label><label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} /></label><button className="btn-primary full" onClick={() => { if (!title.trim()) return; commit({ ...data, collections: [...data.collections, { id: makeId("collection"), title, description, animeIds: [], ownerId }] }); close(); }}>Create Playlist</button></div></div>;
}

export function SaveToCollectionModal({ data, animeId, commit, close, setMessage, ownerId }: { data: AppData; animeId: string; commit: (d: AppData) => void; close: () => void; setMessage: (v: string) => void; ownerId?: string }) {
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

export function Gate() {
  return <div className="page-shell empty-state"><h1>Log in required</h1><p>Please log in to use this page.</p></div>;
}

export function EmptyContent({ title, text, centered = false, home = false }: { title: string; text: string; centered?: boolean; home?: boolean }) {
  if (home) {
    return <div className="home-empty-state"><h1>{title}</h1><p>{text}</p></div>;
  }
  return <div className={`${centered ? "empty-center" : "page-shell"} empty-state`}><h1>{title}</h1><p>{text}</p></div>;
}

export function NoAdminAccess({ go }: { go: (p: Page, id?: string) => void }) {
  return <div className="no-access-page"><div className="empty-state"><h1>You don't have Permission to Access Admin Panel</h1><button className="btn-primary" onClick={() => go("home")}>Back to Home</button></div></div>;
}

export function Footer({ settings, go }: { settings: SiteSettings; go: (p: Page, id?: string) => void }) {
  return <footer className="footer"><span>Copyright 2026 {settings.footerText || `${settings.siteName || "Anisaw"}.com`}</span><div className="footer-basic-links"><button onClick={() => go("terms")}>Terms & Privacy</button></div><div className="footer-socials">{settings.footerLinks.filter((link) => link.enabled && link.url).map((link) => <a key={link.id} href={link.url} target="_blank" aria-label={link.label} title={link.label}><img src={footerIcons[link.id]} alt="" /></a>)}</div></footer>;
}

export function InlineMarkdown({ text }: { text: string }) {
  return <>{text.split(/(\*\*[^*]+\*\*)/g).map((part, index) => part.startsWith("**") && part.endsWith("**") ? <strong key={index}>{part.slice(2, -2)}</strong> : <span key={index}>{part}</span>)}</>;
}

export function MarkdownTerms({ text }: { text: string }) {
  const lines = text.trim() ? text.split("\n") : ["# Terms & service", "## Account", "**Details**"];
  return <>{lines.map((raw, index) => {
    const line = raw.trim();
    if (!line) return <br key={index} />;
    if (line.startsWith("## ")) return <h2 key={index}><InlineMarkdown text={line.slice(3)} /></h2>;
    if (line.startsWith("# ")) return <h1 key={index}><InlineMarkdown text={line.slice(2)} /></h1>;
    return <p key={index}><InlineMarkdown text={line} /></p>;
  })}</>;
}

export type DbStats = {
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

export function useDbStats(pollMs = 2000) {
  // v12.3: Initialize as "connected" so the status dot is GREEN immediately
  // on page load — not red→green after the first fetch completes.
  // The first poll happens instantly via tick() and will correct it if
  // the DB is actually down.
  const [stats, setStats] = useState<DbStats | null>({ connected: true, latencyMs: 0 } as DbStats);
  const [loading, setLoading] = useState(false);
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
        // ignore transient network errors — keep showing the last known state
      }
    };
    tick();
    const id = setInterval(tick, pollMs);
    return () => { alive = false; clearInterval(id); };
  }, [pollMs]);
  return { stats, loading };
}

export function DbStatusDot({ connected, label }: { connected: boolean; label?: string }) {
  return <span className={`db-dot ${connected ? "db-dot-ok" : "db-dot-bad"}`} title={label || (connected ? "Connected to data.db" : "Not connected")}>
    <span className="db-dot-pulse" />
    <span className="db-dot-core" />
  </span>;
}

export const TURSO_PLANS = [
  { id: "free",      label: "Free",      quotaBytes: 5  * 1024 * 1024 * 1024 },
  { id: "developer", label: "Developer", quotaBytes: 9  * 1024 * 1024 * 1024 },
  { id: "scaler",    label: "Scaler",    quotaBytes: 24 * 1024 * 1024 * 1024 },
  { id: "pro",       label: "Pro",       quotaBytes: 50 * 1024 * 1024 * 1024 }
] as const;

export function planIdFromQuota(quotaBytes: number): string {
  const match = TURSO_PLANS.find((p) => p.quotaBytes === quotaBytes);
  if (match) return match.id;
  // Legacy custom value (e.g. old 1 GB default) -> show as custom
  return "custom";
}

// ─── Sponsor overlay ──────────────────────────────────────────────────
// Full-screen POSTER that pops up when a user opens the site. The poster
// fills nearly the entire viewport (poster aspect, not a thin banner). It
// STAYS on screen until the user clicks SKIP — there is NO auto-skip. The
// SKIP button is hidden for the first 5 seconds (a "Skip in Ns" countdown
// is shown in its place); after 5 seconds the SKIP button appears and the
// user can dismiss the poster. Clicking the poster itself opens
// `sponsor.linkUrl` in a new tab (and does NOT dismiss — the user stays on
// the site so they can keep browsing; the poster only goes away when they
// click SKIP). The overlay picks ONE sponsor at a time (the first enabled
// & in-window sponsor) and only shows on a fresh site open — not on every
// in-app navigation. We track "already shown in this page load" via a
// sessionStorage flag so a single session doesn't get spammed, but a
// brand-new tab / window reload will always re-trigger it.
//
// Static images (PNG/JPG/WebP) AND animated images (GIF / animated WebP)
// are both supported — we just use <img> which renders both natively.
const SPONSOR_SESSION_KEY = "anisaw:sponsor-shown";
const SPONSOR_SKIP_DELAY_SECONDS = 5;

function pickActiveSponsor(sponsors: Sponsor[]): Sponsor | null {
  if (!Array.isArray(sponsors) || sponsors.length === 0) return null;
  const now = Date.now();
  const active = sponsors.filter((s) => {
    if (!s.enabled) return false;
    if (!s.imageUrl || !s.linkUrl) return false;
    const startMs = s.startAt ? new Date(s.startAt).getTime() : -Infinity;
    const endMs = s.endAt ? new Date(s.endAt).getTime() : Infinity;
    return now >= startMs && now <= endMs;
  });
  return active[0] ?? null;
}

export function SponsorOverlay({ sponsors }: { sponsors: Sponsor[] }) {
  const [active, setActive] = useState<Sponsor | null>(() => {
    // Only show once per browser session (per tab focus). If the user
    // navigates back to the home page within the same session, we don't
    // re-trigger. But a brand-new tab / window reload always shows it.
    try {
      if (sessionStorage.getItem(SPONSOR_SESSION_KEY) === "1") return null;
    } catch { /* ignore */ }
    return pickActiveSponsor(sponsors);
  });
  const [elapsed, setElapsed] = useState(0); // seconds since overlay appeared
  const [closing, setClosing] = useState(false);

  // Mark "shown" the moment we decide to display, so subsequent renders /
  // navigation within the same tab don't re-trigger.
  useEffect(() => {
    if (active) {
      try { sessionStorage.setItem(SPONSOR_SESSION_KEY, "1"); } catch { /* ignore */ }
    }
  }, [active]);

  // Tick every second so we can reveal the SKIP button after 5 s.
  // v15: We do NOT auto-dismiss — the poster stays until the user clicks SKIP.
  // The admin's `displaySeconds` is no longer used to auto-close; the poster
  // just stays. (The field is kept in the admin UI for backwards compat but
  // its only effect now is informational.)
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => {
      setElapsed((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(t);
  }, [active]);

  // Reset when the active sponsor changes (e.g. admin updates config while
  // the user has the page open).
  useEffect(() => {
    if (!active) return;
    setElapsed(0);
    setClosing(false);
  }, [active?.id]);

  // If the sponsors list changes and we're not currently showing anything,
  // re-evaluate (admin may have just added a sponsor).
  useEffect(() => {
    if (active) return;
    try {
      if (sessionStorage.getItem(SPONSOR_SESSION_KEY) === "1") return;
    } catch { /* ignore */ }
    const next = pickActiveSponsor(sponsors);
    if (next) setActive(next);
  }, [sponsors, active]);

  function handleClose() {
    setClosing(true);
    // Wait for the fade-out animation before unmounting.
    window.setTimeout(() => setActive(null), 220);
  }

  function handlePosterClick() {
    if (!active) return;
    // Open the link in a new tab but DON'T close the overlay — the user
    // can come back to this tab and click SKIP when they're ready.
    try { window.open(active.linkUrl, "_blank", "noopener,noreferrer"); } catch { /* ignore */ }
  }

  // Keyboard: ESC closes the poster (acts like SKIP).
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);

  if (!active) return null;
  const skipReady = elapsed >= SPONSOR_SKIP_DELAY_SECONDS;
  const remainingSkip = Math.max(0, SPONSOR_SKIP_DELAY_SECONDS - elapsed);

  return (
    <div className={`sponsor-overlay${closing ? " closing" : ""}`} role="dialog" aria-modal="true">
      <div className="sponsor-overlay-backdrop" onClick={handleClose} />
      <div className="sponsor-overlay-card">
        <button
          className="sponsor-poster-btn"
          onClick={handlePosterClick}
          aria-label={`Open ${active.title || "sponsor"} link in a new tab`}
          title={active.title || "Visit our sponsor"}
        >
          <img
            src={active.imageUrl}
            alt={active.title || "Sponsor"}
            className="sponsor-poster-img"
            draggable={false}
          />
          <span className="sponsor-poster-cta">Tap to visit →</span>
        </button>
        <div className="sponsor-overlay-controls">
          {skipReady ? (
            <button className="sponsor-skip-btn" onClick={handleClose} aria-label="Skip sponsor">Skip ›</button>
          ) : (
            <div className="sponsor-skip-countdown">Skip in {remainingSkip}s</div>
          )}
        </div>
      </div>
    </div>
  );
}
