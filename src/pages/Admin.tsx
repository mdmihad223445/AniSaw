import { useEffect, useRef, useState } from "react";
import { languageOptions } from "../data";
import { cropAnimatedGif } from "../gifCrop";
import type {
  AdsConfig, Anime, AnimeCredit, ApiPermission, AppData, DiscordConfig, Episode, EpisodeSource,
  LanguageOption, NewsArticle, Part, Season, SiteSettings, User, UserRole,
  Sponsor, AuditAction,
} from "../types";
import {
  gravatar, makeId, saveData, createDefaultData, sha256, listUserDevices, defaultDiscord,
} from "../storage";
import {
  blankAnime, parseAniListJson, stripHtml, compactDescription, dedupeCredits,
  formatMalName, animeTitleKey, animeKeys, animeFromAniList, roleRank, allGenreOptions,
  genreAliases, roleLabel, roleIcon, animeSlug, animeEpisodeCount, latestEpisodeInfo,
  announceDiscord, blankEpisode, blankNews, adProviders, withAudit, iconUrls,
  adminTabFromPath, adminPathForTab, canManageApis, editableRolesFor,
  formatIst, breakdownDuration, computePremiumExpiry, autoHeroBanners, notificationOrigin,
  type AdminTab, type AniListMedia, type AniListPageResult,
  type DbStats,
  FastImage, RoleBadge, ImageCropModal, CropUpload, MarkdownTerms,
  useDbStats, DbStatusDot, TURSO_PLANS, planIdFromQuota,
} from "../shared";
import { AutoAddAnime } from "./admin/AutoAddAnime";

// v17: Shared GraphQL fragments for characters + staff.
// These mirror the server-side scraper's CHARACTER_EDGE_FIELDS and
// STAFF_EDGE_FIELDS — the frontend and server now query the SAME expanded
// field set, so imports via either path produce identical data.
//
// CRITICAL: Voice actors are queried with language: ENGLISH (user
// preference). The server-side scraper has a second-pass Japanese VA
// fallback for characters without an English VA; the frontend skips that
// for speed (most popular anime have English VAs for main characters).
//
// NOTE: AniList's Character type does NOT have dateOfDeath, yearsActive,
// homeTown, or primaryOccupations — those are Staff-only. The voice actors
// (who ARE Staff nodes) get the full Staff field set.
const ANILIST_CHARACTER_EDGE_FIELDS = `
  role
  node {
    id
    name { first middle last full native alternative }
    image { large medium }
    description(asHtml: false)
    siteUrl
    gender
    age
    bloodType
    dateOfBirth { year month day }
    favourites
  }
  voiceActors(language: ENGLISH, sort: RELEVANCE) {
    id
    name { first middle last full native }
    image { large }
    language
    description(asHtml: false)
    siteUrl
    gender
    dateOfBirth { year month day }
    dateOfDeath { year month day }
    favourites
    yearsActive
    homeTown
    primaryOccupations
  }
`;
const ANILIST_STAFF_EDGE_FIELDS = `
  role
  node {
    id
    name { first middle last full native alternative }
    image { large medium }
    description(asHtml: false)
    siteUrl
    gender
    age
    bloodType
    dateOfBirth { year month day }
    dateOfDeath { year month day }
    favourites
    yearsActive
    homeTown
    primaryOccupations
  }
`;

export function Admin({ data, commit, setData, currentUser, allowed, setMessage, refreshData }: { data: AppData; commit: (d: AppData) => void; setData: (d: AppData) => void; currentUser: User | null; allowed: boolean; setMessage: (v: string) => void; refreshData?: () => Promise<void> }) {
  const [tab, setTab] = useState<AdminTab>(() => adminTabFromPath());
  const [selectedId, setSelectedId] = useState(data.animes[0]?.id ?? "");
  const [searchAnime, setSearchAnime] = useState("");
  const [draft, setDraft] = useState<Anime>(data.animes.find((a) => a.id === selectedId) ?? blankAnime());
  const openAdminTab = (next: AdminTab) => {
    setTab(next);
    window.history.pushState(null, "", adminPathForTab[next]);
    window.scrollTo(0, 0);
  };
  useEffect(() => { setDraft(data.animes.find((a) => a.id === selectedId) ?? blankAnime()); }, [selectedId]);
  // v22 FIX: the draft form now reloads ONLY when the SELECTION changes. It
  // used to also key on `data.animes`, so the background auto-refresh (which
  // replaces the data object every few seconds while the Auto Add importer
  // runs) wiped whatever the admin was typing mid-edit.
  const animeDataRef = useRef(data);
  animeDataRef.current = data;
  if (!allowed) return <div className="page-shell empty-state"><h1>You don't have permission to access this panel.</h1><p>Staff or higher role is required.</p></div>;
  const saveAnime = () => {
    const cleanDraft = { ...draft, title: draft.title || "Untitled Anime" };
    const previous = data.animes.find((a) => a.id === cleanDraft.id);
    const exists = !!previous;
    const next = { ...data, animes: exists ? data.animes.map((a) => a.id === cleanDraft.id ? cleanDraft : a) : [...data.animes, cleanDraft] };
    commit(withAudit(next, currentUser, exists ? "anime:edit" : "anime:create", cleanDraft.title, `${exists ? "Edited" : "Created"} anime ${cleanDraft.title}`));
    // v18 Discord announcements (rebuilt bot):
    //   new anime   -> "A new anime <title> has been added in our website"
    //   new season  -> "<title> Season <n> has been released"
    //   new episode -> "<title> Episode <n> has been released"
    // Each message carries an embed (anime title -> anime page URL, poster
    // image) and mentions the configured role, if any, under the text.
    const discordConfig: DiscordConfig = { ...defaultDiscord, ...data.discord };
    // v24: link origin = the admin's Domain setting (Notifications tab) when
    // set — otherwise the current browser origin. Stops announcements from
    // linking to an internal host visitors can't reach.
    const animePageUrl = `${notificationOrigin(discordConfig)}/anime/${animeSlug(cleanDraft)}`;
    // v18.1: every embed now also carries the anime synopsis/description.
    const animeDescription = String(cleanDraft.synopsis || "");
    if (!exists && discordConfig.announceNewAnime) {
      void announceDiscord(discordConfig, { type: "anime", animeName: cleanDraft.title, poster: cleanDraft.poster, description: animeDescription, url: animePageUrl });
    }
    // v18: NEW SEASON announcement — fires when an existing anime gains a
    // season it did not have before. A brand-new anime (exists=false) only
    // gets the "new anime" announcement above, never a season one.
    const addedSeason = exists && previous
      ? [...cleanDraft.seasons]
          .sort((a, b) => b.number - a.number)
          .find((s) => !previous.seasons.some((p) => p.id === s.id || Number(p.number) === Number(s.number)))
      : undefined;
    if (addedSeason && discordConfig.announceNewSeason) {
      void announceDiscord(discordConfig, { type: "season", animeName: cleanDraft.title, seasonNumber: addedSeason.number, poster: cleanDraft.poster, description: animeDescription, url: animePageUrl });
    }
    // NEW EPISODE announcement — only when episodes were added WITHOUT a new
    // season (a fresh season's episodes are covered by the season message).
    if (!addedSeason && exists && discordConfig.announceNewEpisode && previous && animeEpisodeCount(cleanDraft) > animeEpisodeCount(previous)) {
      const latest = latestEpisodeInfo(cleanDraft);
      if (latest) void announceDiscord(discordConfig, { type: "episode", animeName: cleanDraft.title, episodeNumber: latest.episode.number, poster: cleanDraft.poster, description: animeDescription, url: animePageUrl });
    }
    setSelectedId(cleanDraft.id);
    openAdminTab("anime");
    setMessage("Saved changes successfully.");
  };
  const delAnime = async (id = draft.id) => {
    const deleted = data.animes.find((a) => a.id === id);
    if (!deleted) return;
    // v16: Use the explicit /api/anime/delete endpoint instead of relying
    // on the full-sync delete in writeToTables (which was removed to
    // protect background-imported anime from stale frontend commits).
    try {
      const r = await fetch("/api/anime/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ animeId: id }),
      });
      const json = await r.json();
      if (!json.ok) {
        setMessage(json.error || "Failed to delete anime.");
        return;
      }
    } catch (err: any) {
      setMessage(err?.message || "Failed to delete anime.");
      return;
    }
    // Record the deletion in the audit log via commit (this only writes
    // the audit_logs table — anime are already deleted on the server).
    const next = data.animes.filter((a) => a.id !== id);
    commit(withAudit({ ...data, animes: next }, currentUser, "anime:delete", deleted.title ?? id, `Deleted anime ${deleted.title ?? id}`));
    setSelectedId(next[0]?.id ?? "");
    setMessage("Anime deleted.");
  };
  const makeNewAnime = () => {
    const next = blankAnime();
    next.seasons = [{ id: makeId("season"), title: "Season 1", number: 1, parts: [] }];
    setDraft(next);
    setSelectedId(next.id);
    openAdminTab("add");
  };
  const visibleAnime = data.animes.filter((anime) => anime.title.toLowerCase().includes(searchAnime.toLowerCase()) || anime.genre.toLowerCase().includes(searchAnime.toLowerCase()));
  return <div className="admin-page"><aside className="admin-sidebar"><h1>Admin</h1><small>Secret owner console</small><button className={tab === "dashboard" ? "active" : ""} onClick={() => openAdminTab("dashboard")}>Dashboard</button><button className={tab === "users" ? "active" : ""} onClick={() => openAdminTab("users")}>Users</button><button className={tab === "anime" ? "active" : ""} onClick={() => openAdminTab("anime")}>Anime List</button><button className={tab === "add" ? "active" : ""} onClick={makeNewAnime}>Add Anime</button><button className={tab === "news" ? "active" : ""} onClick={() => openAdminTab("news")}>News</button><button className={tab === "hero" ? "active" : ""} onClick={() => openAdminTab("hero")}>Hero Banner</button><button className={tab === "ads" ? "active" : ""} onClick={() => openAdminTab("ads")}>Ads</button><button className={tab === "sponsor" ? "active" : ""} onClick={() => openAdminTab("sponsor")}>Sponsor</button><button className={tab === "database" ? "active" : ""} onClick={() => openAdminTab("database")}>Database</button><button className={tab === "discord" ? "active" : ""} onClick={() => openAdminTab("discord")}>Notifications</button><button className={tab === "email" ? "active" : ""} onClick={() => openAdminTab("email")}>Email</button>{canManageApis(currentUser?.role) && <button className={tab === "api" ? "active" : ""} onClick={() => openAdminTab("api")}>API Keys</button>}<button className={tab === "footer" ? "active" : ""} onClick={() => openAdminTab("footer")}>Footer</button><button className={tab === "termsAdmin" ? "active" : ""} onClick={() => openAdminTab("termsAdmin")}>Terms</button><button className={tab === "aniAi" ? "active" : ""} onClick={() => openAdminTab("aniAi")}>Ani Ai</button><button className={tab === "autoAdd" ? "active" : ""} onClick={() => openAdminTab("autoAdd")}>Auto Add Anime</button><button className={tab === "site" ? "active" : ""} onClick={() => openAdminTab("site")}>Site Settings</button><button className={tab === "audit" ? "active" : ""} onClick={() => openAdminTab("audit")}>Audit Logs</button></aside><section className="admin-editor">{tab === "dashboard" && <AdminDashboard data={data} />}{tab === "users" && <UsersAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "site" && <SiteSettingsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Site Settings", "Updated site settings"))} setMessage={setMessage} />}{tab === "footer" && <FooterAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Footer", "Updated footer settings"))} setMessage={setMessage} />}{tab === "termsAdmin" && <TermsAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Terms", "Updated terms page"))} setMessage={setMessage} />}{tab === "aniAi" && <AniAiAdmin data={data} commit={commit} currentUser={currentUser} setMessage={setMessage} />}{tab === "autoAdd" && <AutoAddAnime data={data} commit={commit} currentUser={currentUser} setMessage={setMessage} refreshData={refreshData} />}{tab === "ads" && <AdsAdmin data={data} commit={(next) => { void commit(withAudit(next, currentUser, "settings:edit", "Ads", "Updated ad settings")); setMessage("Saved changes successfully."); }} />}{tab === "sponsor" && <SponsorAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Sponsor", "Updated sponsor overlay"))} setMessage={setMessage} />}{tab === "database" && <DatabaseAdmin data={data} commit={(next) => { void commit(withAudit(next, currentUser, "settings:edit", "Database", "Updated database settings")); setMessage("Saved changes successfully."); }} setData={setData} />}{tab === "discord" && <DiscordAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "discord:edit", "Notifications", "Updated notification settings"))} setMessage={setMessage} />}{tab === "email" && <EmailAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "email:edit", "Email", "Updated email settings"))} setMessage={setMessage} />}{tab === "api" && <ApiAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "news" && <NewsAdmin data={data} commit={commit} currentUser={currentUser} />}{tab === "hero" && <HeroBannerAdmin data={data} commit={(next) => commit(withAudit(next, currentUser, "settings:edit", "Hero Banner", "Updated hero banner"))} setMessage={setMessage} />}{tab === "audit" && <AuditLogsAdmin data={data} />}{tab === "anime" && <><div className="admin-section-head"><div><h2>Anime List</h2><p>Search, edit, or delete titles.</p></div><button className="btn-primary" onClick={makeNewAnime}>Add Anime</button></div><label className="field"><span>Search anime</span><input value={searchAnime} onChange={(e) => setSearchAnime(e.target.value)} placeholder="Title or genre" /></label><div className="admin-anime-layout"><div className="admin-anime-list">{visibleAnime.map((a) => <button key={a.id} className={a.id === draft.id ? "active" : ""} onClick={() => setSelectedId(a.id)}><img src={a.poster} alt="" /><span><strong>{a.title}</strong><small>{(a.genres?.length ? a.genres : [a.genre]).join(", ")} - {a.seasons.length} season(s)</small></span></button>)}</div><div><AnimeForm draft={draft} setDraft={setDraft} setMessage={setMessage} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Save Changes</button><button className="danger" onClick={() => delAnime()}>Delete Anime</button></div><SeasonManager anime={draft} setAnime={setDraft} /></div></div></>}{tab === "add" && <><div className="admin-section-head"><div><h2>Add Anime</h2><p>Use AniList ID for metadata sync, then add streams/seasons as needed.</p></div></div><AnimeForm draft={draft} setDraft={setDraft} setMessage={setMessage} /><div className="admin-actions"><button className="btn-primary" onClick={saveAnime}>Create Anime</button><button className="btn-outline" onClick={makeNewAnime}>Clear Form</button></div><SeasonManager anime={draft} setAnime={setDraft} /></>}</section></div>;
}

export function SiteSettingsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState<SiteSettings>(data.settings);
  // v22 FIX: only re-sync the form when the SAVED settings actually change
  // (deep compare). A background data refresh with identical content no
  // longer wipes the admin's unsaved edits.
  const settingsSigRef = useRef<string>(JSON.stringify(data.settings));
  useEffect(() => {
    const sig = JSON.stringify(data.settings);
    if (sig === settingsSigRef.current) return;
    settingsSigRef.current = sig;
    setDraft(data.settings);
  }, [data.settings]);
  const set = (patch: Partial<SiteSettings>) => setDraft({ ...draft, ...patch });
  const save = () => {
    // Always ensure a non-empty site name — even when a logo is uploaded
    // we keep the siteName in the DB so the manifest <title>, document
    // <title>, footer copyright, and PWA install prompt name stay valid.
    const siteName = (draft.siteName || "").trim() || "Anisaw";
    commit({ ...data, settings: { ...draft, siteName } });
    setMessage("Saved changes successfully.");
  };
  // v25: the hero/navbar preview variables above were removed together with
  // the Site Settings "Preview" panel (the user asked for it to go — the
  // real, exact preview lives in the Hero Banner tab now).
  return (
    <div>
      <div className="admin-section-head">
        <div>
          <h2>Site Settings</h2>
        </div>
      </div>
      <div className="site-settings-grid">
        {/* ─────────────── BRAND IDENTITY (rebuilt v18) ─────────────── */}
        <section className="admin-panel">
          <h3>Brand Identity</h3>

          {/* 1) Site name — always kept even when a logo is set, so the
              PWA manifest name, document.title, and footer copyright stay
              valid even if the logo image ever fails to load. */}
          <label className="field">
            <span>Website name <em className="muted" style={{ fontWeight: 400 }}>(required)</em></span>
            <input
              value={draft.siteName}
              onChange={(e) => set({ siteName: e.target.value })}
              placeholder="Anisaw"
              maxLength={48}
            />
          </label>

          {/* 2) Site logo — wide brand image (icon + name combined).
              When set, the navbar HIDES the text site name and shows this
              image instead. Clicking the logo always goes home.
              v18.5: Image is uploaded to the server, converted to PNG, and
              saved as public/sitelogo.png. The URL /sitelogo.png?v=<ts> is
              stored in settings. No crop — any size accepted. */}
          <div className="brand-asset-block">
            <div className="brand-asset-head">
              <strong>Site logo</strong>
              <span className="muted">shown in the navbar</span>
            </div>
            <CropUpload
              label="Upload site logo"
              serverSave={{ type: "siteLogo" }}
              onDone={(url) => set({ siteLogoUrl: url })}
            />
            {draft.siteLogoUrl && (
              <div className="brand-asset-preview">
                <div className="brand-asset-preview-bar brand-asset-preview-bar-wide">
                  <img src={draft.siteLogoUrl} alt="Site logo preview" className="brand-asset-preview-logo brand-asset-preview-logo-wide" />
                </div>
                <div className="admin-actions">
                  <button className="btn-outline" onClick={async () => { try { await fetch(`/api/admin/brand-asset?type=siteLogo`, { method: "DELETE" }); } catch { /* non-fatal */ } set({ siteLogoUrl: "" }); }}>Remove logo</button>
                </div>
              </div>
            )}
          </div>

          {/* 3) Favicon — the small icon shown before the website name
              in the browser tab. v18.6: Image is uploaded to the server,
              auto-resized to ≤256px, converted from PNG to ICO format,
              and saved as public/favicon.ico (overwriting the previous
              file). The apple-touch-icon.png (iOS home-screen icon) is
              also updated with the same image. No crop modal — any
              reasonable image dimensions accepted. */}
          <div className="brand-asset-block">
            <div className="brand-asset-head">
              <strong>Favicon</strong>
              <span className="muted">browser tab icon</span>
            </div>
            <CropUpload
              label="Upload favicon"
              serverSave={{ type: "favicon" }}
              onDone={(url) => {
                // v18.6: mirror the server's smart-mirror logic on the
                // client side. The server bumps appIconUrl to the new
                // favicon URL WHENEVER the previous appIconUrl was empty,
                // equal to the previous faviconUrl, or pointed at a
                // /favicon.ico URL (i.e., the admin had NOT uploaded a
                // separate PWA icon). If appIconUrl pointed at a
                // /pwa-icon.svg URL, the admin set a separate PWA icon
                // and we leave it alone.
                //
                // This MUST match the server's logic in
                // /api/admin/brand-asset POST handler, otherwise the
                // next "Save changes" click would send a stale
                // appIconUrl back to the server and re-introduce the
                // "old favicon still shows" bug.
                const prevAppIcon = draft.appIconUrl || "";
                const prevFavicon = draft.faviconUrl || "";
                const appIconIsFaviconMirror =
                  !prevAppIcon ||
                  prevAppIcon === prevFavicon ||
                  /^\/favicon\.ico(\?|$|#)/i.test(prevAppIcon);
                set({
                  faviconUrl: url,
                  appIconUrl: appIconIsFaviconMirror ? url : prevAppIcon
                });
              }}
            />
            {draft.faviconUrl && (
              <div className="brand-asset-preview">
                <div className="brand-asset-preview-bar">
                  <img src={draft.faviconUrl} alt="Favicon preview" className="brand-asset-preview-favicon" />
                </div>
                <div className="admin-actions">
                  <button className="btn-outline" onClick={async () => { try { await fetch(`/api/admin/brand-asset?type=favicon`, { method: "DELETE" }); } catch { /* non-fatal */ } set({ faviconUrl: "" }); }}>Remove favicon</button>
                </div>
              </div>
            )}
          </div>

          {/* 4) PWA app icon — separate icon used by the OS when the site
              is installed as an app. Falls back to the favicon when not
              set. v18.6: clarified the wording so it's clear the favicon
              is the default and this is an OPTIONAL override. */}
          <div className="brand-asset-block">
            <div className="brand-asset-head">
              <strong>PWA app icon <em className="muted" style={{ fontWeight: 400 }}>(optional)</em></strong>
              <span className="muted">install icon · falls back to favicon</span>
            </div>
            <CropUpload
              label="Upload PWA app icon"
              serverSave={{ type: "pwaIcon" }}
              onDone={(url) => set({ appIconUrl: url })}
            />
            {draft.appIconUrl && draft.appIconUrl !== draft.faviconUrl && (
              <div className="brand-asset-preview">
                <div className="brand-asset-preview-bar">
                  <img src={draft.appIconUrl} alt="PWA icon preview" className="brand-asset-preview-favicon" />
                </div>
                <div className="admin-actions">
                  <button className="btn-outline" onClick={async () => { try { await fetch(`/api/admin/brand-asset?type=pwaIcon`, { method: "DELETE" }); } catch { /* non-fatal */ } set({ appIconUrl: "" }); }}>Remove PWA icon</button>
                </div>
              </div>
            )}
          </div>

          <button className="btn-primary full" onClick={save}>Save Site Settings</button>
        </section>

        <section className="admin-panel">
          <h3>Theme Configuration</h3>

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
        {/* v25: the old "Preview" panel (Navbar brand + Hero banner mock +
            "Density / Radius / Cols" caption) was REMOVED per the user's
            request — the real navbar + hero previews live in the Hero Banner
            tab with exact desktop/mobile replicas. */}
      </div>
    </div>
  );
}

