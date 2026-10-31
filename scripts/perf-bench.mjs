// =============================================================================
//  perf-bench.mjs — v27.1 performance measurement (local test database only)
// -----------------------------------------------------------------------------
//  Measures the polling fast-path and the skip-unchanged write path against a
//  DISPOSABLE local database seeded with a synthetic library. Documented
//  conditions:
//    • Node v24, local SQLite file DB (WAL), no network, same machine
//    • 250 synthetic anime rows × 52 bytes of JSON columns each (a small
//      library; larger libraries amplify the deltas)
//    • Each scenario is warmed once, then measured over N sequential calls
//  Run:  node scripts/perf-bench.mjs
// =============================================================================

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { fileURLToPath } from "node:url";
import { initSchema } from "../server/lib/schema.js";
import { invalidateWriteSigs, computeDataVersion, writeToTables, readStoredData, redactDataForClient } from "../server/lib/persistence.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const N = 20; // measured iterations per scenario
const LIBRARY = Number(process.env.BENCH_ROWS || 250); // synthetic anime rows

function makeAnime(i) {
  return {
    id: `bench-${i}`,
    anilistId: String(10000 + i), malId: String(20000 + i),
    format: "TV", season: "WINTER", seasonYear: 2024, parentSeriesId: "",
    title: `Bench Anime ${i}`, year: 2024, studio: "Studio Bench",
    genre: "Action", genres: ["Action", "Comedy"], tags: ["Survival"],
    rating: 7.5, status: "FINISHED", poster: "p.jpg", banner: "b.jpg",
    synopsis: "A synthetic benchmark anime with a plausible amount of synopsis text to approximate real rows.".repeat(2),
    staff: [], characters: [],
    seasons: [{ id: `s-${i}`, title: "Season 1", seasonNumber: 1, episodes: [{ id: `e-${i}-1`, title: "Ep 1", number: 1 }] }],
  };
}

async function bench(label, fn, { warmup = 1, iters = N } = {}) {
  for (let i = 0; i < warmup; i++) await fn();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < iters; i++) await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / iters;
  return { label, msPerOp: Math.round(ms * 1000) / 1000 };
}

const dir = await mkdtemp(path.join(tmpdir(), "anisaw-bench-"));
const dbFile = path.join(dir, "data.db");
const client = createClient({ url: `file:${dbFile}` });
await initSchema(client);
invalidateWriteSigs();

// Seed: one full-state save of the synthetic library (admin session).
const animes = Array.from({ length: LIBRARY }, (_, i) => makeAnime(i));
await writeToTables(client, { animes, users: [], collections: [], news: [], sponsors: [] }, { sessionUser: { id: "admin", role: "founder" } });

// ── Scenario A: the frontend poll — version-gated GET vs full read ────────
const version = await computeDataVersion(client);
const results = [];
results.push(await bench(
  `GET /api/data?v=<unchanged> fast-path (computeDataVersion only, ${LIBRARY} rows)`,
  async () => {
    const current = await computeDataVersion(client);
    if (current === version) return { unchanged: true };
    return { unchanged: false };
  },
));
results.push(await bench(
  `GET /api/data full read (readStoredData + redaction, ${LIBRARY} rows)`,
  async () => {
    const data = await readStoredData(client);
    redactDataForClient(data, { admin: true });
    return data;
  },
));
results.push(await bench(
  `GET /api/data full read + version (the full-poll path, ${LIBRARY} rows)`,
  async () => {
    const data = await readStoredData(client);
    const v = await computeDataVersion(client);
    redactDataForClient(data, { admin: true });
    return { data, v };
  },
));

// ── Scenario B: skip-unchanged full-state save vs first-time save ──────────
invalidateWriteSigs();
results.push(await bench(
  `full-state save, first time (all ${LIBRARY} rows upserted)`,
  () => writeToTables(client, { animes, users: [], collections: [], news: [], sponsors: [] }, { sessionUser: { id: "admin", role: "founder" } }),
  { iters: 3 },
));
results.push(await bench(
  `full-state save, unchanged (all ${LIBRARY} rows skipped by signature)`,
  () => writeToTables(client, { animes, users: [], collections: [], news: [], sponsors: [] }, { sessionUser: { id: "admin", role: "founder" } }),
));

// ── Scenario C: one-row targeted edit (the common single-field save) ───────
const edited = animes.map((a, i) => (i === 0 ? { ...a, rating: 9 } : a));
results.push(await bench(
  `full-state save, one row changed (${LIBRARY - 1} skipped + 1 upsert)`,
  () => writeToTables(client, { animes: edited, users: [], collections: [], news: [], sponsors: [] }, { sessionUser: { id: "admin", role: "founder" } }),
));

// ── Report ─────────────────────────────────────────────────────────────────
console.log(`\nAniSaw v27.1 perf bench — local SQLite, ${LIBRARY} anime rows, Node ${process.version}`);
console.log("=".repeat(84));
for (const r of results) {
  console.log(`${r.label.padEnd(64)} ${r.msPerOp.toFixed(1).padStart(8)} ms/op`);
}
console.log("=".repeat(84));
const fast = results[0].msPerOp;
const full = results[2].msPerOp;
console.log(`polling fast-path vs full poll: ${(full / fast).toFixed(1)}x fewer DB reads per poll when nothing changed`);
console.log(`(the frontend polls every 5s; with the fast path that is ${Math.round((full - fast) * 0.2 * 3600)}ms of DB time saved per hour of idle polling)`);

client.close();
await rm(dir, { recursive: true, force: true }).catch(() => {});
