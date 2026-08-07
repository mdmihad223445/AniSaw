// =============================================================================
//  Test: Part / Cour detection in buildMultiSeasonTree
// -----------------------------------------------------------------------------
//  Verifies that the importer correctly detects official Part/Cour splits
//  from AniList titles and groups them into multi-part seasons.
//
//  Test cases (all use REAL AniList title patterns — no hardcoded anime
//  names in the production code, only in these test fixtures):
//    1. Attack on Titan (Final Season split into Parts 1-3)
//    2. Dr. Stone (New World + Science Future split into Parts)
//    3. Mushoku Tensei (S1 split into Part 1+2, S2 split into Part 1+2)
//    4. Spy × Family (S1 split into Part 1+2, then S2)
//    5. Demon Slayer (4 seasons, NO splits — each is its own season)
//    6. Re:Zero (3 seasons, no splits)
//    7. Bleach: Thousand-Year Blood War (3 parts)
//    8. Single season (no splits — should produce 1 season, 1 part)
//    9. "Cour" instead of "Part" (e.g. "Cour 2" → treated as Part 2)
//
//  Run with: node scripts/test-part-cour-detection.js
// =============================================================================

import {
  analyzeSeasonTitle,
  assignSeasonAndPartNumbersForImporter,
  buildMultiSeasonTree,
  extractMultiPartArcName,
} from "../server/lib/importer.js";

let passCount = 0;
let failCount = 0;

function assert(condition, label) {
  if (condition) {
    passCount++;
    console.log(`  ✓ ${label}`);
  } else {
    failCount++;
    console.error(`  ✗ FAIL: ${label}`);
  }
}

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passCount++;
    console.log(`  ✓ ${label}`);
  } else {
    failCount++;
    console.error(`  ✗ FAIL: ${label}`);
    console.error(`    expected: ${e}`);
    console.error(`    actual:   ${a}`);
  }
}

// Helper: build a seasonsData entry (mimics what addAnimeWithSeasons produces)
function entry(malId, title, subCount, dubCount) {
  return {
    mal_id: malId,
    anilist_id: malId + 100000,
    title,
    is_sub: subCount,
    is_dub: dubCount,
  };
}

// Helper: extract a summary of the seasons tree for easy assertion
function summarizeSeasons(seasons) {
  return seasons.map((s) => ({
    season: s.number,
    title: s.title,
    arcName: s.arcName,
    malId: s.malId,
    parts: s.parts.map((p) => ({
      title: p.title,
      malId: p.malId,
      epCount: p.episodes.length,
      epNumbers: p.episodes.map((e) => e.number),
    })),
  }));
}

// =============================================================================
//  Test 1: analyzeSeasonTitle
// =============================================================================

console.log("\n=== Test 1: analyzeSeasonTitle ===\n");

assertEqual(analyzeSeasonTitle("Attack on Titan"), { explicitSeason: null, explicitPart: null, isSplitCour: false }, "No markers → null/null/false");
assertEqual(analyzeSeasonTitle("Attack on Titan Season 2"), { explicitSeason: 2, explicitPart: null, isSplitCour: false }, "Season 2 → explicitSeason=2");
assertEqual(analyzeSeasonTitle("Attack on Titan: Final Season Part 2"), { explicitSeason: null, explicitPart: 2, isSplitCour: true }, "Part 2 → isSplitCour=true");
assertEqual(analyzeSeasonTitle("Some Anime Cour 2"), { explicitSeason: null, explicitPart: 2, isSplitCour: true }, "Cour 2 → isSplitCour=true (treated same as Part 2)");
assertEqual(analyzeSeasonTitle("Some Anime 2nd cour"), { explicitSeason: null, explicitPart: 2, isSplitCour: true }, "2nd cour → isSplitCour=true");
assertEqual(analyzeSeasonTitle("My Hero Academia 2nd Season"), { explicitSeason: 2, explicitPart: null, isSplitCour: false }, "2nd Season → explicitSeason=2");

// =============================================================================
//  Test 2: assignSeasonAndPartNumbersForImporter — Attack on Titan
// =============================================================================

console.log("\n=== Test 2: assignSeasonAndPartNumbersForImporter — Attack on Titan ===\n");

const aotChain = [
  { title: "Attack on Titan" },
  { title: "Attack on Titan Season 2" },
  { title: "Attack on Titan Season 3" },
  { title: "Attack on Titan: Final Season" },
  { title: "Attack on Titan: Final Season Part 2" },
  { title: "Attack on Titan: Final Season Part 3" },
];
const aotAssigned = assignSeasonAndPartNumbersForImporter(aotChain);
const aotSummary = aotAssigned.map((a) => ({ sn: a.season_number, pn: a.part_number, title: a.title }));
console.log("  Result:", JSON.stringify(aotSummary, null, 2));

