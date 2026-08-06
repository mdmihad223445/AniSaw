import { Fragment, useEffect, useRef, useState } from "react";
import type { AppData, Anime, Episode, LanguageOption, Season, User } from "../types";
import { makeId } from "../storage";
import {
  FastImage, iconUrls, canBypassAds, langFlag,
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

export function Watch({ data, commit, user, anime, episode, recommendations, startWatch, go, setMessage }: { data: AppData; commit: (d: AppData) => void; user: User | null; anime?: Anime; episode?: Episode; recommendations: Anime[]; startWatch: (episodeId: string) => void; go: (p: Page, id?: string) => void; setMessage: (v: string) => void }) {
  const [language, setLanguage] = useState<LanguageOption>("Japanese");
  const [sourceUrl, setSourceUrl] = useState(episode?.sources[0]?.url ?? "");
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
  const shouldShowSidebar = anime?.format !== "MOVIE" && !(anime?.format === "OVA" && allEpisodes.length <= 1);
  const unlocked = !!user && (canBypassAds(user.role) || data.unlocks.some((unlock) => unlock.userId === user.id && unlock.episodeId === episode?.id));
  const adRequired = !!user && !!anime && !!episode && data.ads.enabled && user.role === "free user" && !unlocked;

  // Reset the chosen source URL whenever the episode changes so the iframe
  // reloads with the correct MegaPlay embed URL.
  useEffect(() => {
    if (!sources.some((s) => s.url === sourceUrl)) setSourceUrl(sources[0]?.url ?? "");
  }, [episode?.id, sources, sourceUrl]);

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
    const item = { animeId: anime.id, episodeId: episode.id, progress: 1, duration: 0, completed: false, updatedAt: new Date().toISOString() };
    const users = data.users.map((candidate) => candidate.id === user.id ? { ...candidate, watchHistory: [item, ...candidate.watchHistory.filter((history) => history.episodeId !== episode.id)].slice(0, 250) } : candidate);
    commit({ ...data, users });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.id, user?.id]);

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

  const languageSources = Array.from(new Set(sources.map((item) => item.language)));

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
                <div className="custom-select-label"><span className="sel-val">{langFlag(language)} {language}</span></div>
                <svg className="select-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><polyline points="6 9 12 15 18 9" /></svg>
              </button>
              {langDropdownOpen && <div className="custom-select-dropdown open">
                {languageSources.map((lang) => <div key={lang} className={`custom-select-option${lang === language ? " selected" : ""}`} onClick={() => { setLanguage(lang); const nextSource = sources.find((item) => item.language === lang); if (nextSource) setSourceUrl(nextSource.url); setLangDropdownOpen(false); }}><span>{langFlag(lang)}</span> {lang}<svg className="opt-check" viewBox="0 0 14 14" fill="none" stroke="white" strokeWidth="2"><polyline points="2 7 6 11 12 3" /></svg></div>)}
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
            {(activeSeason?.parts ?? []).map((part, partIndex) => (
              <Fragment key={part.id}>
                {/* Part label — empty for Part 1 (hidden by CSS :empty rule),
                    "Part 2", "Part 3", etc. for subsequent parts.
                    This matches the supplied HTML sidebar reference exactly. */}
                <div className="ep-part-label">{partIndex === 0 ? "" : `Part ${partIndex + 1}`}</div>
                <div className="ep-grid">
                  {part.episodes.map((ep) => (
                    <div key={ep.id} className={`ep-card${ep.id === episode.id ? " active" : ""}`} data-title={`Ep ${ep.number}: ${ep.title || "Episode " + ep.number}`} onClick={() => startWatch(ep.id)}>
                      <span className="ep-num">{ep.number}</span>
                    </div>
                  ))}
                </div>
              </Fragment>
            ))}
          </div>
        </aside>}
      </div>

      {recommendations.length > 0 && <section className="watch-special-section">
        <div className="section-header">
          <div className="section-title">Special For You</div>
          <button className="section-link" onClick={() => go("catalog")}>See all &rarr;</button>
        </div>
        <div className="watch-anime-carousel">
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
      </section>}
    </>}
  </div>;
}
