import { useState } from "react";
import type { Anime, SiteSettings } from "../types";
import { AnimeCard, type Page } from "../shared";

export function Catalog({ animes, go, settings }: { animes: Anime[]; go: (p: Page, id?: string) => void; settings: SiteSettings }) {
  const genres = Array.from(new Set(animes.flatMap((a) => a.genres?.length ? a.genres : [a.genre])));
  const studios = Array.from(new Set(animes.map((a) => a.studio).filter(Boolean))) as string[];
  const years = Array.from(new Set(animes.map((a) => a.year))).sort((a, b) => b - a);
  const seasons = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const [genre, setGenre] = useState("All");
  const [studio, setStudio] = useState("All");
  const [year, setYear] = useState("All");
  const [season, setSeason] = useState("All");
  const visible = animes.filter((a) =>
    (genre === "All" || (a.genres?.length ? a.genres : [a.genre]).includes(genre)) &&
    (studio === "All" || a.studio === studio) &&
    (year === "All" || String(a.year) === year) &&
    (season === "All" || a.season === season)
  );
  // Use the site-wide default sort from settings (rating / year / title).
  const sortMode = settings.defaultCatalogSort || "rating";
  const sorted = [...visible].sort((a, b) => {
    if (sortMode === "year") return (b.seasonYear || b.year) - (a.seasonYear || a.year);
    if (sortMode === "title") return a.title.localeCompare(b.title);
    return b.rating - a.rating;
  });
  const sortLabel = sortMode === "year" ? "Sort by year" : sortMode === "title" ? "Sort by title (A → Z)" : "Sort by rating";
  return (
    <div className="page-shell catalog-layout">
      <aside className="filter-panel">
        <h1>Catalog</h1>
        <label className="field"><span>Genres</span><select value={genre} onChange={(e) => setGenre(e.target.value)}><option>All</option>{genres.map((g) => <option key={g}>{g}</option>)}</select></label>
        <label className="field"><span>Studio</span><select value={studio} onChange={(e) => setStudio(e.target.value)}><option>All</option>{studios.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="field"><span>Year</span><select value={year} onChange={(e) => setYear(e.target.value)}><option>All</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label>
        <label className="field"><span>Season</span><select value={season} onChange={(e) => setSeason(e.target.value)}><option>All</option>{seasons.map((s) => <option key={s}>{s}</option>)}</select></label>
        <div className="filter-list">{genres.map((g) => <button key={g} className={genre === g ? "active-pill" : ""} onClick={() => setGenre(g)}>{g}</button>)}</div>
      </aside>
      <section><div className="catalog-header"><h2>{sorted.length} Titles</h2><span>{sortLabel}</span></div><div className="anime-grid">{sorted.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div></section>
    </div>
  );
}
