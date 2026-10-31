import { memo, useEffect, useMemo, useRef, useState } from "react";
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

// v23 AUTO HERO BANNERS: recently added anime with a banner image automatically
// join the home hero rotation after the manual banners.
// v24: AUTO banners are capped at FIVE (user requirement: "with auto add
// banner dont add more than 5 banner with auto add") and the total rotation
// still never exceeds 10 slides. Anime the admin removed from the hero
// (heroHiddenAnimeIds) never come back.
export const HERO_AUTO_BANNER_CAP = 5;
export function autoHeroBanners(
  animes: Anime[],
  manualBanners: { animeId: string }[],
  settings: { heroAutoBanners?: boolean; heroHiddenAnimeIds?: string[] }
): { id: string; animeId: string; imageUrl: string; title: string }[] {
  if (settings.heroAutoBanners === false) return [];
  const manualIds = new Set(manualBanners.map((b) => b.animeId).filter(Boolean));
  const hidden = new Set(settings.heroHiddenAnimeIds || []);
  // v24: at most 5 auto banners, and never more than 10 slides total.
  const slots = Math.min(HERO_AUTO_BANNER_CAP, Math.max(0, 10 - manualBanners.length));
  if (slots <= 0) return [];
  // animes arrive oldest-first — newest additions rotate first.
  return [...animes]
    .reverse()
    .filter((a) => a.banner && !manualIds.has(a.id) && !hidden.has(a.id))
    .slice(0, slots)
    .map((a) => ({ id: `auto-${a.id}`, animeId: a.id, imageUrl: a.banner, title: a.title }));
}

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

// ─── v26 THEME ENGINE ───────────────────────────────────────────────────
// One shared function applies every SiteSettings theme field as CSS custom
// properties on <html>. App.tsx runs it on every settings load; the admin's
// Site Settings panel runs it on every draft change for a LIVE preview.
// Hex helpers live here so both callers validate identically.
const validHex6 = (v?: string | null) => {
  const s = String(v ?? "").trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(s) ? s : "";
};
export const hexToRgb = (hex: string): { r: number; g: number; b: number } | null => {
  const h = validHex6(hex);
  if (!h) return null;
  return { r: parseInt(h.slice(1, 3), 16), g: parseInt(h.slice(3, 5), 16), b: parseInt(h.slice(5, 7), 16) };
};
// Relative-luminance based readable text color for a given background.
export const readableTextColor = (hex: string) => {
  const rgb = hexToRgb(hex);
  if (!rgb) return "#000000";
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const l = 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
  return l > 0.35 ? "#000000" : "#ffffff";
};

export function applyThemeVars(settings: SiteSettings) {
  const root = document.documentElement.style;
  // Accent (links, highlights, active pills)
  root.setProperty("--accent", validHex6(settings.accentColor) || "#4ade80");
  // v26 Button color — separate from the accent. Unset → stock white
  // buttons with black text (the pre-v26 look).
  const btn = validHex6(settings.buttonColor);
  if (btn) {
    root.setProperty("--btn-bg", btn);
    root.setProperty("--btn-text", readableTextColor(btn));
  } else {
    root.removeProperty("--btn-bg");
    root.removeProperty("--btn-text");
  }
  // General text color. Unset → the stock #f0f0f0.
  root.setProperty("--text", validHex6(settings.textColor) || "#f0f0f0");
  // Nav tab active / highlight color. Unset → stock white.
  root.setProperty("--nav-link-active", validHex6(settings.navActiveColor) || "#ffffff");
  // Nav bar background color + opacity. 0 = fully transparent (blur off),
  // 100 = fully solid. Default 62 matches the pre-v26 scrolled glass bar.
  const rgb = hexToRgb(validHex6(settings.navBgColor) || "#000000") ?? { r: 0, g: 0, b: 0 };
  const rawOpacity = Number(settings.navOpacity);
  const alpha = Math.max(0, Math.min(100, Number.isFinite(rawOpacity) ? rawOpacity : 62)) / 100;
  root.setProperty("--nav-bg-rgb", `${rgb.r},${rgb.g},${rgb.b}`);
  root.setProperty("--nav-alpha", String(Math.round(alpha * 1000) / 1000));
  root.setProperty("--nav-blur", alpha <= 0.02 ? "none" : "blur(20px) saturate(160%)");
}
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

// v24 NOTIFICATION DOMAIN: the origin used for links inside Discord
// announcements. The admin's explicit Domain setting wins (e.g.
// "anisaw-fun.onrender.com" → https://anisaw-fun.onrender.com); when empty we
// auto-detect from the current browser origin. This stops notifications from
// linking to an internal host (http://in3a.wammuhost.com:25708) that visitors
// can't reach.
export function notificationOrigin(config: AppData["discord"]): string {
  const raw = String(config?.domain || "").trim().replace(/\/+$/, "");
  if (!raw) return location.origin;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://${raw}`;
}

export async function announceDiscord(config: AppData["discord"], sample: Record<string, unknown>) {
  // v23: mode-aware guard — webhook mode needs only the webhook URL, bot mode
  // needs the token + channel ID. The server re-validates anyway.
  if (!config.enabled) return;
  if (config.mode === "webhook") {
    if (!config.webhookUrl?.trim()) return;
  } else if (!config.botToken || !config.channelId) {
    return;
  }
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
  // v22: draggable={false} stops the browser from initiating a native
  // image-drag on press-and-drag, which would otherwise hijack pointer
  // events and break the carousel's drag-scroll hook on cards.
  return <img ref={imageRef} draggable={false} className={`${className ?? ""} ${ready ? "loaded" : "loading"}`} src={currentSrc || fallbackImage} alt={alt} loading={eager ? "eager" : "lazy"} decoding="async" fetchPriority={eager ? "high" : "auto"} onLoad={() => setReady(true)} onError={() => { setCurrentSrc(fallbackImage); setReady(true); }} />;
}

export function RoleBadge({ role, verified = false }: { role: UserRole; verified?: boolean }) {
  const icon = roleIcon(role);
  return <span className={`role-badge role-${role.replace(/\s+/g, "-")}`}>{elevatedRoyalRoles.has(role) && icon !== iconUrls.crown && <img src={iconUrls.crown} alt="" />}<img src={icon} alt="" /><span>{roleLabel[role]}</span>{verified && <img src={iconUrls.verified} alt="Verified" />}</span>;
}