assertEqual(aotAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [2, 1], [3, 1], [4, 1], [4, 2], [4, 3],
], "AoT: S1-P1, S2-P1, S3-P1, S4-P1, S4-P2, S4-P3");

// =============================================================================
//  Test 3: assignSeasonAndPartNumbersForImporter — Dr. Stone
// =============================================================================

console.log("\n=== Test 3: assignSeasonAndPartNumbersForImporter — Dr. Stone ===\n");

const drStoneChain = [
  { title: "Dr. Stone" },
  { title: "Dr. Stone: Stone Wars" },
  { title: "Dr. Stone: New World" },
  { title: "Dr. Stone: New World Part 2" },
  { title: "Dr. Stone: Science Future" },
  { title: "Dr. Stone: Science Future Part 2" },
];
const drStoneAssigned = assignSeasonAndPartNumbersForImporter(drStoneChain);
assertEqual(drStoneAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [2, 1], [3, 1], [3, 2], [4, 1], [4, 2],
], "Dr. Stone: S1-P1, S2-P1, S3-P1, S3-P2, S4-P1, S4-P2");

// =============================================================================
//  Test 4: assignSeasonAndPartNumbersForImporter — Mushoku Tensei
// =============================================================================

console.log("\n=== Test 4: assignSeasonAndPartNumbersForImporter — Mushoku Tensei ===\n");

const mushokuChain = [
  { title: "Mushoku Tensei: Jobless Reincarnation" },
  { title: "Mushoku Tensei: Jobless Reincarnation Part 2" },
  { title: "Mushoku Tensei: Jobless Reincarnation Season 2 Part 1" },
  { title: "Mushoku Tensei: Jobless Reincarnation Season 2 Part 2" },
];
const mushokuAssigned = assignSeasonAndPartNumbersForImporter(mushokuChain);
assertEqual(mushokuAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [1, 2], [2, 1], [2, 2],
], "Mushoku: S1-P1, S1-P2, S2-P1, S2-P2");

// =============================================================================
//  Test 5: assignSeasonAndPartNumbersForImporter — Spy × Family
// =============================================================================

console.log("\n=== Test 5: assignSeasonAndPartNumbersForImporter — Spy × Family ===\n");

const spyChain = [
  { title: "Spy × Family" },
  { title: "Spy × Family Part 2" },
  { title: "Spy × Family Season 2" },
];
const spyAssigned = assignSeasonAndPartNumbersForImporter(spyChain);
assertEqual(spyAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [1, 2], [2, 1],
], "Spy x Family: S1-P1, S1-P2, S2-P1");

// =============================================================================
//  Test 6: assignSeasonAndPartNumbersForImporter — Demon Slayer (NO splits)
// =============================================================================

console.log("\n=== Test 6: assignSeasonAndPartNumbersForImporter — Demon Slayer ===\n");

const demonSlayerChain = [
  { title: "Demon Slayer: Kimetsu no Yaiba" },
  { title: "Demon Slayer: Kimetsu no Yaiba Mugen Train Arc" },
  { title: "Demon Slayer: Kimetsu no Yaiba Entertainment District Arc" },
  { title: "Demon Slayer: Kimetsu no Yaiba Hashira Training Arc" },
];
const dsAssigned = assignSeasonAndPartNumbersForImporter(demonSlayerChain);
assertEqual(dsAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [2, 1], [3, 1], [4, 1],
], "Demon Slayer: S1-P1, S2-P1, S3-P1, S4-P1 (no splits)");

// =============================================================================
//  Test 7: buildMultiSeasonTree — Attack on Titan (full tree)
// =============================================================================

console.log("\n=== Test 7: buildMultiSeasonTree — Attack on Titan ===\n");

const aotSeasonsData = [
  entry(16498, "Attack on Titan", 25, 25),
  entry(22190, "Attack on Titan Season 2", 12, 12),
  entry(35760, "Attack on Titan Season 3", 22, 22),
  entry(42237, "Attack on Titan: Final Season", 16, 16),
  entry(42893, "Attack on Titan: Final Season Part 2", 12, 12),
  entry(51535, "Attack on Titan: Final Season Part 3", 10, 10),
];
const aotTree = buildMultiSeasonTree(aotSeasonsData, { baseFranchiseTitle: "Attack on Titan" });
const aotTreeSummary = summarizeSeasons(aotTree);
console.log("  Result:", JSON.stringify(aotTreeSummary, null, 2));

