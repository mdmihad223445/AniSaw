// =============================================================================
//  perf-http.mjs — end-to-end HTTP measurement of the polling fast path
//  (boots the REAL server on an ephemeral port with a disposable temp DB).
//  Run:  BENCH_ROWS=2000 node scripts/perf-http.mjs
// =============================================================================
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "anisaw-perf-"));
const dbPath = path.join(dir, "data.db");
process.env.DB_PATH = dbPath;
process.env.ANISAW_ALLOW_NEW_DB = "1";
delete process.env.PORT;

const serverModule = await import(`../server/index.js?boot=${Date.now()}-${Math.random()}`);
const server = serverModule.server;
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
await serverModule.bootstrapApp();

const ROWS = Number(process.env.BENCH_ROWS || 2000);
// Seed the library through the real API (admin bootstrap mode on a fresh DB).
const animes = Array.from({ length: ROWS }, (_, i) => ({
  id: `perf-${i}`, title: `Perf Anime ${i}`, year: 2024, rating: 7, status: "FINISHED",
  poster: "", banner: "", synopsis: "x".repeat(400), genres: ["Action"], tags: [], staff: [], characters: [],
  seasons: [{ id: `s${i}`, title: "S1", seasonNumber: 1, episodes: [{ id: `e${i}`, title: "E1", number: 1 }] }], format: "TV",
}));
const seedRes = await fetch(base + "/api/data", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ animes, users: [], collections: [], news: [], sponsors: [], adLogs: [], auditLogs: [], unlocks: [] }),
});
if (!(await seedRes.json()).ok) { console.error("seed failed"); process.exit(1); }

const full1 = await fetch(base + "/api/data");
const version = (await full1.json()).__v;

async function timed(label, fn, iters = 30) {
  await fn(); // warmup
  const sizes = [];
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < iters; i++) sizes.push(await fn());
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / iters;
  return { label, ms: Math.round(ms * 10) / 10, bytes: sizes[0] };
}

const fast = await timed("GET /api/data?v=<unchanged> (fast path)", async () => {
  const r = await fetch(`${base}/api/data?v=${encodeURIComponent(version)}`, { headers: { "Accept-Encoding": "gzip" } });
  const b = await r.arrayBuffer();
  return b.byteLength;
});
const full = await timed("GET /api/data (full payload, gzipped)", async () => {
  const r = await fetch(base + "/api/data", { headers: { "Accept-Encoding": "gzip" } });
  const b = await r.arrayBuffer();
  return b.byteLength;
});
const fullPlain = await timed("GET /api/data (full payload, plain)", async () => {
  const r = await fetch(base + "/api/data");
  const b = await r.arrayBuffer();
  return b.byteLength;
}, 10);

console.log(`\nAniSaw v27.1 HTTP poll measurement — ${ROWS} anime rows, real server, loopback`);
console.log("=".repeat(84));
for (const r of [fast, full, fullPlain]) {
  console.log(`${r.label.padEnd(46)} ${String(r.ms).padStart(7)} ms   ${(r.bytes / 1024).toFixed(1).padStart(9)} KB`);
}
console.log("=".repeat(84));
console.log(`unchanged-poll cost vs full download: ${(full.ms / fast.ms).toFixed(1)}x smaller latency, ${(full.bytes / fast.bytes).toFixed(0)}x fewer bytes`);

await new Promise((r) => server.close(r));
await rm(dir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