export function HeroBannerAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [search, setSearch] = useState("");
  // v24: only inject the legacy single-banner fallback when it actually has
  // content — the old code ALWAYS created a banner slot, which is where the
  // permanent "1 - untitled" entry came from.
  const buildDraft = (settings: SiteSettings): SiteSettings => {
    const stored = settings.heroBanners?.length ? settings.heroBanners : [];
    if (stored.length > 0) return { ...settings, heroBanners: stored };
    if (settings.heroAnimeId || settings.heroBannerUrl) {
      return { ...settings, heroBanners: [{ id: makeId("hero"), animeId: settings.heroAnimeId, imageUrl: settings.heroBannerUrl }] };
    }
    return { ...settings, heroBanners: [] };
  };
  const [draft, setDraft] = useState<SiteSettings>(() => buildDraft(data.settings));
  const [selectedBannerId, setSelectedBannerId] = useState(draft.heroBanners[0]?.id ?? "");
  const [cropSrc, setCropSrc] = useState("");
  const [pendingSize, setPendingSize] = useState<SiteSettings["heroBannerSize"] | "">("");
  // v24 FIX ("after we select another banner after few seconds it goes in 1
  // again" + "banner height ... back to the default one"): the old effect
  // keyed on data.settings and reset the draft EVERY background data refresh
  // (the poll replaces the object every few seconds). A signature guard now
  // only reloads the form when the SAVED settings actually changed.
  const heroSigRef = useRef<string>(JSON.stringify(data.settings));
  useEffect(() => {
    const sig = JSON.stringify(data.settings);
    if (sig === heroSigRef.current) return;
    heroSigRef.current = sig;
    const next = buildDraft(data.settings);
    setDraft(next);
    setSelectedBannerId((current) => next.heroBanners.some((banner) => banner.id === current) ? current : next.heroBanners[0]?.id ?? "");
  }, [data.settings]);

  const visibleAnime = data.animes.filter((anime) => anime.title.toLowerCase().includes(search.toLowerCase()) || anime.genre.toLowerCase().includes(search.toLowerCase()));

  // v23 AUTO HERO BANNERS: the full rotation = manual banners + auto banners
  // (recently imported anime with a banner image, capped at 5) — computed
  // with the exact same helper the home page uses, so what you see here is
  // what visitors get.
  const autoBanners = autoHeroBanners(data.animes, draft.heroBanners, draft);
  const allBanners: { id: string; animeId: string; imageUrl: string; auto?: boolean; title?: string; size?: SiteSettings["heroBannerSize"] }[] = [
    ...draft.heroBanners.map((b) => ({ ...b, auto: false })),
    ...autoBanners.map((b) => ({ ...b, auto: true })),
  ];
  const selectedBanner = allBanners.find((banner) => banner.id === selectedBannerId) ?? allBanners[0];
  const selectedAnime = data.animes.find((anime) => anime.id === selectedBanner?.animeId) ?? data.animes.find((anime) => anime.id === draft.heroAnimeId);
  const previewImage = selectedBanner?.imageUrl || selectedAnime?.banner || selectedAnime?.poster || "";
  const isAutoSelected = Boolean(selectedBanner?.auto);
  // v24: the effective height of the selected banner (its own override, else
  // the global setting) — shown next to the height control.
  const effectiveSize = selectedBanner?.size ?? draft.heroBannerSize ?? "leaderboard";

  const updateBanner = (patch: Partial<{ animeId: string; imageUrl: string; size?: SiteSettings["heroBannerSize"] }>) => setDraft({ ...draft, heroBanners: draft.heroBanners.map((banner) => banner.id === selectedBanner?.id ? { ...banner, ...patch } : banner) });
  const addBanner = () => {
    if (draft.heroBanners.length >= 10) return setMessage("Maximum 10 hero banners allowed.");
    const next = { id: makeId("hero"), animeId: data.animes[0]?.id ?? "", imageUrl: "" };
    setDraft({ ...draft, heroBanners: [...draft.heroBanners, next] });
    setSelectedBannerId(next.id);
  };
  // v24: deleting an AUTO banner HIDES that anime from the hero (its banner is
  // derived from the anime itself — hiding is the only way to remove it).
  // Deleting a MANUAL banner removes the slot entirely. The Delete button
  // now sits directly under the banner selector (it used to be buried at the
  // bottom of the anime list — "where is delete banner").
  const removeBanner = () => {
    if (!selectedBanner) return;
    if (isAutoSelected) {
      const hidden = [...new Set([...(draft.heroHiddenAnimeIds || []), selectedBanner.animeId])].filter(Boolean);
      setDraft({ ...draft, heroHiddenAnimeIds: hidden });
      setMessage("Removed from the hero rotation. Save to apply.");
      return;
    }
    const next = draft.heroBanners.filter((banner) => banner.id !== selectedBanner?.id);
    setDraft({ ...draft, heroBanners: next });
    setSelectedBannerId(next[0]?.id ?? "");
    setMessage("Banner deleted. Save to apply.");
  };
  const restoreAutoBanners = () => setDraft({ ...draft, heroHiddenAnimeIds: [] });
  // v25 SAVE-ON-APPLY: both Apply buttons now SAVE IMMEDIATELY. The old
  // flow only updated the form and required a separate "Save Hero Banners"
  // click — the admin applied a height, refreshed, and the height was back
  // to "Short" because it was never persisted. Applying = saving now.
  const heroSizeLabel = (size: SiteSettings["heroBannerSize"]) => ({
    leaderboard: "Short Hero",
    "large-mobile": "Mobile Hero",
    "medium-rectangle": "Medium Hero",
    "large-rectangle": "Large Hero",
    "half-page": "Tall Hero",
  } as Record<SiteSettings["heroBannerSize"], string>)[size] || String(size);
  const commitHeroSettings = (settingsDraft: SiteSettings) => {
    const banners = settingsDraft.heroBanners
      .filter((b) => b.animeId || b.imageUrl)
      .slice(0, 10);
    const first = banners[0];
    commit({ ...data, settings: { ...settingsDraft, heroBanners: banners, heroAutoBanners: settingsDraft.heroAutoBanners !== false, heroHiddenAnimeIds: settingsDraft.heroHiddenAnimeIds || [], heroAnimeId: first?.animeId ?? "", heroBannerUrl: first?.imageUrl ?? "" } });
  };
  const applySizeToAll = () => {
    if (!pendingSize) return setMessage("Pick a height first.");
    const next = { ...draft, heroBannerSize: pendingSize, heroBanners: draft.heroBanners.map((b) => ({ ...b, size: undefined })) };
    setDraft(next);
    setPendingSize("");
    commitHeroSettings(next);
    setMessage(`Height saved for ALL banners (${heroSizeLabel(pendingSize)}) — it persists across refreshes now.`);
  };
  const applySizeToThisBanner = () => {
    if (!pendingSize) return setMessage("Pick a height first.");
    if (isAutoSelected || !selectedBanner) return setMessage("Select a manual banner first (auto banners use the global height).");
    const next = { ...draft, heroBanners: draft.heroBanners.map((banner) => banner.id === selectedBanner.id ? { ...banner, size: pendingSize } : banner) };
    setDraft(next);
    setPendingSize("");
    commitHeroSettings(next);
    setMessage(`Height saved for this banner only (${heroSizeLabel(pendingSize)}).`);
  };
  const save = () => {
    // v24: drop EMPTY manual banner slots (no anime, no image) so no
    // "untitled" phantoms are ever persisted.
    commitHeroSettings(draft);
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Hero Banner</h2></div><div className="admin-actions"><button className="btn-outline" onClick={addBanner}>Add Banner</button><button className="btn-primary" onClick={save}>Save Hero Banners</button></div></div><div className="admin-anime-layout"><section className="admin-panel"><label className="field"><span>Banner slots ({allBanners.length})</span><select value={selectedBanner?.id ?? ""} onChange={(e) => setSelectedBannerId(e.target.value)}>{allBanners.map((banner, index) => { const anime = data.animes.find((a) => a.id === banner.animeId); const label = anime?.title || banner.title || (banner.imageUrl ? "Custom image" : "Empty slot"); return <option key={banner.id} value={banner.id}>{index + 1}. {label}{banner.auto ? " (auto)" : ""}</option>; })}</select></label>
    {/* v24: DELETE right under the selector — always visible while a banner
        is selected (manual → delete slot, auto → hide that anime). */}
    {selectedBanner && <button className="danger full" style={{ marginBottom: 12 }} onClick={removeBanner}>{isAutoSelected ? "Hide This Auto Banner" : "Delete Selected Banner"}</button>}
    <div className="site-settings-grid"><label className="field"><span>Rotation seconds</span><select value={String(draft.heroRotationSeconds || 4)} onChange={(e) => setDraft({ ...draft, heroRotationSeconds: Number(e.target.value) })}><option value="3">3 seconds</option><option value="4">4 seconds</option><option value="5">5 seconds</option></select></label><label className="field"><span>Brightness</span><input type="range" min="30" max="100" value={draft.heroBrightness ?? 68} onChange={(e) => setDraft({ ...draft, heroBrightness: Number(e.target.value) })} /></label></div>
    {/* v24 PER-BANNER HEIGHT: pick a height, then choose whether it applies
        to ALL banners (global default, clears overrides) or ONLY this banner
        (stored on the banner itself). */}
    <label className="field"><span>Banner height {selectedBanner && !isAutoSelected && selectedBanner.size ? `(this banner: ${selectedBanner.size}, default: ${draft.heroBannerSize || "leaderboard"})` : `(all banners: ${draft.heroBannerSize || "leaderboard"})`}</span><select value={pendingSize || effectiveSize} onChange={(e) => setPendingSize(e.target.value as SiteSettings["heroBannerSize"])}><option value="leaderboard">Short Hero (1280×360, 3.55:1)</option><option value="large-mobile">Mobile Hero (1280×420, 3.05:1)</option><option value="medium-rectangle">Medium Hero (1280×500, 2.56:1)</option><option value="large-rectangle">Large Hero (1280×620, 2.07:1)</option><option value="half-page">Tall Hero (1280×760, 1.68:1)</option></select></label>
    <div className="hero-size-apply-row">
      <button className="btn-primary" onClick={applySizeToAll}>Apply for all banners</button>
      <button className="btn-outline" onClick={applySizeToThisBanner}>Apply for only this banner</button>
    </div>
    <label className="field"><span>Auto hero banners (max 5)</span><select value={draft.heroAutoBanners === false ? "off" : "on"} onChange={(e) => setDraft({ ...draft, heroAutoBanners: e.target.value === "on" })}><option value="on">On — imported anime join the hero automatically</option><option value="off">Off — only the banners I add myself</option></select></label><label className="field"><span>Search anime for this banner</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Anime title or genre" /></label><div className="admin-anime-list">{visibleAnime.map((anime) => <button key={anime.id} className={anime.id === selectedBanner?.animeId ? "active" : ""} onClick={() => updateBanner({ animeId: anime.id })}><img src={anime.poster} alt="" /><span><strong>{anime.title}</strong><small>{anime.genre}</small></span></button>)}</div>{(draft.heroHiddenAnimeIds?.length || 0) > 0 && <button className="btn-outline full" onClick={restoreAutoBanners}>Restore hidden auto banners ({(draft.heroHiddenAnimeIds || []).length})</button>}</section><section className="admin-panel"><h3>{selectedAnime?.title ?? selectedBanner?.title ?? "Hero media"}</h3>{!isAutoSelected && (<><label className="field"><span>Image / GIF link</span><input value={selectedBanner?.imageUrl ?? ""} onChange={(e) => updateBanner({ imageUrl: e.target.value })} placeholder="https://.../banner.gif" /></label><CropUpload label="Upload image / GIF" aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} /></>)}{isAutoSelected && <p className="muted" style={{ marginBottom: 10 }}>Auto banner — uses this anime&apos;s own banner image.</p>}<HeroPreview banners={allBanners} selectedId={selectedBanner?.id ?? ""} animes={data.animes} settings={draft} sizeOverride={pendingSize} onPreviewClick={() => !isAutoSelected && previewImage && setCropSrc(previewImage)} onSelect={(id) => setSelectedBannerId(id)} />{cropSrc && !isAutoSelected && <ImageCropModal src={cropSrc} aspect={16 / 9} onDone={(url) => updateBanner({ imageUrl: url })} onClose={() => setCropSrc("")} />}</section></div></div>;
}

// v25 HERO PREVIEW — an EXACT replica of the homepage hero banner.
// ---------------------------------------------------------------------------
// What the user asked for, and how it's implemented:
//   • "Make the preview EXACTLY the same as the homepage hero banner" — the
//     preview renders the REAL .home-hero markup at a NATIVE viewport width
//     (1280px desktop / 390px mobile) with the same hero-size-* heights
//     (plus the navbar band, exactly like the homepage where the banner
//     passes through the transparent navbar), then scales the whole thing
//     down with a CSS transform so it fits the admin panel. Proportions,
//     fonts, gradients and button sizes are pixel-identical to the site —
//     no more squished preview.
//   • "Add 2 types of preview: mobile screen preview and desktop screen
//     preview" — the Desktop / Mobile toggle switches the simulated viewport.
//   • "Show preview BEFORE save so I can see how it looks" — picking a height
//     in the dropdown immediately previews it (sizeOverride) before Apply.
//   • Dots switch the selected banner (same as v23/v24).
export function HeroPreview({ banners, selectedId, animes, settings, sizeOverride, onPreviewClick, onSelect }: { banners: { id: string; animeId: string; imageUrl: string; auto?: boolean; title?: string; size?: SiteSettings["heroBannerSize"] }[]; selectedId: string; animes: Anime[]; settings: SiteSettings; sizeOverride?: SiteSettings["heroBannerSize"] | ""; onPreviewClick: () => void; onSelect: (id: string) => void }) {
  const [mode, setMode] = useState<"desktop" | "mobile">("desktop");
  const frameRef = useRef<HTMLDivElement | null>(null);
  const heroRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.5);
  const [heroHeight, setHeroHeight] = useState(424);

  const banner = banners.find((b) => b.id === selectedId) ?? banners[0];
  const anime = banner ? animes.find((a) => a.id === banner.animeId) : undefined;
  const imageUrl = banner?.imageUrl || anime?.banner || anime?.poster || "";
  const index = banner ? banners.findIndex((b) => b.id === banner.id) : -1;
  // v25 LIVE PREVIEW: the height picked in the dropdown (before Apply) wins,
  // so the admin sees the change BEFORE saving. Falls back to the banner's
  // own override, then the global setting — exactly like the homepage.
  const previewSize = (sizeOverride || banner?.size || settings.heroBannerSize || "leaderboard") as SiteSettings["heroBannerSize"];
  const viewportWidth = mode === "desktop" ? 1280 : 390;

  // Scale the native-size hero down to the panel width, and track the hero's
  // layout height (offsetHeight ignores the transform) to size the frame.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const update = () => {
      const w = frame.clientWidth;
      if (w > 0) setScale(Math.min(1, w / viewportWidth));
      if (heroRef.current) setHeroHeight(heroRef.current.offsetHeight);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(frame);
    if (heroRef.current) ro.observe(heroRef.current);
    return () => ro.disconnect();
  }, [viewportWidth, previewSize, mode, selectedId, banners.length]);

  return (
    <div className="admin-hero-preview-wrap">
      <div className="hero-preview-toolbar">
        <button className={`hero-preview-mode-btn${mode === "desktop" ? " active" : ""}`} onClick={() => setMode("desktop")} title="Preview on a 1280px desktop screen">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2" /><line x1="8" y1="21" x2="16" y2="21" /><line x1="12" y1="17" x2="12" y2="21" /></svg>
          Desktop preview
        </button>
        <button className={`hero-preview-mode-btn${mode === "mobile" ? " active" : ""}`} onClick={() => setMode("mobile")} title="Preview on a 390px mobile screen">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2.5" /><line x1="10.5" y1="18.5" x2="13.5" y2="18.5" /></svg>
          Mobile preview
        </button>
        <span className="hero-preview-note">Exact homepage replica — {mode === "desktop" ? "1280px desktop" : "390px mobile"} screen, scaled to fit.</span>
      </div>
      <div className="hero-preview-frame" ref={frameRef} style={{ height: Math.max(150, Math.round(heroHeight * scale)) }}>
        <div
          className={`hero-preview-viewport${mode === "mobile" ? " hero-preview-mobile" : ""}`}
          style={{ width: viewportWidth, transform: `scale(${scale})` }}
        >
          <div
            className={`home-hero hero-size-${previewSize}`}
            ref={heroRef}
            onClick={onPreviewClick}
            style={{ cursor: imageUrl && !banner?.auto ? "pointer" : "default" }}
          >
            <div className="home-hero-bg" style={{ backgroundImage: `url(${imageUrl})`, filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} />
            <div className="home-hero-overlay" />
            <div className="home-hero-content">
              <h1>{anime?.title || banner?.title || (banner ? "Untitled banner" : "No banner selected")}</h1>
              <div className="hero-btns">
                <button className="btn-primary">Watch</button>
                <button className="btn-outline">To Watch</button>
              </div>
              {banners.length > 1 && <div className="hero-dots">{banners.map((item, i) => <button key={item.id} className={i === index ? "active" : ""} onClick={(e) => { e.stopPropagation(); onSelect(item.id); }} aria-label={`Banner ${i + 1}`} />)}</div>}
            </div>
          </div>
          {/* Mini transparent navbar — the same one that floats over the
              hero on the homepage (v25: the banner passes through it). */}
          <div className="hero-preview-nav">
            <span className="logo">{settings.siteLogoUrl ? <img className="site-logo" src={settings.siteLogoUrl} alt="" /> : (settings.siteName || "Anisaw")}</span>
            <span className="links"><span>Home</span><span>Catalog</span><span>News</span><span>Collections</span></span>
            <span className="searchbox">Search here...</span>
          </div>
        </div>
      </div>
      <p className="muted" style={{ marginTop: 8, fontSize: 12 }}>Banner {index + 1} of {banners.length}{banner?.auto ? " · auto" : ""}{sizeOverride ? " · previewing the picked height (not saved yet)" : banner?.size ? ` · own height (${banner.size})` : " · default height"} · same brightness and rotation as the homepage.</p>
    </div>
  );
}

export function EmailAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.email);
  // v22 FIX: same deep-compare guard as SiteSettingsAdmin.
  const emailSigRef = useRef<string>(JSON.stringify(data.email));
  useEffect(() => {
    const sig = JSON.stringify(data.email);
    if (sig === emailSigRef.current) return;
    emailSigRef.current = sig;
    setDraft(data.email);
  }, [data.email]);
  return <div><div className="admin-section-head"><div><h2>Email & OTP</h2><p>Email verification and OTP setup for sign-in.</p></div></div><section className="admin-panel"><label className="field"><span>Email system</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>Require OTP</span><select value={String(draft.requireOtp)} onChange={(e) => setDraft({ ...draft, requireOtp: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>From email</span><input value={draft.fromEmail} onChange={(e) => setDraft({ ...draft, fromEmail: e.target.value })} /></label><label className="field"><span>SMTP host</span><input value={draft.smtpHost} onChange={(e) => setDraft({ ...draft, smtpHost: e.target.value })} /></label><label className="field"><span>SMTP port</span><input value={draft.smtpPort} onChange={(e) => setDraft({ ...draft, smtpPort: e.target.value })} /></label><label className="field"><span>SMTP username</span><input value={draft.smtpUser} onChange={(e) => setDraft({ ...draft, smtpUser: e.target.value })} /></label><label className="field"><span>SMTP password</span><input type="password" value={draft.smtpPassword} onChange={(e) => setDraft({ ...draft, smtpPassword: e.target.value })} /></label><button className="btn-primary full" onClick={() => { commit({ ...data, email: draft }); setMessage("Saved changes successfully."); }}>Save Email Setup</button></section></div>;
}

export function NewsAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
  const [selectedId, setSelectedId] = useState(data.news[0]?.id ?? "");
  const [draft, setDraft] = useState<NewsArticle>(data.news.find((item) => item.id === selectedId) ?? blankNews());
  // v22 FIX: reload the form ONLY when the selection changes. The old effect
  // keyed on `data.news` too, so the background auto-refresh wiped a
  // half-typed article every few seconds (the "typed text disappears" bug).
  const newsDataRef = useRef(data);
  newsDataRef.current = data;
  useEffect(() => { setDraft(newsDataRef.current.news.find((item) => item.id === selectedId) ?? blankNews()); }, [selectedId]);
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
  return <div><div className="admin-section-head admin-section-head-stack"><div><h2>News</h2><p>Add, edit or delete news articles.</p></div><button className="btn-primary" onClick={create}>Add News</button></div><div className="admin-anime-layout"><div className="admin-anime-list">{data.news.map((item) => <button key={item.id} className={item.id === draft.id ? "active" : ""} onClick={() => setSelectedId(item.id)}><img src={item.image} alt="" /><span><strong>{item.title}</strong><small>{item.time}{item.pinned ? " · Pinned" : ""}</small></span></button>)}</div><section className="admin-panel"><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label><label className="field"><span>Time label</span><input value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} placeholder="Just now" /></label><label className="field"><span>Image link</span><input value={draft.image} onChange={(e) => setDraft({ ...draft, image: e.target.value })} placeholder="https://..." /></label><CropUpload label="Upload image" aspect={16 / 9} onDone={(url) => setDraft({ ...draft, image: url })} /><label className="field"><span>Body</span><textarea value={draft.body.join("\n\n")} onChange={(e) => setDraft({ ...draft, body: e.target.value.split(/\n\s*\n/) })} /></label><div className="admin-actions"><button className="btn-primary" onClick={save}>Save News</button><button className="btn-outline" onClick={togglePin} style={isSelectedPinned ? { background: "var(--accent)", color: "#000", borderColor: "var(--accent)" } : undefined}>{isSelectedPinned ? "Unpin from top" : "Pin to top"}</button><button className="danger" onClick={() => { commit(withAudit({ ...data, news: data.news.filter((item) => item.id !== draft.id) }, currentUser, "news:delete", draft.title || draft.id, `Deleted news ${draft.title || draft.id}`)); setSelectedId(data.news[0]?.id ?? ""); }}>Delete News</button></div></section></div></div>;
}

