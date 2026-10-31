import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppData, Anime, Episode, LanguageOption, Season, User } from "../types";
import { makeId, setResumeCookie, saveResumeToServer, getLanguageCookie, setLanguageCookie } from "../storage";
import { languageOptions } from "../data";
import {
  FastImage, iconUrls, canBypassAds, useDragScroll,
  type Page,
} from "../shared";

// ─────────────────────────────────────────────────────────────────────────────
//  normalizeSeasonsForDisplay
//
//  Pure frontend view-builder for the Watch page's Season Selector.
//
//  This is the REPLACEMENT for the old seasonMapping.ts. It does ONLY three
//  things and NOTHING else:
//
//    1. Returns [] when there's no anime.
//    2. Synthesizes a single empty "Season 1" when the anime has no seasons
//       yet (so the selector still renders something).
//    3. Normalizes each season's `title` to "Season N" and preserves (or
//       extracts from a legacy title) the optional `arcName`.
//
//  It NEVER:
//    • Slices episodes by arc ranges (the old ARC_MAP is GONE).
//    • Auto-chunks long single seasons into 25-ep blocks.
//    • Promotes parts to seasons.
//    • Looks at the anime's title to decide season structure.
//
//  All season/episode/movie structure is decided by the Ani AI importer
//  (server/lib/importer.js) at IMPORT TIME. The frontend only renders what
//  the importer produced.
// ─────────────────────────────────────────────────────────────────────────────

/** Strip leading separators + "Season N" prefix, return what's left (the arc name). */
function extractArcFromTitle(title: string, animeTitle?: string): string | undefined {
  let s = (title || "").trim();
  // Strip the parent anime's title prefix (e.g. "Solo Leveling - Season 1" → "- Season 1").
  if (animeTitle) {
    const base = animeTitle.trim();
    if (base && s.toLowerCase().startsWith(base.toLowerCase())) {
      s = s.slice(base.length);
    }
  }
  // Strip leading + trailing separator chars.
  s = s.replace(/^[\s:|\-—·•.]+/, "").replace(/[\s:|\-—·•.]+$/, "").trim();
  // Strip leading "Season N" pattern (redundant — the selector shows it).
  s = s.replace(/^Season\s+\d+\s*[:\-—|]?\s*/i, "").trim();
  // Strip trailing separator chars again.
  s = s.replace(/[\s:|\-—·•.]+$/, "").trim();
  if (!s || /^Season\s+\d+$/i.test(s)) return undefined;
  return s;
}

function normalizeSeasonsForDisplay(anime: Anime | undefined | null): Season[] {
  if (!anime) return [];
  if (!anime.seasons || anime.seasons.length === 0) {
    // Synthesize one empty Season 1 so the selector still renders. The
    // page-level "Episode not found" guard handles the truly-empty case
    // before reaching the sidebar.
    return [{
      id: "auto-season-1",
      title: "Season 1",
      number: 1,
      parts: [],
    }];
  }
  return anime.seasons.map((s) => {
    const num = Number(s.number) || 1;
    const cleanTitle = `Season ${num}`;
    const existingArc = (s.arcName || "").trim();
    if (existingArc) {
      return { ...s, title: cleanTitle, arcName: existingArc };
    }
    // No explicit arcName — try to extract one from the original title
    // (handles legacy imports where the arc name was stored in `title`).
    const extracted = extractArcFromTitle(s.title || "", anime.title);
    return { ...s, title: cleanTitle, arcName: extracted };
  });
}

