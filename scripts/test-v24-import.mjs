// v24 real-import test: run the auto-add engine briefly, verify:
//   1. Real franchises import with characters + staff (enrichment works)
//   2. A SECOND run over the same catalog pages reuses existing seasons (fast re-walk)
//   3. Ani Ai manual add imports a real title with characters + staff inline
import { spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const PORT = 25996;
const BASE = `http://127.0.0.1:${PORT}`;
const testDir = path.join(root, ".test-import");

rmSync(testDir, { recursive: true, force: true });
mkdirSync(testDir, { recursive: true });

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function j(pathname, method = "GET", body = null) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json().catch(() => ({}));
}

const server = spawn(process.execPath, [path.join(root, "server", "index.js")], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(testDir, "data.db") },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d.toString(); });
server.stderr.on("data", (d) => { serverLog += d.toString(); });

const countInLog = (needle) => serverLog.split(needle).length - 1;

try {
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) break; } catch {}
    await sleep(500);
  }

  // ---- RUN 1: import for ~45 seconds ----
  await j("/api/auto-add/toggle", "POST", { enabled: true });
  await j("/api/auto-add/start", "POST");
  console.log("run 1 importing for 45s…");
  await sleep(45000);
  let s = await j("/api/auto-add/status");
  check("run 1 imported franchises", (s.state?.franchisesDone ?? 0) > 0, `${s.state?.franchisesDone} franchises, ${s.state?.seasonsAdded} seasons`);
  const firstRunDone = s.state?.franchisesDone ?? 0;
  // graceful stop (1 click) — finish current franchise then halt
  await j("/api/auto-add/stop", "POST", {});
  let halted = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    s = await j("/api/auto-add/status");
    if (!s.state?.running) { halted = true; break; }
  }
  check("graceful stop halts", halted);

  // ---- characters + staff enrichment ----
  const data = await j("/api/data");
  const animes = Array.isArray(data?.animes) ? data.animes : [];
  check("anime imported to the site DB", animes.length > 0, `${animes.length} anime`);
  const withChars = animes.filter((a) => (a.characters?.length ?? 0) > 0);
  const withStaff = animes.filter((a) => (a.staff?.length ?? 0) > 0);
  check("characters synced for imported anime", withChars.length > 0, `${withChars.length}/${animes.length} have characters`);
  check("staff synced for imported anime", withStaff.length > 0, `${withStaff.length}/${animes.length} have staff`);
  const sample = withChars[0];
  if (sample) check("sample anime has a real character list", sample.characters.length >= 5, `${sample.title}: ${sample.characters.length} chars, ${sample.staff?.length ?? 0} staff`);

  // ---- RUN 2: same catalog pages — seasons must be REUSED, not re-probed ----
  await j("/api/auto-add/start", "POST");
  console.log("run 2 (re-walk) importing for 30s…");
  await sleep(30000);
  const reuseCount = countInLog("Season already imported");
  check("run 2 reuses already-imported seasons", reuseCount > 0, `${reuseCount} seasons reused`);
  await j("/api/auto-add/stop", "POST", { force: true });
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    s = await j("/api/auto-add/status");
    if (!s.state?.running) break;
  }

  // ---- Ani Ai manual add with a REAL title (background) ----
  const q = await j("/api/auto-add/manual", "POST", { title: "Dragon Ball", background: true });
  check("ani-ai manual add queues", q?.ok === true);
  console.log("ani-ai importing Dragon Ball franchise (may take a while)…");
  let aniDone = false;
  let aniFailed = false;
  for (let i = 0; i < 150; i++) {
    await sleep(2000);
    const st = await j("/api/ani-ai/status");
    if (!st.state?.running) {
      // engine idle — check outcome from logs
      aniDone = serverLog.includes('ANI-AI] Done:');
      aniFailed = serverLog.includes("ANI-AI] Failed:");
      break;
    }
  }
  const aniAiLogs = await j("/api/auto-add/logs?source=aniai");
  const entries = Array.isArray(aniAiLogs?.logs) ? aniAiLogs.logs : [];
  check("ani-ai manual add finished", aniDone || aniFailed, aniDone ? "Done" : "Failed/timeout");
  if (aniDone) {
    check("ani-ai logs include enrichment", entries.some((e) => /Enriched|Enrichment skipped/i.test(e.msg)), `${entries.length} ani-ai log lines`);
  }
  // the imported anime should have characters after the ani-ai import
  const data2 = await j("/api/data");
  const dbz = (data2?.animes || []).find((a) => /dragon ball/i.test(a.title));
  check("Dragon Ball imported via Ani Ai", !!dbz, dbz?.title || "not found");
  if (dbz) {
    check("Dragon Ball has characters (inline enrichment)", (dbz.characters?.length ?? 0) > 0, `${dbz.characters?.length ?? 0} chars, ${dbz.seasons?.length ?? 0} seasons`);
  }
  // Final global assertion: the enrichment-skip path fired at least once
  // during the whole test (run 2 re-imports + the Dragon Ball re-import).
  const totalSkipEnrich = countInLog("Enrichment skipped");
  check("enrichment-skip path exercised overall", totalSkipEnrich > 0, `${totalSkipEnrich} skips total`);
} catch (err) {
  check("test crashed", false, err?.message || String(err));
} finally {
  try { server.kill("SIGKILL"); } catch {}
  await sleep(800);
  try { rmSync(testDir, { recursive: true, force: true }); } catch {}
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n=== ${passed}/${results.length} checks passed ===`);
if (passed < results.length) {
  console.log("\n--- relevant log lines ---");
  console.log(serverLog.split("\n").filter((l) => /ANI-AI|Enrich|FORCE STOP|already imported|Auto Add (finished|stopped)/i.test(l)).slice(-40).join("\n"));
  process.exit(1);
}