assert(aotTree.length === 4, "AoT tree: 4 seasons");
assert(aotTree[3].parts.length === 3, "AoT Season 4: 3 parts");
assert(aotTree[3].arcName === "Final Season", `AoT S4 arcName = "Final Season" (got: "${aotTree[3].arcName}")`);
assert(aotTree[3].parts[0].title === "Episodes", "AoT S4 Part 1 title = 'Episodes'");
assert(aotTree[3].parts[1].title === "Part 2", "AoT S4 Part 2 title = 'Part 2'");
assert(aotTree[3].parts[2].title === "Part 3", "AoT S4 Part 3 title = 'Part 3'");
assert(aotTree[3].parts[0].malId === "42237", "AoT S4 Part 1 malId = 42237");
assert(aotTree[3].parts[1].malId === "42893", "AoT S4 Part 2 malId = 42893");
assert(aotTree[3].parts[2].malId === "51535", "AoT S4 Part 3 malId = 51535");
// Episode numbers reset per part
assertEqual(aotTree[3].parts[0].episodes.map((e) => e.number), Array.from({ length: 16 }, (_, i) => i + 1), "AoT S4 P1: episodes 1-16");
assertEqual(aotTree[3].parts[1].episodes.map((e) => e.number), Array.from({ length: 12 }, (_, i) => i + 1), "AoT S4 P2: episodes 1-12 (reset)");
assertEqual(aotTree[3].parts[2].episodes.map((e) => e.number), Array.from({ length: 10 }, (_, i) => i + 1), "AoT S4 P3: episodes 1-10 (reset)");

// =============================================================================
//  Test 8: buildMultiSeasonTree — Dr. Stone (multi-part seasons)
// =============================================================================

console.log("\n=== Test 8: buildMultiSeasonTree — Dr. Stone ===\n");

const drStoneData = [
  entry(38691, "Dr. Stone", 24, 24),
  entry(43197, "Dr. Stone: Stone Wars", 11, 11),
  entry(49412, "Dr. Stone: New World", 11, 11),
  entry(54536, "Dr. Stone: New World Part 2", 11, 11),
  entry(57367, "Dr. Stone: Science Future", 12, 12),
  entry(0, "Dr. Stone: Science Future Part 2", 12, 12), // malId=0 placeholder
];
// Fix the placeholder malId
drStoneData[5].mal_id = 60000;
const drStoneTree = buildMultiSeasonTree(drStoneData, { baseFranchiseTitle: "Dr. Stone" });
const drStoneSummary = summarizeSeasons(drStoneTree);
console.log("  Result:", JSON.stringify(drStoneSummary, null, 2));

assert(drStoneTree.length === 4, "Dr. Stone tree: 4 seasons");
assert(drStoneTree[2].parts.length === 2, "Dr. Stone S3: 2 parts (New World P1+P2)");
assert(drStoneTree[3].parts.length === 2, "Dr. Stone S4: 2 parts (Science Future P1+P2)");
assert(drStoneTree[2].arcName === "New World", `Dr. Stone S3 arcName = "New World" (got: "${drStoneTree[2].arcName}")`);
assert(drStoneTree[3].arcName === "Science Future", `Dr. Stone S4 arcName = "Science Future" (got: "${drStoneTree[3].arcName}")`);

// =============================================================================
//  Test 9: buildMultiSeasonTree — Demon Slayer (no splits, arc names)
// =============================================================================

console.log("\n=== Test 9: buildMultiSeasonTree — Demon Slayer (no splits) ===\n");

const dsData = [
  entry(38000, "Demon Slayer: Kimetsu no Yaiba", 26, 26),
  entry(40456, "Demon Slayer: Kimetsu no Yaiba Mugen Train Arc", 18, 18),
  entry(44543, "Demon Slayer: Kimetsu no Yaiba Entertainment District Arc", 11, 11),
  entry(48769, "Demon Slayer: Kimetsu no Yaiba Hashira Training Arc", 8, 8),
];
const dsTree = buildMultiSeasonTree(dsData, { baseFranchiseTitle: "Demon Slayer: Kimetsu no Yaiba" });
const dsTreeSummary = summarizeSeasons(dsTree);
console.log("  Result:", JSON.stringify(dsTreeSummary, null, 2));

assert(dsTree.length === 4, "Demon Slayer tree: 4 seasons");
assert(dsTree.every((s) => s.parts.length === 1), "Every season has exactly 1 part (no splits)");
assert(dsTree[0].arcName === undefined, `Demon Slayer S1 arcName = undefined (got: "${dsTree[0].arcName}")`);
assert(dsTree[1].arcName === "Mugen Train Arc", `Demon Slayer S2 arcName = "Mugen Train Arc" (got: "${dsTree[1].arcName}")`);
assert(dsTree[2].arcName === "Entertainment District Arc", `Demon Slayer S3 arcName = "Entertainment District Arc" (got: "${dsTree[2].arcName}")`);