// v27.2 SMART SEARCH: one ranked result from the server /api/search
// endpoint. `matchedOn` drives the little badge in the popover (title /
// abbreviation / character / staff / metadata / external).
export type SmartSearchEntry = {
  anime: Anime;
  score: number;
  matchedOn: string | null;
};
export type SmartSearchResults = {
  loading: boolean;
  local: SmartSearchEntry[];
  external: SmartSearchEntry[];
  error?: string;
};
// Nav-internal admin check for the Import button (the canonical canUseAdmin
// helper is defined below in this module and used by callers too).
function isAdminRoleNav(role?: UserRole) {
  return role === "founder" || role === "co-founder" || role === "owner" || role === "admin" || role === "staff";
}

export function Nav({ page, go, search, setSearch, smartResults, smartSearchOpen, setSmartSearchOpen, user, settings, installApp, openModal, logout, onImportExternal }: {
  page: Page; go: (p: Page, id?: string) => void; search: string; setSearch: (v: string) => void; smartResults: SmartSearchResults | null; smartSearchOpen: boolean; setSmartSearchOpen: (v: boolean) => void; user: User | null; settings: SiteSettings; installApp: () => void; openModal: (m: Modal) => void; logout: () => void; onImportExternal?: (title: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  // v25 TRANSPARENT NAVBAR: at the very top of the page the navbar is fully
  // CLEAR so the hero banner passes through underneath it (the home page
  // hero now starts at y=0, behind the navbar). As soon as the user scrolls,
  // the glassy blurred background fades in — the same look it had before,
  // but only once content would actually collide with the bar.
  const [navScrolled, setNavScrolled] = useState(false);
  useEffect(() => {
    const onScroll = () => setNavScrolled(window.scrollY > 8);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const closeMobile = () => setMobileOpen(false);
  const profileWrapRef = useRef<HTMLDivElement | null>(null);

  // v24: clicking ANYWHERE outside the profile dropdown closes it (PC +
  // mobile). Previously the dropdown only closed via its own buttons.
  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent | TouchEvent) => {
      const wrap = profileWrapRef.current;
      if (wrap && !wrap.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("touchstart", onDocClick, { passive: true });
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("touchstart", onDocClick);
    };
  }, [menuOpen]);

  // v24: opening the hamburger menu closes the profile dropdown — the
  // hamburger click counts as "clicking outside" it.
  const toggleMobile = () => {
    setMenuOpen(false);
    setMobileOpen((open) => !open);
  };
  return (
    <nav className={`navbar${navScrolled ? " nav-glass" : " nav-clear"}`}>
      {/* v26 SEMANTIC LINK: the brand is a real <a href="/"> so middle-click,
          Ctrl/Cmd+click and "Open link in new tab" work natively. Plain left
          clicks still route through go() for the SPA transition. */}
      <a
        className={`logo${settings.siteLogoUrl ? " logo-image" : ""}`}
        href="/"
        style={{ color: settings.siteNameColor || "#fff" }}
        // v18: The logo / site name is ALWAYS clickable to go home — even
        // when the user is already on the home page. Clicking it re-lands
        // on home (resets scroll, closes any open modal state via go()).
        onClick={(e) => {
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          go("home");
          closeMobile();
        }}
        aria-label={`${settings.siteName || "Anisaw"} – home`}
      >
        {settings.siteLogoUrl
          ? <img className="site-logo" src={withCacheBust(settings.siteLogoUrl)} alt={settings.siteName || "Anisaw"} />
          : (settings.siteName || "Anisaw")}
      </a>
      <div className="nav-links">
        {(["home", "catalog", "news", "collections"] as Page[]).map((p) => (
          <a
            key={p}
            className={page === p ? "active" : ""}
            href={p === "home" ? "/" : `/${p}`}
            onClick={(e) => {
              if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              go(p);
            }}
          >{p[0].toUpperCase() + p.slice(1)}</a>
        ))}
      </div>
      <div className="nav-search-wrap">
        <label className="nav-search"><input value={search} onChange={(e) => { setSearch(e.target.value); setSmartSearchOpen(true); }} placeholder="Search anime, characters…" aria-label="Search anime" onFocus={() => { setSmartSearchOpen(true); }} onBlur={() => window.setTimeout(() => setSmartSearchOpen(false), 180)} /></label>
        {smartSearchOpen && search.trim().length > 0 && smartResults && (
          <div className="smart-search-popover" role="listbox" aria-label="Search results">
            {smartResults.loading && <div className="smart-search-status">Searching…</div>}
            {smartResults.error && <div className="smart-search-status smart-search-error">{smartResults.error}</div>}
            {!smartResults.loading && !smartResults.error && smartResults.local.length === 0 && smartResults.external.length === 0 && (
              <div className="smart-search-status">No matches for “{search.trim()}”.</div>
            )}
            {smartResults.local.map((entry) => (
              <button key={`local-${entry.anime.id}`} role="option" aria-selected={false} onClick={() => { go("anime", entry.anime.id); setSmartSearchOpen(false); }}>
                <img src={entry.anime.poster} alt="" />
                <span>
                  {entry.anime.title}
                  {entry.matchedOn && <small className="smart-search-badge">
                    {entry.matchedOn === "character" ? "character match" : entry.matchedOn === "staff" ? "staff match" : entry.matchedOn === "abbreviation" ? "abbreviation match" : entry.matchedOn === "metadata" ? "genre / studio" : ""}
                  </small>}
                </span>
              </button>
            ))}
            {smartResults.external.length > 0 && (
              <>
                <div className="smart-search-external-label">More on AniList (not in your library)</div>
                {smartResults.external.map((entry) => (
                  <div key={`ext-${entry.anime.id}`} className="smart-search-external-row">
                    <img src={entry.anime.poster} alt="" />
                    <span>{entry.anime.title}</span>
                    {/* v27.2: importing uses the EXISTING admin import action —
                        the search itself never writes to the database. */}
                    {isAdminRoleNav(user?.role) && onImportExternal && (
                      <button className="btn-outline smart-search-import" onClick={() => { onImportExternal(entry.anime.title); setSmartSearchOpen(false); }}>Import</button>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>
      <button className="hamburger" onClick={toggleMobile} aria-label="Toggle menu">
        <span style={{ transform: mobileOpen ? "translateY(7px) rotate(45deg)" : "none" }} />
        <span style={{ opacity: mobileOpen ? 0 : 1 }} />
        <span style={{ transform: mobileOpen ? "translateY(-7px) rotate(-45deg)" : "none" }} />
      </button>
      {user ? (
        <div className="nav-user">
          <button className="btn-ghost hide-on-mobile" onClick={() => go("profile")}>My Library</button>
          <button className="btn-primary hide-on-mobile" onClick={installApp}>Install App</button>
          <div className="profile-menu-wrap" ref={profileWrapRef}>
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
              <a
                key={p}
                className={page === p ? "active" : ""}
                href={p === "home" ? "/" : `/${p}`}
                onClick={(e) => {
                  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                  e.preventDefault();
                  go(p);
                  closeMobile();
                }}
              >{p[0].toUpperCase() + p.slice(1)}</a>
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

// v25 CUSTOM PWA TITLE BAR (window-controls-overlay mode).
// ---------------------------------------------------------------------------
// The user asked to REMOVE the "extension" + "Uninstall" buttons Chrome draws
// in the default standalone-PWA title bar and replace the bar with a custom
// one: logo + name on the LEFT, and the window buttons (minimize / maximize-
// restore / close) on the RIGHT. That is exactly what the PWA
// "window-controls-overlay" display mode gives us: the app draws its own
// title bar on the left/center, and the OS draws ONLY the three window
// buttons on the right. The old "Uninstall"/trash/app-menu controls are gone
// because Chrome no longer renders its own title bar in this mode.
//
// The bar only renders when the app is actually running in
// window-controls-overlay mode (installed PWA on a desktop OS that supports
// it). In a normal browser tab it renders nothing at all.
export function PwaTitleBar({ settings, go }: { settings: SiteSettings; go: (p: Page, id?: string) => void }) {
  const [wcoActive, setWcoActive] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia?.("(display-mode: window-controls-overlay)");
    if (!mq) return;
    const update = () => {
      const active = mq.matches;
      setWcoActive(active);
      document.body.classList.toggle("pwa-wco", active);
    };
    update();
    if (mq.addEventListener) mq.addEventListener("change", update);
    else mq.addListener(update);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", update);
      else mq.removeListener(update);
    };
  }, []);
  if (!wcoActive) return null;
  return (
    <div className="pwa-title-bar">
      <a
        className="pwa-title-brand"
        href="/"
        onClick={(e) => {
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          go("home");
          window.scrollTo({ top: 0 });
        }}
        aria-label={`${settings.siteName || "Anisaw"} — home`}
      >
        {settings.siteLogoUrl
          ? <img className="pwa-title-logo" src={withCacheBust(settings.siteLogoUrl)} alt="" />
          : <span className="pwa-title-logo-fallback" style={{ background: settings.accentColor || "var(--accent)" }} />}
        <span className="pwa-title-name" style={{ color: settings.siteNameColor || "#fff" }}>{settings.siteName || "Anisaw"}</span>
      </a>
      <span className="pwa-title-spacer" />
      {/* The minimize / maximize-restore / close buttons on the right are
          drawn by the operating system in window-controls-overlay mode. */}
    </div>
  );
}

// v24 DRAG-SCROLL WITH MOMENTUM/INERTIA
//
// What changed vs v23:
//   • The old hook stopped the scroll the INSTANT the user released the
//     mouse/finger — that abrupt stop felt "not smooth". The user explicitly
//     asked: "when I drag and unhold suddenly, don't make the scroll stop
//     immediately — make it scroll a little bit, then stop, so it looks
//     smoother". That is exactly what momentum/inertia does.
//
//   • This hook now tracks the pointer's velocity during the drag (using an
//     exponential moving average over the last few pointermove samples) and,
//     on pointerup, continues the scroll with a rAF-driven decay (~7% friction
//     per frame at 60fps → ~1s glide from a strong flick).
//
//   • Touch is no longer skipped. Some Android browsers don't deliver inertia
//     even with `touch-action: pan-x` + `-webkit-overflow-scrolling: touch`,
//     so we attach lightweight passive touch listeners that ONLY compute
//     velocity for the final momentum flick. The native horizontal pan still
//     drives the in-flight scroll — we just add a tail of JS momentum after
//     the user lifts their finger.
//
//   • Everything else from v23 is preserved: 12px drag threshold (so a sloppy
//     tap always opens the anime), vertical drag aborts the carousel so the
//     page can scroll, pointermove/up on the WINDOW so dragging past the rail's
//     edge still works, and the one-shot click suppressor so the click that
//     immediately follows a real drag doesn't open the anime.
export function useDragScroll() {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    // ── Drag state (mouse/pen) ───────────────────────────────────────────
    let startX = 0;
    let startY = 0;
    let startScroll = 0;
    let pointerId = -1;
    let dragging = false;
    let moved = false;
    let suppressClickTimer: number | undefined;

    // ── Velocity + momentum state ────────────────────────────────────────
    // `velocity` is expressed as "pixels of scrollLeft change per animation
    // frame" (~16ms). The sign matches the drag direction (negative = drag
    // right → scroll left goes negative → scrollLeft decreases).
    let velocity = 0;
    let lastX = 0;
    let lastTime = 0;
    let momentumFrame: number | undefined;

    const stopMomentum = () => {
      if (momentumFrame !== undefined) {
        cancelAnimationFrame(momentumFrame);
        momentumFrame = undefined;
      }
    };

    // Apply friction every frame until the velocity is negligible.
    const runMomentum = (initialV: number) => {
      stopMomentum();
      let v = initialV;
      const step = () => {
        // ~7% friction per frame at 60fps → a hard flick glides for
        // roughly 0.8–1.2s before settling. Below 0.4px/frame the scroll
        // is imperceptible, so we snap to a stop.
        v *= 0.93;
        if (Math.abs(v) < 0.4) {
          momentumFrame = undefined;
          return;
        }
        // Only advance if we're not already at the scroll edge — this
        // prevents the momentum loop from spinning silently against a wall.
        const before = el.scrollLeft;
        el.scrollLeft -= v;
        if (el.scrollLeft === before) {
          momentumFrame = undefined;
          return;
        }
        momentumFrame = requestAnimationFrame(step);
      };
      momentumFrame = requestAnimationFrame(step);
    };

    // ── Mouse / pen drag ────────────────────────────────────────────────
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch") return; // touch has its own handler
      if (e.button !== 0) return;
      stopMomentum();
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      lastX = e.clientX;
      lastTime = performance.now();
      velocity = 0;
      startScroll = el.scrollLeft;
      dragging = true;
      moved = false;
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging || e.pointerId !== pointerId) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (!moved) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          dragging = false;
          return;
        }
        moved = true;
      }
      e.preventDefault();

      // Track velocity for the final flick. We use an exponential moving
      // average so a single slow sample right before release doesn't drag
      // the velocity down — the most recent fast moves dominate.
      const now = performance.now();
      const dt = now - lastTime;
      if (dt > 0) {
        // dx > 0 = dragging right → carousel scrolls left → scrollLeft
        // decreases. Velocity here is "delta scrollLeft per ~16ms frame".
        const instant = (e.clientX - lastX) / dt * 16;
        velocity = velocity * 0.6 + instant * 0.4;
      }
      lastX = e.clientX;
      lastTime = now;

      el.scrollLeft = startScroll - dx;
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const wasDrag = moved;
      const finalV = velocity;
      dragging = false;
      moved = false;
      pointerId = -1;

      // GLIDE: continue scrolling with momentum after release.
      if (wasDrag && Math.abs(finalV) > 0.6) {
        runMomentum(finalV);
      }

      if (!wasDrag) return;
      // One-shot click suppressor — unchanged from v23.
      const suppress = (ev: MouseEvent) => {
        ev.stopPropagation();
        ev.preventDefault();
        el.removeEventListener("click", suppress, true);
        window.clearTimeout(suppressClickTimer);
      };
      el.addEventListener("click", suppress, true);
      window.clearTimeout(suppressClickTimer);
      suppressClickTimer = window.setTimeout(() => {
        el.removeEventListener("click", suppress, true);
      }, 250);
    };

    // ── Touch momentum ───────────────────────────────────────────────────
    // Native `touch-action: pan-x` + `overflow-x: auto` gives smooth
    // horizontal panning on iOS Safari (with native inertia) and on most
    // Android devices. But some Android Chrome versions cut the inertia
    // short. We attach PASSIVE listeners that ONLY measure flick velocity
    // and, on touchend, add a tail of JS momentum so the scroll glides
    // to a stop instead of stopping dead.
    let touchActive = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let touchLastX = 0;
    let touchLastTime = 0;
    let touchV = 0;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      stopMomentum();
      touchActive = true;
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchLastX = t.clientX;
      touchLastTime = performance.now();
      touchV = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!touchActive || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      // Vertical drag dominates → let the page scroll, abandon the carousel.
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 10) {
        touchActive = false;
        return;
      }
      const now = performance.now();
      const dt = now - touchLastTime;
      if (dt > 0) {
        const instant = (t.clientX - touchLastX) / dt * 16;
        touchV = touchV * 0.6 + instant * 0.4;
      }
      touchLastX = t.clientX;
      touchLastTime = now;
    };

    const onTouchEnd = () => {
      if (!touchActive) return;
      touchActive = false;
      // Tail of momentum — glides the scroll to a stop after the user
      // lifts their finger.
      if (Math.abs(touchV) > 0.6) {
        runMomentum(touchV);
      }
    };

    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: false });
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      stopMomentum();
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      window.clearTimeout(suppressClickTimer);
    };
  }, []);
  return ref;
}

export function Rail({ title, animes, go }: { title: string; animes: Anime[]; go: (p: Page, id?: string) => void }) {
  const scrollRef = useDragScroll();
  return <section className="home-section"><h2 className="section-label">{title}</h2><div className="carousel-scroll" ref={scrollRef}>{animes.map((a) => <AnimeCard key={a.id} anime={a} go={go} compact />)}</div></section>;
}

export const AnimeCard = memo(function AnimeCard({ anime, go, compact = false }: { anime: Anime; go: (p: Page, id?: string) => void; compact?: boolean }) {
  // v19 PERF: wrapped in React.memo so re-renders of the parent (Catalog,
  // Home, Profile) don't re-render every single card. The card only
  // re-renders when its specific `anime` prop reference changes.
  // Combined with content-visibility: auto on the .anime-card CSS class,
  // long catalog pages now stay smooth even with 1000+ anime in the DB.
  //
  // v26 SEMANTIC LINK: every card is a real <a href="/anime/<slug>"> so
  // middle-click, Ctrl/Cmd+click and "Open link in new tab" work natively.
  // Plain left clicks are intercepted for the SPA transition — identical
  // behaviour to before, minus the nested-button anti-pattern.
  const href = `/anime/${encodeURIComponent(animeSlug(anime))}`;
  return (
    <a
      className={compact ? "carousel-item" : "anime-card"}
      href={href}
      onClick={(e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        go("anime", anime.id);
      }}
    >
      <FastImage src={anime.poster} alt={anime.title} eager={compact} />
      <span className="card-info"><strong>{anime.title}</strong><small>{anime.year}, {(anime.genres?.length ? anime.genres : [anime.genre]).slice(0, 3).join(", ")}</small></span>
    </a>
  );
});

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
  // v25: SAME drag-to-scroll system as the Home page "Special For You" rail.
  // The old < > arrow buttons and the vertical-wheel hijack are GONE —
  // replaced by the shared useDragScroll() hook: drag with momentum glide
  // on desktop, native touch panning + JS momentum tail on mobile, and a
  // one-shot click suppressor so a real drag never opens the anime card.
  const scrollRef = useDragScroll();
  if (!animes.length) return null;
  return (
    <section className="template-special reco-rail">
      <div className="reco-rail-head">
        <h3>{title}</h3>
      </div>
      <div className="template-carousel reco-scroll" ref={scrollRef}>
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

// ─────────────────────────────────────────────────────────────────────────────
// Auth draft cache — persists login/signup form state across modal
// unmount/remount (overlay click, X button) and mode switches (login ↔ signup)
// for AUTH_DRAFT_TTL_MS so users don't lose what they typed on a misclick.
// Cleared on successful login/signup so credentials don't linger after auth.
// ─────────────────────────────────────────────────────────────────────────────
const AUTH_DRAFT_KEY = "anisaw_auth_draft_v1";
const AUTH_DRAFT_TTL_MS = 30 * 60 * 1000; // 30 minutes

type AuthDraft = {
  email: string;
  username: string;
  fullName: string;
  password: string;
  otp: string;
  otpMode: boolean;
  useTwoFactor: boolean;
  // v15: "Remember me for 30 days" checkbox state. Persisted in the draft
  // so the user's preference survives a modal close/reopen within 30 min.
  rememberMe: boolean;
  savedAt: number;
};

function readAuthDraft(): Partial<AuthDraft> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(AUTH_DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as AuthDraft;
    if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > AUTH_DRAFT_TTL_MS) {
      localStorage.removeItem(AUTH_DRAFT_KEY);
      return {};
    }
    return parsed;
  } catch {
    return {};
  }
}