export function AdminDashboard({ data }: { data: AppData }) {
  const { stats } = useDbStats(3000);
  const totalEpisodes = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).length;
  const totalSources = data.animes.flatMap((a) => a.seasons).flatMap((s) => s.parts).flatMap((p) => p.episodes).flatMap((e) => e.sources).length;
  const admins = data.users.filter((u) => roleRank[u.role] >= roleRank.admin).length;
  const airing = data.animes.filter((a) => a.status.toLowerCase().includes("air")).length;
  const mostWatched = [...data.animes].sort((a, b) => data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === b.id).length - data.users.flatMap((u) => u.watchHistory).filter((h) => h.animeId === a.id).length)[0];
  const fmt = (v: number) => v && v > 0 ? `${(v / 1024 / 1024).toFixed(2)} MB` : "0 MB";
  return <div><div className="admin-section-head"><div><h2>Dashboard</h2><p>Analyze users, anime, ads, revenue, watch activity, and database storage.</p></div><div className="db-status-pill"><DbStatusDot connected={Boolean(stats?.connected)} label={stats?.connected ? `Connected - ${stats.latencyMs ?? 0}ms` : (stats?.error || "Not connected")} /><span>{stats?.connected ? `data.db Connected (${stats.latencyMs ?? 0}ms)` : "data.db Disconnected"}</span></div></div><div className="metric-grid"><div><strong>{data.users.length}</strong><span>All Users</span></div><div><strong>{admins}</strong><span>Admins+</span></div><div><strong>{data.animes.length}</strong><span>Total Anime</span></div><div><strong>{airing}</strong><span>Airing Titles</span></div><div><strong>{totalEpisodes}</strong><span>Episodes</span></div><div><strong>{totalSources}</strong><span>Video Sources</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Ad Completions</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Ad Revenue</span></div><div><strong>{mostWatched?.title ?? "None"}</strong><span>Most Watched</span></div><div><strong>{fmt(stats?.usedBytes ?? 0)}</strong><span>DB Used</span></div><div><strong>{fmt(stats?.availableBytes ?? 0)}</strong><span>DB Available</span></div><div><strong>{fmt(stats?.totalBytes ?? 0)}</strong><span>DB Total</span></div></div><div className="admin-table"><h3>Recent Anime</h3>{data.animes.slice(0, 6).map((a) => <div className="admin-table-row" key={a.id}><span>{a.title}</span><small>{a.genre}</small><small>{a.rating}</small></div>)}</div></div>;
}

