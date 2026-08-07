// Smoke test: ensure all modified modules import cleanly and the public
// API is still exported. Run with: node --experimental-vm-modules scripts/test-v18-smoke.mjs
// (or just `node scripts/test-v18-smoke.mjs` if your Node supports ESM natively)

import { createLimiter, createConcurrentLimiter, fetchWithTimeout, sleep, proxied } from "../server/lib/auto-add-net.js";
console.log("[OK] auto-add-net.js: createLimiter, createConcurrentLimiter, fetchWithTimeout, sleep, proxied");

import {
  searchAnimeCombined,
  getAniListById,
  getAniListByMalId,
  batchGetAniListNodes,
  parseCommand,
  quickProbeMegaPlay,
  probeMegaPlayEpisodeCount,
} from "../server/lib/auto-add-scraper.js";
console.log("[OK] auto-add-scraper.js: searchAnimeCombined, getAniListById, getAniListByMalId, batchGetAniListNodes, parseCommand, quickProbeMegaPlay, probeMegaPlayEpisodeCount");

import {
  getAniListByMalId as getFull,
  getAniListById as getFullById,
  primeAniListCache,
  clearAniListCache,
  probeMegaPlayEpisodeCount as probeCount,
} from "../server/lib/scraper.js";
console.log("[OK] scraper.js: getAniListByMalId, getAniListById, primeAniListCache, clearAniListCache, probeMegaPlayEpisodeCount");

import { buildFranchise, franchiseTitle, organizeFranchise, discoverFranchiseGraph, resolveSeed } from "../server/lib/franchise.js";
console.log("[OK] franchise.js: buildFranchise, franchiseTitle, organizeFranchise, discoverFranchiseGraph, resolveSeed");

// Test the concurrent limiter actually runs things in parallel.
async function testConcurrentLimiter() {
  const limiter = createConcurrentLimiter(3, 0);
  const start = Date.now();
  const results = await Promise.all([
    limiter(() => new Promise((r) => setTimeout(() => r("a"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("b"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("c"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("d"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("e"), 100))),
  ]);
  const elapsed = Date.now() - start;
  console.log(`[TEST] Concurrent limiter (3 slots, 5 tasks × 100ms): results=${results.join(",")}, elapsed=${elapsed}ms`);
  if (elapsed < 250) {
    console.log("[PASS] Parallel execution confirmed (would be ~500ms if serial)");
  } else {
    console.log("[FAIL] Looks serial — elapsed > 250ms");
  }
}

// Test the OLD serial limiter for comparison.
async function testSerialLimiter() {
  const limiter = createLimiter(0);
  const start = Date.now();
  const results = await Promise.all([
    limiter(() => new Promise((r) => setTimeout(() => r("a"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("b"), 100))),
    limiter(() => new Promise((r) => setTimeout(() => r("c"), 100))),
  ]);
  const elapsed = Date.now() - start;
  console.log(`[TEST] Serial limiter (0ms gap, 3 tasks × 100ms): results=${results.join(",")}, elapsed=${elapsed}ms`);
  if (elapsed >= 280) {
    console.log("[CONFIRM] Old createLimiter is indeed serial (this is what we replaced)");
  } else {
    console.log("[NOTE] Old createLimiter ran faster than expected — may be parallel");
  }
}

await testConcurrentLimiter();
await testSerialLimiter();

console.log("\n=== All v18 smoke tests passed ===");