function writeAuthDraft(draft: Omit<AuthDraft, "savedAt">) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(AUTH_DRAFT_KEY, JSON.stringify({ ...draft, savedAt: Date.now() }));
  } catch { /* ignore quota / serialization errors */ }
}

function clearAuthDraft() {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.removeItem(AUTH_DRAFT_KEY);
  } catch { /* ignore */ }
}

export function AuthModal({ mode, users, emailConfig, close, switchMode, login, signup }: { mode: "login" | "signup"; users: User[]; emailConfig: AppData["email"]; close: () => void; switchMode: () => void; login: (e: string, p: string, rememberMe?: boolean, totp?: string) => Promise<string | { twoFactorRequired: true; error: string } | void>; signup: (e: string, u: string, p: string, f?: string) => Promise<string | void> }) {
  // v12.5: Restore previously typed values so a misclick outside the modal
  // (or a login ↔ signup switch) doesn't wipe what the user already entered.
  // The draft lives in localStorage with a 30-min TTL and is shared between
  // login and signup modes, so an email typed on the login screen survives a
  // tap on "Need an account?" and vice versa.
  const draftRef = useRef<Partial<AuthDraft> | undefined>(undefined);
  if (!draftRef.current) draftRef.current = readAuthDraft();
  const d = draftRef.current ?? {};
  const [email, setEmail] = useState(d.email ?? "");
  const [username, setUsername] = useState(d.username ?? "");
  const [fullName, setFullName] = useState(d.fullName ?? "");
  const [password, setPassword] = useState(d.password ?? "");
  const [otp, setOtp] = useState(d.otp ?? "");
  const [otpMode, setOtpMode] = useState(d.otpMode ?? false);
  const [useTwoFactor, setUseTwoFactor] = useState(d.useTwoFactor ?? false);
  // v15: Remember-me checkbox. Defaults to false (unchecked) so users opt
  // into the 30-day session explicitly. When unchecked, the session still
  // persists for 7 days — it's not a "session only" cookie, just shorter.
  const [rememberMe, setRememberMe] = useState(d.rememberMe ?? false);
  const [localError, setLocalError] = useState("");
  // Persist the current draft to localStorage on every change so it survives
  // modal close/reopen and mode switches for AUTH_DRAFT_TTL_MS (30 min).
  useEffect(() => {
    writeAuthDraft({ email, username, fullName, password, otp, otpMode, useTwoFactor, rememberMe });
  }, [email, username, fullName, password, otp, otpMode, useTwoFactor, rememberMe]);
  const emailRequireOtp = emailConfig.enabled && emailConfig.requireOtp;
  // v27.2: 2FA is now SERVER-DRIVEN. The old client-side check read other
  // users' twoFactorEnabled flags from /api/data (emails are redacted for
  // non-self rows now, and the flag is private). Instead, /api/auth/login
  // answers 401 { twoFactorRequired: true } and this modal switches to the
  // authenticator-code field automatically.
  const needsTwoFactor = false;
  const usernameTaken = mode === "signup" && username.trim().length > 0 && users.some((u) => u.username.toLowerCase() === username.trim().toLowerCase());
  // v12.4: Live validation hint — show red text under the username field if
  // the format is invalid (only when the user has typed something).
  const usernameInvalid = mode === "signup" && username.trim().length > 0 && !validUsername(username.trim());
  const beginOtp = async () => {
    try {
      const response = await fetch("/api/email/send-otp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, purpose: mode, config: emailConfig, userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "" }) });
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
      else clearAuthDraft();
      return;
    }
    if (emailRequireOtp && !otpMode) return void beginOtp();
    if (otpMode && !useTwoFactor) {
      try { await verifyOtp(); } catch (error) { return setLocalError(error instanceof Error ? error.message : "Wrong OTP."); }
    }
    if (otpMode && useTwoFactor) {
      if (!/^\d{6}$/.test(otp)) return setLocalError("Enter a valid 6 digit authenticator code.");
    }
    // v27.2: the TOTP code is verified SERVER-SIDE by /api/auth/login
    // against the stored secret (the secret never leaves the server), so
    // there is no separate client-side 2FA verify step anymore.
    const totp = otpMode && useTwoFactor ? otp : "";
    const error = await login(email, password, rememberMe, totp);
    if (error && typeof error === "object" && (error as { twoFactorRequired?: boolean }).twoFactorRequired) {
      // The server requires an authenticator code for this account — switch
      // the form to the code field and keep the typed email/password.
      setOtpMode(true);
      setUseTwoFactor(true);
      setLocalError((error as { error?: string }).error || "Enter your authenticator code.");
      return;
    }
    if (error) setLocalError(String(error));
    else clearAuthDraft();
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal auth-modal"><button className="modal-close" onClick={close}>x</button><h2>{mode === "login" ? "Log In" : "Create Account"}</h2>{localError && <div className={localError.includes("sent") ? "inline-status success" : "inline-status error"}>{localError}</div>}{mode === "signup" ? <><label className="field"><span>Email</span><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></label><label className="field"><span>Full name</span><input value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your display name" /></label><label className="field"><span>Username</span><input value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} placeholder="letters, numbers, dots only" />{usernameInvalid && <span style={{ color: "#ef4444", fontSize: "12px", marginTop: "4px", display: "block" }}>Username can only use letter, number, ., _</span>}{usernameTaken && <span style={{ color: "#ef4444", fontSize: "12px", marginTop: "4px", display: "block" }}>Username is Already Taken</span>}</label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></> : <><label className="field"><span>Email/username</span><input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com or your_username" /></label><label className="field"><span>Password</span><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></label></>}{otpMode && <><label className="field"><span>{useTwoFactor ? "2FA code" : "Email code"}</span><input value={otp} onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 digit code" /></label>{useTwoFactor && <button className="btn-ghost" onClick={() => { setUseTwoFactor(!useTwoFactor); setOtp(""); }}>{useTwoFactor ? "Use email verification" : "Try another way: Use 2 Factor Authentication"}</button>}</>}{mode === "login" && !otpMode && <div className="remember-me-row"><label className="remember-me-label"><input type="checkbox" className="remember-me-checkbox" checked={rememberMe} onChange={(e) => setRememberMe(e.target.checked)} /><span className="remember-me-box" aria-hidden="true" /><span className="remember-me-text">Remind me for next 30 days</span></label></div>}<button className="btn-primary full" onClick={submit}>{otpMode ? "Verify" : mode === "login" ? "Log In" : "Sign Up"}</button><button className="btn-ghost" onClick={switchMode}>{mode === "login" ? "Need an account?" : "Already have an account?"}</button></div></div>;
}

