import { useEffect, useMemo, useState } from "react";
import type { Anime, AppData, SiteSettings } from "../types";
import {
  EmptyContent, Rail, AnimeCard, preloadImage,
  type Page,
} from "../shared";

export function Home({ animes, collections, settings, go, addUserList }: { animes: Anime[]; collections: AppData["collections"]; settings: SiteSettings; go: (p: Page, id?: string) => void; addUserList: (k: "watching" | "toWatch" | "watched", id: string) => void; }) {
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