export function AuditLogsAdmin({ data }: { data: AppData }) {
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

export function AdsAdmin({ data, commit }: { data: AppData; commit: (d: AppData) => void }) {
  const [draft, setDraft] = useState(data.ads);
  // v22 FIX: deep-compare guard (see SiteSettingsAdmin).
  const adsSigRef = useRef<string>(JSON.stringify(data.ads));
  useEffect(() => {
    const sig = JSON.stringify(data.ads);
    if (sig === adsSigRef.current) return;
    adsSigRef.current = sig;
    setDraft(data.ads);
  }, [data.ads]);
  return <div><div className="admin-section-head"><div><h2>Ads</h2><p>Rewarded video ads use per-episode unlock mode for free users only.</p></div><button className="btn-outline" onClick={() => alert("Test rewarded ad callback completed.")}>Test Ad</button></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Enable ads globally</span><select value={String(draft.enabled)} onChange={(e) => setDraft({ ...draft, enabled: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><label className="field"><span>Ad provider</span><select value={draft.provider} onChange={(e) => setDraft({ ...draft, provider: e.target.value as AdsConfig["provider"] })}>{adProviders.map((provider) => <option key={provider}>{provider}</option>)}</select></label><label className="field"><span>Provider script</span><textarea value={draft.providerScript} onChange={(e) => setDraft({ ...draft, providerScript: e.target.value })} /></label><label className="field"><span>Rewarded ad unit ID</span><input value={draft.rewardedUnitId} onChange={(e) => setDraft({ ...draft, rewardedUnitId: e.target.value })} /></label><label className="field"><span>Ads required before episode unlock</span><input type="number" min="1" max="1" value={draft.adsBeforeEpisode} onChange={(e) => setDraft({ ...draft, adsBeforeEpisode: Number(e.target.value) })} /></label><label className="field"><span>Anti-adblock</span><select value={String(draft.antiAdblock)} onChange={(e) => setDraft({ ...draft, antiAdblock: e.target.value === "true" })}><option value="false">Disabled</option><option value="true">Enabled</option></select></label><button className="btn-primary full" onClick={() => commit({ ...data, ads: draft })}>Save Ads</button></section><section className="admin-panel"><h3>Analytics</h3><div className="metric-grid"><div><strong>{data.adAnalytics.totalViews}</strong><span>Total Views</span></div><div><strong>{data.adAnalytics.rewardedCompletions}</strong><span>Completions</span></div><div><strong>{data.adAnalytics.failedCompletions}</strong><span>Failed</span></div><div><strong>${data.adAnalytics.revenueEstimate.toFixed(2)}</strong><span>Revenue</span></div><div><strong>{data.adAnalytics.rpm}</strong><span>RPM</span></div></div></section></div></div>;
}

export function DatabaseAdmin({ data, commit, setData }: { data: AppData; commit: (d: AppData) => void; setData: (d: AppData) => void }) {
  const { stats } = useDbStats(2000);
  const [serverCfg, setServerCfg] = useState<{ mode?: string; dbPath?: string; dbFileName?: string; fileSizeBytes?: number; totalQuotaBytes?: number } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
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
  const refreshServerCfg = () => {
    fetch("/api/db/config", { cache: "no-store" }).then((r) => r.json()).then((cfg) => {
      setServerCfg(cfg);
    }).catch(() => undefined);
  };
  // v14: Reconnect — for a local file DB this just re-opens the file.
  const reconnectDb = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const r = await fetch("/api/db/reconnect", { method: "POST" });
      const j = await r.json() as { ok: boolean; connected?: boolean; error?: string; latencyMs?: number };
      if (j.connected) {
        setTestResult({ ok: true, message: `Reconnected (${j.latencyMs ?? 0}ms).` });
        refreshServerCfg();
      } else {
        setTestResult({ ok: false, message: j.error || "Reconnect failed." });
      }
    } catch (err: any) {
      setTestResult({ ok: false, message: err?.message || "Reconnect failed." });
    } finally {
      setTesting(false);
    }
  };
  // v14: Explicitly seed data.db with default founder accounts +
  // default settings. The user clicks this button on a fresh DB.
  const initializeDb = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const defaults = await createDefaultData();
      const result = await saveData({ ...defaults, database: { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: 5 * 1024 * 1024 * 1024 } });
      if (result.ok) {
        setData({ ...defaults, database: { mode: "File", dbFileName: "data.db", tursoUrl: "", tursoToken: "", totalQuotaBytes: 5 * 1024 * 1024 * 1024 } });
        setTestResult({ ok: true, message: "data.db initialized with default founder accounts and site settings." });
      } else {
        setTestResult({ ok: false, message: result.error || "Initialize failed." });
      }
    } catch (err: any) {
      setTestResult({ ok: false, message: err?.message || "Initialize failed." });
    } finally {
      setTesting(false);
    }
  };
  useEffect(() => { refreshServerCfg(); }, []);
  const usedPct = stats && stats.totalBytes > 0 ? Math.min(100, (stats.usedBytes / stats.totalBytes) * 100) : 0;
  return <div>
    <div className="admin-section-head">
      <div>
        <h2>Database <DbStatusDot connected={Boolean(stats?.connected)} label={stats?.connected ? `Connected - ${stats.latencyMs ?? 0}ms` : (stats?.error || "Not connected")} /></h2>
        <p>All site data is stored in a single local data.db file on the server.</p>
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
        <h3>File-based Database</h3>
        <div className="settings-static-row"><span>Mode</span><strong>File (local SQLite)</strong></div>
        <div className="settings-static-row"><span>File name</span><strong>{serverCfg?.dbFileName || "data.db"}</strong></div>
        <div className="settings-static-row"><span>File path</span><strong style={{ wordBreak: "break-all", fontSize: 12 }}>{serverCfg?.dbPath || "(server-side data.db)"}</strong></div>
        <div className="settings-static-row"><span>File size</span><strong>{fmtMb(serverCfg?.fileSizeBytes ?? 0)}</strong></div>
        <p className="muted">The file lives on the server. To back up: copy <code>data.db</code>. To reset: stop the server, delete <code>data.db</code>, restart. To inspect: open it with any SQLite browser (e.g. <code>sqlite3 data.db</code>).</p>
        <div className="admin-actions" style={{ marginTop: 8, gap: 8 }}>
          <button className="btn-outline" disabled={testing} onClick={reconnectDb} title="Force the server to re-open data.db. Use this if the file was moved or replaced while the server was running.">Reconnect</button>
          <button className="btn-outline" disabled={testing} onClick={initializeDb} title="Seed data.db with default founder accounts and site settings. Only use on a fresh DB.">Initialize Database</button>
          <a className="btn-outline" href="/api/db/schema.sql" target="_blank" rel="noreferrer" title="View the full SQL schema of data.db">View Schema (.sql)</a>
        </div>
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

// =============================================================================
//  Notifications admin panel (v23 — rebuilt with TWO methods)
// -----------------------------------------------------------------------------
//  The admin picks ONE notification method — only the selected one sends:
//    1. Webhook      — needs only the webhook URL (no bot, no token).
//    2. Discord Bot  — needs the bot token + channel ID (+ optional role ID).
//  Both announce new anime / seasons / episodes (manual admin saves AND the
//  Auto Add Anime background importer).
// =============================================================================
export function DiscordAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState<DiscordConfig>(() => ({ ...defaultDiscord, ...data.discord, mode: data.discord?.mode || "bot", webhookUrl: data.discord?.webhookUrl || "" }));
  const [online, setOnline] = useState(false);
  const [status, setStatus] = useState(data.discord.lastStatus || "Offline");
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const isWebhook = draft.mode === "webhook";

  // v22/v24 FIX: deep-compare guard — a background data refresh only reloads
  // the form when the SAVED config actually changed. PLUS a local-edit grace
  // window: right after the admin edits/toggles something locally, a STALE
  // poll response (fetched before the change was saved) must NOT flip the
  // toggle back off. That race was the "after enable it turns off again" bug.
  const discordSigRef = useRef<string>(JSON.stringify(data.discord));
  const lastLocalEditRef = useRef<number>(0);
  const touchLocalEdit = () => { lastLocalEditRef.current = Date.now(); };
  useEffect(() => {
    const sig = JSON.stringify(data.discord);
    if (sig === discordSigRef.current) return;
    // A save/enable/disable was in flight or finished < 4s ago and the new
    // server value disagrees → almost certainly a stale poll response. Skip
    // the reset; the NEXT poll (after the save lands) shows the truth.
    if (Date.now() - lastLocalEditRef.current < 4000) return;
    discordSigRef.current = sig;
    setDraft({ ...defaultDiscord, ...data.discord, mode: data.discord?.mode || "bot", webhookUrl: data.discord?.webhookUrl || "" });
  }, [data.discord]);

  // Poll the live bot state so the Enable/Disable button always reflects
  // what the server is actually doing (auto-started on boot, crashed, etc.).
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const r = await fetch("/api/discord/status", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        const json = await r.json();
        if (cancelled || !json?.ok) return;
        setOnline(!!json.online);
        if (json.status) setStatus(String(json.status));
      } catch { /* server unreachable — keep last known state */ }
    };
    void check();
    const timer = window.setInterval(check, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  const patch = (part: Partial<DiscordConfig>) => {
    touchLocalEdit();
    setDraft((d) => ({ ...d, ...part }));
  };

  // "Save Changes" — persists the config. If the bot is online, the new
  // settings (token / channel / role / toggles) are applied live by
  // re-enabling the bot with the fresh config.
  const saveChanges = async () => {
    if (saving) return;
    if (isWebhook && !(draft.webhookUrl || "").trim()) { setMessage("Enter the webhook URL first."); return; }
    if (!isWebhook && (!draft.botToken.trim() || !draft.channelId.trim())) { setMessage("Enter the bot token and channel ID first."); return; }
    setSaving(true);
    touchLocalEdit();
    const nextDiscord: DiscordConfig = { ...draft, lastStatus: status };
    discordSigRef.current = JSON.stringify(nextDiscord);
    commit({ ...data, discord: nextDiscord });
    if (online || (isWebhook && draft.enabled)) {
      try {
        await fetch("/api/discord/enable", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(nextDiscord) });
      } catch { /* non-fatal: config is still persisted */ }
    }
    setMessage("Notification settings saved.");
    setSaving(false);
  };

  // Enable / Disable toggle — the single power switch.
  // v23: in webhook mode this is a plain on/off flag (no bot client to log
  // in — announcements are plain HTTPS POSTs to the webhook URL).
  const toggleBot = async () => {
    if (busy) return;
    touchLocalEdit(); // v24: mark a local edit — block stale poll resets
    if (isWebhook) {
      const nextEnabled = !draft.enabled;
      if (nextEnabled && !(draft.webhookUrl || "").trim()) { setMessage("Enter the webhook URL first."); return; }
      setBusy(true);
      try {
        if (nextEnabled) {
          const r = await fetch("/api/discord/enable", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
          const json = await r.json();
          if (json.ok) {
            const next = { ...draft, enabled: true, lastStatus: String(json.status || "Webhook mode") };
            discordSigRef.current = JSON.stringify(next);
            setDraft(next);
            setStatus(next.lastStatus || "Webhook mode");
            commit({ ...data, discord: next });
            setMessage("Webhook notifications enabled.");
          } else {
            setMessage(`Could not enable webhook: ${json.error || "unknown error"}`);
          }
        } else {
          const r = await fetch("/api/discord/disable", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
          const json = await r.json();
          if (json.ok) {
            const next = { ...draft, enabled: false, lastStatus: "Offline" };
            discordSigRef.current = JSON.stringify(next);
            setDraft(next);
            setStatus("Offline");
            commit({ ...data, discord: next });
            setMessage("Webhook notifications disabled.");
          }
        }
      } catch (err: any) {
        setMessage(`Could not update webhook notifications: ${err?.message || "server unreachable"}`);
      }
      setBusy(false);
      return;
    }
    if (!online) {
      if (!draft.botToken.trim()) { setMessage("Enter the bot token first."); return; }
      if (!draft.channelId.trim()) { setMessage("Enter the channel ID first."); return; }
      setBusy(true);
      setStatus("Starting bot...");
      try {
        const payload: DiscordConfig = { ...draft, enabled: true, lastStatus: "Starting bot..." };
        const r = await fetch("/api/discord/enable", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const json = await r.json();
        if (json.ok) {
          const liveStatus = String(json.status || "Online");
          setOnline(true);
          setStatus(liveStatus);
          const nextConfig = { ...payload, lastStatus: liveStatus };
          discordSigRef.current = JSON.stringify(nextConfig);
          setDraft(nextConfig);
          commit({ ...data, discord: nextConfig });
          setMessage(`Discord bot is online${json.status ? ` — ${json.status}` : ""}.`);
        } else {
          setStatus(`Failed: ${json.error || "could not start bot"}`);
          setMessage(`Could not enable the bot: ${json.error || "unknown error"}`);
        }
      } catch (err: any) {
        setStatus(`Failed: ${err?.message || "server unreachable"}`);
        setMessage(`Could not enable the bot: ${err?.message || "server unreachable"}`);
      }
      setBusy(false);
    } else {
      setBusy(true);
      setStatus("Stopping bot...");
      try {
        const r = await fetch("/api/discord/disable", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        const json = await r.json();
        if (json.ok) {
          setOnline(false);
          setStatus("Offline");
          const nextDiscord: DiscordConfig = { ...draft, enabled: false, lastStatus: "Offline" };
          discordSigRef.current = JSON.stringify(nextDiscord);
          setDraft(nextDiscord);
          commit({ ...data, discord: nextDiscord });
          setMessage("Discord bot is now offline and stopped.");
        } else {
          setMessage(`Could not disable the bot: ${json.error || "unknown error"}`);
        }
      } catch (err: any) {
        setMessage(`Could not disable the bot: ${err?.message || "server unreachable"}`);
      }
      setBusy(false);
    }
  };

  // Optional: send a sample "new anime" announcement to verify everything.
  const sendTest = async () => {
    if (testing) return;
    if (isWebhook && !(draft.webhookUrl || "").trim()) { setMessage("Enter the webhook URL first."); return; }
    if (!isWebhook && (!draft.botToken.trim() || !draft.channelId.trim())) { setMessage("Enter the bot token and channel ID first."); return; }
    setTesting(true);
    try {
      const r = await fetch("/api/discord/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft) });
      const json = await r.json();
      setMessage(json.ok ? "Test message sent." : `Test failed: ${json.error || "unknown error"}`);
    } catch (err: any) {
      setMessage(`Test failed: ${err?.message || "server unreachable"}`);
    }
    setTesting(false);
  };

  const toggles: { key: "announceNewAnime" | "announceNewSeason" | "announceNewEpisode"; label: string; hint: string }[] = [
    { key: "announceNewAnime", label: "New anime", hint: "A new anime <title> has been added in our website" },
    { key: "announceNewSeason", label: "New season", hint: "<title> Season <n> has been released" },
    { key: "announceNewEpisode", label: "New episode", hint: "<title> Episode <n> has been released" },
  ];

  return <div className="discord-admin">
    <div className="admin-section-head">
      <div><h2>Notifications</h2></div>
    </div>

    <div className="discord-admin-grid">
      <section className="admin-panel discord-config-panel">
        {/* v24: DOMAIN — the public host used for links inside announcements.
            Empty = auto-detect from the admin's browser. Set it when the site
            is hosted on a different domain (fixes notifications linking to an
            internal host like http://in3a.wammuhost.com:25708). */}
        <label className="field"><span>Domain</span>
          <input placeholder="anisaw-fun.onrender.com (empty = auto)" value={draft.domain || ""} onChange={(e) => patch({ domain: e.target.value.trim() })} />
          <small className="muted notify-domain-hint">{draft.domain ? `Links send as ${/^https?:\/\//i.test(draft.domain) ? draft.domain : `https://${draft.domain}`}/a-good-day-to-ascend` : "Empty — links auto-use this site's address"}</small>
        </label>

        {/* v23: method selector — only the selected method sends. */}
        <div className="notify-method-row">
          <button type="button" className={`notify-method-card${isWebhook ? " active" : ""}`} onClick={() => patch({ mode: "webhook" })}>
            <strong>1 · Webhook</strong>
            <small>Needs only the webhook URL</small>
          </button>
          <button type="button" className={`notify-method-card${!isWebhook ? " active" : ""}`} onClick={() => patch({ mode: "bot" })}>
            <strong>2 · Discord Bot</strong>
            <small>Needs bot token + channel ID</small>
          </button>
        </div>

        {isWebhook ? (
          <>
            <label className="field"><span>Webhook URL</span>
              <input placeholder="https://discord.com/api/webhooks/..." value={draft.webhookUrl || ""} onChange={(e) => patch({ webhookUrl: e.target.value.trim() })} />
            </label>
            {/* v24 WEBHOOK EXTRAS: custom sender name + avatar (auto-falls back
                to the site favicon) + the role to mention. */}
            <label className="field"><span>Webhook name (optional)</span>
              <input placeholder="e.g. MegaPlay" maxLength={80} value={draft.webhookName || ""} onChange={(e) => patch({ webhookName: e.target.value })} />
            </label>
            <label className="field"><span>Webhook avatar (optional)</span>
              <input placeholder="Image URL — empty = auto-use the favicon" value={draft.webhookAvatarUrl || ""} onChange={(e) => patch({ webhookAvatarUrl: e.target.value.trim() })} />
            </label>
            <label className="field"><span>Role ID (optional)</span>
              <input inputMode="numeric" placeholder="Mention this role under every announcement" value={draft.webhookRoleId || ""} onChange={(e) => patch({ webhookRoleId: e.target.value.replace(/[^0-9]/g, "") })} />
            </label>
          </>
        ) : (
          <>
            <label className="field"><span>Bot token</span>
              <input type="password" placeholder="Paste your Discord bot token" value={draft.botToken} onChange={(e) => patch({ botToken: e.target.value })} />
            </label>
            <label className="field"><span>Channel ID</span>
              <input inputMode="numeric" placeholder="e.g. 1234567890123456789" value={draft.channelId} onChange={(e) => patch({ channelId: e.target.value.replace(/[^0-9]/g, "") })} />
            </label>
            <label className="field"><span>Role ID (optional)</span>
              <input inputMode="numeric" placeholder="Mention this role under every announcement" value={draft.roleId} onChange={(e) => patch({ roleId: e.target.value.replace(/[^0-9]/g, "") })} />
            </label>
          </>
        )}

        <button className="btn-primary full discord-save-btn" disabled={saving} onClick={() => { void saveChanges(); }}>{saving ? "Saving..." : "Save Changes"}</button>

        <div className="discord-power-row">
          <button className={draft.enabled ? "discord-toggle-btn danger-state" : "discord-toggle-btn"} disabled={busy} onClick={() => { void toggleBot(); }}>
            {busy ? "Working..." : draft.enabled ? "Disable Notifications" : "Enable Notifications"}
          </button>
          <div className="discord-live-status">
            <span className={`discord-status-dot ${draft.enabled ? "online" : ""}`} />
            <div>
              <strong>{draft.enabled ? "On" : "Off"}</strong>
              <small>{isWebhook ? "Webhook" : status}</small>
            </div>
          </div>
        </div>
        <button className="btn-outline full discord-test-btn" disabled={testing} onClick={() => { void sendTest(); }}>{testing ? "Sending test..." : "Send Test Message"}</button>
      </section>

      <aside className="discord-preview-stack">
        <section className="admin-panel discord-toggles-panel">
          <h3>Announcements</h3>
          {toggles.map((t) => (
            <label key={t.key} className="discord-check-row">
              <input type="checkbox" checked={!!draft[t.key]} onChange={(e) => patch({ [t.key]: e.target.checked } as Partial<DiscordConfig>)} />
              <span className="discord-check-label"><strong>{t.label}</strong><small>{t.hint}</small></span>
            </label>
          ))}
        </section>
        <section className="discord-message-preview discord-embed-preview-panel">
          <h3>Message preview</h3>
          <div className="discord-preview-msg">
            <p>A new anime Solo Leveling has been added in our website{(isWebhook ? draft.webhookRoleId : draft.roleId) ? <><br />@role</> : null}</p>
            <div className="discord-embed-preview-card">
              <div>
                <a className="discord-embed-title" href="#discord-preview">Solo Leveling</a>
                <p className="discord-embed-desc">In a world where hunters — human warriors with supernatural abilities — fight against monsters, weak hunter Sung Jinwoo awakens a mysterious system that lets him level up…</p>
                <div className="discord-embed-poster" />
              </div>
            </div>
          </div>
        </section>
      </aside>
    </div>
  </div>;
}

export function ApiAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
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

export function FooterAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [draft, setDraft] = useState(data.settings);
  // v22 FIX: deep-compare guard (see SiteSettingsAdmin).
  const footerSigRef = useRef<string>(JSON.stringify(data.settings));
  useEffect(() => {
    const sig = JSON.stringify(data.settings);
    if (sig === footerSigRef.current) return;
    footerSigRef.current = sig;
    setDraft(data.settings);
  }, [data.settings]);
  return <div><div className="admin-section-head"><div><h2>Footer</h2><p>Change footer copyright text and social links anytime.</p></div></div><section className="admin-panel"><label className="field"><span>Footer website text</span><input value={draft.footerText} onChange={(e) => setDraft({ ...draft, footerText: e.target.value })} /></label>{draft.footerLinks.map((link) => <div className="footer-link-editor" key={link.id}><label><input type="checkbox" checked={link.enabled} onChange={(e) => setDraft({ ...draft, footerLinks: draft.footerLinks.map((item) => item.id === link.id ? { ...item, enabled: e.target.checked } : item) })} />{link.label}</label><input value={link.url} onChange={(e) => setDraft({ ...draft, footerLinks: draft.footerLinks.map((item) => item.id === link.id ? { ...item, url: e.target.value } : item) })} placeholder={`${link.label} link`} /></div>)}<button className="btn-primary full" onClick={() => { commit({ ...data, settings: draft }); setMessage("Saved changes successfully."); }}>Save Footer</button></section></div>;
}

export function TermsAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const [termsText, setTermsText] = useState(data.settings.termsText);
  useEffect(() => setTermsText(data.settings.termsText), [data.settings.termsText]);
  const save = () => {
    commit({ ...data, settings: { ...data.settings, termsText } });
    setMessage("Saved changes successfully.");
  };
  return <div><div className="admin-section-head"><div><h2>Terms</h2><p>Write your Terms page manually with simple markdown placeholders.</p></div></div><div className="site-settings-grid"><section className="admin-panel"><label className="field"><span>Terms editor</span><textarea className="terms-editor" value={termsText} onChange={(e) => setTermsText(e.target.value)} placeholder={"# Terms & service\n\n## Account\n**Details**"} /></label><p className="muted">Placeholders: # big title, ## small big title, **bold text**</p><button className="btn-primary full" onClick={save}>Save Terms Page</button></section><section className="admin-panel markdown-preview"><h3>Preview</h3><MarkdownTerms text={termsText} /></section></div></div>;
}

export type AiChatMessage = { role: "user" | "assistant"; content: string };

export function AniAiAdmin({ data, commit, currentUser, setMessage }: { data: AppData; commit: (d: AppData) => Promise<{ ok: boolean; bytes?: number; error?: string }> | void; currentUser: User | null; setMessage: (v: string) => void }) {
  // Normalize commit to always return a Promise so we can await save results.
  const safeCommit = (next: AppData): Promise<{ ok: boolean; bytes?: number; error?: string }> => {
    const result = commit(next);
    if (result && typeof (result as any).then === "function") return result as Promise<{ ok: boolean; bytes?: number; error?: string }>;
    return Promise.resolve({ ok: true });
  };
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  // v24 CHAT PERSISTENCE: the history loads from the SERVER (appmeta) on
  // mount, so a page refresh no longer wipes the conversation. Every message
  // is appended server-side as it happens.
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const chatLoadedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/ani-ai/chat");
        const json = await r.json();
        if (cancelled) return;
        if (json?.ok && Array.isArray(json.messages)) {
          setMessages(json.messages.length > 0 ? json.messages : [{ role: "assistant", content: "Type an anime title to import its full franchise." }]);
        }
      } catch { /* server not reachable yet */ }
      finally { if (!cancelled) chatLoadedRef.current = true; }
    })();
    return () => { cancelled = true; };
  }, []);
  // v24: persist one message to the server (fire-and-forget — the local state
  // already shows it; the server copy is for refreshes).
  const persistMessage = (role: "user" | "assistant", content: string) => {
    void fetch("/api/ani-ai/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, content }),
    }).catch(() => {});
  };

  // v24 ANI AI ENGINE STATE: running flag + queue depth for the Stop buttons.
  interface AniAiEngineState { running: boolean; active: number; queued: number; stopRequested: boolean; forceStopRequested: boolean; lastTitle: string | null }
  const [aniAiState, setAniAiState] = useState<AniAiEngineState | null>(null);
  // Optimistic local flag — makes rapid 2-click Force Stop reliable (same
  // pattern as the Auto Add page's stop button).
  const [stopPendingLocal, setStopPendingLocal] = useState(false);
  useEffect(() => {
    if (!aniAiState?.running) setStopPendingLocal(false);
  }, [aniAiState?.running]);

  // v24 LOGS PANEL — ANI AI ONLY. Every log entry carries a source tag
  // ("aniai" vs "autoadd"); this panel shows ONLY the ani-ai stream, so the
  // Auto Add importer's logs never flood the chat panel (user requirement).
  const [logs, setLogs] = useState<{ ts: number; level: string; msg: string; source?: string }[]>([]);
  const logsRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/auto-add/logs?source=aniai");
        const json = await r.json();
        if (!cancelled && json?.ok && Array.isArray(json.logs)) setLogs(json.logs);
      } catch { /* server not reachable yet */ }
    })();
    const es = new EventSource("/api/auto-add/events");
    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload.type === "log" && payload.entry) {
          // v24: only Ani Ai's own log lines reach this panel.
          if ((payload.entry.source || "autoadd") !== "aniai") return;
          setLogs((prev) => {
            const next = [...prev, payload.entry];
            if (next.length > 500) next.splice(0, next.length - 500);
            return next;
          });
        }
        // v24: live engine state — keeps the Stop buttons in sync.
        if (payload.type === "aniAiState" && payload.state) {
          setAniAiState(payload.state);
        }
      } catch { /* ignore malformed frames */ }
    };
    es.onerror = () => { /* browser auto-reconnects */ };
    return () => { cancelled = true; es.close(); };
  }, []);
  // Also fetch the engine state once on mount (covers the gap before the
  // first SSE frame arrives).
  useEffect(() => {
    (async () => {
      try {
        const r = await fetch("/api/ani-ai/status");
        const json = await r.json();
        if (json?.ok && json.state) setAniAiState(json.state);
      } catch { /* ignore */ }
    })();
  }, []);
  // Auto-scroll the logs to the bottom as entries stream in.
  useEffect(() => {
    const el = logsRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs]);
  const handleClearLogs = async () => {
    await fetch("/api/auto-add/logs/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "aniai" }),
    }).catch(() => {});
    setLogs([]);
  };
  // v24 STOP / FORCE STOP for the Ani Ai engine (same 2-click semantics as
  // Auto Add: 1st click = graceful (finish current title), 2nd = abort now).
  const aniAiRunning = Boolean(aniAiState?.running);
  const aniAiStopPending = Boolean(aniAiRunning && (aniAiState?.stopRequested || stopPendingLocal));
  const handleAniAiStop = async () => {
    const force = aniAiStopPending;
    if (force) setStopPendingLocal(false);
    else setStopPendingLocal(true);
    await fetch("/api/ani-ai/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force }),
    }).catch(() => {});
    setMessage(force
      ? "Ani Ai force stop — aborting the current import."
      : "Ani Ai stopping — the current title will finish, then it halts. Click again to force stop.");
  };
  const pushAssistant = (content: string) => {
    setMessages((prev) => [...prev, { role: "assistant", content }]);
    if (chatLoadedRef.current) persistMessage("assistant", content);
  };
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
  // Smart-merge two Season[] arrays. Used by mergeAnime when the incoming
  // anime came from the MegaPlay scraper (each season has a `malId` set).
  //
  // Rules:
  //   • If `incoming` has NO seasons with `malId`, return `existing` unchanged
  //     (AniList/MAL search imports don't carry per-season MAL IDs, so we keep
  //     the admin's curated seasons).
  //   • For each incoming season with a `malId`, REPLACE any existing season
  //     that has the same `malId` (re-probe refreshes episodes in place).
  //   • If no malId match, REPLACE by season number — but ONLY when the
  //     existing season at that number has no `malId` (admin-authored). This
  //     avoids clobbering a previously-imported MegaPlay season with a
  //     different MAL ID.
  //   • Otherwise APPEND the incoming season as a new season.
  //   • Seasons without a `malId` in `existing` that aren't matched are kept
  //     as-is (admin edits preserved).
  //   • Final result is sorted by season number ascending.
  const mergeSeasons = (existing: Season[], incoming: Season[]): Season[] => {
    const hasIncomingWithMalId = incoming.some((s) => s.malId);
    if (!hasIncomingWithMalId) return existing;
    const result: Season[] = [...existing];
    for (const inc of incoming) {
      if (!inc.malId) continue;
      let idx = result.findIndex((s) => s.malId && s.malId === inc.malId);
      if (idx === -1) {
        idx = result.findIndex((s) => s.number === inc.number && !s.malId);
      }
      if (idx >= 0) {
        result[idx] = inc;
      } else {
        result.push(inc);
      }
    }
    return result.sort((a, b) => a.number - b.number);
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
        // Smart-merge seasons: replace matching seasons by malId (or by
        // number when the existing season has no malId), append new ones.
        // Incoming seasons without malId fall back to the legacy behavior
        // of keeping existing.seasons untouched.
        const mergedSeasons = mergeSeasons(existing.seasons ?? [], anime.seasons ?? []);
        // NEVER let empty incoming fields clobber non-empty existing data.
        // This is the FIX for the movie metadata bug where a re-import with
        // a partially-failed AniList fetch would overwrite a previously-good
        // poster/synopsis/staff with empty strings. For every scalar/array
        // field: prefer the incoming value when it's non-empty, otherwise
        // preserve the existing value.
        const merged: Anime = {
          ...existing,
          ...anime,
          seasons: mergedSeasons,
          // Scalar fields: prefer incoming when non-empty, else existing.
          poster: anime.poster || existing.poster || "",
          banner: anime.banner || anime.poster || existing.banner || existing.poster || "",
          synopsis: anime.synopsis || existing.synopsis || "",
          status: anime.status || existing.status || "",
          studio: anime.studio || existing.studio || "",
          genre: anime.genre || existing.genre || "Action",
          // v17 CRITICAL FIX: AniList is the source of truth.
          // NEVER overwrite a complete staff/characters list with a smaller
          // (partial) one. This was the root cause of the "sometimes 12,
          // sometimes 18, sometimes 25, sometimes 31, sometimes 36" bug:
          // a transient AniList rate-limit / partial fetch would return
          // fewer characters than what was already in the DB, and the old
          // logic (`anime.staff?.length ? anime.staff : existing.staff`)
          // would replace the complete list with the partial one.
          //
          // New rule: only use the incoming list when it is EQUALLY OR MORE
          // complete than what we already have. Otherwise keep the existing
          // (more complete) list.
          staff: (anime.staff?.length ?? 0) >= (existing.staff?.length ?? 0)
            ? (anime.staff?.length ? anime.staff : existing.staff)
            : existing.staff,
          characters: (anime.characters?.length ?? 0) >= (existing.characters?.length ?? 0)
            ? (anime.characters?.length ? anime.characters : existing.characters)
            : existing.characters,
          genres: anime.genres?.length ? anime.genres : (existing.genres || ["Action"]),
          tags: anime.tags?.length ? anime.tags : (existing.tags || []),
          // Numeric rating: prefer incoming when > 0, else existing.
          rating: Number(anime.rating) || Number(existing.rating) || 0,
        };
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
    // v17: Use the shared expanded character+staff fragments (English VAs,
    // all metadata fields). pageInfo.hasNextPage is now correctly included
    // so pagination terminates properly.
    const query = `query($page:Int,$perPage:Int,$genre:[String],$isAdult:Boolean){Page(page:$page,perPage:$perPage){pageInfo{total currentPage lastPage hasNextPage}media(type:ANIME,genre_in:$genre,isAdult:$isAdult,sort:POPULARITY_DESC){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}} staff(page:1,perPage:50,sort:RELEVANCE){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_STAFF_EDGE_FIELDS}}}characters(page:1,perPage:50,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_CHARACTER_EDGE_FIELDS}}}}}}`;
    const variables = { page, perPage, genre: genre && genre !== "Hentai" ? [genre] : undefined, isAdult: genre === "Hentai" ? true : undefined };
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) }).catch(() => null);
    if (!response?.ok) {
      response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    }
    if (!response.ok) throw new Error(`AniList import failed (${response.status}).`);
    const json = await response.json();
    const data = parseAniListJson(json);
    if (!data?.Page) throw new Error("AniList returned no page data.");
    return data.Page as AniListPageResult;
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
    // v17: Expanded fields + English VAs + pageInfo for pagination.
    const query = `query($id:Int){Media(id:$id,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}} staff(page:1,perPage:50,sort:RELEVANCE){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_STAFF_EDGE_FIELDS}}}characters(page:1,perPage:50,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_CHARACTER_EDGE_FIELDS}}}}}`;
    const variables = { id: Number(id) };
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) }).catch(() => null);
    if (!response?.ok) {
      response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    }
    if (!response.ok) throw new Error(`AniList fetch failed (${response.status}).`);
    const data = parseAniListJson(await response.json());
    if (!data?.Media) throw new Error("AniList: anime not found for this ID.");
    return data.Media as AniListMedia;
  };
  const fetchAniListSearch = async (search: string) => {
    const query = `query($search:String){Page(page:1,perPage:1){media(type:ANIME,search:$search,sort:SEARCH_MATCH){id}}}`;
    let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { search } }) }).catch(() => null);
    if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { search } }) });
    if (!response.ok) throw new Error(`AniList search failed (${response.status}).`);
    const data = parseAniListJson(await response.json());
    return data?.Page?.media?.[0]?.id as number | undefined;
  };
  const fetchJikanSearch = async (search: string) => {
    const params = { q: search, page: "1", limit: "1", sfw: "false", order_by: "popularity", sort: "asc" };
    let response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "/anime", params }) }).catch(() => null);
    if (!response?.ok) response = await fetch(`https://api.jikan.moe/v4/anime?${new URLSearchParams(params).toString()}`);
    if (!response.ok) throw new Error(`MAL search failed (${response.status}).`);
    return (await response.json()).data?.[0] as any | undefined;
  };
  const fetchFullAniListCredits = async (id: string) => {
    // v17: Uses shared expanded fragments (English VAs, all metadata fields).
    // Queries pageInfo.hasNextPage on BOTH staff and characters connections.
    // Pagination continues as long as EITHER has a next page (AniList
    // returns separate pageInfo for each).
    //
    // FIX: The old `doRequest` returned null on transient errors, and the
    // outer loop broke on null — silently truncating the list. Now we
    // RETRY the page up to 3 times before giving up, and we log loudly
    // when a page fails so the operator knows the count may be partial.
    const query = `query($id:Int,$page:Int,$perPage:Int){Media(id:$id,type:ANIME){staff(page:$page,perPage:$perPage,sort:RELEVANCE){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_STAFF_EDGE_FIELDS}}}characters(page:$page,perPage:$perPage,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_CHARACTER_EDGE_FIELDS}}}}}`;
    const staff: AnimeCredit[] = [];
    const characters: AnimeCredit[] = [];
    const perPage = 50;
    const MAX_PAGES = 200;  // safety cap (200 × 50 = 10,000 each)
    const doRequest = async (page: number): Promise<any | null> => {
      const payload = { query, variables: { id: Number(id), page, perPage } };
      for (let attempt = 0; attempt < 4; attempt++) {
        let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).catch(() => null);
        if (!response?.ok) {
          response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).catch(() => null);
        }
        if (!response) { await sleep(800 + attempt * 1200); continue; }
        if (response.status === 429) {
          // AniList rate limit — respect Retry-After header (in seconds) or wait 60s
          const retryAfter = Number(response.headers.get("retry-after") || "60");
          await sleep(Math.min(retryAfter, 60) * 1000 + 500);
          continue;
        }
        if (!response.ok) { await sleep(800 + attempt * 1200); continue; }
        try {
          const json = await response.json();
          // Fix: check for GraphQL-level errors (HTTP 200 + errors array).
          const data = parseAniListJson(json);
          return data?.Media;
        }
        catch { await sleep(800 + attempt * 1200); continue; }
      }
      return null;
    };
    for (let page = 1; page <= MAX_PAGES; page++) {
      const media = await doRequest(page);
      if (!media) {
        // v17: Page failed after all retries. STOP pagination but keep what
        // we have so far. Log loudly so the operator knows the count may
        // be partial. (The no-downgrade rule in mergeAnime + the DB UPSERT
        // will preserve any previously-complete data.)
        console.warn(`[Admin] fetchFullAniListCredits: page ${page} failed for anilist:${id} after all retries. Stopping pagination with ${staff.length} staff + ${characters.length} characters so far.`);
        break;
      }
      // v17: Map ALL expanded fields via the shared helpers in shared.tsx.
      // We can't import mapAniListStaffEdge/mapAniListCharacterEdge here
      // (they're not exported), so we inline the mapping. This MUST stay
      // in sync with shared.tsx — any field added there must be added here
      // too. (TODO: export the mappers from shared.tsx to avoid drift.)
      const formatAniListDate = (d?: { year?: number; month?: number; day?: number }): string | undefined => {
        if (!d || (!d.year && !d.month && !d.day)) return undefined;
        const y = d.year ? String(d.year) : "";
        const m = d.month ? String(d.month).padStart(2, "0") : "";
        const day = d.day ? String(d.day).padStart(2, "0") : "";
        const s = `${y}-${m}-${day}`.replace(/-+$/, "").replace(/^-+/, "");
        return s || undefined;
      };
      for (const edge of media?.staff?.edges ?? []) {
        const node = edge?.node || {};
        const alternatives = Array.isArray(node.name?.alternative) ? node.name.alternative.filter(Boolean) : [];
        staff.push({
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
        });
      }
      for (const edge of media?.characters?.edges ?? []) {
        const node = edge?.node || {};
        const voiceActor = edge.voiceActors?.[0];
        const alternatives = Array.isArray(node.name?.alternative) ? node.name.alternative.filter(Boolean) : [];
        characters.push({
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
          favourites: typeof node.favourites === "number" ? node.favourites : undefined,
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
          voiceActorYearsActive: Array.isArray(voiceActor?.yearsActive) ? voiceActor.yearsActive : (voiceActor?.yearsActive ? [voiceActor.yearsActive] : []),
          voiceActorHomeTown: voiceActor?.homeTown || undefined,
          voiceActorPrimaryOccupations: Array.isArray(voiceActor?.primaryOccupations) ? voiceActor.primaryOccupations : [],
        });
      }
      // Keep paginating as long as EITHER staff OR characters has a next page.
      const staffHasMore = media?.staff?.pageInfo?.hasNextPage === true;
      const charsHasMore = media?.characters?.pageInfo?.hasNextPage === true;
      if (!staffHasMore && !charsHasMore) break;
      await sleep(150);
    }
    return { staff: dedupeCredits(staff), characters: dedupeCredits(characters) };
  };
  const fetchFullMalCredits = async (malId: string) => {
    // v13.1: Added 429 retry with backoff. Jikan free tier is 3 req/sec.
    const fetchJikanPath = async (path: string) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        let response = await fetch("/api/jikan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) }).catch(() => null);
        if (!response?.ok) {
          response = await fetch(`https://api.jikan.moe/v4${path}`).catch(() => null);
        }
        if (!response) { await sleep(1000 + attempt * 1500); continue; }
        if (response.status === 429) {
          const retryAfter = Number(response.headers.get("retry-after") || "2");
          await sleep(Math.min(retryAfter, 5) * 1000 + 500);
          continue;
        }
        if (!response.ok) { await sleep(1000 + attempt * 1500); continue; }
        try { return await response.json(); }
        catch { await sleep(1000 + attempt * 1500); continue; }
      }
      return { data: [] };
    };
    // v13.1: Fetch characters and staff SEQUENTIALLY (not in parallel) to halve
    // the Jikan rate-limit pressure. Each endpoint is one request.
    const characterJson = await fetchJikanPath(`/anime/${Number(malId)}/characters`);
    await sleep(400);
    const staffJson = await fetchJikanPath(`/anime/${Number(malId)}/staff`);
    const characters = dedupeCredits((characterJson.data ?? []).map((entry: any) => {
      // v17: ENGLISH voice actor preference (was Japanese). Per user's
      // requirement: "Always import the ENGLISH voice actors. Never prioritize
      // Japanese. If an English voice actor exists, store the English one.
      // If English does not exist, then use the best available fallback."
      const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "English")?.person
        ?? entry.voice_actors?.[0]?.person;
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
  const enrichAniListAnime = async (anime: Anime): Promise<{ anime: Anime; staffCount: number; characterCount: number; sources: string[]; failed: boolean; note?: string }> => {
    // v13.2 fix: strict priority order as requested — AniList is always
    // tried FIRST. MAL/Jikan is only used as a FALLBACK, either when the
    // anime has no anilistId at all, or when AniList was queried but came
    // back with zero staff AND zero characters (e.g. a stub AniList entry).
    // Previously both sources were always queried and blindly unioned,
    // which is why "AniList first, then MAL" ordering wasn't actually
    // happening — this also masked cases where AniList silently failed.
    const sources: string[] = [];
    let anilistStaff: AnimeCredit[] = [];
    let anilistChars: AnimeCredit[] = [];
    let malStaff: AnimeCredit[] = [];
    let malChars: AnimeCredit[] = [];
    let failed = false;
    let note = "";

    // Step 1: AniList first.
    if (anime.anilistId) {
      try {
        const credits = await fetchFullAniListCredits(anime.anilistId);
        anilistStaff = credits.staff ?? [];
        anilistChars = credits.characters ?? [];
        if (anilistStaff.length || anilistChars.length) sources.push("AniList");
      } catch (error) {
        failed = true;
        note = error instanceof Error ? error.message : "AniList credit fetch failed.";
      }
    }

    // Step 2: MAL fallback — only runs if AniList gave us nothing usable.
    const anilistGaveNothing = anilistStaff.length === 0 && anilistChars.length === 0;
    if (anilistGaveNothing) {
      // If we don't already have a malId, look one up by title so the
      // fallback can actually run instead of silently doing nothing.
      let malId = anime.malId;
      if (!malId) {
        try {
          const found = await fetchJikanSearch(anime.title);
          if (found?.mal_id) malId = String(found.mal_id);
        } catch { /* no MAL match found, that's fine */ }
      }
      if (malId) {
        try {
          const malCredits = await fetchFullMalCredits(malId);
          malStaff = malCredits.staff ?? [];
          malChars = malCredits.characters ?? [];
          if (malStaff.length || malChars.length) {
            sources.push("MAL");
            anime = { ...anime, malId };
          }
        } catch (error) {
          failed = failed || (malStaff.length === 0 && malChars.length === 0);
          if (!note) note = error instanceof Error ? error.message : "MAL credit fetch failed.";
        }
      }
    }

    // Combine both sources (union, deduped) in case an anime already had
    // partial credits from an earlier AniList page fetch plus a fresh MAL
    // fallback pass — dedupeCredits removes any overlap by name+role.
    const finalStaff = dedupeCredits([...anilistStaff, ...malStaff]);
    const finalChars = dedupeCredits([...anilistChars, ...malChars]);

    // Fall back to the anime's existing credits only if both AniList and the
    // MAL fallback failed to produce anything AND the anime already had some
    // (e.g. from an earlier partial AniList page fetch).
    const staffOut = finalStaff.length ? finalStaff : (anime.staff ?? []);
    const charsOut = finalChars.length ? finalChars : (anime.characters ?? []);

    return {
      anime: { ...anime, staff: staffOut, characters: charsOut },
      staffCount: staffOut.length,
      characterCount: charsOut.length,
      sources,
      failed: failed && staffOut.length === 0 && charsOut.length === 0,
      note: staffOut.length === 0 && charsOut.length === 0 ? (note || "No staff or characters found on AniList or MAL.") : undefined
    };
  };
  // v13.1: Batch-enrich an array of anime with full staff/character credits
  // from AniList + MAL. Returns the enriched anime AND a summary of total
  // staff/characters synced, plus a list of anime that failed enrichment
  // (so the caller can retry them once if desired).
  // Processes `concurrency` anime at a time so we don't hammer rate limits.
  type EnrichRecord = { title: string; staffCount: number; characterCount: number; sources: string[]; failed: boolean };
  const enrichAnimeBatch = async (
    animes: Anime[],
    concurrency = 3,
    onProgress?: (done: number, total: number, runningStaff: number, runningChars: number, record: EnrichRecord) => void
  ): Promise<{ animes: Anime[]; totalStaff: number; totalChars: number; failed: Anime[]; records: EnrichRecord[] }> => {
    const queue = [...animes];
    const out: Anime[] = [];
    const failedList: Anime[] = [];
    const records: EnrichRecord[] = [];
    let done = 0;
    let runningStaff = 0;
    let runningChars = 0;
    const total = queue.length;
    const worker = async () => {
      while (queue.length) {
        const anime = queue.shift();
        if (!anime) return;
        let result;
        try {
          result = await enrichAniListAnime(anime);
          // v13.1: If the first attempt failed (both sources errored), retry
          // ONCE after a short cooldown. This catches transient rate-limit
          // failures without infinitely looping.
          if (result.failed) {
            await sleep(1500);
            try { result = await enrichAniListAnime(anime); } catch { /* keep the failed result */ }
          }
          out.push(result.anime);
          runningStaff += result.staffCount;
          runningChars += result.characterCount;
          const isFailed = result.failed && result.staffCount === 0 && result.characterCount === 0;
          if (isFailed) failedList.push(anime);
          records.push({ title: result.anime.title, staffCount: result.staffCount, characterCount: result.characterCount, sources: result.sources, failed: isFailed });
          done++;
          onProgress?.(done, total, runningStaff, runningChars, records[records.length - 1]);
        } catch {
          out.push(anime);
          failedList.push(anime);
          records.push({ title: anime.title, staffCount: 0, characterCount: 0, sources: [], failed: true });
          done++;
          onProgress?.(done, total, runningStaff, runningChars, records[records.length - 1]);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
    return { animes: out, totalStaff: runningStaff, totalChars: runningChars, failed: failedList, records };
  };
  // Verification pass, run after enrichment: re-checks each anime's saved
  // staff/character counts against a fresh lookup on the official site
  // (AniList first, MAL fallback) to confirm nothing is missing or mixed up
  // between titles. Flags mismatches so the user can see exactly which
  // anime need a re-sync, instead of just trusting the first pass.
  type VerifyRecord = { title: string; ok: boolean; oursStaff: number; oursChars: number; officialStaff: number; officialChars: number; source: string; note?: string };
  const verifyAnimeCredits = async (
    animes: Anime[],
    concurrency = 3,
    onProgress?: (done: number, total: number) => void
  ): Promise<{ records: VerifyRecord[]; mismatches: VerifyRecord[] }> => {
    const queue = [...animes];
    const records: VerifyRecord[] = [];
    let done = 0;
    const total = queue.length;
    const worker = async () => {
      while (queue.length) {
        const anime = queue.shift();
        if (!anime) return;
        const oursStaff = anime.staff?.length ?? 0;
        const oursChars = anime.characters?.length ?? 0;
        let officialStaff = 0;
        let officialChars = 0;
        let source = "none";
        let note: string | undefined;
        try {
          if (anime.anilistId) {
            const credits = await fetchFullAniListCredits(anime.anilistId);
            officialStaff = credits.staff.length;
            officialChars = credits.characters.length;
            source = "AniList";
          }
          if (source === "none" || (officialStaff === 0 && officialChars === 0)) {
            let malId = anime.malId;
            if (!malId) {
              try { const found = await fetchJikanSearch(anime.title); if (found?.mal_id) malId = String(found.mal_id); } catch { /* no match */ }
            }
            if (malId) {
              const malCredits = await fetchFullMalCredits(malId);
              officialStaff = malCredits.staff.length;
              officialChars = malCredits.characters.length;
              source = "MAL";
            }
          }
        } catch (error) {
          note = error instanceof Error ? error.message : "Verification lookup failed.";
        }
        // A mismatch means we're missing credits the official source has.
        // Small differences (+/- a few) can happen from timing/dedupe edge
        // cases, so only flag it when we're meaningfully short.
        const staffGap = Math.max(0, officialStaff - oursStaff);
        const charsGap = Math.max(0, officialChars - oursChars);
        const ok = !note && staffGap <= 1 && charsGap <= 1;
        records.push({ title: anime.title, ok, oursStaff, oursChars, officialStaff, officialChars, source, note });
        done++;
        onProgress?.(done, total);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
    return { records, mismatches: records.filter((r) => !r.ok) };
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
  const removeAnimeByFilter = async (count: number | "all", genres: string[]) => {
    const matches = data.animes.filter((anime) => !genres.length || hasEveryGenre(anime, genres));
    const removeSet = new Set((count === "all" ? matches : matches.slice(0, count)).map((anime) => anime.id));
    const nextAnimes = data.animes.filter((anime) => !removeSet.has(anime.id));
    // v16: Use explicit bulk delete endpoint (server no longer auto-deletes
    // anime via the full sync).
    try {
      await fetch("/api/anime/delete-bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ animeIds: Array.from(removeSet) }),
      });
    } catch {}
    commit(withAudit({ ...data, animes: nextAnimes }, currentUser, "ai:command", "Ani Ai", `Removed ${removeSet.size} ${describeGenres(genres)} anime`));
    setMessage("Done Anime removed");
    return `Done Anime removed. Removed ${removeSet.size} ${describeGenres(genres)} anime. Remaining anime: ${nextAnimes.length}.`;
  };
  const runLocalCommand = async (command: string) => {
    const lower = command.toLowerCase();

    // ========================================================================
    // MegaPlay scraper commands — merged from tool.zip
    //
    // Recognized phrases (case-insensitive):
    //   • add <title>             → MegaPlay import with sequel seasons
    //   • add <title> anime       → same as above (matches existing pattern)
    //   • update <title>          → re-probe one anime for new episodes
    //   • sync <title>            → alias for "update <title>"
    //   • update everything       → re-probe every anime in the library
    //   • update all anime        → same as "update everything"
    //   • update all              → same as "update everything"
    //
    // These commands hit the new /api/scraper/* endpoints. The server does
    // the heavy lifting (search → metadata fetch → MegaPlay probe → build
    // nested seasons[]) and returns Anisaw-shaped Anime objects that we
    // commit via the existing /api/data POST.
    // ========================================================================

    // "update everything" / "update all anime" / "update all" / "sync all"
    const updateAllMatch = command.match(/^(?:update|sync)\s+(?:everything|all(?:\s+anime|animes|titles)?)\s*$/i);
    if (updateAllMatch) {
      if (currentUser?.role !== "founder") return "Denied. Only founder accounts can run bulk update commands.";
      if (data.animes.length === 0) return "No anime in the library yet. Add some first (e.g. \"add Naruto\").";
      const started = Date.now();
      pushAssistant(`Found command: update everything. Re-probing MegaPlay for ${data.animes.length} anime. This will take a while — each anime needs ~10-30s of probing.`);
      try {
        const response = await fetch("/api/scraper/update-all", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ animes: data.animes }),
        });
        const json = await response.json();
        if (!response.ok || !json.ok) {
          return `Update-all failed: ${json?.error || "unknown error"}.`;
        }
        // Stream the server's progress messages into the chat
        for (const msg of json.messages || []) {
          pushAssistant(msg.msg);
        }
        // Build the new anime list: replace each existing anime with its
        // updated version (matched by id). For any anime the server couldn't
        // update (failed[]), keep the existing record.
        const updatedById = new Map<string, Anime>();
        for (const a of json.updated || []) updatedById.set(String(a.id), a as Anime);
        const failedIds = new Set((json.failed || []).map((f: { title: string }) => f.title));
        const nextAnimes = data.animes.map((existing) => {
          const updated = updatedById.get(existing.id);
          if (updated) return updated;
          // Match by title as a fallback (in case id formatting differs)
          for (const [id, a] of updatedById.entries()) {
            if (a.title?.toLowerCase() === existing.title?.toLowerCase()) {
              updatedById.delete(id);
              return a;
            }
          }
          return existing;
        });
        const newEpisodesTotal = Number(json.newEpisodesTotal || 0);
        const failedCount = (json.failed || []).length;
        const updatedCount = (json.updated || []).length;
        const saveResult = await safeCommit(withAudit(
          { ...data, animes: nextAnimes },
          currentUser,
          "ai:command",
          "Ani Ai",
          `MegaPlay update-all: ${updatedCount} updated, +${newEpisodesTotal} new episodes, ${failedCount} failed`
        ));
        if (!saveResult?.ok) {
          setMessage("Save failed");
          return `Failed to save updates to data.db: ${saveResult?.error || "unknown error"}. The server re-probed everything but I couldn't persist the changes.`;
        }
        setMessage("Done — library updated");
        const elapsed = formatElapsed(Date.now() - started);
        const failedMsg = failedCount > 0 ? ` ${failedCount} anime failed to update (MegaPlay unreachable or anime removed): ${json.failed.slice(0, 5).map((f: { title: string; error?: string }) => `${f.title} (${f.error || "error"})`).join("; ")}${failedCount > 5 ? "; ..." : ""}.` : "";
        return `Done. Updated ${updatedCount}/${data.animes.length} anime from MegaPlay. Found ${newEpisodesTotal} new episode(s) total.${failedMsg} Time: ${elapsed}.`;
      } catch (error) {
        return `Update-all failed: ${error instanceof Error ? error.message : "unknown error"}.`;
      }
    }

    // "update <title>" / "sync <title>"
    const updateOneMatch = command.match(/^(?:update|sync)\s+(.+?)(?:\s+anime| animes)?\s*$/i);
    if (updateOneMatch) {
      const title = updateOneMatch[1].trim();
      // Don't trigger on "update all" — that's handled above
      if (/^(everything|all|all anime|all animes)$/i.test(title)) {
        // fall through to update-all match (already handled above, but
        // safety net in case the regex above didn't catch it)
      } else {
        const started = Date.now();
        pushAssistant(`Found command: update ${title}. Looking up anime in the library and re-probing MegaPlay for new episodes.`);
        const existing = data.animes.find((a) => a.title.toLowerCase() === title.toLowerCase() || (a.title || "").toLowerCase().includes(title.toLowerCase()));
        if (!existing) {
          return `Couldn't find "${title}" in the library. Add it first with "add ${title}".`;
        }
        try {
          const response = await fetch("/api/scraper/update", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ anime: existing }),
          });
          const json = await response.json();
          for (const msg of json.messages || []) pushAssistant(msg.msg);
          if (!response.ok || !json.ok) {
            return `Update failed for "${existing.title}": ${json?.error || "unknown error"}.`;
          }
          const updatedAnime = json.anime as Anime;
          const newEpisodes = Number(json.newEpisodes || 0);
          // Smart-merge: if the existing anime already has seasons (e.g. a
          // multi-season TV series), the server's response contains refreshed
          // episode lists per season. We merge by malId so admin-edited
          // seasons (no malId) are preserved while MegaPlay-sourced seasons
          // are updated in place.
          const mergedSeasons = (updatedAnime.seasons || []).some((s) => s.malId)
            ? mergeSeasons(existing.seasons ?? [], updatedAnime.seasons ?? [])
            : updatedAnime.seasons;
          const finalAnime = { ...updatedAnime, seasons: mergedSeasons };
          const nextAnimes = data.animes.map((a) => (a.id === finalAnime.id ? finalAnime : a));
          const saveResult = await safeCommit(withAudit(
            { ...data, animes: nextAnimes },
            currentUser,
            "anime:edit",
            finalAnime.title,
            `Ani Ai updated "${finalAnime.title}" via MegaPlay (+${newEpisodes} new episodes)`
          ));
          if (!saveResult?.ok) {
            setMessage("Save failed");
            return `Failed to save updates to data.db: ${saveResult?.error || "unknown error"}.`;
          }
          setMessage("Done — anime updated");
          const elapsed = formatElapsed(Date.now() - started);
          // Multi-season summary: report per-season episode counts if the
          // anime has more than one season. Otherwise the legacy single-line
          // summary is preserved.
          if ((finalAnime.seasons || []).length > 1) {
            const seasonSummary = (finalAnime.seasons || []).map((s) => {
              const epCount = (s.parts || []).flatMap((p) => p.episodes).length;
              return `${s.title || `Season ${s.number}`} (${epCount} ep)`;
            }).join(", ");
            return `Done. Updated "${finalAnime.title}". Found ${newEpisodes} new episode(s) across ${finalAnime.seasons.length} season(s): ${seasonSummary}. Time: ${elapsed}.`;
          }
          return `Done. Updated "${finalAnime.title}". Found ${newEpisodes} new episode(s). Now has ${json.episodeCount} total episodes (${json.subCount} sub + ${json.dubCount} dub). Time: ${elapsed}.`;
        } catch (error) {
          return `Update failed: ${error instanceof Error ? error.message : "unknown error"}.`;
        }
      }
    }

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
      // v16: Use explicit delete-all endpoint (server no longer auto-deletes).
      try {
        await fetch("/api/anime/delete-all", { method: "POST", headers: { "Content-Type": "application/json" } });
      } catch {}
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
    // MegaPlay: "add <title>" — must come BEFORE the existing AniList "add
    // <title>" path so we use the scraper (which also fetches characters,
    // staff, posters, banners, AND every episode from MegaPlay).
    //
    // The existing path only fetches AniList metadata without episodes.
    // The MegaPlay path returns Anime objects that include the seasons[]
    // tree with episode sources pointing at the MegaPlay iframe URL.
    //
    // We ONLY trigger on a simple "add <title>" or "add <title> anime" —
    // anything with a number, "all", a genre, or "anilist"/"mal" falls
    // through to the existing logic so we don't break "add 10 adventure
    // anime", "add anilist 21", etc.
    const megaplayAddMatch = command.match(/^add\s+(.+?)(?:\s+anime| animes)?\s*$/i);
    if (megaplayAddMatch) {
      const title = megaplayAddMatch[1].trim();
      const isNumeric = /^\d+$/.test(title);
      const isAllKeyword = /^(all|everything)$/i.test(title);
      const hasGenreOrKeyword = /\b(anilist|mal|myanimelist|from|adventure|action|comedy|fantasy|sci-fi|romance|drama|horror|thriller|sports|supernatural|mystery|hentai)\b/i.test(title);
      const looksLikeSingleTitle = !isNumeric && !isAllKeyword && !hasGenreOrKeyword && !/\d/.test(title);
      if (looksLikeSingleTitle) {
        // v23: the full-franchise import now runs SERVER-SIDE in the
        // background (same engine as Auto Add Anime) — the response returns
        // instantly and every stage streams into the logs panel below.
        pushAssistant(`Adding "${title}" — importing the entire franchise in the background. Watch the logs below.`);
        try {
          const response = await fetch("/api/auto-add/manual", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title, background: true }),
          });
          const json = await response.json();
          if (!response.ok || !json.ok) {
            return `Couldn't start the import: ${json?.error || "unknown error"}.`;
          }
          return `Started. "${title}" is being imported in the background — every season, sequel, prequel, movie, OVA and special, with English / Japanese / Hindi sources. Progress appears in the logs panel.`;
        } catch (error) {
          return `Add failed: ${error instanceof Error ? error.message : "unknown error"}.`;
        }
      }
      // else: fall through to existing AniList/MAL import path
    }
    const singleId = command.match(/anilist(?:\s+id)?\s+(\d+)/i)?.[1];
    if (singleId) {
      const media = await fetchAniListOne(singleId);
      const result = await enrichAniListAnime(animeFromAniList(media));
      const anime = result.anime;
      const merged = mergeAnime([anime]);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, merged.fresh ? "anime:create" : "anime:edit", anime.title, `Ani Ai synced AniList ID ${singleId}`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to data.db: ${saveResult?.error || "unknown error"}. Found AniList ID ${singleId} but could not persist it. Check the Database tab and make sure data.db is connected.`;
      }
      const sourcesStr = result.sources.length ? ` from ${result.sources.join(" + ")}` : "";
      const verify = (await verifyAnimeCredits([anime], 1)).records[0];
      const verifyMsg = verify && !verify.ok ? ` Recheck warning: official ${verify.source} shows ${verify.officialStaff} staff + ${verify.officialChars} characters, we only have ${verify.oursStaff} + ${verify.oursChars}. Try running this command again.` : " Recheck confirmed this matches the official source.";
      return `[1/1 done, 0 left] ${merged.fresh ? "Added" : "Updated"} ${anime.title} from AniList with ${result.characterCount} character(s) and ${result.staffCount} staff member(s)${sourcesStr}.${verifyMsg}`;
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
      let sources: string[] = [];
      if (foundId) {
        const media = await fetchAniListOne(String(foundId));
        // v13.1: Use the rich result so we can report actual counts + sources.
        const result = await enrichAniListAnime(animeFromAniList({ ...media, idMal: media.idMal || malItem?.mal_id }));
        anime = result.anime;
        sources = result.sources;
      } else {
        // v13.1: MAL-only path — use enrichAniListAnime which now handles the
        // no-anilistId case and fetches full MAL credits.
        const base = animeFromJikan(malItem);
        const result = await enrichAniListAnime(base);
        anime = result.anime;
        sources = result.sources;
      }
      const merged = mergeAnime([anime]);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, merged.fresh ? "anime:create" : "anime:edit", anime.title, `Ani Ai added ${title} from AniList/MAL search`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to data.db: ${saveResult?.error || "unknown error"}. Found ${anime.title} but could not persist it. Check the Database tab and make sure data.db is connected.`;
      }
      setMessage("Done Anime added");
      const sourcesStr = sources.length ? ` from ${sources.join(" + ")}` : "";
      const verify = (await verifyAnimeCredits([anime], 1)).records[0];
      const verifyMsg = verify && !verify.ok ? ` Recheck warning: official ${verify.source} shows ${verify.officialStaff} staff + ${verify.officialChars} characters, we only have ${verify.oursStaff} + ${verify.oursChars}. Try running this command again.` : " Recheck confirmed this matches the official source.";
      return `[1/1 done, 0 left] ${merged.fresh ? "Added" : "Updated"} ${anime.title}. Searched AniList and MAL. Synced ${anime.characters?.length ?? 0} character(s) and ${anime.staff?.length ?? 0} staff member(s)${sourcesStr}. Time: ${formatElapsed(Date.now() - started)}.${verifyMsg}`;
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
      // Enrich every selected anime with FULL staff + characters, AniList
      // first then MAL fallback. Reports per-anime counts as it goes so the
      // user can see exactly how many characters/staff came from each title,
      // plus how many anime are done vs. left.
      pushAssistant(`Syncing full staff & characters for ${selected.length} anime. AniList is tried first, MyAnimeList/MAL is used as a fallback per anime. This is the slow part - no limit on count, all credits are fetched.`);
      const enrichResult = await enrichAnimeBatch(selected, 3, (done, total, runningStaff, runningChars, record) => {
        const left = total - done;
        pushAssistant(`[${done}/${total} done, ${left} left] ${record.title}: ${record.characterCount} character(s) + ${record.staffCount} staff${record.sources.length ? ` (${record.sources.join(" + ")})` : ""}${record.failed ? " — FAILED, no credits found" : ""}. Running total: ${runningStaff} staff + ${runningChars} characters.`);
      });
      const enriched = enrichResult.animes;
      const totalStaff = enrichResult.totalStaff;
      const totalChars = enrichResult.totalChars;
      const failedEnrichments = enrichResult.failed.length;
      const merged = mergeAnime(enriched);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, "ai:command", "Ani Ai", `Imported ${merged.fresh} ${describeGenres(genres)} anime`));
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to data.db: ${saveResult?.error || "unknown error"}. The anime were fetched but not persisted. Check the Database tab and make sure data.db is connected.`;
      }
      // Recheck pass: re-verify every anime's character/staff counts against
      // a fresh AniList/MAL lookup so mismatches are visible before we
      // declare the import fully done.
      pushAssistant(`Rechecking all ${enriched.length} anime against AniList/MAL to confirm characters and staff are correct...`);
      const verifyResult = await verifyAnimeCredits(enriched, 3, (done, total) => {
        if (done % 10 === 0 || done === total) pushAssistant(`Recheck progress: ${done}/${total} anime verified.`);
      });
      setMessage("Done Anime added");
      const foundUnique = dedupeAnime(incoming).length;
      const notEnough = foundUnique < requested ? `${requested}${genres.length ? ` ${describeGenres(genres)}` : ""} anime do not exist in the fetched AniList/MAL results. I found ${foundUnique}, so I added all unique titles I found. ` : "";
      const failedMsg = failedEnrichments > 0 ? ` ${failedEnrichments} anime had credit sync failures (kept whatever was available).` : "";
      const mismatchMsg = verifyResult.mismatches.length
        ? ` Recheck found ${verifyResult.mismatches.length} anime with fewer credits than the official source: ${verifyResult.mismatches.slice(0, 10).map((m) => `${m.title} (ours ${m.oursStaff}s/${m.oursChars}c vs ${m.source} ${m.officialStaff}s/${m.officialChars}c)`).join("; ")}${verifyResult.mismatches.length > 10 ? "; ..." : ""}. Re-run the add command for these titles to fix.`
        : " Recheck confirmed all anime match the official AniList/MAL counts.";
      return `Done Anime added. ${notEnough}Requested ${requested}${genres.length ? ` ${describeGenres(genres)}` : ""} anime, found ${foundUnique}, added ${merged.fresh}, updated ${merged.updated}, skipped ${selected.length - merged.fresh} duplicate(s). Synced ${totalStaff} staff and ${totalChars} characters across all anime.${failedMsg} Failed pages after retries: AniList ${failedAniListPages.length}, MAL ${failedMalPages.length}.${mismatchMsg} Time: ${formatElapsed(Date.now() - started)}.`;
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
      // Enrich every selected anime with FULL staff + characters. AniList is
      // tried first per anime, MAL is only used as a fallback. For large
      // batches we report every anime individually if the batch is small
      // enough to be readable, otherwise we still report done/left counts
      // plus a rolling window of the most recent titles synced.
      pushAssistant(`Syncing full staff & characters for ${selected.length} anime. AniList first, MyAnimeList/MAL fallback per anime. This is the slow part - no limit on count, all credits are fetched. Save happens after.`);
      const perAnimeDetail = selected.length <= 200;
      const recentTitles: string[] = [];
      const enrichResult = await enrichAnimeBatch(selected, 3, (done, total, runningStaff, runningChars, record) => {
        const left = total - done;
        const label = `${record.title}: ${record.characterCount}c + ${record.staffCount}s${record.sources.length ? ` (${record.sources.join("+")})` : ""}${record.failed ? " FAILED" : ""}`;
        if (perAnimeDetail) {
          pushAssistant(`[${done}/${total} done, ${left} left] ${label}. Running total: ${runningStaff} staff + ${runningChars} characters.`);
        } else {
          recentTitles.push(label);
          if (recentTitles.length > 10) recentTitles.shift();
          if (done % 25 === 0 || done === total) {
            pushAssistant(`[${done}/${total} done, ${left} left] Running total: ${runningStaff} staff + ${runningChars} characters. Last synced: ${recentTitles.join("; ")}`);
          }
        }
      });
      const enriched = enrichResult.animes;
      const totalStaff = enrichResult.totalStaff;
      const totalChars = enrichResult.totalChars;
      const failedEnrichments = enrichResult.failed.length;
      const merged = mergeAnime(enriched);
      const saveResult = await safeCommit(withAudit({ ...data, animes: merged.animes }, currentUser, "ai:command", "Ani Ai", `Imported ${merged.fresh} anime from AniList/MAL`));
      const elapsed = formatElapsed(Date.now() - started);
      if (!saveResult?.ok) {
        setMessage("Save failed");
        return `Failed to save to data.db: ${saveResult?.error || "unknown error"}. The anime were fetched but not persisted. Check the Database tab and make sure data.db is connected.`;
      }
      // Recheck pass: re-verify counts against a fresh AniList/MAL lookup.
      pushAssistant(`Rechecking all ${enriched.length} anime against AniList/MAL to confirm characters and staff are correct and in the right place...`);
      const verifyResult = await verifyAnimeCredits(enriched, 3, (done, total) => {
        if (done % 25 === 0 || done === total) pushAssistant(`Recheck progress: ${done}/${total} anime verified, ${total - done} left.`);
      });
      setMessage("Done All Anime added");
      const failedMsg = failedEnrichments > 0 ? ` ${failedEnrichments} anime had credit sync failures (kept whatever was available).` : "";
      const mismatchMsg = verifyResult.mismatches.length
        ? ` Recheck found ${verifyResult.mismatches.length} anime with fewer credits than the official source: ${verifyResult.mismatches.slice(0, 10).map((m) => `${m.title} (ours ${m.oursStaff}s/${m.oursChars}c vs ${m.source} ${m.officialStaff}s/${m.officialChars}c)`).join("; ")}${verifyResult.mismatches.length > 10 ? "; ..." : ""}. Re-run the add command for these titles to fix.`
        : " Recheck confirmed all anime match the official AniList/MAL counts.";
      return `Done All Anime added. I found ${aniListTotal} anime in AniList and ${malTotal || "unknown"} anime in MyAnimeList/MAL. Added ${merged.fresh}, updated ${merged.updated}, skipped ${selected.length - merged.fresh} duplicate(s). Synced ${totalStaff} staff and ${totalChars} characters across all anime.${failedMsg} Failed pages after retries: AniList ${failedAniListPages.length}, MAL ${failedMalPages.length}.${mismatchMsg} It took ${elapsed}.`;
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
  // v23: Ani Ai is now a direct import assistant — no OpenRouter round trip.
  // Every message that doesn't match a known command is treated as an anime
  // TITLE and starts the full-franchise background import.
  // v24: imports route through the Ani Ai engine (own queue + Stop switch +
  // inline characters/staff enrichment + ani-ai-tagged logs).
  const startBackgroundImport = async (title: string) => {
    pushAssistant(`Adding "${title}" — importing the entire franchise with characters & staff in the background. Watch the logs below.`);
    try {
      const response = await fetch("/api/auto-add/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, background: true }),
      });
      const json = await response.json();
      if (!response.ok || !json.ok) {
        pushAssistant(`Couldn't start the import: ${json?.error || "unknown error"}.`);
      }
    } catch (error) {
      pushAssistant(`Add failed: ${error instanceof Error ? error.message : "server unreachable"}.`);
    }
  };
  const send = async () => {
    const command = input.trim();
    if (!command || busy) return;
    setInput("");
    setBusy(true);
    setMessages((prev) => [...prev, { role: "user", content: command }]);
    // v24: persist the user's message so the chat survives a refresh.
    if (chatLoadedRef.current) persistMessage("user", command);
    try {
      const local = await runLocalCommand(command);
      if (local) {
        pushAssistant(local);
      } else {
        // No command matched — treat the message as an anime title.
        const title = command.replace(/^add\s+/i, "").trim();
        if (title) await startBackgroundImport(title);
      }
    } catch (error) {
      pushAssistant(error instanceof Error ? `Failed: ${error.message}` : "Failed: Ani Ai command error.");
      setMessage("Save changes failed.");
    } finally {
      setBusy(false);
    }
  };
  return <div><div className="admin-section-head"><div><h2>Ani Ai</h2></div></div><div className="site-settings-grid ani-ai-grid"><section className="admin-panel ai-panel"><div className="ai-chat">{messages.map((message, index) => <div key={index} className={`ai-message ${message.role} ${/^Done|^Started|^Adding|^Queued/i.test(message.content) ? "success" : ""}`}><strong>{message.role === "user" ? "You" : "Ani Ai"}</strong><p>{message.content}</p></div>)}</div><div className="ai-input-row"><input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void send(); }} placeholder="Anime title (e.g. Attack on Titan)" /><button className="btn-primary" disabled={busy} onClick={send}>{busy ? "Working..." : "Add"}</button></div>
    {/* v24: Stop / Force Stop for the Ani Ai import engine — same 2-click
        semantics as Auto Add (1st = graceful, 2nd = abort immediately). */}
    <div className="ani-ai-stop-row">
      {aniAiRunning ? (
        <button className={`auto-add-big-btn auto-add-big-btn-stop auto-add-big-btn-sm${aniAiStopPending ? " auto-add-big-btn-force" : ""}`} onClick={() => { void handleAniAiStop(); }}>
          {aniAiStopPending ? "Force Stop" : "Stop"}
        </button>
      ) : (
        <span className="muted ani-ai-idle-hint">Idle — type a title to start an import.</span>
      )}
      {aniAiRunning && <span className="muted ani-ai-queue-hint">{aniAiState?.active ? `Importing "${aniAiState.lastTitle ?? ""}"` : "Waiting"}{aniAiState?.queued ? ` · ${aniAiState.queued} queued` : ""}</span>}
    </div>
  </section><section className="admin-panel auto-add-log-panel ani-ai-log-panel"><div className="auto-add-log-head"><h3>Ani Ai Logs</h3><div className="auto-add-log-meta"><span className="muted">{logs.length} entries</span><button className="btn-outline" onClick={() => { void handleClearLogs(); }}>Clear logs</button></div></div><div className="auto-add-log-scroll" ref={logsRef}>{logs.length === 0 ? <div className="auto-add-log-empty muted">No logs yet — type a title above to start an import.</div> : logs.map((entry, i) => <div key={`${entry.ts}-${i}`} className={`auto-add-log-line auto-add-log-${entry.level}`}><span className="auto-add-log-time">{new Date(entry.ts).toLocaleTimeString()}</span><span className="auto-add-log-msg">{entry.msg}</span></div>)}</div></section></div></div>;
}

