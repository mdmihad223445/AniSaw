import { useEffect, useMemo, useState } from "react";
import type { Anime, AppData, SiteSettings } from "../types";
import {
  EmptyContent, Rail, AnimeCard, preloadImage, autoHeroBanners,
  type Page,
} from "../shared";

export function Home({ animes, collections, settings, go, addUserList, isInitialLoading }: { animes: Anime[]; collections: AppData["collections"]; settings: SiteSettings; go: (p: Page, id?: string) => void; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; isInitialLoading?: boolean; }) {
  // v23 AUTO HERO BANNERS: the rotation = the admin's manual banners PLUS
  // auto banners (recently imported anime with a banner image) — the exact
  // same computation the Hero Banner admin previews, so imported anime join
  // the homepage hero automatically (up to 10 total slides).
  const manualSlides = (settings.heroBanners?.length
    ? settings.heroBanners
    : [{ id: "legacy", animeId: settings.heroAnimeId, imageUrl: settings.heroBannerUrl }]);
  const autoSlides = useMemo(
    () => autoHeroBanners(animes, settings.heroBanners ?? [], settings),
    [animes, settings]
  );
  const slides = useMemo(
    () => [...manualSlides, ...autoSlides].slice(0, 10),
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