export function Watch({ data, commit, user, anime, episode, resumeTime, recommendations, startWatch, go, setMessage }: { data: AppData; commit: (d: AppData) => void; user: User | null; anime?: Anime; episode?: Episode; resumeTime?: number; recommendations: Anime[]; startWatch: (episodeId: string) => void; go: (p: Page, id?: string) => void; setMessage: (v: string) => void }) {
  // ─── v21 LANGUAGE AUTO-PICK + PERSISTENCE ──────────────────────────────
  // The user complained:
  //   1. "If anime has Hindi, show Hindi. But if 2 animes don't have Hindi,
  //       so the language need to change automatically to Japanese."
  //   2. "I select the language Hindi and I close, and after re-open it
  //       opens English one — not language Hindi. Fix it."
  //
  // Resolution order for the initial language on the Watch page:
  //   1. The per-anime language cookie (set the last time the user picked a
  //      language on THIS anime). If the cookie is set AND the anime still
  //      has at least one source in that language → use it.
  //   2. Otherwise, auto-pick from the anime's full set of sources, with a
  //      preference order of: Hindi → Japanese → (anything else available).
  //      This means a brand-new anime (no cookie yet) opens in Hindi when
  //      Hindi sources exist, else Japanese, else whatever's available.
  //
  // The cookie is per-anime, so an anime A where the user previously chose
  // Hindi stays Hindi even after they go to anime B and pick Japanese.
  //
  // We compute the candidate language BEFORE useState so the initial value
  // is correct on first render. Re-renders use the saved state.
  const allAnimeSources = useMemo(
    () => anime?.seasons.flatMap((s) => s.parts.flatMap((p) => p.episodes.flatMap((e) => e.sources ?? []))) ?? [],
    [anime?.id, anime?.seasons]
  );
  const animeLanguages = useMemo(
    () => Array.from(new Set(allAnimeSources.map((s) => s.language))),
    [allAnimeSources]
  );
  const pickInitialLanguage = useCallback((): LanguageOption => {
    if (!anime) return "Japanese";
    // 1) Saved cookie has the highest priority — but ONLY if the anime
    //    still offers that language. Otherwise the cookie is stale (e.g.
    //    the admin removed all Hindi sources since the user last picked
    //    Hindi) and we fall through to auto-pick.
    const saved = getLanguageCookie(anime.id);
    if (saved && (languageOptions as readonly string[]).includes(saved) && animeLanguages.includes(saved as LanguageOption)) {
      return saved as LanguageOption;
    }
    // 2) Auto-pick: Hindi first, then Japanese, then whatever's first in
    //    the languageOptions order.
    if (animeLanguages.includes("Hindi")) return "Hindi";
    if (animeLanguages.includes("Japanese")) return "Japanese";
    // Fall back to the first language option that this anime actually has.
    for (const opt of languageOptions) {
      if (animeLanguages.includes(opt)) return opt;
    }
    return "Japanese";
  }, [anime?.id, animeLanguages]);

  const [language, setLanguage] = useState<LanguageOption>(pickInitialLanguage);
  // v21 FIX: sourceUrl initial value MUST match the picked language, not
  // just `episode.sources[0]`. Otherwise: open anime → pick Hindi → close
  // → reopen → state restores Hindi correctly from cookie BUT the iframe
  // still loads the first source (which is probably Japanese), because
  // sourceUrl was initialized from `episode.sources[0]` which is the
  // FIRST source in the array, NOT the first source in the saved language.
  // We pick the first source of the chosen language (or first overall as
  // a last-ditch fallback) so the iframe always shows the right language
  // on first paint.
  const initialPickedLanguage = pickInitialLanguage();
  const initialSources = episode?.sources ?? [];
  const initialLanguageSources = initialSources.filter((s) => s.language === initialPickedLanguage);
  const [sourceUrl, setSourceUrl] = useState(
    (initialLanguageSources[0] ?? initialSources[0])?.url ?? ""
  );
  // Season selector is ALWAYS visible — every anime gets at least one season
  // via normalizeSeasonsForDisplay(). `seasonFilter` is always a concrete
  // season number; there is no "all" option (per spec: selecting a season
  // shows only that season's episodes). The useEffect below keeps it in
  // sync with the currently playing episode's season.
  const [seasonFilter, setSeasonFilter] = useState<number>(1);
  const [adState, setAdState] = useState<"idle" | "required" | "playing" | "completed">("idle");
  const [adSeconds, setAdSeconds] = useState(0);
  const [adblockDetected, setAdblockDetected] = useState(false);
  const [langDropdownOpen, setLangDropdownOpen] = useState(false);
  const [seasonDropdownOpen, setSeasonDropdownOpen] = useState(false);
  const playerWrapRef = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  // v15: iframe ref so we can postMessage to it (to seek to resumeTime on
  // mount + poll the player's currentTime periodically). The iframe is
  // cross-origin (MegaPlay, YouTube, etc.) so postMessage is the ONLY
  // way to talk to it from the parent page.
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // Track the most recent currentTime we've heard back from the iframe.
  // Updated by the window.message listener. Polled every 5s and on tab close.
  const currentTimeRef = useRef<number>(0);
  const sources = episode?.sources ?? [];
  const visibleSources = sources.filter((s) => s.language === language);
  const source = sources.find((s) => s.url === sourceUrl) ?? visibleSources[0] ?? sources[0];
  // Render exactly what the importer produced — no arc-mapping, no chunking,
  // no episode-range slicing. The original `anime.seasons` is never mutated;
  // we only normalize titles/arcNames for display.
  const seasons = normalizeSeasonsForDisplay(anime);
  const allEpisodes = seasons.flatMap((season) => season.parts.flatMap((part) => part.episodes.map((ep) => ({ ...ep, season, part }))));
  const episodeIndex = episode ? allEpisodes.findIndex((ep) => ep.id === episode.id) : -1;
  const prevEpisode = episodeIndex > 0 ? allEpisodes[episodeIndex - 1] : null;
  const nextEpisode = episodeIndex >= 0 ? allEpisodes[episodeIndex + 1] : null;
  const activeSeasonNumber = allEpisodes.find((ep) => ep.id === episode?.id)?.season.number ?? seasons[0]?.number ?? 1;
  // The active season whose Parts + episodes are rendered in the sidebar.
  // The sidebar renders ONE .ep-grid per Part, with a "Part N" label above
  // each grid (empty for Part 1 — the first part never shows a label).
  // This matches the importer's data model: seasons[] → parts[] → episodes[].
  // The frontend NEVER invents Parts or splits episodes — it only renders
  // the hierarchy the importer produced.
  const activeSeason = seasons.find((s) => s.number === seasonFilter) ?? seasons[0];
  // v23: SHOW SIDEBAR FOR MOVIES TOO. The user said: "for movies also add
  // the sidebar like anime series, because without sidebar we can't change
  // the language so add the sidebar for movies too". The sidebar is what
  // holds the language dropdown — without it, a free user watching a movie
  // can never switch to Hindi / English / Japanese after picking one.
  //
  // The ONLY case we still hide the sidebar is a 1-episode OVA (which has
  // neither seasons nor multiple episodes to browse, so the sidebar would
  // be empty). Movies get the sidebar — the language dropdown is essential
  // and the episode grid will just show the single movie "Episode 1" card.
  const shouldShowSidebar = !(anime?.format === "OVA" && allEpisodes.length <= 1);
  const unlocked = !!user && (canBypassAds(user.role) || data.unlocks.some((unlock) => unlock.userId === user.id && unlock.episodeId === episode?.id));
  const adRequired = !!user && !!anime && !!episode && data.ads.enabled && user.role === "free user" && !unlocked;

  // Reset the chosen source URL whenever the episode changes so the iframe
  // reloads with the correct MegaPlay embed URL. v21 FIX: prefer a source
  // in the CURRENTLY SELECTED LANGUAGE. Old behavior always picked
  // `sources[0]` which would silently switch the user back to Japanese /
  // English when they switched episodes — even though the language dropdown
  // still showed "Hindi" in the header.
  useEffect(() => {
    const currentLangSources = sources.filter((s) => s.language === language);
    const candidate = currentLangSources[0] ?? sources[0];
    if (candidate && candidate.url !== sourceUrl) {
      setSourceUrl(candidate.url);
    } else if (!candidate && sourceUrl) {
      setSourceUrl("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.id, sources]);

  // Restore the saved language preference when the user switches to a
  // different anime. v21: the cookie is per-anime, so switching from anime A
  // (where the user picked English) to anime B (where they previously
  // picked Japanese) restores B's language. If the cookie is stale or
  // missing, fall back to the auto-pick (Hindi → Japanese → first available).
  // Also sync the source URL so the iframe loads the right language.
  useEffect(() => {
    if (!anime) return;
    const next = pickInitialLanguage();
    setLanguage(next);
    const epSources = episode?.sources ?? [];
    const matching = epSources.filter((s) => s.language === next);
    const fallback = matching[0] ?? epSources[0];
    if (fallback && fallback.url !== sourceUrl) setSourceUrl(fallback.url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anime?.id]);

  // When the user changes language via the dropdown, persist the cookie
  // AND immediately swap the source to one in the new language. This is
  // what makes the language dropdown actually change the playing video —
  // before this hook, changing the language only updated the dropdown's
  // label but the iframe kept playing the old source.
  useEffect(() => {
    if (!anime) return;
    setLanguageCookie(anime.id, language);
    const epSources = episode?.sources ?? [];
    const matching = epSources.filter((s) => s.language === language);
    // Only swap if the current source is NOT in the new language. This
    // avoids resetting the iframe on every re-render (which would restart
    // the video from 0).
    const currentSourceIsInLang = matching.some((s) => s.url === sourceUrl);
    if (!currentSourceIsInLang && matching.length > 0) {
      setSourceUrl(matching[0].url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language]);

  // Reset the sidebar season filter whenever the active episode changes so
  // the episode list scrolls to the right season.
  useEffect(() => {
    if (episode) setSeasonFilter(activeSeasonNumber);
  }, [episode?.id, activeSeasonNumber]);

  // Reset ad-blocker state on episode change.
  useEffect(() => {
    setAdState(adRequired ? "required" : "completed");
    setAdSeconds(0);
  }, [adRequired, episode?.id]);

  // Anti-adblock detection: only blocks if the admin has enabled ads AND
  // anti-adblock AND there's no provider script configured AND the user is
  // a free user (premium+ roles bypass ads entirely).
  useEffect(() => {
    if (data.ads.antiAdblock) {
      setAdblockDetected(data.ads.enabled && !data.ads.providerScript.trim() && user?.role === "free user");
    }
  }, [data.ads, user?.role]);

  // Close custom dropdowns when clicking outside of them.
  useEffect(() => {
    if (!langDropdownOpen && !seasonDropdownOpen) return;
    const onClick = (e: globalThis.MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".custom-select")) {
        setLangDropdownOpen(false);
        setSeasonDropdownOpen(false);
      }
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [langDropdownOpen, seasonDropdownOpen]);

  // Sync the sidebar height to match the player height (premium two-column
  // layout — the sidebar should never be taller or shorter than the player
  // on desktop). On mobile the CSS media query overrides this with a fixed
  // height. Uses ResizeObserver to track the player's responsive 16:9 size.
  useEffect(() => {
    const player = playerWrapRef.current;
    const sidebar = sidebarRef.current;
    if (!player || !sidebar) return;
    const sync = () => {
      const h = player.offsetHeight;
      if (h > 0 && window.matchMedia("(min-width: 1100px)").matches) {
        sidebar.style.height = `${h}px`;
      } else {
        sidebar.style.height = "";
      }
    };
    sync();
    let resizeTimeout: number | undefined;
    const onResize = () => {
      window.clearTimeout(resizeTimeout);
      resizeTimeout = window.setTimeout(sync, 100);
    };
    window.addEventListener("resize", onResize);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(sync);
      observer.observe(player);
    }
    const t1 = window.setTimeout(sync, 200);
    const t2 = window.setTimeout(sync, 500);
    return () => {
      window.removeEventListener("resize", onResize);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      observer?.disconnect();
    };
  }, [shouldShowSidebar, anime?.id]);

  // Record this episode in the user's watch history once when it opens.
  // We can't track playback position from inside a cross-origin iframe, so
  // we mark the episode as "started" (progress 1) instead of trying to
  // poll the player. Completed flag stays false unless the user explicitly
  // navigates to the next episode.
  useEffect(() => {
    if (!user || !anime || !episode) return;
    const existing = user.watchHistory.find((item) => item.episodeId === episode.id);
    if (existing && existing.progress > 5) return; // keep saved progress
    // DATA-INTEGRITY RELEASE: watch history goes through the targeted
    // /api/user/progress endpoint — an atomic server-side append instead of
    // a full-state commit. Two tabs watching different anime can no longer
    // overwrite each other's history (the classic two-tab lost update).
    const item = { animeId: anime.id, episodeId: episode.id, progress: 1, duration: 0, completed: false, updatedAt: new Date().toISOString() };
    fetch("/api/user/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(item),
    }).then((r) => r.json()).then((json) => {
      if (json?.ok) {
        // Mirror the server's result locally (optimistic, but server-confirmed).
        const users = data.users.map((candidate) => candidate.id === user.id ? { ...candidate, watchHistory: [item, ...candidate.watchHistory.filter((history) => history.episodeId !== episode.id)].slice(0, 250) } : candidate);
        commit({ ...data, users });
      }
    }).catch(() => { /* server unreachable — progress resumes on next visit */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.id, user?.id]);

  // ─── v15: Resume-watch cookie (season + episode + time) ──────────────
  //
  //  While the user is on the Watch page, we periodically write a
  //  per-anime cookie `anisaw_resume_<animeId>` whose value is
  //  `<seasonId>|<episodeId>|<time>`. When they later click "Watch" on
  //  the same anime (from AnimeDetail or via a /watch/<slug> URL),
  //  App.tsx reads this cookie and:
  //    1. Navigates them straight to the saved episode (not ep 1).
  //    2. Passes the saved time to this component as `resumeTime`, which
  //       we use to postMessage-seek the iframe on mount.
  //
  //  The cookie is shared across all tabs of the same browser, so the
  //  user can close the tab mid-episode and pick up where they left off
  //  in a new tab. It lives for 1 year.
  //
  //  We update the cookie every 5 seconds AND on tab close (beforeunload)
  //  AND on episode change. The currentTime is read via postMessage
  //  (works for YouTube + HTML5 video; for MegaPlay we fall back to 0
  //  and the user still resumes to the correct EPISODE even if the time
  //  is approximate).
  useEffect(() => {
    if (!anime || !episode) return;
    const season = anime.seasons.find((s) => s.parts.some((p) => p.episodes.some((e) => e.id === episode.id)));
    const seasonId = season?.id || `season-${season?.number ?? 1}`;
    const animeId = anime.id;
    const episodeId = episode.id;

    // SAVE function: writes the cookie + pings the server (so cross-tab
    // + cross-device sync works). Reads the latest currentTime from
    // currentTimeRef.current, which is updated by the message listener below.
    const saveProgress = (overrideTime?: number) => {
      const t = Math.max(0, Math.floor(overrideTime ?? currentTimeRef.current ?? 0));
      // Always write the client-side cookie first (synchronous, instant).
      setResumeCookie(animeId, seasonId, episodeId, t);
      // Fire-and-forget the server sync. The server sets the same cookie
      // on the response — that keeps it in sync across all tabs.
      void saveResumeToServer(animeId, seasonId, episodeId, t);
    };

    // Initial save when the episode loads (so the cookie exists even if
    // the user closes within the first 5s before any postMessage round-trip).
    saveProgress(resumeTime || 0);

    // Poll the iframe every 5 seconds for its currentTime AND save the
    // cookie. We send a postMessage to the iframe asking for its time;
    // the listener below updates currentTimeRef when the iframe responds.
    const POLL_MS = 5000;
    const pollId = window.setInterval(() => {
      const iframe = iframeRef.current;
      if (iframe && iframe.contentWindow) {
        // YouTube iframe API: { event: "command", func: "getCurrentTime", args: [] }
        try {
          iframe.contentWindow.postMessage(JSON.stringify({
            event: "command",
            func: "getCurrentTime",
            args: []
          }), "*");
        } catch { /* cross-origin — ignore */ }
        // Generic HTML5 video / Video.js postMessage protocol.
        try {
          iframe.contentWindow.postMessage({ method: "getCurrentTime" }, "*");
        } catch { /* ignore */ }
      }
      // Save with whatever time we have. If the iframe hasn't responded
      // yet, currentTimeRef.current is still 0 — but the cookie still
      // records seasonId + episodeId, which is the most important part.
      saveProgress();
    }, POLL_MS);

    // beforeunload: save once more on tab close so the cookie is fresh.
    const onBeforeUnload = () => saveProgress();
    window.addEventListener("beforeunload", onBeforeUnload);
    // visibilitychange: also save when the user switches tabs (mobile + desktop).
    const onVisibility = () => { if (document.visibilityState === "hidden") saveProgress(); };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(pollId);
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibility);
      // Final save on unmount (e.g. navigating to a different page).
      saveProgress();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anime?.id, episode?.id]);

  // Listen for postMessage responses from the iframe. Different players
  // use different message shapes — we accept several:
  //   YouTube iframe API: { event: "infoReceived", info: { currentTime: N } }
  //   Video.js / generic:  { method: "getCurrentTime", result: N }
  //                       { currentTime: N }
  //                       { time: N }
  // We store whatever number we find in currentTimeRef so the periodic
  // save picks it up.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current;
      // Only trust messages from our own iframe (best-effort — when the
      // iframe is cross-origin, event.origin will be the player's origin,
      // not our own, so we can't do strict origin checking here without
      // knowing every player's origin in advance. We just accept any
      // numeric-looking payload and store it.)
      if (!iframe || !iframe.contentWindow) return;
      if (event.source !== iframe.contentWindow) return;
      const data = event.data;
      if (data == null) return;
      let time: number | null = null;
      // Try common shapes.
      if (typeof data === "object") {
        if (typeof data.currentTime === "number") time = data.currentTime;
        else if (typeof data.time === "number") time = data.time;
        else if (data.info && typeof data.info.currentTime === "number") time = data.info.currentTime;
        else if (typeof data.result === "number") time = data.result;
        else if (typeof data.value === "number") time = data.value;
      } else if (typeof data === "string") {
        // Some players send a JSON string.
        try {
          const parsed = JSON.parse(data);
          if (parsed && typeof parsed.currentTime === "number") time = parsed.currentTime;
          else if (parsed && parsed.info && typeof parsed.info.currentTime === "number") time = parsed.info.currentTime;
        } catch { /* not JSON — ignore */ }
      }
      if (time != null && Number.isFinite(time) && time >= 0) {
        currentTimeRef.current = time;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // Seek the iframe to the saved resumeTime on mount. We retry a few
  // times with a small delay because the iframe needs a moment to load
  // before it can accept postMessage commands. YouTube's iframe API
  // responds to { event: "command", func: "seekTo", args: [seconds, true] }.
  // For MegaPlay + others, the seek is best-effort — if the player
  // doesn't support it, the user just starts from the beginning of the
  // saved EPISODE (which is still the right episode).
  useEffect(() => {
    if (!resumeTime || resumeTime < 5) return; // not worth seeking for < 5s
    let cancelled = false;
    const trySeek = (attempt: number) => {
      if (cancelled) return;
      const iframe = iframeRef.current;
      if (iframe && iframe.contentWindow) {
        try {
          // YouTube IFrame API expects a JSON string.
          iframe.contentWindow.postMessage(JSON.stringify({
            event: "command",
            func: "seekTo",
            args: [Math.max(0, Math.floor(resumeTime)), true]
          }), "*");
        } catch { /* ignore */ }
        try {
          // Generic HTML5 video / Video.js postMessage protocol.
          iframe.contentWindow.postMessage({
            method: "setCurrentTime",
            value: Math.max(0, Math.floor(resumeTime))
          }, "*");
        } catch { /* ignore */ }
      }
      if (attempt < 5) {
        window.setTimeout(() => trySeek(attempt + 1), 1500 * (attempt + 1));
      }
    };
    // Give the iframe a moment to load before first seek.
    const t = window.setTimeout(() => trySeek(0), 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [resumeTime, episode?.id]);

  if (!anime || !episode) return <div className="page-shell"><h1>Episode not found</h1></div>;

  // Build the iframe URL from the chosen source. MegaPlay URLs are used as-is
  // (they are already embed URLs). YouTube watch URLs are converted to embed
  // URLs so they render correctly inside an iframe.
  const embedUrl = source?.url.includes("youtube.com/watch")
    ? source.url.replace("watch?v=", "embed/")
    : source?.url.includes("youtu.be/")
      ? source.url.replace("youtu.be/", "www.youtube.com/embed/")
      : source?.url;

  // MegaPlay blocks direct browser access (Error 410) unless the request
  // carries a Referer header. Browsers send a Referer automatically for
  // iframe src, so as long as we don't set referrerPolicy="no-referrer"
  // the embed works. We use "no-referrer-when-downgrade" so the full page
  // URL is sent as Referer for cross-origin iframe requests.
  const isMegaPlay = !!source && source.url.includes("megaplay.buzz");
  const embedReferrerPolicy = isMegaPlay ? "no-referrer-when-downgrade" : "strict-origin-when-cross-origin";

  // Rewarded-ad logic: free users must watch a 25s ad before the iframe
  // unlocks. Premium+ roles bypass ads entirely.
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

  // v21: languageSources shows every language this ANIME offers (across all
  // episodes), not just languages available in the current episode. The
  // user wants the dropdown to reflect the anime's overall language options,
  // so they can see "Hindi" is available even on episode 1 whose Hindi
  // source might be missing. Selecting a language still filters the
  // episode list (see allEpisodesForLanguage below) so episodes without
  // that language are hidden — that's the spec.
  const languageSources = animeLanguages;

  return <div className={shouldShowSidebar ? "watch-page-wrapper" : "watch-page-wrapper cinema"}>
    {adblockDetected ? <div className="adblock-screen"><h1>Ads help keep the platform online and free for everyone.</h1><p>Please disable your ad blocker or upgrade to Premium.</p><button className="btn-primary" onClick={() => setAdblockDetected(false)}>Retry</button><button className="btn-outline" onClick={() => window.location.reload()}>Refresh Detection</button></div> : <>
      <div className="watch-content-row">
        <div className="watch-left-column">
          <div className="watch-player-wrap" id="watchPlayerWrap" ref={playerWrapRef}>
            <div className="player-container crunchy-player">
              {!sources.length ? (
                <div className="player-placeholder">
                  <div className="player-placeholder-inner">
                    <span className="placeholder-play">Play</span>
                    <p>No video sources available</p>
                    <p className="sub">Admin can add video sources in the admin panel, or use Ani Ai to add anime via MegaPlay.</p>
                  </div>
                </div>
              ) : !source ? (
                <div className="player-placeholder">
                  <div className="player-placeholder-inner">
                    <span className="placeholder-play">!</span>
                    <p>Selected source is unavailable.</p>
                    <p className="sub">Pick another source from the menu in the top-right.</p>
                  </div>
                </div>
              ) : (
                <>
                  <div className="embed-player-wrap">
                    <iframe
                      // v15.1: KEY prop is the critical fix for "watch history
                      // takes me to the correct episode but the video doesn't
                      // play until I click the episode again in the sidebar".
                      //
                      // When the user clicks Watch on an anime they previously
                      // started, App.tsx reads the resume cookie and changes
                      // `episodeId` from episode-1 to episode-10 (for example).
                      // React then updates the iframe's `src` attribute, but
                      // the browser often DOESN'T actually load the new URL when
                      // only the src attribute changes on an existing iframe
                      // element — it keeps showing the old episode's video.
                      //
                      // Forcing a unique `key` per (episode + source URL) makes
                      // React UNMOUNT the old iframe element and MOUNT a fresh
                      // one, which guarantees the browser loads the new URL
                      // immediately. This is the standard React pattern for
                      // "reset state when an id changes".
                      key={`ep:${episode?.id || ""}|src:${embedUrl}`}
                      ref={iframeRef}
                      className="embed-frame"
                      src={embedUrl}
                      allowFullScreen
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
                      referrerPolicy={embedReferrerPolicy}
                      frameBorder="0"
                      scrolling="no"
                      width="100%"
                      height="100%"
                    />
                  </div>
                  {adRequired && adState !== "completed" && (
                    <div className="reward-ad-modal">
                      <h2>Rewarded Video Ad</h2>
                      <p>Watch the full ad to unlock this episode.</p>
                      {adState === "playing"
                        ? <><div className="ad-progress"><span style={{ width: `${(adSeconds / 25) * 100}%` }} /></div><strong>{25 - adSeconds}s remaining</strong><button className="danger icon-text-btn" onClick={closeAdEarly}><img src={iconUrls.stop} alt="" />Close Ad</button></>
                        : <button className="btn-primary" onClick={startRewardAd}>Watch Ad</button>}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {shouldShowSidebar && <aside className="watch-sidebar-wrapper" id="watchSidebarWrapper" ref={sidebarRef}>
          <div className="sidebar-dropdowns">
            <div className="custom-select">
              <button className={`custom-select-btn${langDropdownOpen ? " open" : ""}`} onClick={() => { setSeasonDropdownOpen(false); setLangDropdownOpen(!langDropdownOpen); }}>
                <div className="custom-select-label"><span className="sel-val">{language}</span></div>
                <svg className="select-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><polyline points="6 9 12 15 18 9" /></svg>
              </button>
              {langDropdownOpen && <div className="custom-select-dropdown open">
                {languageSources.map((lang) => <div key={lang} className={`custom-select-option${lang === language ? " selected" : ""}`} onClick={() => { setLanguage(lang); /* v21: cookie + source swap are handled by the [language] effect */ setLangDropdownOpen(false); }}>{lang}<svg className="opt-check" viewBox="0 0 14 14" fill="none" stroke="white" strokeWidth="2"><polyline points="2 7 6 11 12 3" /></svg></div>)}
              </div>}
            </div>
            <div className="custom-select">
              <button className={`custom-select-btn${seasonDropdownOpen ? " open" : ""}`} onClick={() => { setLangDropdownOpen(false); setSeasonDropdownOpen(!seasonDropdownOpen); }}>
                <div className="custom-select-label">
                  <span className="sel-val">
                    <span className="sel-val-main">Season {seasonFilter}</span>
                    {(() => {
                      // Show the active season's arc name on a second line
                      // underneath "Season N" (e.g. "Mugen Train Arc"). If the
                      // active season has no arcName, only "Season N" shows.
                      const active = seasons.find((s) => s.number === seasonFilter);
                      return active?.arcName ? <span className="sel-val-arc">{active.arcName}</span> : null;
                    })()}
                  </span>
                </div>
                <svg className="select-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><polyline points="6 9 12 15 18 9" /></svg>
              </button>
              {seasonDropdownOpen && <div className="custom-select-dropdown open">
                {seasons.map((season) => (
                  <div
                    key={season.id}
                    className={`custom-select-option${seasonFilter === season.number ? " selected" : ""}`}
                    onClick={() => { setSeasonFilter(season.number); setSeasonDropdownOpen(false); }}
                  >
                    <span className="custom-select-option-label">
                      <span className="custom-select-option-season">Season {season.number}</span>
                      {season.arcName ? <span className="custom-select-option-arc">{season.arcName}</span> : null}
                    </span>
                    <svg className="opt-check" viewBox="0 0 14 14" fill="none" stroke="white" strokeWidth="2"><polyline points="2 7 6 11 12 3" /></svg>
                  </div>
                ))}
              </div>}
            </div>
          </div>
          <div className="ep-list">
            {(activeSeason?.parts ?? []).map((part, partIndex) => {
              // v21: FILTER EPISODES BY SELECTED LANGUAGE. The user said:
              //   "If a anime have 10 episode: 10 Japanese, 9 English, 5
              //    Hindi. So if I select Japanese, show me all 10 episodes.
              //    If English, show only 9. And if Hindi, only 5 episode
              //    because that 5 episode have Hindi only."
              // Each episode's sources tell us which languages it offers —
              // we hide episodes that don't have at least one source in the
              // currently selected language. If the part has zero episodes
              // after filtering, we still render the grid (empty) so the
              // Part label keeps its layout slot.
              const filteredEpisodes = part.episodes.filter((ep) =>
                (ep.sources ?? []).some((s) => s.language === language)
              );
              return (
              <Fragment key={part.id}>
                {/* Part label — empty for Part 1 (hidden by CSS :empty rule),
                    "Part 2", "Part 3", etc. for subsequent parts.
                    This matches the supplied HTML sidebar reference exactly. */}
                <div className="ep-part-label">{partIndex === 0 ? "" : `Part ${partIndex + 1}`}</div>
                <div className="ep-grid">
                  {filteredEpisodes.map((ep) => (
                    <div key={ep.id} className={`ep-card${ep.id === episode.id ? " active" : ""}`} data-title={`Ep ${ep.number}: ${ep.title || "Episode " + ep.number}`} onClick={() => startWatch(ep.id)}>
                      <span className="ep-num">{ep.number}</span>
                    </div>
                  ))}
                </div>
              </Fragment>
              );
            })}
          </div>
        </aside>}
      </div>

      {recommendations.length > 0 && <section className="watch-special-section">
        <div className="section-header">
          <div className="section-title">You May Also Like</div>
          <button className="section-link" onClick={() => go("catalog")}>See all &rarr;</button>
        </div>
        {/* v25: "You May Also Like" (was "Special For You") — uses the exact
            same useDragScroll() drag-to-scroll system as the Home page rail:
            drag + momentum glide on desktop, native touch pan + momentum tail
            on mobile. */}
        <RecommendationsCarousel recommendations={recommendations} go={go} />
      </section>}
    </>}
  </div>;
}

// v21: extracted into its own component so we can attach the drag-scroll
// hook. The hook needs a stable ref element across renders, and putting
// the hook directly inside the Watch component would re-run the effect
// on every Watch re-render (which happens often — ad ticks, etc.).
function RecommendationsCarousel({ recommendations, go }: { recommendations: Anime[]; go: (p: Page, id?: string) => void }) {
  const scrollRef = useDragScroll();
  return (
    <div className="watch-anime-carousel" ref={scrollRef}>
      {recommendations.map((item) => {
        const meta = `${item.year} \u2022 ${(item.genres?.length ? item.genres : [item.genre])[0] || "Anime"}`;
        return (
          <button key={item.id} className="watch-anime-card" onClick={() => go("anime", item.id)} title={item.title}>
            <div className="watch-anime-card-img">
              <FastImage src={item.poster} alt={item.title} />
            </div>
            <div className="watch-anime-card-title">{item.title}</div>
            <div className="watch-anime-card-meta">{meta}</div>
          </button>
        );
      })}
    </div>
  );
}