export function ImageCropModal({ src, aspect, onDone, onClose, maxWidth = 4096, maxHeight = 4096 }: { src: string; aspect: number; onDone: (url: string) => void; onClose: () => void; maxWidth?: number; maxHeight?: number }) {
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

      // High-resolution export — defaults to 4096×4096 (4K) so sponsor
      // posters stay sharp. imageSmoothingQuality: "high" uses
      // high-quality resampling (NOT a blur filter) to avoid soft edges
      // when downscaling. The sponsor overlay renders with
      // object-fit: contain so the cropped image is displayed at its
      // natural aspect ratio with no further scaling artifacts.
      const canvas = cropper.getCroppedCanvas({ maxWidth, maxHeight, imageSmoothingEnabled: true, imageSmoothingQuality: "high" });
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

// Convert any image File (PNG / JPG / GIF / SVG / WEBP) to a PNG data URL
// via canvas. Used by CropUpload's serverSave mode so the server always
// receives a PNG regardless of the input format — the server then wraps
// the PNG bytes in ICO / SVG containers as needed.
//
// Note: animated GIFs lose their animation (canvas can only capture the
// first frame). The admin should not upload animated GIFs for brand
// assets — favicons / site logos / PWA icons should be static.
//
// v18.6: HARDENED — validates file size before reading, validates the
// image actually decodes (canvas dimensions > 0), and optionally resizes
// the image to a max dimension so favicons don't carry huge PNG bytes.
// A failed conversion now throws a clear error instead of silently
// producing a 1x1 transparent PNG that becomes a broken favicon.ico on
// the server.
//
// maxDimension (optional): if the source image is wider OR taller than
// this, the canvas is scaled down (preserving aspect ratio) before the
// PNG is generated. Used by the favicon uploader to cap favicons at
// 256x256 (the ICO spec's max meaningful size). When omitted, the image
// is drawn at its natural size (used by the site logo uploader, which
// accepts any size and aspect ratio).
const MAX_INPUT_FILE_BYTES = 8 * 1024 * 1024; // 8 MiB — rejects obviously-broken uploads early.

export async function fileToPngDataUrl(file: File, opts: { maxDimension?: number } = {}): Promise<string> {
  if (!file) throw new Error("No file provided.");
  if (file.size > MAX_INPUT_FILE_BYTES) {
    throw new Error(`Image is too large (${Math.round(file.size / 1024 / 1024)} MiB). Maximum is ${MAX_INPUT_FILE_BYTES / 1024 / 1024} MiB.`);
  }
  const maxDimension = opts.maxDimension && opts.maxDimension > 0 ? opts.maxDimension : 0;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        try {
          const naturalW = img.naturalWidth || 0;
          const naturalH = img.naturalHeight || 0;
          if (!naturalW || !naturalH) {
            reject(new Error("Image has zero width or height — the file may be corrupt or in an unsupported format."));
            return;
          }
          // Optionally scale down to maxDimension (preserving aspect ratio).
          // For favicons we pass maxDimension=256 because that's the ICO
          // spec's max meaningful size — there's no point uploading a
          // 4096x4096 PNG only to have it embedded into a 256-max ICO.
          let outW = naturalW;
          let outH = naturalH;
          if (maxDimension && (naturalW > maxDimension || naturalH > maxDimension)) {
            const scale = maxDimension / Math.max(naturalW, naturalH);
            outW = Math.max(1, Math.round(naturalW * scale));
            outH = Math.max(1, Math.round(naturalH * scale));
          }
          const canvas = document.createElement("canvas");
          canvas.width = outW;
          canvas.height = outH;
          const ctx = canvas.getContext("2d");
          if (!ctx) { reject(new Error("Canvas 2D context unavailable")); return; }
          // Use high-quality smoothing when downscaling so the favicon
          // stays crisp at small sizes.
          if (ctx.imageSmoothingEnabled !== undefined) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = "high";
          }
          ctx.drawImage(img, 0, 0, outW, outH);
          const out = canvas.toDataURL("image/png");
          if (!out || !out.startsWith("data:image/png;base64,")) {
            reject(new Error("Canvas failed to produce a PNG data URL — the image may be tainted or unsupported."));
            return;
          }
          // Reject 1x1 transparent PNGs — a common "the canvas was empty"
          // signal that would otherwise silently become a broken favicon.
          // A real 1x1 PNG is ~70 bytes; the minimum for any meaningful
          // image is larger. We use 100 as a safe floor.
          const byteLen = Math.floor((out.length - "data:image/png;base64,".length) * 0.75);
          if (byteLen < 100) {
            reject(new Error("Generated PNG is suspiciously small — the image may have failed to decode."));
            return;
          }
          resolve(out);
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      img.onerror = () => reject(new Error("Failed to load image. The file may be corrupt or in an unsupported format."));
      img.src = String(reader.result);
    };
    reader.onerror = () => reject(new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

export function CropUpload({ label, aspect = 16 / 9, onDone, maxWidth, maxHeight, skipCrop = false, hint, serverSave }: { label: string; aspect?: number; onDone: (url: string) => void; maxWidth?: number; maxHeight?: number; skipCrop?: boolean; hint?: string; serverSave?: { type: "favicon" | "siteLogo" | "pwaIcon" } }) {
  const [src, setSrc] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const choose = async (file?: File) => {
    if (!file) return;
    setError("");
    // v18.5: serverSave mode — convert to PNG via canvas, POST to server,
    // get back the file URL (e.g. "/favicon.ico?v=12345"). The server
    // wraps the PNG in ICO / SVG containers as needed and writes the
    // file to public/ + dist/. The returned URL is stored in settings.
    //
    // v18.6: for favicon uploads we pass maxDimension=256 so the browser
    // auto-resizes any too-large source image to the ICO spec's max
    // meaningful size BEFORE uploading — no crop modal, no manual step.
    // This is the "if resizing is necessary for favicon compatibility,
    // do it automatically in the upload/conversion pipeline" requirement.
    if (serverSave) {
      try {
        setUploading(true);
        const pngOpts = serverSave.type === "favicon" ? { maxDimension: 256 } : {};
        const pngDataUrl = await fileToPngDataUrl(file, pngOpts);
        const res = await fetch("/api/admin/brand-asset", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: serverSave.type, dataUrl: pngDataUrl })
        });
        if (!res.ok) {
          let msg = `Upload failed (HTTP ${res.status})`;
          try { const j = await res.json(); if (j?.error) msg = j.error; } catch { /* ignore */ }
          throw new Error(msg);
        }
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || "Upload failed.");
        onDone(data.url);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setUploading(false);
      }
      return;
    }
    // Existing data-URL flow (no serverSave): used by hero banners, news
    // images, anime posters, etc. Image is stored as a data: URL in the DB.
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result);
      // v18: skipCrop bypasses the crop modal entirely. Use this for the
      // Site Logo upload so admins can upload a wide logo (icon + name
      // combined) at ANY aspect ratio without being forced to crop to a
      // fixed rectangle. The logo is rendered with object-fit: contain
      // so it always displays at its natural aspect ratio.
      if (skipCrop) {
        onDone(dataUrl);
        return;
      }
      // Both static images and animated GIFs go through the crop modal.
      // For GIFs, the modal preserves animation by re-encoding the cropped GIF.
      setSrc(dataUrl);
    };
    reader.readAsDataURL(file);
  };
  return <div className="field">
    <span>{label}</span>
    {hint && <small className="field-hint">{hint}</small>}
    <label className="file-upload-btn">
      <input type="file" accept="image/*,image/gif" onChange={(e) => choose(e.target.files?.[0])} disabled={uploading} />
      <span>{uploading ? "Uploading…" : "Choose file…"}</span>
    </label>
    {error && <small className="field-hint" style={{ color: "#e65b50" }}>{error}</small>}
    {src && !skipCrop && !serverSave && <ImageCropModal src={src} aspect={aspect} onDone={onDone} onClose={() => setSrc("")} maxWidth={maxWidth} maxHeight={maxHeight} />}
  </div>;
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
  // v24 CREATE FLOW: the name/description form is HIDDEN until the user
  // clicks "Create New One" — no more permanently-visible empty form.
  const [creating, setCreating] = useState(false);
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
    setMessage("Created collection and saved anime.");
    setTitle("");
    setDescription("");
    setCreating(false); // back to the list + "Create New One" button
  };
  return <div className="modal-overlay" onClick={(e) => { if (e.target === e.currentTarget) close(); }}><div className="modal"><button className="modal-close" onClick={close}>x</button><h2>Save to Collection</h2>{anime && <div className="save-anime-preview"><img src={anime.poster} alt="" /><span>{anime.title}</span></div>}
    {/* v24: existing collections list. When empty, a short hint + the
        "Create New One" button at the END (user requirement) — the
        name/description form only appears AFTER that click. */}
    {data.collections.length > 0 ? (
      <div className="collection-save-list">{data.collections.map((collection) => <button key={collection.id} className={collection.animeIds.includes(animeId) ? "active-pill" : ""} onClick={() => saveToExisting(collection.id)}>{collection.title}<small>{collection.animeIds.includes(animeId) ? "Saved - click to remove" : "Click to add"}</small></button>)}</div>
    ) : !creating && <p className="muted">No collection created yet.</p>}
    {/* The Create New One button sits at the END of the list. It stays there
        after a collection exists ("and after 1 create show ... Create New
        One"), and only flips the form open — never submits directly. */}
    {!creating && <button className="btn-outline full collection-create-new" onClick={() => setCreating(true)}>Create New One</button>}
    {creating && <>
      <h3 className="modal-subtitle">New Collection</h3>
      <label className="field"><span>Name</span><input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Collection name" autoFocus /></label>
      <label className="field"><span>Description</span><textarea value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" /></label>
      <div className="admin-actions">
        <button className="btn-primary" onClick={createAndSave}>Create Collection</button>
        <button className="btn-outline" onClick={() => { setCreating(false); setTitle(""); setDescription(""); }}>Cancel</button>
      </div>
    </>}
  </div></div>;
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

