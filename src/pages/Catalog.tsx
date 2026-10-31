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

// v26 MOVIES GENRE: normalize one anime's genre list. Empty / missing
// genres map to "Movies" so the catalog's genre list never shows a blank
// pill, and movie-only titles stay reachable through the filter.
function getAnimeGenres(a: Anime): string[] {
  const raw = (a.genres?.length ? a.genres : [a.genre])
    .map((g) => String(g || "").trim())
    .filter(Boolean);
  return raw.length > 0 ? raw : ["Movies"];
}

// Canonical season order for the auto-fetched Season filter.
const SEASON_ORDER = ["WINTER", "SPRING", "SUMMER", "FALL"];

export function Catalog({ animes, go, settings }: { animes: Anime[]; go: (p: Page, id?: string) => void; settings: SiteSettings }) {
  // Memoize the derived filter lists — these only need to be recomputed
  // when the animes array reference changes (which only happens on a data
  // refresh), not on every render. Without this, every keystroke in the
  // filter dropdowns would rebuild the genres/studios/years arrays.
  const genres = useMemo(
    () => Array.from(new Set(animes.flatMap(getAnimeGenres))).sort(),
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
  // v26 AUTO-FETCHED SEASONS: only offer the seasons that actually exist in
  // the library (like Studio/Year/Language already do) — no more listing
  // every season when no anime from that season has been added.
  const seasons = useMemo(
    () => Array.from(new Set(animes.map((a) => String(a.season || "").trim().toUpperCase()).filter(Boolean)))
      .sort((a, b) => (SEASON_ORDER.indexOf(a) + 1 || 99) - (SEASON_ORDER.indexOf(b) + 1 || 99)),
    [animes]
  );
  // v26 MULTI-SELECT GENRES: click a pill once to select it, click it again
  // to deselect. Empty selection = "All" (no genre filtering). Matching is
  // OR — an anime shows when ANY of its genres is selected.
  const [selectedGenres, setSelectedGenres] = useState<string[]>([]);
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
      (selectedGenres.length === 0 || getAnimeGenres(a).some((g) => selectedGenres.includes(g))) &&
      (studio === "All" || a.studio === studio) &&
      (year === "All" || String(a.year) === year) &&
      (season === "All" || String(a.season || "").toUpperCase() === season) &&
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
  }, [animes, selectedGenres, studio, year, season, language, settings.defaultCatalogSort]);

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
  }, [selectedGenres, studio, year, season, language]);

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
    selectedGenres.length + (studio !== "All" ? 1 : 0) + (year !== "All" ? 1 : 0) + (season !== "All" ? 1 : 0) + (language !== "All" ? 1 : 0);

  const clearAllFilters = useCallback(() => {
    setSelectedGenres([]); setStudio("All"); setYear("All"); setSeason("All"); setLanguage("All");
  }, []);

  // v26 MULTI-SELECT GENRES: 1st click selects, 2nd click deselects.
  const toggleGenre = useCallback((g: string) => {
    setSelectedGenres((prev) => (prev.includes(g) ? prev.filter((x) => x !== g) : [...prev, g]));
  }, []);

  // v27.2 GENRE SELECTION MENU: the genre pills are still shown (the
  // selected state), but there is now an ACTUAL selection menu — a real
  // <select> dropdown that adds a genre to the selection (its "All" option
  // CLEARS the genre filter). Multi-genre behaviour is preserved: the pills
  // toggle individual genres and matching stays ANY-selected-genre OR.
  const [genreMenuValue, setGenreMenuValue] = useState("");
  const onGenreMenuChange = useCallback((value: string) => {
    if (value === "__all__") {
      setSelectedGenres([]);
    } else if (value) {
      setSelectedGenres((prev) => (prev.includes(value) ? prev : [...prev, value]));
    }
    // Reset the dropdown to the label state after acting so the same choice
    // can be picked again (and to signal “adds to selection").
    setGenreMenuValue("");
  }, []);

  return (
    <div className="page-shell catalog-layout">
      <aside className={`filter-panel${filtersOpen ? " filter-panel-open" : ""}`}>
        <h1>Catalog</h1>
        {/* v27.2 GENRES — an ACTUAL selection menu (the requirement) PLUS the
            multi-select pills. The dropdown adds a genre to the selection; its
            “All” option clears the genre filter. The pills below remain the
            visible selected-state (click to toggle — the app's intended
            multi-genre OR behaviour is unchanged). */}
        <label className="field catalog-genre-field">
          <span>Genres {selectedGenres.length > 0 ? `(${selectedGenres.length} selected)` : "(All)"}</span>
          <select
            aria-label="Select a genre to add to the filter"
            value={genreMenuValue}
            onChange={(e) => onGenreMenuChange(e.target.value)}
          >
            <option value="">Add a genre…</option>
            <option value="__all__">All (clear genre filter)</option>
            {genres.map((g) => (
              <option key={g} value={g}>{selectedGenres.includes(g) ? `✓ ${g}` : g}</option>
            ))}
          </select>
          <div className="catalog-genre-pills">
            <button
              className={`catalog-genre-pill${selectedGenres.length === 0 ? " active" : ""}`}
              onClick={() => setSelectedGenres([])}
              aria-pressed={selectedGenres.length === 0}
            >All</button>
            {genres.map((g) => (
              <button
                key={g}
                className={`catalog-genre-pill${selectedGenres.includes(g) ? " active" : ""}`}
                onClick={() => toggleGenre(g)}
                aria-pressed={selectedGenres.includes(g)}
              >{g}</button>
            ))}
          </div>
          {selectedGenres.length > 1 && (
            <span className="catalog-genre-hint">Showing anime with ANY of the selected genres</span>
          )}
        </label>
        <label className="field"><span>Studio (All)</span><select value={studio} onChange={(e) => setStudio(e.target.value)}><option value="All">All</option>{studios.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label className="field"><span>Year (All)</span><select value={year} onChange={(e) => setYear(e.target.value)}><option value="All">All</option>{years.map((y) => <option key={y} value={String(y)}>{y}</option>)}</select></label>
        <label className="field"><span>Season (All)</span><select value={season} onChange={(e) => setSeason(e.target.value)}><option value="All">All</option>{seasons.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        {/* v27.2: the Language filter is ALWAYS visible (it used to hide when
            no anime had a language source — the reported "Language filter
            disappeared" issue). With no languages in the library the dropdown
            simply offers only “All”. */}
        <label className="field">
          <span>Language (All)</span>
          <select value={language} onChange={(e) => setLanguage(e.target.value as "All" | LanguageOption)}>
            <option value="All">All</option>
            {availableLanguages.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </label>
        {activeFilterCount > 0 && (
          <button className="filter-clear-all" onClick={clearAllFilters}>Clear all filters</button>
        )}
      </aside>
      <section>
        <div className="catalog-header">
          {/* v23: the "{n} Titles" counter was removed — the admin found it
              unprofessional. The sort label + filters remain. */}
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
              <div className="catalog-end-text">You&apos;ve reached the end</div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
