import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppData, Anime, Episode, User } from "./types";
import { getSession, gravatar, makeId, saveData, seedData, fetchAppData, diffData, markSynced, getLastSynced, setSession, sha256, verifySession, loginPersistent, logoutPersistent, getDeviceFingerprint, getResumeCookie, clearCache, getDataVersion } from "./storage";
import {
  animeMatchesSlug, animeSlug, seasonEpisodePath, canUseAdmin, getRecommendations, applyThemeVars,
  validUsername, generateUserId,
  type Page, type Modal, type BeforeInstallPromptEvent,
  type SmartSearchEntry, type SmartSearchResults,
  Nav, Footer, AuthModal, CollectionModal, SaveToCollectionModal, PwaTitleBar,
  EmptyContent, NoAdminAccess, SponsorOverlay,
} from "./shared";
import { Home } from "./pages/Home";
// v27.2 PERFORMANCE — ROUTE-LEVEL CODE SPLITTING: the production build
// previously shipped ONE ~569 KB JS chunk (the reported "large JavaScript
// chunk"). Every page below the landing view now loads on demand via
// dynamic import(), wrapped in React.lazy + <Suspense>. The initial payload
// shrinks to Home + shell; heavy pages (Admin, Watch with hls.js and the
// GIF editor, Settings, AnimeDetail) stream in as their route renders.
import { lazy, Suspense } from "react";
const Catalog = lazy(() => import("./pages/Catalog").then((m) => ({ default: m.Catalog })));
const News = lazy(() => import("./pages/News").then((m) => ({ default: m.News })));
const Collections = lazy(() => import("./pages/Collections").then((m) => ({ default: m.Collections })));
const CollectionView = lazy(() => import("./pages/CollectionView").then((m) => ({ default: m.CollectionView })));
const Profile = lazy(() => import("./pages/Profile").then((m) => ({ default: m.Profile })));
const Settings = lazy(() => import("./pages/Settings").then((m) => ({ default: m.Settings })));
const AnimeDetail = lazy(() => import("./pages/AnimeDetail").then((m) => ({ default: m.AnimeDetail })));
const Watch = lazy(() => import("./pages/Watch").then((m) => ({ default: m.Watch })));
const Article = lazy(() => import("./pages/Article").then((m) => ({ default: m.Article })));
const Terms = lazy(() => import("./pages/Terms").then((m) => ({ default: m.Terms })));
const Sitemap = lazy(() => import("./pages/Sitemap").then((m) => ({ default: m.Sitemap })));
const ErrorPage = lazy(() => import("./pages/ErrorPage").then((m) => ({ default: m.ErrorPage })));
const Admin = lazy(() => import("./pages/Admin").then((m) => ({ default: m.Admin })));
// Tiny inline fallback while a route chunk streams in (never a blank screen).
function RouteFallback() {
  return <div className="route-fallback" role="status" aria-label="Loading page"><div className="home-loader-spinner" /></div>;
}

// ---------------------------------------------------------------------------
// v22 FIX ("admin shows home for a few seconds on refresh"):
// Resolve the initial route SYNCHRONOUSLY from window.location.pathname using
// the CACHED anime list, so a refresh on /admin, /catalog, /settings, /watch,
// etc. renders the CORRECT page on the very first paint. The old code always
// started on "home" and only applied the URL's route AFTER seedData() came
// back from the server — a multi-second flash of the home page.
// The seedData effect below still re-runs the routing afterwards with fresh
// data, so any stale-cache resolution is corrected once data arrives.
// ---------------------------------------------------------------------------
function initialRouteFromPath(animes: Anime[]): { page: Page; activeId: string; watchAnimeId: string; watchEpisodeId: string; resumeTime: number } {
  const empty = { page: "home" as Page, activeId: "", watchAnimeId: "", watchEpisodeId: "", resumeTime: 0 };
  try {
    const path = window.location.pathname;
    const params = new URLSearchParams(window.location.search);
    const findAnimeBySlug = (value: string) => animes.find((anime) => animeMatchesSlug(anime, value));
    if (path === "/" || path === "/home") return empty;
    if (path === "/catalog") return { ...empty, page: "catalog" };
    if (path === "/news") return { ...empty, page: "news" };
    if (path === "/collections" || path === "/collection") return { ...empty, page: "collections" };
    if (path === "/admin" || path.startsWith("/admin/")) return { ...empty, page: "admin" };
    if (path === "/settings") return { ...empty, page: "settings" };
    if (path === "/terms") return { ...empty, page: "terms" };
    if (path === "/sitemap") return { ...empty, page: "sitemap" };
    if (path === "/profile") return { ...empty, page: "profile" };
    if (path.startsWith("/profile/")) {
      const raw = decodeURIComponent(path.split("/").pop() || "");
      return { ...empty, page: "profile", activeId: raw.replace(/^@/, "") };
    }
    if (path.startsWith("/collection/")) {
      return { ...empty, page: "collectionView", activeId: decodeURIComponent(path.split("/").pop() || "") };
    }
    const sharedCollection = params.get("collection");
    if (sharedCollection) return { ...empty, page: "collectionView", activeId: sharedCollection };
    if (path.startsWith("/anime/")) {
      return { ...empty, page: "anime", activeId: decodeURIComponent(path.split("/").pop() || "") };
    }
    if (path.startsWith("/watch/")) {
      const slug = decodeURIComponent(path.split("/")[2] || "");
      const anime = findAnimeBySlug(slug);
      if (!anime) return { ...empty, page: "error" };
      const allEps = anime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes);
      const cookie = getResumeCookie(anime.id);
      const resumeEpisode = (cookie?.episodeId ? allEps.find((e) => e.id === cookie.episodeId) : undefined) ?? allEps[0];
      if (!resumeEpisode) return { ...empty, page: "error" };
      return { page: "watch", activeId: "", watchAnimeId: anime.id, watchEpisodeId: resumeEpisode.id, resumeTime: cookie?.time || 0 };
    }
    // Custom slug at the root (e.g. /attack-on-titan)
    const slug = decodeURIComponent(path.slice(1));
    if (slug) {
      const anime = findAnimeBySlug(slug);
      if (anime) return { ...empty, page: "anime", activeId: animeSlug(anime) };
    }
    return empty;
  } catch {
    return empty;
  }
}

