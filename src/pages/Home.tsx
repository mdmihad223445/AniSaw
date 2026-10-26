import { useEffect, useMemo, useState } from "react";
import type { Anime, AppData, SiteSettings } from "../types";
import {
  EmptyContent, Rail, AnimeCard, preloadImage, autoHeroBanners,
  type Page,
} from "../shared";

export function Home({ animes, collections, settings, go, addUserList, isInitialLoading }: { animes: Anime[]; collections: AppData["collections"]; settings: SiteSettings; go: (p: Page, id?: string) => void; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; isInitialLoading?: boolean; }) {
  // v23 AUTO HERO BANNERS: the rotation = the admin's manual banners PLUS
  // auto banners (recently imported anime with a banner image, capped at 5).
  // v24: EMPTY manual banner slots (no anime + no image — the old "untitled"
  // phantom) are filtered out, and the legacy fallback only applies when it
  // actually points at something.
  const manualSlides = useMemo(() => {
    const stored = settings.heroBanners ?? [];
    const real = stored.filter((b) => b.animeId || b.imageUrl);
    if (real.length > 0) return real;
    // Legacy single-banner config — only used when it has content.
    if (settings.heroAnimeId || settings.heroBannerUrl) {
      return [{ id: "legacy", animeId: settings.heroAnimeId, imageUrl: settings.heroBannerUrl }];
    }
    return [] as { id: string; animeId: string; imageUrl: string; size?: SiteSettings["heroBannerSize"] }[];
  }, [settings.heroBanners, settings.heroAnimeId, settings.heroBannerUrl]);
  const autoSlides = useMemo(
    () => autoHeroBanners(animes, settings.heroBanners ?? [], settings),
    [animes, settings]
  );
  const slides = useMemo(
    () => ([...manualSlides, ...autoSlides] as { id: string; animeId: string; imageUrl?: string; title?: string; size?: SiteSettings["heroBannerSize"] }[]).slice(0, 10),
    [manualSlides, autoSlides]
  );
  const [slideIndex, setSlideIndex] = useState(0);
  useEffect(() => {
    if (slides.length <= 1) return;
    const timer = window.setInterval(() => setSlideIndex((index) => (index + 1) % slides.length), Math.max(3, Math.min(5, settings.heroRotationSeconds || 4)) * 1000);
    return () => window.clearInterval(timer);
  }, [slides.length, settings.heroRotationSeconds]);
  // Keep the active slide valid when the slide list shrinks (e.g. an anime
  // was deleted or hidden from the hero while the page was open).
  useEffect(() => {
    if (slideIndex >= slides.length) setSlideIndex(0);
  }, [slides.length, slideIndex]);
  const slide = slides[slideIndex] ?? slides[0];
  const hero = animes.find((anime) => anime.id === slide?.animeId) ?? animes.find((anime) => anime.id === settings.heroAnimeId) ?? animes[0];
  const heroImage = slide?.imageUrl || settings.heroBannerUrl || hero?.banner || hero?.poster;
  // v24 PER-BANNER HEIGHT: a banner with its own size override renders at
  // that height; everything else uses the global setting. This is the
  // "Apply for only this banner" option from the Hero Banner admin.
  const heroSize = slide?.size ?? settings.heroBannerSize ?? "leaderboard";
  useEffect(() => {
    preloadImage(heroImage);
    slides.slice(0, 3).forEach((item) => preloadImage(item.imageUrl || animes.find((anime) => anime.id === item.animeId)?.banner));
  }, [heroImage, slides.length, animes]);
  // Sort by rating so "Most Popular" actually shows popular first.
  const popularSorted = useMemo(() => [...animes].sort((a, b) => b.rating - a.rating), [animes]);
  // v16: Progressive Show More — first click loads 2 rows, each subsequent
  // click loads 2 more rows.  On desktop with 6 columns, 2 rows = 12 cards.
  const POPULAR_INITIAL = 18; // 3 rows initially
  const POPULAR_INCREMENT = 12; // 2 rows per click (6 cols × 2 rows)
  const [popularRows, setPopularRows] = useState(0); // extra rows loaded
  const popularVisible = popularSorted.slice(0, POPULAR_INITIAL + popularRows * POPULAR_INCREMENT);
  // v16 FIX: While the initial server fetch is in progress AND we have no
  // cached anime, show a minimal loading indicator instead of the misleading
  // "No anime added yet" message. The empty state only shows AFTER the server
  // confirms the library is genuinely empty.
  if (!hero) {
    if (isInitialLoading) {
      return (
        <div className="page-shell" style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "60vh" }}>
          <div className="home-loader" aria-label="Loading">
            <div className="home-loader-spinner" />
          </div>
        </div>
      );
    }
    return <EmptyContent home title="No anime added yet" text="Use the admin panel to add anime, hero banners, news, and collections." />;
  }
  return (
    <section>
      {slides.length > 0 ? (
        <div className={`home-hero hero-size-${heroSize}`}>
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
      ) : (
        // v24: no banners configured at all — build the hero from the newest
        // anime so the page never renders headerless.
        <div className={`home-hero hero-size-${settings.heroBannerSize || "leaderboard"}`}>
          <div className="home-hero-bg" style={{ backgroundImage: `url(${hero.banner || hero.poster})`, filter: `brightness(${(settings.heroBrightness ?? 68) / 100})` }} />
          <div className="home-hero-overlay" />
          <div className="home-hero-content">
            <h1>{hero.title}</h1>
            <div className="hero-btns">
              <button className="btn-primary" onClick={() => go("anime", hero.id)}>Watch</button>
              <button className="btn-outline" onClick={() => addUserList("toWatch", hero.id)}>To Watch</button>
            </div>
          </div>
        </div>
      )}
      <Rail title="Special For You" animes={animes.slice(1, 19)} go={go} />
      <Rail title="Trending Now" animes={[...animes].sort((a, b) => b.rating - a.rating).slice(0, 18)} go={go} />
      <section className="home-section">
        <h2 className="section-label">Most Popular</h2>
        <div className="anime-grid">{popularVisible.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
        {popularSorted.length > popularVisible.length && (
            <div className="home-show-more-wrap">
              <button className="home-show-more" onClick={() => setPopularRows((r) => r + 1)}>Show More</button>
            </div>
        )}
        {popularSorted.length > POPULAR_INITIAL && popularVisible.length >= popularSorted.length && (
            <div className="home-show-more-wrap">
              <button className="home-show-more" onClick={() => go("catalog")}>View All in Catalog</button>
            </div>
        )}
      </section>
    </section>
  );
}
