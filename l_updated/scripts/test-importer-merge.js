// =============================================================================
//  Smoke test for the movie-metadata fix in buildStandaloneAnime.
//
//  Verifies that:
//    1. When the AniList re-fetch SUCCEEDS, full metadata (staff, characters,
//       poster, synopsis) is used.
//    2. When the AniList re-fetch FAILS (rate-limit / network error), the
//       cached relation-node metadata (poster, banner, synopsis, genres,
//       studios) from getFranchiseEntriesByMalId fills in every field —
//       poster/banner/synopsis are NEVER empty.
//
//  This is the regression test for the bug where movies imported as part of
//  a franchise (e.g. Demon Slayer's Mugen Train + Infinity Castle) were
//  committed with empty poster/banner/synopsis when AniList was rate-limited.
//
//  Run with: node scripts/test-importer-merge.js
// =============================================================================

import { buildStandaloneAnime } from "../server/lib/importer.js";

let anilistCallCount = 0;
let anilistShouldFail = false;

// Stub global fetch to intercept AniList + MegaPlay calls.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const urlStr = String(url);

  // AniList GraphQL
  if (urlStr === "https://graphql.anilist.co") {
    anilistCallCount++;
    if (anilistShouldFail) {
      // Simulate a 429 rate-limit response.
      return new Response(JSON.stringify({ errors: [{ message: "Too Many Requests." }] }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    // Return a minimal valid AniList Media response with full metadata.
    return new Response(JSON.stringify({
      data: {
        Media: {
          id: 40456,
          idMal: 40456,
          title: { romaji: "Kimetsu no Yaiba Movie: Mugen Ressha-hen", english: "Demon Slayer the Movie: Mugen Train", native: "鬼滅の刃 無限列車編" },
          coverImage: { large: "https://example.com/poster-full.jpg", extraLarge: "https://example.com/poster-full-xl.jpg", medium: "https://example.com/poster-full-m.jpg" },
          bannerImage: "https://example.com/banner-full.jpg",
          episodes: 1,
          averageScore: 85,
          season: "SPRING",
          seasonYear: 2020,
          startDate: { year: 2020, month: 4, day: 16 },
          endDate: { year: 2020, month: 4, day: 16 },
          status: "FINISHED",
          description: "FULL AniList synopsis for Mugen Train movie.",
          genres: ["Action", "Adventure", "Supernatural"],
          duration: 117,
          format: "MOVIE",
          source: "MANGA",
          studios: { isMain: true, nodes: [{ name: "ufotable" }] },
          staff: { edges: [{ role: "Director", node: { id: 102810, name: { full: "Haruo Sotozaki", native: "外崎春雄" }, image: { large: "https://example.com/staff.jpg" }, description: "Director", siteUrl: "https://anilist.co/staff/102810" } }] },
          characters: { edges: [{ role: "MAIN", node: { id: 82019, name: { full: "Tanjiro Kamado", native: "竈門炭治郎" }, image: { large: "https://example.com/char.jpg" }, description: "Protagonist", siteUrl: "https://anilist.co/character/82019" }, voiceActors: [{ name: { full: "Natsuki Hanae" }, image: { large: "https://example.com/va.jpg" } }] }] },
          relations: { edges: [] },
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }

  // MegaPlay probes — return valid-looking HTML (must be >= 100 chars to
  // pass isMegaPlayPageValid's length check, and must contain "file " +
  // "megaplay" OR "data-id"/"player") so the probe succeeds.
  if (urlStr.includes("megaplay.buzz")) {
    const html = "<title>File 1 - MegaPlay Streaming</title><html><body><div class='player' data-id='12345'>player content here for testing</div></body></html>";
    return new Response(html, {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  }

  return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
};

async function runTest() {
  console.log("=== Test 1: buildStandaloneAnime with SUCCESSFUL AniList re-fetch ===\n");
  anilistCallCount = 0;
  anilistShouldFail = false;

  const baseMeta = {
    mal_id: 40456,
    anilist_id: 101559,
    title: "Demon Slayer the Movie: Mugen Train",
    title_english: "Demon Slayer the Movie: Mugen Train",
    year: "2020",
    season: "SPRING",
    format: "MOVIE",
    poster: "https://example.com/poster-cached.jpg",
    banner: "https://example.com/banner-cached.jpg",
    description: "CACHED synopsis from relation node.",
    genres: ["Action", "Supernatural"],
    studios: ["ufotable"],
    score: 8.5,
    status: "Finished Airing",
    duration: "117",
    relation: "FRANCHISE_ENTRY",
  };

  const anime = await buildStandaloneAnime(40456, baseMeta, "MOVIE", (msg) => console.log(`  [progress] ${msg}`));

  console.log(`  AniList calls made: ${anilistCallCount}`);
  console.log(`  poster:   ${anime.poster}`);
  console.log(`  banner:   ${anime.banner}`);
  console.log(`  synopsis: ${anime.synopsis.slice(0, 60)}...`);
  console.log(`  staff:    ${anime.staff.length} entries`);
  console.log(`  characters: ${anime.characters.length} entries`);
  console.log(`  genres:   ${JSON.stringify(anime.genres)}`);
  console.log(`  studio:   ${anime.studio}`);
  console.log(`  format:   ${anime.format}`);
  console.log(`  rating:   ${anime.rating}`);
  console.log(`  year:     ${anime.year}`);

  const pass1 = anime.poster === "https://example.com/poster-full-xl.jpg"
    && anime.synopsis.includes("FULL AniList synopsis")
    && anime.staff.length === 1
    && anime.characters.length === 1;
  console.log(`\n  Result: ${pass1 ? "PASS" : "FAIL"}\n`);

  console.log("=== Test 2: buildStandaloneAnime with FAILED AniList re-fetch (rate-limit 429) ===\n");
  console.log("  (This is the regression test for the movie metadata bug)\n");
  anilistCallCount = 0;
  anilistShouldFail = true;

  const anime2 = await buildStandaloneAnime(40456, baseMeta, "MOVIE", (msg) => console.log(`  [progress] ${msg}`));

  console.log(`  AniList calls made: ${anilistCallCount} (should be ~5 with retries)`);
  console.log(`  poster:   ${anime2.poster}`);
  console.log(`  banner:   ${anime2.banner}`);
  console.log(`  synopsis: ${anime2.synopsis}`);
  console.log(`  staff:    ${anime2.staff.length} entries (expected 0 — relation nodes don't carry staff)`);
  console.log(`  characters: ${anime2.characters.length} entries (expected 0)`);
  console.log(`  genres:   ${JSON.stringify(anime2.genres)}`);
  console.log(`  studio:   ${anime2.studio}`);
  console.log(`  format:   ${anime2.format}`);

  // THE KEY ASSERTION: poster/banner/synopsis/genres/studio MUST be non-empty
  // even when the AniList re-fetch failed — they come from the cached
  // relation-node metadata (baseMeta). This is the bug fix.
  const pass2 = anime2.poster === "https://example.com/poster-cached.jpg"
    && anime2.banner === "https://example.com/banner-cached.jpg"
    && anime2.synopsis === "CACHED synopsis from relation node."
    && anime2.genres.length === 2
    && anime2.studio === "ufotable";
  console.log(`\n  Result: ${pass2 ? "PASS — movie metadata preserved despite AniList failure" : "FAIL — THIS IS THE BUG WE FIXED"}\n`);

  globalThis.fetch = originalFetch;

  if (pass1 && pass2) {
    console.log("=== ALL TESTS PASSED ===");
    process.exit(0);
  } else {
    console.log("=== SOME TESTS FAILED ===");
    process.exit(1);
  }
}

runTest().catch((e) => {
  console.error("Test crashed:", e);
  process.exit(2);
});
