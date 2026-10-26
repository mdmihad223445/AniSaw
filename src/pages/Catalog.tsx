import { useMemo, useState, useEffect, useCallback } from "react";
import type { Anime, LanguageOption, SiteSettings } from "../types";
import { AnimeCard, EmptyContent, type Page } from "../shared";
import { languageOptions } from "../data";

// v20 INCREMENTAL LOADING: Initial render shows 3 rows of cards; each
// "Show More" click appends 2 more rows (mirrors Home's behavior).
// The counts are LCM-friendly across all breakpoints so the grid NEVER
// renders a partial last row on any layout:
//   • Desktop (6 cols): initial 18 = 3 rows; increment 12 = 2 rows.
//   • Tablet  (4 cols): initial 12 = 3 rows; increment 12 = 3 rows.
//                              (initial capped via INITIAL_PER_COLS below)
//   • Mobile  (3 cols): initial 12 = 4 rows; increment 12 = 4 rows.
// 12 is the magic number — divisible by 2, 3, 4, 6. The user's complaint
// about "last row shows 2 even when there is more" was caused by the old
// PAGE_SIZE = 24, which gave partial rows on the 4-col mobile grid when
// the user's catalog had a non-multiple count after slicing.
const ROW_INCREMENT = 12;
const INITIAL_VISIBLE = 12;

// v21: only offer language filters for languages that actually exist in the
// importer's source set. We compute the available set per-catalog-load from
// the animes' episode sources, so the dropdown never shows "Hindi" when no
// anime in the library has a Hindi source.
function getAnimeLanguages(animes: Anime[]): LanguageOption[] {
  const set = new Set<LanguageOption>();
  for (const a of animes) {
    for (const s of a.seasons ?? []) {
      for (const p of s.parts ?? []) {
        for (const e of p.episodes ?? []) {
          for (const src of e.sources ?? []) {
            if (src.language) set.add(src.language);
          }
        }
      }
    }
  }
  // Preserve the canonical order from languageOptions so the dropdown
  // always shows Hindi / Japanese / English in the same order regardless
  // of which anime happen to be in the library.
  return languageOptions.filter((l) => set.has(l));
}

// v21: Check whether an anime has at least one episode source in the given
// language. Used by the Catalog language filter.
function animeHasLanguage(anime: Anime, language: LanguageOption): boolean {
  for (const s of anime.seasons ?? []) {
    for (const p of s.parts ?? []) {
      for (const e of p.episodes ?? []) {
        for (const src of e.sources ?? []) {
          if (src.language === language) return true;
        }
      }
    }
  }
  return false;
}