// =============================================================================
//  Test 10: buildMultiSeasonTree — Single season (no splits)
// =============================================================================

console.log("\n=== Test 10: buildMultiSeasonTree — Single season ===\n");

const singleData = [entry(1, "Some Anime", 12, 12)];
const singleTree = buildMultiSeasonTree(singleData, { baseFranchiseTitle: "Some Anime" });
assert(singleTree.length === 1, "Single season: 1 season");
assert(singleTree[0].parts.length === 1, "Single season: 1 part");
assert(singleTree[0].parts[0].title === "Episodes", "Single season: part title = 'Episodes'");
assert(singleTree[0].arcName === undefined, "Single season: no arcName");

// =============================================================================
//  Test 11: extractMultiPartArcName
// =============================================================================

console.log("\n=== Test 11: extractMultiPartArcName ===\n");

assertEqual(extractMultiPartArcName("Attack on Titan: Final Season", "Attack on Titan"), "Final Season", "AoT Final Season → 'Final Season'");
assertEqual(extractMultiPartArcName("Attack on Titan: Final Season Part 2", "Attack on Titan"), "Final Season", "AoT Final Season Part 2 → 'Final Season' (Part N stripped)");
assertEqual(extractMultiPartArcName("Dr. Stone: New World Part 2", "Dr. Stone"), "New World", "Dr. Stone New World Part 2 → 'New World'");
assertEqual(extractMultiPartArcName("Mushoku Tensei: Jobless Reincarnation Season 2 Part 1", "Mushoku Tensei: Jobless Reincarnation"), undefined, "Mushoku S2 Part 1 → undefined (Season N is redundant)");
assertEqual(extractMultiPartArcName("Spy × Family Part 2", "Spy × Family"), undefined, "Spy x Family Part 2 → undefined (no arc subtitle)");

// =============================================================================
//  Test 12: "Cour" instead of "Part" (same treatment)
// =============================================================================

console.log('\n=== Test 12: "Cour" treated same as "Part" ===\n');

const courChain = [
  { title: "Some Anime" },
  { title: "Some Anime Cour 2" },
  { title: "Some Anime Cour 3" },
];
const courAssigned = assignSeasonAndPartNumbersForImporter(courChain);
assertEqual(courAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [1, 2], [1, 3],
], "Cour 2/3 → S1 P2/P3 (same as Part 2/3)");

// =============================================================================
//  Test 13: Bleach: Thousand-Year Blood War (3 parts)
// =============================================================================

console.log("\n=== Test 13: Bleach: Thousand-Year Blood War ===\n");

const bleachChain = [
  { title: "Bleach" },
  { title: "Bleach: Thousand-Year Blood War" },
  { title: "Bleach: Thousand-Year Blood War Part 2" },
  { title: "Bleach: Thousand-Year Blood War Part 3" },
];
const bleachAssigned = assignSeasonAndPartNumbersForImporter(bleachChain);
const bleachSummary = bleachAssigned.map((a) => ({ sn: a.season_number, pn: a.part_number, t: a.title }));
console.log("  Result:", JSON.stringify(bleachSummary));

assertEqual(bleachAssigned.map((a) => [a.season_number, a.part_number]), [
  [1, 1], [2, 1], [2, 2], [2, 3],
], "Bleach: S1-P1, S2-P1, S2-P2, S2-P3 (TYBA is one season with 3 parts)");

const bleachData = [
  entry(269, "Bleach", 366, 366),
  entry(1328535, "Bleach: Thousand-Year Blood War", 13, 13),
  entry(1371842, "Bleach: Thousand-Year Blood War Part 2", 13, 13),
  entry(1578264, "Bleach: Thousand-Year Blood War Part 3", 14, 14),
];
const bleachTree = buildMultiSeasonTree(bleachData, { baseFranchiseTitle: "Bleach" });
assert(bleachTree.length === 2, "Bleach tree: 2 seasons");
assert(bleachTree[1].parts.length === 3, "Bleach S2: 3 parts (TYBA P1+P2+P3)");
assert(bleachTree[1].arcName === "Thousand-Year Blood War", `Bleach S2 arcName = "Thousand-Year Blood War" (got: "${bleachTree[1].arcName}")`);

// =============================================================================
//  Summary
// =============================================================================

console.log("\n" + "=".repeat(60));
console.log(`  Results: ${passCount} passed, ${failCount} failed`);
console.log("=".repeat(60));

if (failCount > 0) {
  console.error("\n  SOME TESTS FAILED\n");
  process.exit(1);
} else {
  console.log("\n  ALL TESTS PASSED\n");
  process.exit(0);
}