export default function App() {
  // v12.3: Initialize with cached data OR a minimal default (empty animes +
  // default settings). This ensures the home page renders INSTANTLY on
  // every load — NO loading screen, NO black screen, NO waiting.
  // The fresh data from the server arrives a moment later via seedData()
  // and updates the state silently.
  const [data, setData] = useState<AppData>(() => {
    try {
      const cached = localStorage.getItem("anisaw:data-cache");
      if (cached) {
        const parsed = JSON.parse(cached) as AppData;
        // Ensure required fields exist
        if (parsed && Array.isArray(parsed.animes)) return parsed;
      }
    } catch {}
    // No cache — return a minimal default so the page renders immediately
    // (empty animes, default settings). seedData() will fill in real data.
    return {
      animes: [], users: [], collections: [], news: [], sponsors: [],
      apiKeys: [], adLogs: [], auditLogs: [], unlocks: [],
      settings: {
        siteName: "Anisaw", siteNameColor: "#ffffff", accentColor: "#4ade80",
        faviconUrl: "", appIconUrl: "", siteLogoUrl: "", heroBannerUrl: "", heroAnimeId: "",
        heroBannerSize: "leaderboard", heroBrightness: 68, heroRotationSeconds: 4,
        heroBanners: [], termsText: "", footerText: "AniSaw", footerLinks: [],
        layoutDensity: "comfortable", cardCornerRadius: "rounded", cardShadow: "subtle",
        gridColumnsDesktop: 6, showRatingBadge: true, showYearOnCards: true,
        defaultCatalogSort: "rating", animationSpeed: "normal", episodeListStyle: "list",
        heroOverlayStyle: "gradient", fontFamily: "DM Sans", headingFontFamily: "Playfair Display"
      },
      ai: { openRouterKey: "", model: "openai/gpt-4o-mini", systemPrompt: "" },
      ads: { enabled: false, provider: "Google Ad Manager", providerScript: "", rewardedUnitId: "", adsBeforeEpisode: 1, antiAdblock: false },
      database: { mode: "File", tursoUrl: "", tursoToken: "", dbFileName: "data.db", totalQuotaBytes: 5 * 1024 * 1024 * 1024 },
      discord: { enabled: false, botToken: "", botName: "", displayName: "", botStatus: "online", customRpEnabled: false, customRpDetails: "", statusText: "", bio: "", pronouns: "", avatarUrl: "", bannerUrl: "", channelId: "", roleId: "", messageTemplate: "", announceNewAnime: true, announceNewEpisode: true, announceNewSeason: true, mentionRoleOnAnime: true, mentionRoleOnEpisode: true, embedColor: "#4ade80", includePoster: true, includeEpisodeLink: true, lastStatus: "" },
      email: { enabled: false, fromEmail: "", smtpHost: "", smtpPort: "587", smtpUser: "", smtpPassword: "", requireOtp: false },
      adAnalytics: { totalViews: 0, rewardedCompletions: 0, failedCompletions: 0, revenueEstimate: 0, rpm: 0 }
    };
  });
  // v22: compute the initial route ONCE from the cached animes (double-parse
  // of the localStorage cache is fine — it happens a single time at mount).
  const [initialRoute0] = useState(() => {
    let cachedAnimes: Anime[] = [];
    try {
      const cached = localStorage.getItem("anisaw:data-cache");
      const parsed = cached ? JSON.parse(cached) as AppData : null;
      if (parsed && Array.isArray(parsed.animes)) cachedAnimes = parsed.animes;
    } catch { /* fall back to empty */ }
    return initialRouteFromPath(cachedAnimes);
  });
  const [page, setPage] = useState<Page>(initialRoute0.page);
  const [activeId, setActiveId] = useState(initialRoute0.activeId);
  const [articleId, setArticleId] = useState("");
  // v22: initialize watchIds + resumeTime from the cached-data route so a
  // refresh on /watch/<slug> lands straight back in the player (no home flash).
  const [watchIds, setWatchIds] = useState({ animeId: initialRoute0.watchAnimeId, episodeId: initialRoute0.watchEpisodeId });
  // v15: resume-time state. When the user starts/resumes an anime, we read
  // the resume cookie (anisaw_resume_<animeId>) and store the saved playback
  // time here. The Watch component reads this prop on mount and seeks the
  // iframe to that time via postMessage (best-effort).
  const [resumeTime, setResumeTime] = useState<number>(initialRoute0.resumeTime);
  const [modal, setModal] = useState<Modal>(null);
  // v12.4: Initialize sessionUserId SYNCHRONOUSLY from localStorage so the
  // user is logged in from the very first render — no "login" flash on refresh.
  // The async verifySession() call later confirms the token is still valid.
  const [sessionUserId, setSessionUserId] = useState<string | null>(() => {
    try {
      const session = getSession();
      return session?.userId ?? null;
    } catch { return null; }
  });
  const [search, setSearch] = useState("");
  const [profileTab, setProfileTab] = useState<"watching" | "toWatch" | "watched">("watching");
  const [message, setRawMessage] = useState("");
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [animeToSave, setAnimeToSave] = useState("");
  const [smartSearchOpen, setSmartSearchOpen] = useState(false);
  // v16 FIX: Track whether the initial data fetch from the server has
  // completed. While this is true AND animes is empty, we show a minimal
  // loading indicator instead of "No anime added yet" — that empty-state
  // message was misleading during the brief loading window on first visit
  // (or when the cache was empty/stale).
  const [isInitialLoading, setIsInitialLoading] = useState<boolean>(() => {
    try {
      const cached = localStorage.getItem("anisaw:data-cache");
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && Array.isArray(parsed.animes) && parsed.animes.length > 0) {
          return false; // We have cached anime — no need to show a loader
        }
      }
    } catch {}
    return true; // No cache or empty cache — show loader until server responds
  });

  useEffect(() => {
    fetchAppData().then(async (result) => {
      setData(result.data);
      setIsInitialLoading(false);
      dataStaleRef.current = result.stale;
      setDataStale(result.stale);
      // v13: Update the localStorage cache so the next page load is instant.
      // fetchAppData() already calls writeCache() internally, but we also write
      // here as a safety net.
      try {
        localStorage.setItem("anisaw:data-cache", JSON.stringify(result.data));
      } catch { /* ignore quota errors */ }
      const loaded = result.data;
      // v13: Verify persistent session. If the server can't be reached OR the
      // session lookup fails for any reason, KEEP the existing sessionUserId
      // (which was initialised from localStorage) instead of clearing it.
      // This fixes "no account" on refresh — the user stays logged in even
      // if the DB has a transient hiccup. If the server explicitly says the
      // token is invalid, we fall back to legacy session, and only clear if
      // that's also gone.
      let sessionUser: { id: string; email: string; username: string; role: string } | null = null;
      try {
        sessionUser = await verifySession();
      } catch {
        sessionUser = null;
      }
      if (sessionUser) {
        setSessionUserId(sessionUser.id);
      } else {
        // Fall back to legacy session (just userId in localStorage, no token).
        const legacy = getSession();
        if (legacy?.userId && loaded.users.some((u) => u.id === legacy.userId)) {
          setSessionUserId(legacy.userId);
        } else if (legacy?.userId) {
          // v13: User has a localStorage session but the user isn't in the
          // loaded data. This can happen during a transient DB issue. KEEP
          // the sessionUserId so the user doesn't get logged out — they'll
          // see their account again once the DB is back.
          setSessionUserId(legacy.userId);
        } else {
          setSessionUserId(null);
        }
      }
      const sharedCollection = new URLSearchParams(window.location.search).get("collection");
      const path = window.location.pathname;
      const findAnimeBySlug = (value: string) => loaded.animes.find((anime) => animeMatchesSlug(anime, value));
      // v16 FIX: domain.com and domain.com/home are BOTH home. If someone
      // visits /home directly (old bookmark), redirect to / so the URL bar
      // shows the clean root URL.
      if (path === "/home") {
        window.history.replaceState(null, "", "/");
        setPage("home");
      } else if (path === "/") {
        setPage("home");
      }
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
        // Short watch URL: /watch/{slug}. Pick the first episode of the
        // anime by default (or the user's saved-progress episode if they
        // have one in their watch history).
        const rawAnimeSlug = path.split("/")[2] || "";
        const anime = findAnimeBySlug(rawAnimeSlug);
        const allEps = anime?.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes) ?? [];
        // v15: Prefer the resume cookie FIRST (it has the most-recent
        // season+episode+time), then fall back to watchHistory, then
        // to episode 1. This implements the "close at mid → reopen
        // same anime → resume" behavior the user asked for.
        let resumeEpisode: Episode | undefined;
        let resumeTimeFromCookie = 0;
        if (anime) {
          const cookie = getResumeCookie(anime.id);
          if (cookie && cookie.episodeId) {
            const found = allEps.find((e) => e.id === cookie.episodeId);
            if (found) {
              resumeEpisode = found;
              resumeTimeFromCookie = cookie.time || 0;
            }
          }
        }
        if (!resumeEpisode) {
          const historyEps = (loaded.users.find((u) => u.id === (sessionUser?.id ?? getSession()?.userId))?.watchHistory ?? [])
            .filter((item) => item.animeId === anime?.id)
            .map((item) => item.episodeId);
          resumeEpisode = historyEps.map((id) => allEps.find((e) => e.id === id)).find(Boolean);
        }
        const episode = resumeEpisode ?? allEps[0];
        if (anime && episode) {
          setWatchIds({ animeId: anime.id, episodeId: episode.id });
          setResumeTime(resumeTimeFromCookie);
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

  // ─── v26: BROWSER BACK / FORWARD SYNC ─────────────────────────────────
  // The app pushes history entries via go() but never LISTENED to popstate,
  // so pressing Back changed the URL while the visible page stayed on the
  // old screen. This effect resolves window.location with the SAME rules as
  // the initial route effect and updates the React state — no pushState, no
  // full-page reload. Forward navigation works identically.
  useEffect(() => {
    const onPopState = () => {
      const path = window.location.pathname;
      const animes = data?.animes ?? [];
      const findAnimeBySlug = (value: string) => animes.find((anime) => animeMatchesSlug(anime, value));
      if (path === "/home" || path === "/") {
        setPage("home");
      } else if (path === "/catalog") {
        setPage("catalog");
      } else if (path === "/news") {
        setPage("news");
      } else if (path === "/collections" || path === "/collection") {
        setPage("collections");
      } else if (path === "/admin" || path.startsWith("/admin/")) {
        setPage("admin");
        // Re-sync the admin's inner tab with the URL (Back from
        // /admin/user → /admin must land on the dashboard tab).
        window.dispatchEvent(new CustomEvent("anisaw:popstate", { detail: { path } }));
      } else if (path.startsWith("/profile/")) {
        setActiveId(decodeURIComponent(path.split("/").pop() || "").replace(/^@/, ""));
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
        const rawAnimeSlug = decodeURIComponent(path.split("/")[2] || "");
        const anime = findAnimeBySlug(rawAnimeSlug);
        const allEps = anime?.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes) ?? [];
        // Same episode preference chain as the initial route: resume cookie
        // → watch history → episode 1.
        let episode: Episode | undefined;
        let resumeTimeFromCookie = 0;
        if (anime) {
          const cookie = getResumeCookie(anime.id);
          if (cookie?.episodeId) {
            const found = allEps.find((e) => e.id === cookie.episodeId);
            if (found) { episode = found; resumeTimeFromCookie = cookie.time || 0; }
          }
        }
        if (!episode) {
          const uid = sessionUserId ?? getSession()?.userId;
          const histIds = (data?.users.find((u) => u.id === uid)?.watchHistory ?? [])
            .filter((item) => item.animeId === anime?.id)
            .map((item) => item.episodeId);
          episode = histIds.map((id) => allEps.find((e) => e.id === id)).find(Boolean);
        }
        if (anime && (episode ?? allEps[0])) {
          setWatchIds({ animeId: anime.id, episodeId: (episode ?? allEps[0]).id });
          setResumeTime(resumeTimeFromCookie);
          setPage("watch");
        } else {
          setPage("error");
        }
      } else if (path === "/terms") {
        setPage("terms");
      } else if (path === "/sitemap") {
        setPage("sitemap");
      } else {
        const anime = findAnimeBySlug(path.slice(1));
        if (anime) {
          setActiveId(animeSlug(anime));
          setPage("anime");
        } else {
          setPage("error");
        }
      }
      // Leaving any page via history closes open modals + the admin tab
      // state stays URL-driven.
      setModal(null);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [data, sessionUserId]);

  useEffect(() => {
    if (!data) return;
    document.title = data.settings.siteName || "Anisaw";
    // v26 THEME ENGINE: one shared call applies every theme field (accent,
    // button, text, nav active, nav background + opacity) as CSS vars.
    applyThemeVars(data.settings);
    // v24: PWA top bar / status-bar color is ALWAYS dark (#0a0a0a) to match
    // the website's dark theme, regardless of the user-chosen accent color.
    // The accent color affects buttons/links/etc. but NOT the OS chrome.
    document.querySelector("meta[name='theme-color']")?.setAttribute("content", "#0a0a0a");

    // ─── v18.6: Favicon / icon link rewrite (SIMPLIFIED) ──────────────
    //
    // v18.5 had FOUR separate <link rel="icon"> elements per render (one
    // per "size" hint), each href'd through withCacheBust() which appended
    // a fresh v=Date.now() on EVERY render. That generated a brand-new URL
    // on every render, which:
    //   • Forced the browser to make a new HTTP request for the favicon on
    //     every render (wasteful — favicons are small but the request
    //     volume is high, especially on settings change).
    //   • Caused the tab icon to flicker as the browser re-decoded each
    //     new URL.
    //   • DID actually bypass both HTTP cache and SW cache (because each
    //     URL was unique) — but at the cost of constant re-fetches.
    //
    // v18.6 replaces this with a SINGLE authoritative <link rel="icon">.
    // The href is the URL exactly as stored in settings — the server already
    // appends ?v=<upload-timestamp> on every upload, so the URL changes
    // ONLY when the admin actually uploads a new favicon. Combined with:
    //   • Server's Cache-Control: no-cache, must-revalidate on /favicon.ico
    //   • SW's network-first fetch handler for brand assets (see sw.js)
    //   • SW's brand-asset cache eviction on activate (see sw.js)
    // this guarantees: after the admin uploads a new favicon, the very
    // next page load fetches the new bytes from the network. No stale
    // favicon possible.
    const settingsFavicon = data.settings.faviconUrl || "";
    const settingsAppIcon = data.settings.appIconUrl || "";
    // The customIcon is the URL stored in settings — either "/favicon.ico?v=..."
    // (uploaded favicon, mirrored to PWA) or "/pwa-icon.svg?v=..." (separate
    // PWA icon) or "" (no custom asset → fall back to static defaults).
    const customIcon = settingsAppIcon || settingsFavicon;

    // Remove every existing icon link (icon, shortcut icon, apple-touch-icon,
    // mask-icon, fluid-icon) so no stale default remains. We do this on
    // every settings change so a removed favicon restores the default.
    const head = document.head;
    head.querySelectorAll(
      "link[rel='icon'], link[rel='shortcut icon'], link[rel='apple-touch-icon'], link[rel='apple-touch-icon-precomposed'], link[rel='mask-icon'], link[rel='fluid-icon']"
    ).forEach((el) => el.remove());

    // Resolve the canonical favicon URL.
    //   • customIcon = "/favicon.ico?v=12345"  → use as-is (the ?v= query
    //     is the cache-bust that changes only when the admin uploads).
    //   • customIcon = "/pwa-icon.svg?v=12345" → use as-is for the icon.
    //   • customIcon = "" (no upload yet)      → fall back to the static
    //     default /favicon.ico. We add a stable cache-bust (?v=initial)
    //     so the SW fetch handler sees a normal-looking URL.
    let iconHref;
    let iconType;
    let maskIconHref;
    let maskIconColor = data.settings.accentColor || "#4ade80";
    if (customIcon) {
      const isSvg = /\.svg(\?|$|#)/i.test(customIcon);
      if (isSvg) {
        iconHref = customIcon;
        iconType = "image/svg+xml";
        maskIconHref = customIcon;
      } else {
        // ICO or PNG — the server stores "/favicon.ico?v=..." for favicons.
        iconHref = customIcon;
        iconType = /\.png(\?|$|#)/i.test(customIcon) ? "image/png" : "image/x-icon";
        // For raster favicons, also reference /favicon.ico as a mask-icon
        // fallback. mask-icon is SVG-only in Safari, so we use the static
        // pwa-icon.svg (which the server also keeps in sync).
        maskIconHref = "/pwa-icon.svg";
      }
    } else {
      // No custom favicon — use the default static files. The SW fetch
      // handler is network-first for brand assets, so these always
      // reflect the latest server-side state.
      iconHref = "/favicon.ico";
      iconType = "image/x-icon";
      maskIconHref = "/pwa-icon.svg";
    }

    // SINGLE authoritative <link rel="icon"> element. Type is set so the
    // browser doesn't have to probe the bytes. No sizes attribute — we
    // let the browser pick the size (the ICO file itself declares its
    // dimension via the directory entry).
    const iconLink = document.createElement("link");
    iconLink.rel = "icon";
    iconLink.type = iconType;
    iconLink.href = iconHref;
    head.appendChild(iconLink);

    // Apple-touch-icon (iOS home-screen). The server keeps
    // /apple-touch-icon.png in sync with the favicon, so a single URL
    // covers all cases. We add the stable iconHref's ?v= query if present
    // so iOS fetches the same version the browser tab is showing.
    const appleTouchHref = "/apple-touch-icon.png" + (iconHref.includes("?") ? "?" + iconHref.split("?")[1] : "");
    const appleLink = document.createElement("link");
    appleLink.rel = "apple-touch-icon";
    appleLink.href = appleTouchHref;
    head.appendChild(appleLink);

    // mask-icon (Safari pinned-tab). SVG-only; use /pwa-icon.svg.
    const maskLink = document.createElement("link");
    maskLink.rel = "mask-icon";
    maskLink.href = maskIconHref;
    maskLink.setAttribute("color", maskIconColor);
    head.appendChild(maskLink);

    // ─── v18.6: PWA manifest link ─────────────────────────────────────
    // PRODUCTION: the server route at /manifest.webmanifest (see
    // server/index.js → buildManifest()) serves a dynamic manifest based
    // on live site settings. The browser fetches that URL and gets the
    // custom favicon as the install icon.
    //
    // DEV (vite on :5173): vite serves the STATIC public/manifest.webmanifest
    // which references /favicon.ico, /pwa-icon.svg, /apple-touch-icon.png
    // directly. When the admin uploads a brand asset, the server writes
    // the file to public/ — Vite immediately serves the new file at the
    // same URL.
    //
    // The static URL is stable; the server sets
    // Cache-Control: no-cache, must-revalidate on it, AND the SW bypasses
    // the cache for /manifest.webmanifest (see sw.js fetch handler).
    const manifestLink = head.querySelector<HTMLLinkElement>("link[rel='manifest']");
    if (manifestLink) {
      const staticUrl = "/manifest.webmanifest";
      if (manifestLink.getAttribute("href") !== staticUrl) {
        manifestLink.setAttribute("href", staticUrl);
      }
    }

    if (data.settings.siteName) {
      document.title = `${data.settings.siteName} - Anime Streaming`;
      const appleTitleMeta = document.querySelector("meta[name='apple-mobile-web-app-title']");
      appleTitleMeta?.setAttribute("content", data.settings.siteName);
      const appNameMeta = document.querySelector("meta[name='application-name']");
      appNameMeta?.setAttribute("content", data.settings.siteName);
    }

    // v18.6: Tell the service worker to evict any cached brand-asset
    // entries. The SW's brand-asset fetch handler is already network-first,
    // so this isn't strictly required — but it's a belt-and-braces
    // guarantee that the SW won't serve a stale favicon right after the
    // admin uploads a new one. We do this whenever the favicon/app-icon
    // URL changes (which is the only time the cache could be stale).
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      navigator.serviceWorker?.controller?.postMessage?.("CLEAR_BRAND_ASSET_CACHE");
      // Also ask the SW to update itself — this triggers sw.js re-fetch,
      // which (because we bumped CACHE_VERSION to v18.6) causes the SW to
      // activate and clean up old caches on the very next page focus.
      navigator.serviceWorker?.getRegistration?.()
        .then((registration) => registration?.update())
        .catch(() => { /* non-fatal */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    data?.settings.faviconUrl,
    data?.settings.appIconUrl,
    data?.settings.siteName,
    data?.settings.accentColor
  ]);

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
  const [toastCopied, setToastCopied] = useState(false);
  // v25: while the pointer is over the toast (or text is selected) the
  // auto-dismiss timer is paused — the user is reading or copying it.
  const toastHoverRef = useRef(false);
  const setMessage = (value: string) => {
    if (!value) { setRawMessage(""); return; }
    setRawMessage(value);
    setToastCopied(false);
    setToastId((n) => n + 1);
  };

  // Global logout confirmation. When any "LogOut" button is clicked we set
  // this to true and render a small "Are you sure?" modal. The actual
  // logout happens in doLogout() when the user clicks Confirm.
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    if (!message) return;
    // v25 TOAST RULES (user request): clicking the popup must NOT make it
    // disappear, and the text inside must be selectable/copyable. It only
    // auto-dismisses after 8s — and even that pauses while hovered.
    const timer = window.setTimeout(() => {
      if (toastHoverRef.current) return; // hovered — retry shortly
      setRawMessage("");
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [message, toastId]);

  const toastIsError = /wrong|failed|fail|canceled|cancelled|locked|early|error|invalid|cannot|denied|not authenticated|not found|too many|rate limit|too large|upgrade required/i.test(message);

  // DATA-INTEGRITY RELEASE: pages that don't receive setMessage as a prop
  // (UsersAdmin, NewsAdmin, ApiAdmin, SponsorAdmin, Collections) surface
  // deletion errors through this window event. One listener in App turns
  // them into the standard toast.
  useEffect(() => {
    const onToast = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (detail) setMessage(detail);
    };
    window.addEventListener("anisaw:toast", onToast);
    return () => window.removeEventListener("anisaw:toast", onToast);
  }, []);

  const currentUser = useMemo(() => data?.users.find((u) => u.id === sessionUserId) ?? null, [data, sessionUserId]);
  const isAdmin = canUseAdmin(currentUser?.role);

  // v24 STALE-REFRESH GUARD: a refresh response that was fetched BEFORE a
  // save completed must NEVER overwrite the saved state — that race was the
  // "website forgets what I saved" bug. We track a save sequence number and
  // in-flight saves; refreshData() discards its result when a save started or
  // finished after the refresh began.
  const saveSeqRef = useRef(0);
  const inFlightSavesRef = useRef(0);
  // DATA-INTEGRITY RELEASE: while the current data is STALE (server
  // unreachable → localStorage cache shown), destructive full-state saves
  // are BLOCKED. This is the fix for "an unavailable server caused an
  // automatic destructive save": the old flow happily POSTed the stale
  // cache the moment any component called commit().
  const dataStaleRef = useRef(false);
  const [dataStale, setDataStale] = useState(false);

  function commit(next: AppData): Promise<{ ok: boolean; bytes?: number; error?: string; conflict?: boolean; authRequired?: boolean }> {
    // NEVER save while our state came from the offline cache — the payload
    // would be a stale full snapshot (the exact "accounts/anime wiped"
    // failure mode). The user must reconnect first.
    if (dataStaleRef.current) {
      setMessage("Can't save right now — the server connection was lost. Reconnect and try again.");
      return Promise.resolve({ ok: false, error: "stale data — save blocked" });
    }
    saveSeqRef.current += 1;
    inFlightSavesRef.current += 1;
    setData(next);
    // v12.2: Update localStorage cache so the next page load shows this data instantly.
    try { localStorage.setItem("anisaw:data-cache", JSON.stringify(next)); } catch { /* quota */ }
    // DATA-INTEGRITY RELEASE: declare exactly which rows changed vs the last
    // server-confirmed snapshot. The server rejects (409) when any declared
    // row was modified by someone else in the meantime — the optimistic-
    // concurrency fix for "stale browser state overwrites newer server state".
    const changes = diffData(next, getLastSynced());
    const savePromise = saveData(next, changes).finally(() => {
      inFlightSavesRef.current -= 1;
    });
    // v15 FIX: Show a toast if the save fails so the user knows their
    // changes weren't persisted to data.db. Previously, save failures were
    // silent — the UI showed the new data, but on refresh it was gone
    // because the DB never received it.
    savePromise.then((result) => {
      if (result.ok) {
        // The server accepted the write: this snapshot is now confirmed.
        markSynced(next);
        if (result.currentVersion !== undefined || (result as any).version) {
          try { localStorage.setItem("anisaw:data-version", String((result as any).version ?? "")); } catch { /* quota */ }
        }
        return;
      }
      if (result.conflict) {
        // 409: newer data exists on the server. Discard our stale view,
        // pull the fresh state, and tell the user to re-apply their change.
        setMessage("Someone else changed this data. Latest version loaded — please retry your change.");
        refreshData().catch(() => {});
      } else if (result.authRequired) {
        setMessage("Your session expired — please log in again to save changes.");
      } else {
        setMessage(`Save failed: ${result.error || "unknown error"}${result.partial ? " (partially written — retrying is safe)" : ""}`);
      }
    });
    return savePromise;
  }

  // v15 FIX: refreshData() re-fetches the full AppData from the server.
  // Used after background operations (Auto Add Anime, scraper) that modify
  // data.db directly without going through commit(). Without this, the
  // frontend shows stale data until the user manually refreshes the page.
  // v24: results older than the latest save are DISCARDED (see commit above).
  // DATA-INTEGRITY RELEASE: version-aware — when the server reports
  // "unchanged since your version" nothing is re-rendered (the polling
  // fast-path), and a STALE (cache) response never marks the data fresh.
  const refreshDataRef = useRef<() => Promise<void>>(async () => {});
  async function refreshData() {
    const seqAtStart = saveSeqRef.current;
    try {
      const result = await fetchAppData();
      if (saveSeqRef.current !== seqAtStart || inFlightSavesRef.current > 0) {
        return; // a save happened while this refresh was in flight — stale
      }
      if (result.unchanged) {
        // v27.2 COUNT-CONSISTENCY: the server says "nothing changed since
        // version V", but OUR in-memory state may still be older than the
        // cached snapshot another tab refreshed (the data-version key in
        // localStorage is SHARED per origin, so tab B updating it makes tab
        // A's polls answer "unchanged" forever while A's state is stale).
        // Adopt the (server-confirmed) cached snapshot when it differs, so
        // every screen converges on the same authoritative database state.
        if (result.data && data) {
          const aCount = (result.data.animes ?? []).length;
          const bCount = (data.animes ?? []).length;
          const uCountA = (result.data.users ?? []).length;
          const uCountB = (data.users ?? []).length;
          if (aCount !== bCount || uCountA !== uCountB) {
            setData(result.data);
            try { localStorage.setItem("anisaw:data-cache", JSON.stringify(result.data)); } catch { /* quota */ }
          }
        }
        return; // nothing changed server-side
      }
      setData(result.data);
      dataStaleRef.current = result.stale;
      setDataStale(result.stale);
      try { localStorage.setItem("anisaw:data-cache", JSON.stringify(result.data)); } catch { /* quota */ }
    } catch (err) {
      console.warn("refreshData failed:", err);
    }
  }
  refreshDataRef.current = refreshData;

  // v16 FIX: Global auto-refresh while the Auto Add Anime background importer
  // is running.  Even if the user is NOT on the Auto Add admin page (e.g.
  // they're on Home, Catalog, or the Anime List), this polls /api/auto-add/status
  // every 5 seconds and refreshes the full AppData if the importer is running.
  // This means newly imported anime appear on Home/Catalog/Admin INSTANTLY
  // without the user needing to refresh the page.
  //
  // v24 FIX: only refresh when the importer has actually ADDED something.
  //
  // DATA-INTEGRITY RELEASE (mobile performance):
  //   • hidden tabs skip polling entirely (document.hidden) — no background
  //     battery/bandwidth drain on mobile;
  //   • import-growth refreshes are throttled to one every 20s (the old code
  //     re-fetched the FULL database every 5s during imports — the exact
  //     "excessive full-database fetching and polling" bug);
  //   • the status endpoint also reports the server data version, so the
  //     refresh itself is a no-op when nothing actually changed.
  useEffect(() => {
    let cancelled = false;
    let lastLibraryCount: number | null = null;
    let lastRunning: boolean = false;
    let lastGrowthRefresh = 0;
    const poll = async () => {
      if (typeof document !== "undefined" && document.hidden) return; // hidden tab — skip
      try {
        const r = await fetch("/api/auto-add/status", { cache: "no-store" });
        if (!r.ok) return;
        const json = await r.json() as { ok: boolean; state?: { running?: boolean; phase?: string }; libraryCount?: number | null; version?: string | null };
        if (cancelled) return;
        const running = Boolean(json.ok && json.state?.running);
        const count = typeof json.libraryCount === "number" ? json.libraryCount : null;
        // v27.2: the status endpoint also reports the server's DATA VERSION.
        // When it differs from the version this tab last confirmed, some OTHER
        // screen / tab / device changed the database (not just the importer
        // growing the library) — refresh so every screen shows the same
        // authoritative state.
        const serverVersion = typeof json.version === "string" ? json.version : null;
        const localVersion = getDataVersion();
        const versionChanged = serverVersion != null && localVersion != null && serverVersion !== localVersion;
        // A SHRINKING library count is also a change (deletions from another
        // tab/device) — the old check only refreshed on GROWTH, so a delete
        // left every other screen showing deleted anime until a manual reload.
        const libraryChanged = count !== null && lastLibraryCount !== null && count !== lastLibraryCount;
        // Refresh when the importer added something new…
        const libraryGrew = count !== null && lastLibraryCount !== null && count > lastLibraryCount;
        // …or when the run just finished (final state sync).
        const runFinished = lastRunning && !running;
        if (versionChanged || libraryGrew || libraryChanged || runFinished) {
          const now = Date.now();
          // Throttle growth-driven full refreshes to one per 20s. A completed
          // run always refreshes immediately (it happens once).
          if (runFinished || now - lastGrowthRefresh > 20_000) {
            lastGrowthRefresh = now;
            await refreshData();
          }
        }
        lastLibraryCount = count;
        lastRunning = running;
      } catch {
        // Server unreachable — non-fatal, will retry next interval
      }
    };
    // Poll every 5 seconds. The status call is a single SELECT COUNT(*) on
    // the server — the heavy /api/data fetch only happens when something
    // actually changed.
    const interval = setInterval(poll, 5000);
    // Refresh immediately when the tab becomes visible again.
    const onVisible = () => { if (!document.hidden) poll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { cancelled = true; clearInterval(interval); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  // v26: push a history entry, but REPLACE instead of push when the target
  // path is already the current URL — clicking the same nav tab or brand
  // while on the page no longer stacks duplicate entries (Back used to
  // need one click per redundant push).
  const pushPath = (path: string) => {
    if (window.location.pathname === path) window.history.replaceState(null, "", path);
    else window.history.pushState(null, "", path);
  };

  function go(next: Page, id = "") {
    setPage(next);
    if (id) {
      if (next === "article") setArticleId(id);
      else setActiveId(id);
    }
    const path = next === "home" ? "/"
      : next === "anime" && id ? `/${encodeURIComponent(animeSlug(data?.animes.find((anime) => anime.id === id || animeMatchesSlug(anime, id)) ?? ({ id, title: id } as Anime)))}`
      : next === "collectionView" && id ? `/collection/${encodeURIComponent(id)}`
      : next === "collections" ? "/collection"
      : next === "profile" && id ? `/profile/${encodeURIComponent(id)}`
      : next === "profile" ? "/profile"
      : next === "terms" ? "/terms"
      : next === "sitemap" ? "/sitemap"
      : next === "error" ? window.location.pathname
      : `/${next}`;
    pushPath(path);
    window.scrollTo(0, 0);
  }

  async function login(email: string, password: string, rememberMe = false, totp = "") {
    if (!data) return;
    const hash = await sha256(password);
    // v12+: prefer server-side persistent session. Records the device,
    // mints a token, stores it in localStorage, AND tells the server to
    // set the anisaw_session HttpOnly cookie. Falls back to the legacy
    // in-memory check if the server is unreachable.
    //
    // v15: `rememberMe` is forwarded to /api/auth/login so the server
    // can pick the right cookie Max-Age (30 days when checked, 7 days
    // otherwise). Both options keep the user logged in across browser
    // restarts — "Remember me" just makes the cookie last longer.
    //
    // v27.2: `totp` (the 6-digit authenticator code) is verified by the
    // SERVER against the stored secret — the browser never sees the
    // secret anymore.
    const result = await loginPersistent(email, hash, rememberMe, totp);
    if (result.ok) {
      // loginPersistent() already stored the token in localStorage via setSession().
      // We only need to update the React state here.
      setSessionUserId(result.user.id);
      setModal(null);
      setMessage(rememberMe ? "Logged in. Session remembered for 30 days." : "Logged in.");
      return;
    }
    if ((result as { twoFactorRequired?: boolean }).twoFactorRequired) {
      // Surface the server's 2FA challenge to the login form (AuthModal
      // reacts to this by showing the authenticator-code field). The shape
      // is { twoFactorRequired: true, error } — callers check for it before
      // treating the value as a plain error string.
      return { twoFactorRequired: true as const, error: result.error || "Enter your authenticator code." };
    }
    // DATA-INTEGRITY RELEASE: the legacy offline "compare the cached password
    // hash locally" fallback is GONE. The server no longer sends password
    // hashes to browsers (they were readable by anyone via GET /api/data and
    // localStorage), so an offline comparison is impossible by design. When
    // the server is unreachable we show a clear message instead of a fake
    // logged-in state — and a not-logged-in user cannot trigger saves.
    setMessage(result.error || "Email or password is wrong.");
    return result.error || "Email or password is wrong.";
  }

  async function signup(email: string, username: string, password: string, fullName = "") {
    if (!data) return;
    const cleanUsername = username.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setMessage("Please enter a valid email.");
      return "Please enter a valid email.";
    }
    if (password.length < 8) {
      setMessage("Password needs at least 8 characters.");
      return "Password needs at least 8 characters.";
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
    // DATA-INTEGRITY RELEASE: account creation goes through the server-side
    // /api/auth/signup endpoint, which enforces email/username uniqueness
    // ATOMICALLY (database UNIQUE constraints) and applies the founder rule
    // (first two accounts) inside the same transaction as the INSERT. The
    // old client-side path had two races:
    //   - two browsers signing up concurrently with the same email both
    //     passed the check above and one commit then failed the whole save;
    //   - two concurrent first signups BOTH read users.length < 2 and both
    //     claimed the founder role.
    try {
      const r = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          username: cleanUsername,
          passwordHash: await sha256(password),
          fullName,
          fingerprint: getDeviceFingerprint(),
          userAgent: navigator.userAgent,
        }),
      });
      const json = await r.json() as { ok: boolean; error?: string; token?: string; user?: { id: string; email: string; username: string; role: string } };
      if (!json.ok || !json.user) {
        const msg = json.error || "Sign up failed.";
        setMessage(msg);
        return msg;
      }
      setSession({ userId: json.user.id, token: json.token ?? "", fingerprint: getDeviceFingerprint(), rememberMe: false });
      setSessionUserId(json.user.id);
      setModal(null);
      const isFounder = json.user.role === "founder";
      setMessage(isFounder ? "Account created. You are a founder of this site." : "Account created successfully.");
      // Pull the fresh server state (includes the new account + role) —
      // never optimistically fabricate the user row client-side.
      refreshData().catch(() => {});
      return;
    } catch (err: any) {
      const msg = err?.message || "Could not reach the server. Please try again.";
      setMessage(msg);
      return msg;
    }
  }

  function logout() {
    // Open the confirmation modal instead of logging out immediately.
    // Every UI surface that calls logout() — the Nav avatar menu, the
    // Profile page, and both "LogOut" buttons in Settings — goes through
    // this single function, so this is the one place to gate the action.
    setConfirmLogout(true);
  }
  function doLogout() {
    logoutPersistent();
    setSessionUserId(null);
    setSession(null);
    // DATA-INTEGRITY RELEASE: wipe the cached AppData on logout so a
    // subsequent user of the same browser can never see the previous
    // session's admin-scoped view (apiKeys/audit logs) from localStorage.
    clearCache();
    setConfirmLogout(false);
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
    // v15: PWA install handler — works on Chrome / Edge / Android / desktop
    // via the deferred `beforeinstallprompt` event. On iOS Safari there is
    // no such event, so we detect iOS and show a one-time instruction toast
    // telling the user to use Share → Add to Home Screen.
    if (installPrompt) {
      try {
        await installPrompt.prompt();
        const choice = await installPrompt.userChoice;
        setInstallPrompt(null);
        setMessage(choice.outcome === "accepted" ? "App install started." : "Install canceled.");
      } catch {
        setMessage("Install was blocked by the browser. Try again from the browser menu (⋮ or ⌘).");
      }
      return;
    }
    // No deferred prompt — detect iOS Safari and show instructions.
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || (navigator as any).standalone === true;
    if (isIOS && !isStandalone) {
      setMessage("On iOS: tap the Share icon (⎋) at the bottom of Safari, then choose \"Add to Home Screen\" to install Anisaw.");
      return;
    }
    if (isStandalone) {
      setMessage("Anisaw is already installed — you're running the app right now.");
      return;
    }
    setMessage("Install is available from your browser menu (⋮ or ⌘) → \"Install Anisaw\" / \"Add to Home Screen\".");
  }

  function openSaveCollection(animeId: string) {
    if (!currentUser) return setModal("login");
    setAnimeToSave(animeId);
    setModal("saveCollection");
  }

  // v12.3: NO loading screen. The page renders immediately with cached or
  // default data. `data` is always an AppData object (never null).

  // v27.2: the catalog still receives a client-side title filter for its
  // inline filter bar (instant local feedback); the navbar smart search has
  // its own server-backed results.
  const filtered = search.trim()
    ? data.animes.filter((a) => a.title.toLowerCase().includes(search.toLowerCase()))
    : data.animes;
  // v27.2 SMART SEARCH: the navbar search now queries the SERVER's
  // /api/search endpoint (debounced 250ms) instead of a local title-substring
  // filter. That is what makes “jjk” find Jujutsu Kaisen (initials matching)
  // and “Gojo”/“Yuji”/“Satoru” find it through the characters stored on the
  // row — plus external AniList hits for titles not yet in the library.
  // A network/DB error is shown as an error state — never as “no results”.
  const [smartSearchResults, setSmartSearchResults] = useState<SmartSearchResults | null>(null);
  useEffect(() => {
    const q = search.trim();
    if (!q) { setSmartSearchResults(null); return; }
    let cancelled = false;
    setSmartSearchResults((prev) => (prev && prev.local.length + prev.external.length > 0 ? { ...prev, loading: true } : { loading: true, local: [], external: [] }));
    const timer = window.setTimeout(async () => {
      try {
        const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { cache: "no-store" });
        if (!r.ok) throw new Error(r.status === 429 ? "Too many searches — slow down a moment." : "Search is unavailable right now.");
        const json = await r.json() as { ok: boolean; local?: SmartSearchEntry[]; external?: SmartSearchEntry[]; error?: string };
        if (cancelled) return;
        if (!json.ok) throw new Error(json.error || "Search failed.");
        setSmartSearchResults({ loading: false, local: json.local ?? [], external: json.external ?? [] });
      } catch (err: any) {
        if (cancelled) return;
        setSmartSearchResults({ loading: false, local: [], external: [], error: err?.message || "Search failed." });
      }
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [search]);
  // v27.2: the Import button on an EXTERNAL search hit routes through the
  // EXISTING admin import action (background Ani Ai import) — the search
  // itself never writes to the database.
  const importExternalTitle = useCallback(async (title: string) => {
    try {
      const r = await fetch("/api/auto-add/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, background: true }),
      });
      const json = await r.json() as { ok: boolean; error?: string; message?: string };
      setMessage(json.ok ? (json.message || `Importing “${title}” in the background.`) : (json.error || "Import failed."));
    } catch {
      setMessage("Import failed — the server could not be reached.");
    }
  }, []);
  const activeAnime = data.animes.find((a) => animeMatchesSlug(a, activeId));
  const watchAnime = data.animes.find((a) => a.id === watchIds.animeId);
  const watchEpisode = watchAnime?.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((e) => e.id === watchIds.episodeId);
  const activeArticle = data.news.find((n) => n.id === articleId) ?? data.news[0];
  const profileUser = page === "profile" && activeId ? data.users.find((user) => [user.username, user.customId].filter(Boolean).some((value) => value!.toLowerCase() === activeId.toLowerCase())) ?? currentUser : currentUser;
  const activeCollection = data.collections.find((collection) => collection.id === activeId);

  return (
    <>
      <SponsorOverlay sponsors={data.sponsors || []} disabled={page === "admin"} />
      {/* v25: custom PWA title bar — logo + name on the left, the OS window
          buttons (minimize / maximize-restore / close) on the right. Only
          renders in window-controls-overlay mode (installed app). */}
      <PwaTitleBar settings={data.settings} go={go} />
      <Nav page={page} go={go} search={search} setSearch={setSearch} smartResults={smartSearchResults} smartSearchOpen={smartSearchOpen} setSmartSearchOpen={setSmartSearchOpen} user={currentUser} settings={data.settings} installApp={installApp} openModal={setModal} logout={logout} onImportExternal={importExternalTitle} />
      {message && (
        <div
          key={toastId}
          className={`toast ${toastIsError ? "error" : "success"} toast-copyable`}
          role="status"
          onMouseEnter={() => { toastHoverRef.current = true; }}
          onMouseLeave={() => { toastHoverRef.current = false; }}
        >
          <span className="toast-text">{message}</span>
          <span className="toast-actions">
            <button
              className="toast-copy"
              onClick={async () => {
                try { await navigator.clipboard.writeText(message); } catch { /* clipboard unavailable */ }
                setToastCopied(true);
              }}
              title="Copy the text in this popup"
            >{toastCopied ? "Copied!" : "Copy"}</button>
            <button className="toast-close" onClick={() => setRawMessage("")} aria-label="Close notification">×</button>
          </span>
        </div>
      )}
      {/* v25 HERO UNDER NAV: on the home page the hero banner starts at y=0
          and passes THROUGH the (transparent) navbar — see styles.css. */}
      <main className={page === "home" ? "hero-under-nav" : undefined}>
        {/* v27.2 CODE SPLITTING: lazy route chunks render inside this single
            Suspense boundary — a tiny spinner shows while the chunk streams. */}
        <Suspense fallback={<RouteFallback />}>
        {page === "home" && <Home animes={data.animes} collections={data.collections.filter((c) => !c.ownerId || c.ownerId === currentUser?.id)} settings={data.settings} go={go} addUserList={addUserList} isInitialLoading={isInitialLoading} />}
        {page === "catalog" && <Catalog animes={filtered} go={go} settings={data.settings} />}
        {page === "news" && <News articles={data.news} go={go} />}
        {page === "collections" && <Collections data={data} currentUser={currentUser} commit={commit} openModal={setModal} setMessage={setMessage} go={go} />}
        {page === "collectionView" && <CollectionView collection={activeCollection} animes={data.animes} go={go} setMessage={setMessage} />}
        {page === "profile" && <Profile user={profileUser} viewer={currentUser} animes={data.animes} tab={profileTab} setTab={setProfileTab} go={go} logout={logout} setMessage={setMessage} />}
        {page === "settings" && <Settings user={currentUser} emailConfig={data.email} isAdmin={isAdmin} updateUser={updateUser} go={go} logout={logout} setMessage={setMessage} users={data.users} />}
        {page === "anime" && (activeAnime ? <AnimeDetail anime={activeAnime} related={data.animes.filter((a) => a.genre === activeAnime.genre && a.id !== activeAnime.id)} go={go} currentUser={currentUser} addUserList={addUserList} saveToCollection={openSaveCollection} startWatch={(episodeId) => {
          // v15: RESUME-WATCH HOOK. When the user clicks "Watch" on an
          // anime they've previously started, we read the resume cookie
          // and jump to the saved season + episode + time instead of
          // always starting from episode 1. This is the behavior the
          // user explicitly asked for: "I want a anime 10 episode and
          // close at mid...after I click on watch again that same anime
          // so it should open that exict season, episode, time".
          //
          // The resume cookie is set from Watch.tsx on a 5-second
          // timer (and on tab close) so it stays fresh while the user
          // is watching. Reading it here is synchronous — no network.
          let targetEpisodeId = episodeId;
          let targetResumeTime = 0;
          if (activeAnime) {
            const resume = getResumeCookie(activeAnime.id);
            if (resume && resume.episodeId) {
              // Verify the saved episode still exists in the current
              // anime's seasons tree (it might have been removed by an
              // admin re-import). If it does, use it. Otherwise fall
              // back to whatever episodeId the caller passed.
              const stillExists = activeAnime.seasons
                .flatMap((s) => s.parts)
                .flatMap((p) => p.episodes)
                .some((e) => e.id === resume.episodeId);
              if (stillExists) {
                targetEpisodeId = resume.episodeId;
                targetResumeTime = resume.time || 0;
              }
            }
          }
          const episode = activeAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === targetEpisodeId);
          setWatchIds({ animeId: activeAnime.id, episodeId: targetEpisodeId });
          setResumeTime(targetResumeTime);
          setPage("watch");
          pushPath(seasonEpisodePath(activeAnime, episode));
          window.scrollTo(0, 0);
        }} /> : <EmptyContent title="Empty library" text="No anime has been added yet." centered />)}
        {page === "watch" && <Watch data={data} commit={commit} user={currentUser} anime={watchAnime} episode={watchEpisode} resumeTime={resumeTime} recommendations={getRecommendations(data.animes, currentUser, watchAnime)} startWatch={(episodeId) => {
          // When switching episodes from the sidebar, clear resumeTime —
          // the user explicitly picked a different episode so they want
          // to start from the beginning, not from a stale saved time.
          if (!watchAnime) return;
          const episode = watchAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === episodeId);
          setWatchIds({ animeId: watchAnime.id, episodeId });
          setResumeTime(0);
          setPage("watch");
          pushPath(seasonEpisodePath(watchAnime, episode));
          window.scrollTo(0, 0);
        }} go={go} setMessage={setMessage} />}
        {page === "article" && (activeArticle ? <Article article={activeArticle} articles={data.news} go={go} /> : <EmptyContent title="No news added yet" text="Add news from the admin panel first." />)}
        {page === "admin" && (isAdmin ? <Admin data={data} commit={commit} setData={setData} currentUser={currentUser} allowed={isAdmin} setMessage={setMessage} refreshData={refreshData} /> : <NoAdminAccess go={go} />)}
        {page === "terms" && <Terms settings={data.settings} />}
        {page === "sitemap" && <Sitemap data={data} go={go} />}
        {page === "error" && <ErrorPage go={go} />}
        </Suspense>
      </main>
      <Footer settings={data.settings} go={go} />
      {modal === "login" && <AuthModal mode="login" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("signup")} login={login} signup={signup} />}
      {modal === "signup" && <AuthModal mode="signup" users={data.users} emailConfig={data.email} close={() => setModal(null)} switchMode={() => setModal("login")} login={login} signup={signup} />}
      {modal === "collection" && <CollectionModal data={data} commit={commit} close={() => setModal(null)} ownerId={currentUser?.id} />}
      {modal === "saveCollection" && <SaveToCollectionModal data={data} animeId={animeToSave} commit={commit} close={() => setModal(null)} setMessage={setMessage} ownerId={currentUser?.id} />}

      {/* Global logout confirmation — shown whenever any "LogOut" button is clicked. */}
      {confirmLogout && (
        <div className="modal-overlay" onClick={() => setConfirmLogout(false)}>
          <div className="modal logout-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <h2>Are you sure you want to log out?</h2>
            <p className="muted" style={{ marginBottom: 18, lineHeight: 1.5 }}>
              You'll need to sign in again to access your library, watch history, and settings.
            </p>
            <div className="admin-actions" style={{ justifyContent: "flex-end" }}>
              <button className="btn-outline" onClick={() => setConfirmLogout(false)}>Cancel</button>
              <button className="danger" onClick={doLogout}>Log out</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