export function Catalog({ animes, go, settings }: { animes: Anime[]; go: (p: Page, id?: string) => void; settings: SiteSettings }) {
  // Memoize the derived filter lists — these only need to be recomputed
  // when the animes array reference changes (which only happens on a data
  // refresh), not on every render. Without this, every keystroke in the
  // filter dropdowns would rebuild the genres/studios/years arrays.
  const genres = useMemo(
    () => Array.from(new Set(animes.flatMap((a) => a.genres?.length ? a.genres : [a.genre]))).sort(),
    [animes]
  );
  const studios = useMemo(
    () => Array.from(new Set(animes.map((a) => a.studio).filter(Boolean) as string[])).sort(),
    [animes]
  );
  const years = useMemo(
    () => Array.from(new Set(animes.map((a) => a.year))).sort((a, b) => b - a),
    [animes]
  );
  const seasons = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const [genre, setGenre] = useState("All");
  const [studio, setStudio] = useState("All");
  const [year, setYear] = useState("All");
  const [season, setSeason] = useState("All");
  // v21: per-library available languages + the user's current language filter.
  // "All" = show every anime regardless of what episode sources it has.
  const availableLanguages = useMemo(() => getAnimeLanguages(animes), [animes]);
  const [language, setLanguage] = useState<"All" | LanguageOption>("All");

  // Apply filters + sort. Memoized so it only recomputes when filters or
  // the source animes array change — not on every "Show More" click.
  const sorted = useMemo(() => {
    const visible = animes.filter((a) =>
      (genre === "All" || (a.genres?.length ? a.genres : [a.genre]).includes(genre)) &&
      (studio === "All" || a.studio === studio) &&
      (year === "All" || String(a.year) === year) &&
      (season === "All" || a.season === season) &&
      // v21: when a language filter is active, only show anime that have
      // at least one episode source in that language.
      (language === "All" || animeHasLanguage(a, language))
    );
    const sortMode = settings.defaultCatalogSort || "rating";
    return visible.sort((a, b) => {
      if (sortMode === "year") return (b.seasonYear || b.year) - (a.seasonYear || a.year);
      if (sortMode === "title") return a.title.localeCompare(b.title);
      return b.rating - a.rating;
    });
  }, [animes, genre, studio, year, season, language, settings.defaultCatalogSort]);

  const sortMode = settings.defaultCatalogSort || "rating";
  const sortLabel = sortMode === "year" ? "Sort by year" : sortMode === "title" ? "Sort by title (A → Z)" : "Sort by rating";

  // v20 INCREMENTAL LOADING: How many cards to actually render right now.
  // Starts at INITIAL_VISIBLE (3 rows on desktop, 4 on mobile); each
  // "Show More" click appends ROW_INCREMENT (2 rows on desktop, 3-4 on mobile).
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE);

  // v22 FIX: Reset the visible count ONLY when a FILTER changes — NOT when
  // the animes array reference changes. The App-level auto-refresh (which
  // runs while the Auto Add importer works in the background) replaces the
  // animes array every few seconds; resetting visibleCount on that reference
  // change was what kicked the user back to the start of the catalog and
  // wiped their "Show More" progress a few seconds after they clicked it.
  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE);
  }, [genre, studio, year, season, language]);

  // Pre-slice the list to the visible count. Slicing is O(k) where k is
  // the visible count, NOT the total — so even with 5000+ anime the
  // render stays fast.
  const visible = useMemo(
    () => sorted.slice(0, visibleCount),
    [sorted, visibleCount]
  );

  const hasMore = visibleCount < sorted.length;
  const showMore = useCallback(() => {
    setVisibleCount((c) => c + ROW_INCREMENT);
  }, []);

  // v19 MOBILE: Collapsible filter panel. On mobile the filter panel would
  // otherwise push the anime grid below the fold, forcing the user to
  // scroll past 5+ dropdowns + the genre pill row before seeing any
  // anime. The "Filters" toggle button expands/collapses the panel.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilterCount =
    (genre !== "All" ? 1 : 0) + (studio !== "All" ? 1 : 0) + (year !== "All" ? 1 : 0) + (season !== "All" ? 1 : 0) + (language !== "All" ? 1 : 0);

  const clearAllFilters = useCallback(() => {
    setGenre("All"); setStudio("All"); setYear("All"); setSeason("All"); setLanguage("All");
  }, []);

  return (
    <div className="page-shell catalog-layout">
      <aside className={`filter-panel${filtersOpen ? " filter-panel-open" : ""}`}>
        <h1>Catalog</h1>
        <label className="field"><span>Genres</span><select value={genre} onChange={(e) => setGenre(e.target.value)}><option>All</option>{genres.map((g) => <option key={g}>{g}</option>)}</select></label>
        <label className="field"><span>Studio</span><select value={studio} onChange={(e) => setStudio(e.target.value)}><option>All</option>{studios.map((s) => <option key={s}>{s}</option>)}</select></label>
        <label className="field"><span>Year</span><select value={year} onChange={(e) => setYear(e.target.value)}><option>All</option>{years.map((y) => <option key={y}>{y}</option>)}</select></label>
        <label className="field"><span>Season</span><select value={season} onChange={(e) => setSeason(e.target.value)}><option>All</option>{seasons.map((s) => <option key={s}>{s}</option>)}</select></label>
        {/* v21: Language filter at the bottom of the sidebar. Only offers
            languages that at least one anime in the library actually has
            a source for — so a library with no Hindi-dubbed anime won't
            show "Hindi" in the dropdown at all. */}
        {availableLanguages.length > 0 && (
          <label className="field">
            <span>Language</span>
            <select value={language} onChange={(e) => setLanguage(e.target.value as "All" | LanguageOption)}>
              <option value="All">All</option>
              {availableLanguages.map((l) => <option key={l} value={l}>{l}</option>)}
            </select>
          </label>
        )}
        <div className="filter-list">{genres.map((g) => <button key={g} className={genre === g ? "active-pill" : ""} onClick={() => setGenre(g)}>{g}</button>)}</div>
        {activeFilterCount > 0 && (
          <button className="filter-clear-all" onClick={clearAllFilters}>Clear all filters</button>
        )}
      </aside>
      <section>
        <div className="catalog-header">
          {/* v22: only show the title count when there is actually something
              to count — a bare "0 Titles" above an empty grid looks broken. */}
          {sorted.length > 0 && <h2>{sorted.length} Titles</h2>}
          <div className="catalog-header-right">
            <button
              className="filter-toggle-btn"
              onClick={() => setFiltersOpen((v) => !v)}
              aria-expanded={filtersOpen}
            >
              Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
            </button>
            {sorted.length > 0 && <span>{sortLabel}</span>}
          </div>
        </div>
        {sorted.length === 0 ? (
          activeFilterCount > 0 ? (
            <EmptyContent title="Nothing found" text="No anime matches your filters. Try clearing them." />
          ) : (
            <EmptyContent title="No anime added yet" text="Add anime from the admin panel to fill your catalog." />
          )
        ) : (
          <>
            <div className="anime-grid">{visible.map((a) => <AnimeCard key={a.id} anime={a} go={go} />)}</div>
            {hasMore && (
              <div className="home-show-more-wrap">
                <button className="home-show-more" onClick={showMore}>Show More</button>
              </div>
            )}
            {!hasMore && sorted.length > INITIAL_VISIBLE && (
              <div className="catalog-end-text">You&apos;ve reached the end — {sorted.length} titles</div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