// ─── Sponsor overlay (v17, rebuilt from scratch) ──────────────────────
// Professional full-screen sponsor poster.  Designed to be clean and
// unobtrusive while still guaranteeing the viewer actually sees the
// sponsor for the locked duration.
//
// Design decisions (per spec):
//   1. The poster sits HIGHER on screen — the card is anchored above the
//      viewport center so the artwork gets primary visual focus.
//   2. The SKIP button lives at the TOP-RIGHT corner of the card, OUTSIDE
//      the image (so it never covers the sponsor artwork).
//   3. The SKIP button is NOT green.  It is a sober dark glass pill with
//      a white border; the locked state shows a live countdown.
//   4. The image is rendered with NO recompression, NO resize, NO crop.
//      We use a plain <img> with the on-site URL returned by
//      /api/sponsor/upload — the bytes on disk are byte-identical to the
//      admin's original upload, so the displayed quality matches exactly.
//   5. The overlay CANNOT be closed by clicking outside the card.  The
//      backdrop is purely visual — its onClick is a no-op.  The ONLY way
//      to dismiss is to click the SKIP button after the lock ends.
//   6. No extra text — no "Visit our sponsor", no subtitles, no captions.
//      Just the image and the skip button.  Title is only used as alt text
//      and tooltip for accessibility.
//   7. When the admin-set active window (grantedAt → expiresAt) ends,
//      the server auto-deletes the sponsor row AND its image file (see
//      purgeExpiredSponsors in server/index.js).
//
// If multiple sponsors are active at the same time, ONE is picked at
// random per page load.  The pick is locked to a single page-load via
// a module-level flag, so navigating between SPA routes never re-triggers
// a sponsor; a hard refresh / new tab re-triggers and may show a
// different random one.
const SPONSOR_LOCK_MS = 5000;