// ─── Sponsor admin tab (v17, rebuilt from scratch) ─────────────────────
// Clean and simple: title, link, image upload, duration.  The image is
// uploaded to the server (POST /api/sponsor/upload) and stored ON THE
// SITE under /uploads/sponsors/<id>.<ext>.  We never re-encode it — the
// file on disk is byte-identical to the admin's original, so the
// displayed sponsor is full original quality.
//
// When the duration window expires, the server's purgeExpiredSponsors
// job deletes the sponsor row AND the image file automatically.
// Deleting a sponsor from the admin UI also deletes the image file.
export function SponsorAdmin({ data, commit, setMessage }: { data: AppData; commit: (d: AppData) => void; setMessage: (v: string) => void }) {
  const sponsors = Array.isArray(data.sponsors) ? data.sponsors : [];
  const [editing, setEditing] = useState<Sponsor | null>(null);
  const [duration, setDuration] = useState({ days: 30, hours: 0, minutes: 0, seconds: 0 });
  const [nowTick, setNowTick] = useState(Date.now());
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  const blankDraft: Sponsor = {
    id: makeId("sponsor"),
    title: "",
    imageUrl: "",
    linkUrl: "",
    mode: "portrait",
    customWidth: 600,
    customHeight: 400,
    grantedAt: undefined,
    expiresAt: undefined,
    enabled: true,
    createdAt: new Date().toISOString(),
  };

  // Upload the chosen image to the server.  The server saves the file
  // byte-for-byte (NO re-encode, NO resize) and returns the on-site URL
  // plus the imageId/ext we need to persist on the Sponsor row.
  const uploadImage = async (file: File) => {
    if (!file) return;
    if (!/^image\/(png|jpeg|jpg|gif|webp)$/i.test(file.type) && !/\.(png|jpe?g|gif|webp)$/i.test(file.name)) {
      setMessage("Please choose a PNG, JPG, GIF or WebP image.");
      return;
    }
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("image", file);
      const r = await fetch("/api/sponsor/upload", { method: "POST", body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j?.ok) throw new Error(j?.error || "Upload failed.");
      setEditing((cur) => cur ? {
        ...cur,
        imageUrl: j.url,
        imageId: j.imageId,
        imageExt: j.ext,
      } : cur);
      setMessage("Image uploaded.");
    } catch (err: any) {
      setMessage(err?.message || "Image upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const onFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) void uploadImage(f);
    e.target.value = "";
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void uploadImage(f);
  };

  const applyWindow = (sponsor: Sponsor, dur: { days: number; hours: number; minutes: number; seconds: number }, prev: Sponsor | null): Sponsor => {
    const wasActive = !!(prev?.grantedAt && prev?.expiresAt);
    const durAllZero = !dur.days && !dur.hours && !dur.minutes && !dur.seconds;
    if (wasActive && durAllZero) {
      return { ...sponsor, grantedAt: prev!.grantedAt, expiresAt: prev!.expiresAt };
    }
    if (durAllZero) {
      return { ...sponsor, grantedAt: undefined, expiresAt: undefined };
    }
    return {
      ...sponsor,
      grantedAt: prev?.grantedAt || new Date().toISOString(),
      expiresAt: computePremiumExpiry(dur.days, dur.hours, dur.minutes, dur.seconds),
    };
  };

  const saveDraft = () => {
    if (!editing) return;
    if (!editing.imageUrl?.trim()) { setMessage("Upload an image first."); return; }
    if (!editing.linkUrl?.trim()) { setMessage("Link URL is required."); return; }
    const prev = sponsors.find((s) => s.id === editing.id) || null;
    const cleaned = applyWindow(editing, duration, prev);
    const exists = sponsors.some((s) => s.id === cleaned.id);
    const nextSponsors = exists
      ? sponsors.map((s) => (s.id === cleaned.id ? cleaned : s))
      : [...sponsors, cleaned];
    commit({ ...data, sponsors: nextSponsors });
    setEditing(null);
    setMessage(exists ? "Sponsor updated." : "Sponsor created.");
  };

  const addNew = () => {
    const fresh = { ...blankDraft, id: makeId("sponsor"), createdAt: new Date().toISOString() };
    setEditing(fresh);
    setDuration({ days: 30, hours: 0, minutes: 0, seconds: 0 });
  };

  // Delete a sponsor from the admin UI.  We also fire-and-forget a
  // request to delete the image file from disk so it doesn't linger
  // as an orphan.
  const deleteSponsor = (sponsor: Sponsor) => {
    if (!confirm(`Delete sponsor "${sponsor.title || "Untitled"}"?`)) return;
    if (sponsor.imageId) {
      void fetch("/api/sponsor/image/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imageId: sponsor.imageId, ext: sponsor.imageExt }),
      }).catch(() => {});
    }
    commit({ ...data, sponsors: sponsors.filter((s) => s.id !== sponsor.id) });
    setMessage("Sponsor deleted.");
  };

  const toggleEnabled = (sponsor: Sponsor) => {
    const updated = { ...sponsor, enabled: !sponsor.enabled };
    commit({ ...data, sponsors: sponsors.map((s) => (s.id === sponsor.id ? updated : s)) });
  };

  const openEdit = (sponsor: Sponsor) => {
    setEditing({ ...sponsor });
    if (sponsor.expiresAt) {
      const remainingMs = new Date(sponsor.expiresAt).getTime() - Date.now();
      const bd = breakdownDuration(remainingMs);
      setDuration({ days: bd.days, hours: bd.hours, minutes: bd.minutes, seconds: bd.seconds });
    } else {
      setDuration({ days: 30, hours: 0, minutes: 0, seconds: 0 });
    }
  };

  const endAtIso = computePremiumExpiry(duration.days, duration.hours, duration.minutes, duration.seconds);
  const editingExisting = editing?.grantedAt && editing?.expiresAt;
  const durAllZero = !duration.days && !duration.hours && !duration.minutes && !duration.seconds;
  const effectiveExpiry = (editingExisting && durAllZero) ? editing!.expiresAt! : endAtIso;
  const effectivePreview = formatIst(effectiveExpiry);
  const countdownMs = (editingExisting && durAllZero)
    ? (new Date(editing!.expiresAt!).getTime() - nowTick)
    : (new Date(endAtIso).getTime() - nowTick);
  const cd = breakdownDuration(countdownMs);

  const DurationPicker = ({ value, onChange }: { value: { days: number; hours: number; minutes: number; seconds: number }; onChange: (v: { days: number; hours: number; minutes: number; seconds: number }) => void }) => (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
      <label className="field"><span>Days</span><input type="number" min={0} value={value.days} onChange={(e) => onChange({ ...value, days: Math.max(0, Number(e.target.value) || 0) })} /></label>
      <label className="field"><span>Hours</span><input type="number" min={0} max={23} value={value.hours} onChange={(e) => onChange({ ...value, hours: Math.max(0, Math.min(23, Number(e.target.value) || 0)) })} /></label>
      <label className="field"><span>Minutes</span><input type="number" min={0} max={59} value={value.minutes} onChange={(e) => onChange({ ...value, minutes: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
      <label className="field"><span>Seconds</span><input type="number" min={0} max={59} value={value.seconds} onChange={(e) => onChange({ ...value, seconds: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
    </div>
  );

  return <div>
    <div className="admin-section-head">
      <div>
        <h2>Sponsor</h2>
        <p>Sponsor posters shown to visitors for a limited time.</p>
      </div>
      <button className="btn-primary" onClick={addNew}>+ Add Sponsor</button>
    </div>

    {editing && (
      <section className="admin-panel" style={{ marginBottom: 16, border: "1px solid var(--accent)" }}>
        <h3>{sponsors.some((s) => s.id === editing.id) ? "Edit Sponsor" : "New Sponsor"}</h3>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          <label className="field"><span>Title (internal label)</span><input value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} placeholder="e.g. Summer Sale 2026" /></label>
          <label className="field"><span>Link URL (click target)</span><input value={editing.linkUrl} onChange={(e) => setEditing({ ...editing, linkUrl: e.target.value })} placeholder="https://example.com/offer" /></label>
          <label className="field"><span>Enabled</span><select value={String(editing.enabled)} onChange={(e) => setEditing({ ...editing, enabled: e.target.value === "true" })}><option value="true">Enabled</option><option value="false">Disabled</option></select></label>
        </div>

        {/* Image upload — drag-and-drop OR click.  The file is sent to
            /api/sponsor/upload which writes it byte-for-byte to disk
            (NO re-encode, NO resize).  The displayed quality is identical
            to the original. */}
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6, color: "var(--accent, #4ade80)" }}>Poster image</div>
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
            style={{
              border: `2px dashed ${dragOver ? "var(--accent, #4ade80)" : "#444"}`,
              borderRadius: 10,
              padding: "24px 16px",
              textAlign: "center",
              background: dragOver ? "rgba(74,222,128,.05)" : "#0a0a0a",
              cursor: uploading ? "wait" : "pointer",
              transition: "border-color .15s, background .15s",
            }}
            onClick={() => !uploading && document.getElementById("sponsor-file-input")?.click()}
          >
            {uploading ? (
              <span style={{ color: "#aaa", fontSize: 13 }}>Uploading…</span>
            ) : editing.imageUrl ? (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                <img
                  src={editing.imageUrl}
                  alt="Sponsor preview"
                  style={{ maxWidth: "100%", maxHeight: 320, borderRadius: 6, background: "#0a0a0a" }}
                />
                <span style={{ color: "#888", fontSize: 12 }}>Click or drop a new image to replace</span>
              </div>
            ) : (
              <div style={{ color: "#aaa", fontSize: 13 }}>
                <strong style={{ color: "var(--accent, #4ade80)" }}>Click to choose</strong> or drag & drop
                <br />
                <span style={{ fontSize: 11, color: "#666" }}>PNG, JPG, GIF or WebP — full original quality</span>
              </div>
            )}
            <input
              id="sponsor-file-input"
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              style={{ display: "none" }}
              onChange={onFileInput}
            />
          </div>
        </div>

        {/* Active window — duration picker (days / hours / minutes / seconds). */}
        <div style={{ marginTop: 16 }}>
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6, color: "var(--accent, #4ade80)" }}>Active window (duration from now)</div>
          <DurationPicker value={duration} onChange={setDuration} />
          <div style={{ marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap", fontSize: 13 }}>
            {editingExisting && (
              <span><strong style={{ color: "#d4af37" }}>Added at:</strong> {formatIst(editing!.grantedAt) || "—"}</span>
            )}
            <span><strong style={{ color: "#d4af37" }}>End at:</strong> {effectivePreview || "—"}</span>
            <span style={{ fontFamily: "monospace", color: countdownMs > 0 ? "#4ade80" : "#ef4444" }}>
              {countdownMs > 0
                ? `${String(cd.days).padStart(2, "0")}d ${String(cd.hours).padStart(2, "0")}h ${String(cd.minutes).padStart(2, "0")}m ${String(cd.seconds).padStart(2, "0")}s`
                : "Expired / not yet active"}
            </span>
          </div>
          <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>
            When the window ends, the sponsor and its image file are deleted automatically.
          </p>
        </div>

        <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
          <button className="btn-primary" onClick={saveDraft}>Save Sponsor</button>
          <button className="btn-outline" onClick={() => setEditing(null)}>Cancel</button>
        </div>
      </section>
    )}

    {sponsors.length === 0 && !editing && (
      <div className="empty-state" style={{ padding: 40, textAlign: "center", color: "#888" }}>
        <p>No sponsors yet. Click "Add Sponsor" to create your first one.</p>
      </div>
    )}

    {sponsors.length > 0 && (
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 16 }}>
        {sponsors.map((sponsor) => {
          const now = Date.now();
          const startMs = sponsor.grantedAt ? new Date(sponsor.grantedAt).getTime() : -Infinity;
          const endMs = sponsor.expiresAt ? new Date(sponsor.expiresAt).getTime() : Infinity;
          const inWindow = now >= startMs && now <= endMs;
          const status = !sponsor.enabled ? "Disabled" : !inWindow ? "Scheduled" : "Active";
          const statusColor = !sponsor.enabled ? "#888" : !inWindow ? "#eab308" : "#4ade80";
          const remainingMs = sponsor.expiresAt ? (endMs - now) : Infinity;
          const cdCard = breakdownDuration(remainingMs);
          return (
            <div key={sponsor.id} className="admin-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ background: "#0a0a0a", borderRadius: 8, overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 200, maxHeight: 280 }}>
                {sponsor.imageUrl
                  ? <img src={sponsor.imageUrl} alt={sponsor.title} style={{ maxWidth: "100%", maxHeight: 280, objectFit: "contain" }} />
                  : <span style={{ color: "#666", fontSize: 12 }}>No image</span>}
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <strong style={{ fontSize: 14 }}>{sponsor.title || "Untitled"}</strong>
                <span style={{ fontSize: 11, padding: "2px 8px", borderRadius: 999, background: `${statusColor}22`, color: statusColor, fontWeight: 700, whiteSpace: "nowrap" }}>{status}</span>
              </div>
              <div style={{ fontSize: 11, color: "#aaa", display: "flex", flexDirection: "column", gap: 2 }}>
                <span>Link: <a href={sponsor.linkUrl} target="_blank" rel="noreferrer" style={{ color: "#4ade80" }}>{sponsor.linkUrl?.slice(0, 30) || "—"}{sponsor.linkUrl && sponsor.linkUrl.length > 30 ? "…" : ""}</a></span>
                {sponsor.grantedAt && <span><strong style={{ color: "#d4af37" }}>Added at:</strong> {formatIst(sponsor.grantedAt) || "—"}</span>}
                {sponsor.expiresAt && <span><strong style={{ color: "#d4af37" }}>End at:</strong> {formatIst(sponsor.expiresAt) || "—"}</span>}
                {sponsor.expiresAt && (
                  <span style={{ fontFamily: "monospace", color: remainingMs > 0 ? "#4ade80" : "#ef4444" }}>
                    {remainingMs > 0
                      ? `${String(cdCard.days).padStart(2, "0")}d ${String(cdCard.hours).padStart(2, "0")}h ${String(cdCard.minutes).padStart(2, "0")}m ${String(cdCard.seconds).padStart(2, "0")}s`
                      : "Expired"}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                <button className="btn-outline" style={{ flex: 1 }} onClick={() => openEdit(sponsor)}>Edit</button>
                <button className="btn-outline" style={{ flex: 1 }} onClick={() => toggleEnabled(sponsor)}>{sponsor.enabled ? "Disable" : "Enable"}</button>
                <button className="danger" onClick={() => deleteSponsor(sponsor)}>Delete</button>
              </div>
            </div>
          );
        })}
      </div>
    )}
  </div>;
}

export function UsersAdmin({ data, commit, currentUser }: { data: AppData; commit: (d: AppData) => void; currentUser: User | null }) {
  const roleOptions = editableRolesFor(currentUser?.role);
  const [draft, setDraft] = useState({ email: "", username: "", password: "", role: "free user" as User["role"] });
  // Premium duration inputs for the "Create User" form. Only used when the
  // selected role is "premium user".
  const [createPremium, setCreatePremium] = useState({ days: 30, hours: 0, minutes: 0, seconds: 0 });
  const [editing, setEditing] = useState<User | null>(null);
  // Premium duration inputs for the "Edit User" form. Pre-populated from the
  // user's existing premiumExpiresAt (if any) so the admin sees what's left.
  const [editPremium, setEditPremium] = useState({ days: 30, hours: 0, minutes: 0, seconds: 0 });
  // Live "now" tick so countdown previews in the admin panel update every second.
  const [nowTick, setNowTick] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const [searchUser, setSearchUser] = useState("");
  // v12.4: Cache of user devices (IP/MAC per user). Keyed by user ID.
  // Loaded in the background when the Users tab is opened.
  const [deviceCache, setDeviceCache] = useState<Record<string, { ip: string; mac: string }>>({});
  const [showCreate, setShowCreate] = useState(false);
  const canEditUser = (target: User) => !!currentUser && currentUser.id !== target.id && roleRank[currentUser.role] > roleRank[target.role];
  const canEditRole = (target: User) => canEditUser(target) && roleOptions.length > 0;

  // Helper: build the final user object after a role change. When granting
  // "premium user", stamp premiumGrantedAt = now and premiumExpiresAt = now +
  // (days/hours/minutes/seconds). When changing to any other role, clear both
  // fields. When re-saving an existing premium user without changing the
  // role, preserve the existing timestamps unless the admin edited the
  // duration inputs (in which case we re-stamp from now + new duration).
  const applyRoleChange = (user: User, newRole: UserRole, duration: { days: number; hours: number; minutes: number; seconds: number }, prevUser: User | null): User => {
    if (newRole === "premium user") {
      const wasPremium = prevUser?.role === "premium user" && prevUser?.premiumExpiresAt;
      // If the role was already premium AND the admin didn't change the
      // duration (i.e. the duration inputs still add up to the previous
      // remaining time), keep the existing timestamps. Otherwise re-stamp.
      // Simplification: always re-stamp from now + duration when the admin
      // clicks Save with a non-zero duration. If all fields are 0 AND the
      // user was already premium, preserve the existing expiry.
      const allZero = !duration.days && !duration.hours && !duration.minutes && !duration.seconds;
      if (wasPremium && allZero) {
        return { ...user, role: newRole };
      }
      return {
        ...user,
        role: newRole,
        premiumGrantedAt: prevUser?.premiumGrantedAt || new Date().toISOString(),
        premiumExpiresAt: computePremiumExpiry(duration.days, duration.hours, duration.minutes, duration.seconds),
      };
    }
    // Non-premium role: clear premium fields.
    return { ...user, role: newRole, premiumGrantedAt: undefined, premiumExpiresAt: undefined };
  };

  const saveEdit = () => {
    if (!editing) return;
    const prevUser = data.users.find((u) => u.id === editing.id) ?? null;
    const finalUser = canEditRole(editing)
      ? applyRoleChange(editing, editing.role, editPremium, prevUser)
      : { ...editing, role: prevUser?.role ?? editing.role };
    commit(withAudit({ ...data, users: data.users.map((user) => user.id === finalUser.id ? finalUser : user) }, currentUser, "user:edit", finalUser.email, `Edited user ${finalUser.email}`));
    setEditing(null);
  };
  const addUser = async () => {
    if (!draft.email || !draft.password) return;
    const role = roleOptions.includes(draft.role) ? draft.role : "free user";
    const baseUser: User = { id: makeId("user"), email: draft.email, username: draft.username || draft.email.split("@")[0], role, passwordHash: await sha256(draft.password), avatarUrl: gravatar(draft.email), watching: [], toWatch: [], watched: [], favorites: [], watchHistory: [] };
    const user = applyRoleChange(baseUser, role, createPremium, null);
    commit(withAudit({ ...data, users: [...data.users, user] }, currentUser, "user:create", user.email, `Created user ${user.email}`));
    setDraft({ email: "", username: "", password: "", role: "free user" });
    setCreatePremium({ days: 30, hours: 0, minutes: 0, seconds: 0 });
    setShowCreate(false);
  };
  const deleteUser = (user: User) => {
    if (!canEditUser(user)) return;
    commit(withAudit({ ...data, users: data.users.filter((item) => item.id !== user.id) }, currentUser, "user:delete", user.email, `Deleted user ${user.email}`));
  };
  const beginEdit = (user: User) => {
    setEditing({ ...user });
    // Pre-populate the duration inputs. If the user is already premium with a
    // future expiry, default the inputs to the *remaining* time. Otherwise
    // default to 30 days.
    if (user.role === "premium user" && user.premiumExpiresAt) {
      const remainingMs = new Date(user.premiumExpiresAt).getTime() - Date.now();
      const bd = breakdownDuration(remainingMs);
      setEditPremium({ days: bd.days, hours: bd.hours, minutes: bd.minutes, seconds: bd.seconds });
    } else {
      setEditPremium({ days: 30, hours: 0, minutes: 0, seconds: 0 });
    }
  };
  const visibleUsers = data.users.filter((user) => [user.username, user.email, user.fullName ?? ""].join(" ").toLowerCase().includes(searchUser.toLowerCase()));

  // v12.4: Fetch IP/MAC for all visible users in the background.
  // We batch the requests and only fetch once per user (cached in deviceCache).
  useEffect(() => {
    const missing = visibleUsers.filter((u) => !deviceCache[u.id]).map((u) => u.id);
    if (missing.length === 0) return;
    let alive = true;
    Promise.all(missing.map(async (userId) => {
      try {
        const devs = await listUserDevices(userId);
        const latest = devs[0]; // devices are sorted by last_seen_at DESC
        return { userId, ip: latest?.ip || "—", mac: latest?.mac || "—" };
      } catch {
        return { userId, ip: "—", mac: "—" };
      }
    })).then((results) => {
      if (!alive) return;
      setDeviceCache((prev) => {
        const next = { ...prev };
        for (const r of results) next[r.userId] = { ip: r.ip, mac: r.mac };
        return next;
      });
    });
    return () => { alive = false; };
  }, [visibleUsers.map((u) => u.id).join(","), deviceCache === undefined]);

  // Reusable inline UI for the days/hours/minutes/seconds duration picker.
  // `value` / `onChange` is the {days,hours,minutes,seconds} tuple.
  const DurationPicker = ({ value, onChange, disabled = false }: { value: { days: number; hours: number; minutes: number; seconds: number }; onChange: (v: { days: number; hours: number; minutes: number; seconds: number }) => void; disabled?: boolean }) => (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
      <label className="field"><span>Days</span><input type="number" min={0} value={value.days} disabled={disabled} onChange={(e) => onChange({ ...value, days: Math.max(0, Number(e.target.value) || 0) })} /></label>
      <label className="field"><span>Hours</span><input type="number" min={0} max={23} value={value.hours} disabled={disabled} onChange={(e) => onChange({ ...value, hours: Math.max(0, Math.min(23, Number(e.target.value) || 0)) })} /></label>
      <label className="field"><span>Minutes</span><input type="number" min={0} max={59} value={value.minutes} disabled={disabled} onChange={(e) => onChange({ ...value, minutes: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
      <label className="field"><span>Seconds</span><input type="number" min={0} max={59} value={value.seconds} disabled={disabled} onChange={(e) => onChange({ ...value, seconds: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
    </div>
  );

  // Compute the "End at" preview for the create form.
  const createEndAtIso = computePremiumExpiry(createPremium.days, createPremium.hours, createPremium.minutes, createPremium.seconds);
  const createEndAtPreview = formatIst(createEndAtIso);
  // Compute the "End at" preview for the edit form (now + editPremium).
  const editEndAtIso = computePremiumExpiry(editPremium.days, editPremium.hours, editPremium.minutes, editPremium.seconds);
  const editEndAtPreview = formatIst(editEndAtIso);
  // For the edit form, if the user is already premium and the admin didn't
  // touch the duration inputs, show the existing expiry instead.
  const editingExistingPremium = editing?.role === "premium user" && editing?.premiumExpiresAt;
  const editingAllZero = !editPremium.days && !editPremium.hours && !editPremium.minutes && !editPremium.seconds;
  const editEffectiveExpiry = (editingExistingPremium && editingAllZero) ? editing!.premiumExpiresAt! : editEndAtIso;
  const editEffectivePreview = formatIst(editEffectiveExpiry);
  // Live countdown for the edit form (only when the user is currently premium
  // and we're preserving the existing expiry).
  const editCountdownMs = (editingExistingPremium && editingAllZero) ? (new Date(editing!.premiumExpiresAt!).getTime() - nowTick) : (new Date(editEndAtIso).getTime() - nowTick);
  const editCountdown = breakdownDuration(editCountdownMs);

  return <div>
    <div className="admin-section-head">
      <div>
        <h2>Users</h2>
        <p>Manage accounts and roles. Premium roles revert to free user when they expire.</p>
      </div>
    </div>
    {/* Search + Create button row */}
    <div style={{ display: "flex", gap: 12, marginBottom: 16, alignItems: "center", flexWrap: "wrap" }}>
      <input
        value={searchUser}
        onChange={(e) => setSearchUser(e.target.value)}
        placeholder="Search by name, username, or email"
        style={{ flex: 1, minWidth: 200, padding: "10px 12px", background: "#1a1a1a", border: "1px solid #333", borderRadius: 8, color: "#fff", fontSize: 14 }}
      />
      <button className="btn-primary" onClick={() => setShowCreate(!showCreate)}>+ Create User</button>
    </div>

    {/* Create user form (collapsible) */}
    {showCreate && (
      <section className="admin-panel" style={{ marginBottom: 16 }}>
        <h3>Create User</h3>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
          <label className="field"><span>Email</span><input value={draft.email} onChange={(e) => setDraft({ ...draft, email: e.target.value })} /></label>
          <label className="field"><span>Username</span><input value={draft.username} onChange={(e) => setDraft({ ...draft, username: e.target.value })} /></label>
          <label className="field"><span>Password</span><input type="password" value={draft.password} onChange={(e) => setDraft({ ...draft, password: e.target.value })} /></label>
          <label className="field"><span>Role</span><select value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as UserRole })}>{roleOptions.map((role) => <option key={role} value={role}>{roleLabel[role]}</option>)}</select></label>
        </div>
        {draft.role === "premium user" && (
          <div style={{ marginTop: 16, padding: 16, background: "rgba(212,175,55,.08)", border: "1px solid rgba(212,175,55,.4)", borderRadius: 10 }}>
            <h4 style={{ margin: "0 0 8px", color: "#d4af37" }}>Premium duration</h4>
            <p className="muted" style={{ margin: "0 0 12px", fontSize: 12 }}>Set how long this user keeps the premium role. After the timer hits zero, they auto-revert to free user.</p>
            <DurationPicker value={createPremium} onChange={setCreatePremium} />
            <div style={{ marginTop: 12, display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13 }}>
              <span><strong style={{ color: "#d4af37" }}>Ends at:</strong> {createEndAtPreview || "—"}</span>
            </div>
          </div>
        )}
        <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
          <button className="btn-primary" onClick={addUser}>Add User</button>
          <button className="btn-outline" onClick={() => setShowCreate(false)}>Cancel</button>
        </div>
      </section>
    )}

    {/* Edit user modal (inline) */}
    {editing && (
      <section className="admin-panel" style={{ marginBottom: 16, border: "1px solid var(--accent)" }}>
        <h3>Edit User — {editing.username}</h3>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
          <label className="field"><span>Email</span><input value={editing.email} onChange={(e) => setEditing({ ...editing, email: e.target.value })} disabled={!canEditUser(editing)} /></label>
          <label className="field"><span>Username</span><input value={editing.username} onChange={(e) => setEditing({ ...editing, username: e.target.value })} disabled={!canEditUser(editing)} /></label>
          <label className="field"><span>Full name</span><input value={editing.fullName ?? ""} onChange={(e) => setEditing({ ...editing, fullName: e.target.value })} disabled={!canEditUser(editing)} /></label>
          <label className="field"><span>Role</span><select value={editing.role} onChange={(e) => setEditing({ ...editing, role: e.target.value as UserRole })} disabled={!canEditRole(editing)}>{roleOptions.map((role) => <option key={role} value={role}>{roleLabel[role]}</option>)}</select></label>
        </div>
        {editing.role === "premium user" && (
          <div style={{ marginTop: 16, padding: 16, background: "rgba(212,175,55,.08)", border: "1px solid rgba(212,175,55,.4)", borderRadius: 10 }}>
            <h4 style={{ margin: "0 0 8px", color: "#d4af37" }}>Premium time management</h4>
            <p className="muted" style={{ margin: "0 0 12px", fontSize: 12 }}>
              {editingExistingPremium
                ? "This user is already premium. Adjust the duration below to extend or shorten — the new expiry is calculated from now. Leave all fields at 0 to keep the existing expiry unchanged."
                : "Set how long this user keeps the premium role. After the timer hits zero, they auto-revert to free user."}
            </p>
            <DurationPicker value={editPremium} onChange={setEditPremium} disabled={!canEditRole(editing)} />
            <div style={{ marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap", fontSize: 13 }}>
              {editingExistingPremium && (
                <span><strong style={{ color: "#d4af37" }}>Given at:</strong> {formatIst(editing!.premiumGrantedAt) || "—"}</span>
              )}
              <span><strong style={{ color: "#d4af37" }}>End at:</strong> {editEffectivePreview || "—"}</span>
              <span style={{ fontFamily: "monospace", color: editCountdownMs > 0 ? "#4ade80" : "#ef4444" }}>
                {editCountdownMs > 0
                  ? `⏳ ${String(editCountdown.days).padStart(2, "0")}d ${String(editCountdown.hours).padStart(2, "0")}h ${String(editCountdown.minutes).padStart(2, "0")}m ${String(editCountdown.seconds).padStart(2, "0")}s`
                  : "Expired — will revert to free user on save"}
              </span>
            </div>
          </div>
        )}
        <div style={{ marginTop: 12, display: "flex", gap: 8 }}>
          <button className="btn-primary" onClick={saveEdit}>Save User</button>
          <button className="btn-outline" onClick={() => setEditing(null)}>Cancel</button>
        </div>
      </section>
    )}

    {/* Users table — Full name | username | email | role | IP | MAC | edit */}
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 14 }}>
        <thead>
          <tr style={{ textAlign: "left", borderBottom: "1px solid #333" }}>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>Full name</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>Username</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>Email</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>Role</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>Premium expiry</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>IP</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600 }}>MAC</th>
            <th style={{ padding: "10px 8px", color: "#888", fontWeight: 600, textAlign: "right" }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {visibleUsers.length === 0 && (
            <tr><td colSpan={8} style={{ padding: 24, textAlign: "center", color: "#666" }}>No users found.</td></tr>
          )}
          {visibleUsers.map((user) => {
            const dev = deviceCache[user.id] || { ip: "…", mac: "…" };
            // Live countdown for premium users in the table.
            const isPremium = user.role === "premium user" && user.premiumExpiresAt;
            const remainingMs = isPremium ? (new Date(user.premiumExpiresAt!).getTime() - nowTick) : 0;
            const cd = breakdownDuration(remainingMs);
            const expired = isPremium && remainingMs <= 0;
            return (
              <tr key={user.id} style={{ borderBottom: "1px solid #1a1a1a" }}>
                <td style={{ padding: "10px 8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <img src={user.avatarUrl || gravatar(user.email)} alt="" style={{ width: 28, height: 28, borderRadius: "50%", objectFit: "cover" }} />
                    <span>{user.fullName || user.username}</span>
                  </div>
                </td>
                <td style={{ padding: "10px 8px", fontFamily: "monospace", fontSize: 13 }}>{user.username}</td>
                <td style={{ padding: "10px 8px", fontSize: 13, color: "#aaa" }}>{user.email}</td>
                <td style={{ padding: "10px 8px" }}>
                  {/* v12.4: Keep role icons (crown, etc.) — only remove the verification icon */}
                  <RoleBadge role={user.role} verified={false} />
                </td>
                <td style={{ padding: "10px 8px", fontSize: 12 }}>
                  {isPremium ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span style={{ color: "#d4af37" }}>Ends: {formatIst(user.premiumExpiresAt)}</span>
                      <span style={{ fontFamily: "monospace", color: expired ? "#ef4444" : "#4ade80" }}>
                        {expired ? "Expired — reverting" : `${String(cd.days).padStart(2, "0")}d ${String(cd.hours).padStart(2, "0")}h ${String(cd.minutes).padStart(2, "0")}m ${String(cd.seconds).padStart(2, "0")}s`}
                      </span>
                    </div>
                  ) : (
                    <span style={{ color: "#666" }}>—</span>
                  )}
                </td>
                <td style={{ padding: "10px 8px", fontFamily: "monospace", fontSize: 12, color: "#aaa" }}>{dev.ip}</td>
                {/* v25: browsers physically cannot read a device's MAC
                    address — the old "hidden-by-browser" placeholder looked
                    like a bug. Show a clean dash instead (with a tooltip),
                    unless a MAC was actually recorded for this device. */}
                <td style={{ padding: "10px 8px", fontFamily: "monospace", fontSize: 12, color: "#666" }} title="MAC addresses cannot be read from a browser">{!dev.mac || dev.mac === "hidden-by-browser" ? "—" : dev.mac}</td>
                <td style={{ padding: "10px 8px", textAlign: "right" }}>
                  <button className="btn-outline" style={{ marginRight: 6 }} onClick={() => beginEdit(user)}>Edit</button>
                  <button className="danger" disabled={!canEditUser(user)} onClick={() => deleteUser(user)}>Delete</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  </div>;
}

export function AnimeForm({ draft, setDraft, setMessage }: { draft: Anime; setDraft: (a: Anime) => void; setMessage?: (v: string) => void }) {
  const set = (patch: Partial<Anime>) => setDraft({ ...draft, ...patch });
  const fetchFullAniListCreditsForForm = async (id: string) => {
    // v17: Same expanded fragments as fetchFullAniListCredits (English VAs,
    // all metadata fields, pageInfo.hasNextPage for proper pagination).
    const query = `query($id:Int,$page:Int,$perPage:Int){Media(id:$id,type:ANIME){staff(page:$page,perPage:$perPage,sort:RELEVANCE){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_STAFF_EDGE_FIELDS}}}characters(page:$page,perPage:$perPage,sort:[ROLE,RELEVANCE,ID]){pageInfo{hasNextPage total currentPage lastPage}edges{${ANILIST_CHARACTER_EDGE_FIELDS}}}}}`;
    const staff: AnimeCredit[] = [];
    const characters: AnimeCredit[] = [];
    const formatAniListDate = (d?: { year?: number; month?: number; day?: number }): string | undefined => {
      if (!d || (!d.year && !d.month && !d.day)) return undefined;
      const y = d.year ? String(d.year) : "";
      const m = d.month ? String(d.month).padStart(2, "0") : "";
      const day = d.day ? String(d.day).padStart(2, "0") : "";
      const s = `${y}-${m}-${day}`.replace(/-+$/, "").replace(/^-+/, "");
      return s || undefined;
    };
    for (let page = 1; page <= 200; page++) {
      let response = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage: 50 } }) }).catch(() => null);
      if (!response?.ok) response = await fetch("https://graphql.anilist.co", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables: { id: Number(id), page, perPage: 50 } }) });
      if (!response.ok) {
        console.warn(`[Admin] fetchFullAniListCreditsForForm: page ${page} failed for anilist:${id}. Stopping with ${staff.length} staff + ${characters.length} characters so far.`);
        break;
      }
      const json = await response.json();
      // v17: check for GraphQL-level errors (HTTP 200 + errors array).
      const data = parseAniListJson(json);
      const media = data?.Media;
      if (!media) break;
      for (const edge of media?.staff?.edges ?? []) {
        const node = edge?.node || {};
        const alternatives = Array.isArray(node.name?.alternative) ? node.name.alternative.filter(Boolean) : [];
        staff.push({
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
        });
      }
      for (const edge of media?.characters?.edges ?? []) {
        const node = edge?.node || {};
        const voiceActor = edge.voiceActors?.[0];
        const alternatives = Array.isArray(node.name?.alternative) ? node.name.alternative.filter(Boolean) : [];
        characters.push({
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
          favourites: typeof node.favourites === "number" ? node.favourites : undefined,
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
          voiceActorYearsActive: Array.isArray(voiceActor?.yearsActive) ? voiceActor.yearsActive : (voiceActor?.yearsActive ? [voiceActor.yearsActive] : []),
          voiceActorHomeTown: voiceActor?.homeTown || undefined,
          voiceActorPrimaryOccupations: Array.isArray(voiceActor?.primaryOccupations) ? voiceActor.primaryOccupations : [],
        });
      }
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
      // v17: ENGLISH voice actor preference (was Japanese). Per user's
      // requirement: "Always import the ENGLISH voice actors. Never prioritize
      // Japanese. If an English voice actor exists, store the English one.
      // If English does not exist, then use the best available fallback."
      const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "English")?.person
        ?? entry.voice_actors?.[0]?.person;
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
  // ─────────────────────────────────────────────────────────────────────────
  // v25 MANUAL SYNC FIXES (user report: "even after I do manual sync from
  // anilist it still dont fetch the staff and characters"):
  //   1. The old syncAniList silently returned when the anime had no
  //      anilistId, when AniList errored, or when the media fetch came back
  //      empty — the admin clicked "Sync" and NOTHING happened, no message.
  //      Now every path resolves or reports.
  //   2. No anilistId? Resolve one: by MAL ID first (Media(idMal:...)),
  //      then by title search. The credits fetch needs it.
  //   3. A "Sync complete" popup (toast) reports exactly how many staff +
  //      characters were fetched, instantly.
  // ─────────────────────────────────────────────────────────────────────────
  const syncAnilist = async () => {
    if (!setMessage) return;
    setMessage("Syncing from AniList — fetching metadata, staff and characters…");
    try {
      // Step 1: resolve the AniList media — by anilistId, else by MAL ID,
      // else by title search. Previously a missing anilistId silently
      // disabled the button.
      let media: AniListMedia | null = null;
      if (draft.anilistId) {
        const r = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: `query($id:Int){Media(id:$id,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description(asHtml:false) coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}}}}`, variables: { id: Number(draft.anilistId) } }) }).catch(() => null);
        if (r?.ok) {
          const json = await r.json().catch(() => null);
          media = (json?.data?.Media as AniListMedia) ?? null;
        }
      }
      if (!media && draft.malId) {
        const r = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: `query($idMal:Int){Media(idMal:$idMal,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description(asHtml:false) coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}}}}`, variables: { idMal: Number(draft.malId) } }) }).catch(() => null);
        if (r?.ok) {
          const json = await r.json().catch(() => null);
          media = (json?.data?.Media as AniListMedia) ?? null;
        }
      }
      if (!media && draft.title) {
        const r = await fetch("/api/anilist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: `query($search:String){Media(search:$search,type:ANIME){id idMal format season seasonYear startDate{year} status isAdult title{english romaji native} description(asHtml:false) coverImage{large extraLarge} bannerImage genres tags{name} averageScore studios(isMain:true){nodes{name}}}}`, variables: { search: draft.title } }) }).catch(() => null);
        if (r?.ok) {
          const json = await r.json().catch(() => null);
          media = (json?.data?.Media as AniListMedia) ?? null;
        }
      }
      if (!media) {
        setMessage("AniList sync failed — couldn't resolve this anime on AniList (no AniList ID, no MAL ID match, and the title search found nothing). Try the MAL sync button.");
        return;
      }
      const synced = animeFromAniList(media);
      // Step 2: full credits — ALL pages of staff + characters.
      const credits = await fetchFullAniListCreditsForForm(String(media.id)).catch(() => ({ staff: synced.staff ?? [], characters: synced.characters ?? [] }));
      const malCredits = (synced.malId || media.idMal) ? await fetchFullMalCreditsForForm(String(synced.malId || media.idMal)).catch(() => null) : null;
      const finalStaff = malCredits?.staff.length ? malCredits.staff : credits.staff.length ? credits.staff : synced.staff ?? [];
      const finalCharacters = malCredits?.characters.length ? malCredits.characters : credits.characters.length ? credits.characters : synced.characters ?? [];
      setDraft({
        ...draft,
        ...synced,
        id: draft.id,
        seasons: draft.seasons,
        anilistId: synced.anilistId || String(media.id),
        malId: synced.malId || String(media.idMal || draft.malId || ""),
        staff: finalStaff,
        characters: finalCharacters
      });
      // v25: the requested "Sync complete" popup — copyable like every toast.
      setMessage(`Sync complete — ${animeFromAniList(media).title || draft.title}: ${finalCharacters.length} character(s) + ${finalStaff.length} staff member(s) fetched from AniList${malCredits?.staff.length || malCredits?.characters.length ? " + MAL" : ""}. Click Save Changes to keep them.`);
    } catch (error) {
      setMessage(`AniList sync failed: ${error instanceof Error ? error.message : "unknown error"}. Try the MAL sync button.`);
    }
  };
  const syncMal = async () => {
    if (!setMessage) return;
    if (!draft.malId) {
      setMessage("MAL sync needs a MAL ID — type one in the MAL ID field (or try the AniList sync, it fills the MAL ID automatically).");
      return;
    }
    setMessage("Syncing from MAL — fetching metadata, staff and characters…");
    try {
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
      if (!item) {
        setMessage("MAL sync failed — no anime found for that MAL ID.");
        return;
      }
      const genres = [item.genres, item.explicit_genres, item.themes, item.demographics].flat().filter(Boolean).map((genre: any) => genre.name).filter(Boolean);
      const staff = dedupeCredits((staffJson.data ?? []).flatMap((entry: any) => (entry.positions?.length ? entry.positions : ["Staff"]).map((position: string) => ({
        id: entry.person?.mal_id ? `mal-staff-${entry.person.mal_id}` : undefined,
        name: formatMalName(entry.person?.name),
        role: position,
        image: entry.person?.images?.jpg?.image_url || "",
        siteUrl: entry.person?.url || ""
      }))));
      const characters = dedupeCredits((characterJson.data ?? []).map((entry: any) => {
        // ENGLISH voice actor preference (Japanese fallback) — same rule
        // as everywhere else in AniSaw.
        const voiceActor = entry.voice_actors?.find((actor: any) => actor.language === "English")?.person
          ?? entry.voice_actors?.[0]?.person;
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
      // v25: the requested "Sync complete" popup.
      setMessage(`Sync complete — ${item.title_english || item.title || draft.title}: ${characters.length} character(s) + ${staff.length} staff member(s) fetched from MAL. Click Save Changes to keep them.`);
    } catch (error) {
      setMessage(`MAL sync failed: ${error instanceof Error ? error.message : "unknown error"}.`);
    }
  };
  const genreOptions = allGenreOptions;
  const toggleGenre = (genre: string, checked: boolean) => {
    const nextGenres = checked ? Array.from(new Set([...(draft.genres ?? []), genre])) : (draft.genres ?? []).filter((item) => item !== genre);
    set({ genres: nextGenres, genre: nextGenres[0] ?? genre });
  };
  return <div className="form-grid"><div className="anime-image-preview wide"><FastImage src={draft.banner || draft.poster} alt={draft.title || "Anime banner"} eager /><FastImage src={draft.poster} alt={draft.title || "Anime poster"} eager /><div><strong>{draft.title || "Image preview"}</strong><span>Poster, banner, staff, and characters show here after AniList/MAL sync.</span></div></div><label className="field"><span>AniList ID</span><input value={draft.anilistId ?? ""} onChange={(e) => set({ anilistId: e.target.value })} /></label><label className="field"><span>MAL ID</span><input value={draft.malId ?? ""} onChange={(e) => set({ malId: e.target.value })} /></label><button className="btn-outline" onClick={syncAnilist}>Sync From AniList</button><button className="btn-outline" onClick={syncMal}>Sync From MAL</button><label className="field"><span>Format</span><select value={draft.format} onChange={(e) => set({ format: e.target.value as Anime["format"] })}><option>TV</option><option>MOVIE</option><option>OVA</option><option>ONA</option><option>SPECIAL</option></select></label><label className="field"><span>Title</span><input value={draft.title} onChange={(e) => set({ title: e.target.value })} /></label><label className="field"><span>Studio</span><input value={draft.studio ?? ""} onChange={(e) => set({ studio: e.target.value })} placeholder="MAPPA, Kyoto Animation..." /></label><label className="field"><span>Year</span><input type="number" value={draft.year} onChange={(e) => set({ year: Number(e.target.value) })} /></label><label className="field"><span>Season</span><select value={draft.season ?? ""} onChange={(e) => set({ season: e.target.value as Anime["season"] })}><option value="">None</option><option>WINTER</option><option>SPRING</option><option>SUMMER</option><option>FALL</option></select></label><div className="field wide"><span>Genres</span><div className="genre-pill-grid">{genreOptions.map((genre) => <button type="button" key={genre} className={(draft.genres ?? []).includes(genre) ? "selected" : ""} onClick={() => toggleGenre(genre, !(draft.genres ?? []).includes(genre))}>{genre}</button>)}</div><small className="muted">Selected: {(draft.genres ?? []).join(", ") || "None"}</small></div><label className="field"><span>Tags comma separated</span><input value={(draft.tags ?? []).join(", ")} onChange={(e) => set({ tags: e.target.value.split(",").map((tag) => tag.trim()).filter(Boolean) })} placeholder="gojo, demons, school" /></label><label className="field"><span>Rating</span><input type="number" step="0.1" value={draft.rating} onChange={(e) => set({ rating: Number(e.target.value) })} /></label><label className="field"><span>Status</span><input value={draft.status} onChange={(e) => set({ status: e.target.value })} /></label><label className="field"><span>Poster URL</span><input value={draft.poster} onChange={(e) => set({ poster: e.target.value })} /></label><label className="field"><span>Banner URL</span><input value={draft.banner} onChange={(e) => set({ banner: e.target.value })} /></label><label className="field wide"><span>Synopsis</span><textarea value={draft.synopsis} onChange={(e) => set({ synopsis: e.target.value })} /></label></div>;
}

export function SeasonManager({ anime, setAnime }: { anime: Anime; setAnime: (a: Anime) => void }) {
  const updateSeasons = (seasons: Season[]) => setAnime({ ...anime, seasons });
  return <div className="manager"><h2>Add / Edit / Delete Season</h2><button className="btn-outline" onClick={() => updateSeasons([...anime.seasons, { id: makeId("season"), title: `Season ${anime.seasons.length + 1}`, number: anime.seasons.length + 1, parts: [] }])}>Add Season</button>{anime.seasons.map((season) => <SeasonEditor key={season.id} season={season} update={(next) => updateSeasons(anime.seasons.map((s) => s.id === season.id ? next : s))} remove={() => updateSeasons(anime.seasons.filter((s) => s.id !== season.id))} />)}</div>;
}

export function SeasonEditor({ season, update, remove }: { season: Season; update: (s: Season) => void; remove: () => void }) {
  const updateParts = (parts: Part[]) => update({ ...season, parts });
  const addEpisodeWithoutPart = () => {
    const first = season.parts[0] ?? { id: makeId("part"), title: "Episodes", episodes: [] };
    const nextPart = { ...first, episodes: [...first.episodes, blankEpisode(first.episodes.length + 1)] };
    updateParts(season.parts.length ? season.parts.map((part) => part.id === first.id ? nextPart : part) : [nextPart]);
  };
  return <div className="nested-box"><div className="inline-fields"><input value={season.title} onChange={(e) => update({ ...season, title: e.target.value })} /><input type="number" value={season.number} onChange={(e) => update({ ...season, number: Number(e.target.value) })} /><button className="danger" onClick={remove}>Delete Season</button></div><h3>Episodes and Optional Parts</h3><div className="admin-actions"><button className="btn-outline" onClick={addEpisodeWithoutPart}>Add Episode</button><button className="btn-outline" onClick={() => updateParts([...season.parts, { id: makeId("part"), title: `Part ${season.parts.length + 1}`, episodes: [] }])}>Add Part</button></div>{season.parts.map((part) => <PartEditor key={part.id} part={part} update={(next) => updateParts(season.parts.map((p) => p.id === part.id ? next : p))} remove={() => updateParts(season.parts.filter((p) => p.id !== part.id))} />)}</div>;
}

export function PartEditor({ part, update, remove }: { part: Part; update: (p: Part) => void; remove: () => void }) {
  const updateEpisodes = (episodes: Episode[]) => update({ ...part, episodes });
  return <div className="nested-box soft"><div className="inline-fields"><input value={part.title} onChange={(e) => update({ ...part, title: e.target.value })} /><button className="danger" onClick={remove}>Delete Part</button></div><h3>Add / Edit / Delete Episode</h3><button className="btn-outline" onClick={() => updateEpisodes([...part.episodes, blankEpisode(part.episodes.length + 1)])}>Add Episode</button>{part.episodes.map((episode) => <EpisodeEditor key={episode.id} episode={episode} update={(next) => updateEpisodes(part.episodes.map((e) => e.id === episode.id ? next : e))} remove={() => updateEpisodes(part.episodes.filter((e) => e.id !== episode.id))} />)}</div>;
}

export function EpisodeEditor({ episode, update, remove }: { episode: Episode; update: (e: Episode) => void; remove: () => void }) {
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
