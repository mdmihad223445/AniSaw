import { useEffect, useMemo, useRef, useState } from "react";
import type { AppData, Anime, User } from "./types";
import { getSession, gravatar, makeId, saveData, seedData, setSession, sha256, verifySession, loginPersistent, logoutPersistent, getDeviceFingerprint } from "./storage";
import {
  animeMatchesSlug, animeSlug, seasonEpisodePath, canUseAdmin, getRecommendations,
  withCacheBust, validUsername, generateUserId,
  type Page, type Modal, type BeforeInstallPromptEvent,
  Nav, Footer, AuthModal, CollectionModal, SaveToCollectionModal,
  EmptyContent, NoAdminAccess, SponsorOverlay,
} from "./shared";
import { Home } from "./pages/Home";
import { Catalog } from "./pages/Catalog";
import { News } from "./pages/News";
import { Collections } from "./pages/Collections";
import { CollectionView } from "./pages/CollectionView";
import { Profile } from "./pages/Profile";
import { Settings } from "./pages/Settings";
import { AnimeDetail } from "./pages/AnimeDetail";
import { Watch } from "./pages/Watch";
import { Article } from "./pages/Article";
import { Terms } from "./pages/Terms";
import { Sitemap } from "./pages/Sitemap";
import { ErrorPage } from "./pages/ErrorPage";
import { Admin } from "./pages/Admin";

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
        faviconUrl: "", appIconUrl: "", heroBannerUrl: "", heroAnimeId: "",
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
      discord: { enabled: false, botToken: "", botName: "", displayName: "", botStatus: "online", customRpEnabled: false, customRpDetails: "", statusText: "", bio: "", pronouns: "", avatarUrl: "", bannerUrl: "", channelId: "", roleId: "", messageTemplate: "", announceNewAnime: true, announceNewEpisode: true, mentionRoleOnAnime: true, mentionRoleOnEpisode: true, embedColor: "#4ade80", includePoster: true, includeEpisodeLink: true, lastStatus: "" },
      email: { enabled: false, fromEmail: "", smtpHost: "", smtpPort: "587", smtpUser: "", smtpPassword: "", requireOtp: false },
      adAnalytics: { totalViews: 0, rewardedCompletions: 0, failedCompletions: 0, revenueEstimate: 0, rpm: 0 }
    };
  });
  const [page, setPage] = useState<Page>("home");
  const [activeId, setActiveId] = useState("");
  const [articleId, setArticleId] = useState("");
  const [watchIds, setWatchIds] = useState({ animeId: "", episodeId: "" });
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
    seedData().then(async (loaded) => {
      setData(loaded);
      setIsInitialLoading(false);
      // v13: Update the localStorage cache so the next page load is instant.
      // seedData() already calls writeCache() internally, but we also write
      // here as a safety net.
      try {
        localStorage.setItem("anisaw:data-cache", JSON.stringify(loaded));
      } catch { /* ignore quota errors */ }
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
        // Prefer the user's most-recent watch-history episode for this anime
        // (so "Continue Watching" resumes where they left off). Otherwise
        // fall back to episode 1.
        const historyEps = (loaded.users.find((u) => u.id === (sessionUser?.id ?? getSession()?.userId))?.watchHistory ?? [])
          .filter((item) => item.animeId === anime?.id)
          .map((item) => item.episodeId);
        const resumeEpisode = historyEps.map((id) => allEps.find((e) => e.id === id)).find(Boolean);
        const episode = resumeEpisode ?? allEps[0];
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
    // Update the standard favicon (always present from index.html). We do
    // NOT use a blob: URL for the favicon because some browsers refuse to
    // load favicons from blob: URLs on subsequent page loads.
    let favicon = document.querySelector<HTMLLinkElement>("link[rel='icon']");
    if (!favicon) {
      favicon = document.createElement("link");
      favicon.rel = "icon";
      document.head.appendChild(favicon);
    }
    const settingsFavicon = data.settings.faviconUrl || data.settings.appIconUrl;
    favicon.href = settingsFavicon ? withCacheBust(settingsFavicon) : "/favicon.ico";

    // Apple touch icon — also update if the admin set a custom app icon.
    const iconUrl = data.settings.appIconUrl || data.settings.faviconUrl || "/apple-touch-icon.png";
    let appleTouch = document.querySelector<HTMLLinkElement>("link[rel='apple-touch-icon']");
    if (!appleTouch) {
      appleTouch = document.createElement("link");
      appleTouch.rel = "apple-touch-icon";
      document.head.appendChild(appleTouch);
    }
    appleTouch.href = iconUrl;

    // v15: PWA manifest is now served from the STATIC /manifest.webmanifest
    // file (configured in index.html). We intentionally do NOT replace it
    // with a blob: URL anymore — a blob: manifest URL breaks PWA
    // installability on several browsers (the manifest URL changes on every
    // render, and Chrome's installability check requires a stable manifest
    // URL). The site name + theme color are kept in sync via the meta tags
    // above + the dynamic <title> below.
    if (data.settings.siteName) {
      document.title = `${data.settings.siteName} - Anime Streaming`;
      const appleTitleMeta = document.querySelector("meta[name='apple-mobile-web-app-title']");
      appleTitleMeta?.setAttribute("content", data.settings.siteName);
      const appNameMeta = document.querySelector("meta[name='application-name']");
      appNameMeta?.setAttribute("content", data.settings.siteName);
    }

    // Force the SW to check for updates whenever settings change (so an
    // admin who changes the accent color sees the new theme on the next
    // load without needing to refresh twice).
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
    // v12.2: Update localStorage cache so the next page load shows this data instantly.
    try { localStorage.setItem("anisaw:data-cache", JSON.stringify(next)); } catch { /* quota */ }
    const savePromise = saveData(next);
    // v15 FIX: Show a toast if the save fails so the user knows their
    // changes weren't persisted to data.db. Previously, save failures were
    // silent — the UI showed the new data, but on refresh it was gone
    // because the DB never received it.
    savePromise.then((result) => {
      if (!result.ok) {
        setMessage(`Save failed: ${result.error || "unknown error"}`);
      }
    });
    return savePromise;
  }

  // v15 FIX: refreshData() re-fetches the full AppData from the server.
  // Used after background operations (Auto Add Anime, scraper) that modify
  // data.db directly without going through commit(). Without this, the
  // frontend shows stale data until the user manually refreshes the page.
  async function refreshData() {
    try {
      const loaded = await seedData();
      setData(loaded);
      try { localStorage.setItem("anisaw:data-cache", JSON.stringify(loaded)); } catch { /* quota */ }
    } catch (err) {
      console.warn("refreshData failed:", err);
    }
  }

  // v16 FIX: Global auto-refresh while the Auto Add Anime background importer
  // is running.  Even if the user is NOT on the Auto Add admin page (e.g.
  // they're on Home, Catalog, or the Anime List), this polls /api/auto-add/status
  // every 5 seconds and refreshes the full AppData if the importer is running.
  // This means newly imported anime appear on Home/Catalog/Admin INSTANTLY
  // without the user needing to refresh the page.
  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const r = await fetch("/api/auto-add/status", { cache: "no-store" });
        if (!r.ok) return;
        const json = await r.json() as { ok: boolean; state?: { running?: boolean } };
        if (cancelled) return;
        if (json.ok && json.state?.running) {
          // Importer is running — refresh data so new anime appear
          await refreshData();
        }
      } catch {
        // Server unreachable — non-fatal, will retry next interval
      }
    };
    // Poll every 5 seconds. This is lightweight (a single SELECT COUNT(*)
    // on the server side + a /api/data fetch only when the importer is running).
    const interval = setInterval(poll, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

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
    window.history.pushState(null, "", path);
    window.scrollTo(0, 0);
  }

  async function login(email: string, password: string) {
    if (!data) return;
    const hash = await sha256(password);
    // v12+: prefer server-side persistent session. Records the device,
    // mints a token, and stores it in localStorage. Falls back to the
    // legacy in-memory check if the server is unreachable.
    const result = await loginPersistent(email, hash);
    if (result.ok) {
      // loginPersistent() already stored the token in localStorage via setSession().
      // We only need to update the React state here.
      setSessionUserId(result.user.id);
      setModal(null);
      setMessage("Logged in.");
      return;
    }
    // Fallback: legacy local-only check (e.g. if /api/auth/login is unreachable)
    const user = data.users.find((u) => (u.email.toLowerCase() === email.toLowerCase() || u.username.toLowerCase() === email.toLowerCase()) && u.passwordHash === hash);
    if (!user) {
      setMessage(result.error || "Email or password is wrong.");
      return result.error || "Email or password is wrong.";
    }
    setSessionUserId(user.id);
    setSession({ userId: user.id, fingerprint: getDeviceFingerprint() });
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
    setSession({ userId: user.id, fingerprint: getDeviceFingerprint() });
    setModal(null);
    setMessage("Account created successfully.");
    // After signup, also create a persistent session via the server so the
    // user gets a token + their device is recorded. This ensures the session
    // survives refreshes.
    loginPersistent(email, user.passwordHash).then((r) => {
      if (r.ok) setSessionUserId(r.user.id);
    });
  }

  function logout() {
    logoutPersistent();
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
      <SponsorOverlay sponsors={data.sponsors || []} location={page === "watch" ? "watch" : page === "home" ? "home" : "all"} />
      <Nav page={page} go={go} search={search} setSearch={setSearch} smartResults={smartResults} smartSearchOpen={smartSearchOpen} setSmartSearchOpen={setSmartSearchOpen} user={currentUser} settings={data.settings} installApp={installApp} openModal={setModal} logout={logout} />
      {message && <button key={toastId} className={/wrong|failed|fail|canceled|cancelled|locked|early|error|invalid|cannot|denied|not authenticated|not found|too many|rate limit|too large|upgrade required/i.test(message) ? "toast error" : "toast success"} onClick={() => setRawMessage("")}>{message}</button>}
      <main>
        {page === "home" && <Home animes={data.animes} collections={data.collections.filter((c) => !c.ownerId || c.ownerId === currentUser?.id)} settings={data.settings} go={go} addUserList={addUserList} isInitialLoading={isInitialLoading} />}
        {page === "catalog" && <Catalog animes={filtered} go={go} settings={data.settings} />}
        {page === "news" && <News articles={data.news} go={go} />}
        {page === "collections" && <Collections data={data} currentUser={currentUser} commit={commit} openModal={setModal} setMessage={setMessage} go={go} />}
        {page === "collectionView" && <CollectionView collection={activeCollection} animes={data.animes} go={go} setMessage={setMessage} />}
        {page === "profile" && <Profile user={profileUser} viewer={currentUser} animes={data.animes} tab={profileTab} setTab={setProfileTab} go={go} logout={logout} setMessage={setMessage} />}
        {page === "settings" && <Settings user={currentUser} emailConfig={data.email} isAdmin={isAdmin} updateUser={updateUser} go={go} logout={logout} setMessage={setMessage} users={data.users} />}
        {page === "anime" && (activeAnime ? <AnimeDetail anime={activeAnime} related={data.animes.filter((a) => a.genre === activeAnime.genre && a.id !== activeAnime.id)} go={go} currentUser={currentUser} addUserList={addUserList} saveToCollection={openSaveCollection} startWatch={(episodeId) => { const episode = activeAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === episodeId); setWatchIds({ animeId: activeAnime.id, episodeId }); setPage("watch"); window.history.pushState(null, "", seasonEpisodePath(activeAnime, episode)); window.scrollTo(0, 0); }} /> : <EmptyContent title="Empty library" text="No anime has been added yet." centered />)}
        {page === "watch" && <Watch data={data} commit={commit} user={currentUser} anime={watchAnime} episode={watchEpisode} recommendations={getRecommendations(data.animes, currentUser, watchAnime)} startWatch={(episodeId) => { if (!watchAnime) return; const episode = watchAnime.seasons.flatMap((s) => s.parts).flatMap((p) => p.episodes).find((item) => item.id === episodeId); setWatchIds({ animeId: watchAnime.id, episodeId }); setPage("watch"); window.history.pushState(null, "", seasonEpisodePath(watchAnime, episode)); window.scrollTo(0, 0); }} go={go} setMessage={setMessage} />}
        {page === "article" && (activeArticle ? <Article article={activeArticle} articles={data.news} go={go} /> : <EmptyContent title="No news added yet" text="Add news from the admin panel first." />)}
        {page === "admin" && (isAdmin ? <Admin data={data} commit={commit} setData={setData} currentUser={currentUser} allowed={isAdmin} setMessage={setMessage} refreshData={refreshData} /> : <NoAdminAccess go={go} />)}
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