let sponsorShownThisLoad = false;

// Return ALL currently-active sponsors (enabled + within the
// grantedAt/expiresAt window + has an imageUrl).  The caller picks one
// at random and preloads its image before showing the overlay.
function getActiveSponsors(sponsors: Sponsor[]): Sponsor[] {
  if (!Array.isArray(sponsors) || sponsors.length === 0) return [];
  const now = Date.now();
  return sponsors.filter((s) => {
    if (!s.enabled) return false;
    if (!s.imageUrl) return false;
    const startMs = s.grantedAt ? new Date(s.grantedAt).getTime() : -Infinity;
    const endMs = s.expiresAt ? new Date(s.expiresAt).getTime() : Infinity;
    return now >= startMs && now <= endMs;
  });
}

export function SponsorOverlay({ sponsors, disabled }: { sponsors: Sponsor[]; disabled?: boolean }) {
  // If `disabled` is true (e.g. on the admin page), we mark this page
  // load as "already shown" so the overlay NEVER triggers — not even
  // when the admin adds a sponsor and navigates away.  The overlay only
  // re-appears on a FRESH page load (refresh / new tab) on a non-admin
  // page, which is exactly the desired behavior: "after I add a sponsor,
  // reopen the site to see it."
  useEffect(() => {
    if (disabled) sponsorShownThisLoad = true;
  }, [disabled]);

  // `active` starts null — the overlay does NOT appear until the image
  // has been fully preloaded (see the pick effect below).  This is the
  // critical fix for "sometimes the image is not showing / blank": the
  // overlay only mounts once the image is in the browser cache, so the
  // <img> renders INSTANTLY at full opacity with zero blank frames.
  const [active, setActive] = useState<Sponsor | null>(null);
  const [closing, setClosing] = useState(false);
  const [remaining, setRemaining] = useState<number>(() => Math.ceil(SPONSOR_LOCK_MS / 1000));
  const unlocked = remaining <= 0;

  // Pick a sponsor and PRELOAD its image before showing the overlay.
  // We shuffle the active list so each page load may pick a different
  // sponsor.  If the first sponsor's image fails to load (e.g. it was
  // auto-purged but the client has stale data), we try the next one,
  // and so on.  If ALL fail, we don't show anything and reset the flag
  // so the next page load can try again with fresh data.
  useEffect(() => {
    if (disabled || sponsorShownThisLoad) return;
    const activeList = getActiveSponsors(sponsors);
    if (activeList.length === 0) return;

    // Shuffle so each page load picks a different sponsor (when there
    // are multiple active ones).
    const shuffled = [...activeList].sort(() => Math.random() - 0.5);
    sponsorShownThisLoad = true;

    let i = 0;
    function tryNext() {
      if (i >= shuffled.length) {
        // All sponsors' images failed to load.  Reset the flag so the
        // next page load can try again (the data will be fresher).
        sponsorShownThisLoad = false;
        return;
      }
      const picked = shuffled[i++];
      const img = new Image();
      img.onload = () => {
        // Image is now in the browser cache.  When the <img> renders
        // below, it will use the cached version and appear INSTANTLY
        // at full opacity — no blank frame, no fade-in delay.
        setActive(picked);
      };
      img.onerror = () => {
        // This sponsor's image is missing/broken.  Try the next one.
        tryNext();
      };
      img.src = picked.imageUrl;
    }
    tryNext();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sponsors, disabled]);

  // Countdown timer — starts when a sponsor is picked (image preloaded).
  useEffect(() => {
    if (!active) return;
    setClosing(false);
    setRemaining(Math.ceil(SPONSOR_LOCK_MS / 1000));
    const startedAt = Date.now();
    const tick = window.setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const left = Math.max(0, SPONSOR_LOCK_MS - elapsed);
      setRemaining(Math.ceil(left / 1000));
      if (left <= 0) window.clearInterval(tick);
    }, 250);
    return () => window.clearInterval(tick);
  }, [active?.id]);

  function handleClose() {
    if (!unlocked) return;
    setClosing(true);
    window.setTimeout(() => setActive(null), 220);
  }

  function handlePosterClick() {
    if (!active) return;
    try { window.open(active.linkUrl, "_blank", "noopener,noreferrer"); } catch { /* ignore */ }
  }

  function handleBackdropClick() { /* no-op — intentional */ }

  if (!active || disabled) return null;

  return (
    <div className={`sponsor-overlay${closing ? " closing" : ""}`} role="dialog" aria-modal="true">
      {/* Backdrop is purely visual.  Clicking it does NOTHING — the user
          can ONLY dismiss by clicking the X button, which only appears
          AFTER the 5-second countdown ends. */}
      <div className="sponsor-overlay-backdrop" onClick={handleBackdropClick} />

      {/* The card is positioned ABOVE viewport center so the sponsor
          artwork is the visual focus. */}
      <div className="sponsor-overlay-card">
        {/* COUNTDOWN PILL — TOP-RIGHT corner, shown DURING the 5-second
            lock.  Displays the live countdown number (5, 4, 3, 2, 1).
            Once the countdown reaches 0, this pill is unmounted and
            replaced by the X close button (which fades/scales in). */}
        {!unlocked && (
          <div
            className="sponsor-countdown-pill"
            aria-label={`Sponsor closes in ${remaining} seconds`}
            title={`Closes in ${remaining}s`}
          >
            {remaining}
          </div>
        )}

        {/* X CLOSE button — same TOP-RIGHT corner.  Only rendered AFTER
            the countdown ends.  Mounts with the .sponsor-close-in
            animation (fade + scale + rotate) so the transition from
            countdown pill to close button is visible and smooth. */}
        {unlocked && (
          <button
            className="sponsor-close-btn sponsor-close-in"
            onClick={handleClose}
            aria-label="Close sponsor"
            title="Close"
          >
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
              <path d="M6 6 L18 18 M18 6 L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" fill="none" />
            </svg>
          </button>
        )}

        {/* The poster image.  NO crop, NO resize, NO opacity fade — the
            image was already preloaded via new Image() above, so it is
            in the browser cache and renders INSTANTLY at full opacity
            when this <img> mounts.  No blank frame, no delay. */}
        <button
          className="sponsor-poster-btn"
          onClick={handlePosterClick}
          aria-label={active.title || "Sponsor"}
          title={active.title || undefined}
        >
          <img
            src={active.imageUrl}
            alt={active.title || "Sponsor"}
            className="sponsor-poster-img"
            draggable={false}
          />
        </button>
      </div>
    </div>
  );
}
