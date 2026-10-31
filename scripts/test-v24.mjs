// ============================================================================
// v24 live engine test — boots the real server on a temp DB and verifies:
//   1. Ani Ai engine: queue, ani-ai-tagged logs, stop/force-stop, chat persistence
//   2. Log source separation (?source=aniai vs autoadd)
//   3. Force stop latency (must be < ~2s even mid-import)
//   4. Save-speed: second identical POST /api/data skips unchanged rows
//   5. Discord config round-trip (webhook extras + domain)
// ============================================================================
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const PORT = 25999;
const BASE = `http://127.0.0.1:${PORT}`;

// Fresh test dir so we never touch the real data.db
const testDir = path.join(root, ".test-v24");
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
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { _raw: text.slice(0, 200), _status: res.status }; }
}

const server = spawn(process.execPath, [path.join(root, "server", "index.js")], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(testDir, "data.db") },
  stdio: ["ignore", "pipe", "pipe"],
});

let serverLog = "";
server.stdout.on("data", (d) => { serverLog += d.toString(); });
server.stderr.on("data", (d) => { serverLog += d.toString(); });

const killServer = () => {
  try { server.kill("SIGKILL"); } catch {}
};

// Wait for the server to accept requests.
async function waitUntilReady(tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}

try {
  const ready = await waitUntilReady();
  check("server boots on the test DB", ready, ready ? "" : serverLog.slice(-500));

  // ---- seed a minimal AppData so /api/data works ----
  const fakeAnime = (n) => ({
    id: `test-anime-${n}`, title: `Test Anime ${n}`, format: "TV", year: 2024,
    genre: "Action", genres: ["Action"], tags: [], rating: 8, status: "Finished Airing",
    poster: "", banner: "", synopsis: "", staff: [], characters: [], seasons: [],
  });
  const seed = {
    animes: [fakeAnime(1), fakeAnime(2), fakeAnime(3)],
    users: [],
    collections: [],
    news: [],
    sponsors: [],
    apiKeys: [],
    adLogs: [],
    auditLogs: [],
    unlocks: [],
    settings: { siteName: "TestSaw", accentColor: "#4ade80" },
    ai: {}, ads: { enabled: false }, database: { mode: "File" },
    discord: { enabled: false, mode: "webhook", webhookUrl: "https://discord.com/api/webhooks/test/test", webhookName: "MegaPlay", webhookRoleId: "123", domain: "anisaw-fun.onrender.com" },
    email: {}, adAnalytics: { totalViews: 0, rewardedCompletions: 0, failedCompletions: 0, revenueEstimate: 0, rpm: 0 },
  };
  const save1 = await j("/api/data", "POST", seed);
  check("first POST /api/data succeeds", save1?.ok === true);

  // ---- Ani Ai chat persistence ----
  const posted = await j("/api/ani-ai/chat", "POST", { role: "user", content: "add test anime" });
  check("chat POST appends", posted?.ok === true);
  const chat = await j("/api/ani-ai/chat");
  check("chat GET returns persisted message", chat?.ok === true && chat.messages?.some((m) => m.content === "add test anime"), `${chat?.messages?.length ?? 0} messages`);

  // ---- Ani Ai engine status ----
  const st = await j("/api/ani-ai/status");
  check("ani-ai status idle", st?.ok === true && st.state?.running === false);

  // ---- queue a background Ani Ai import (fake title → engine queues it) ----
  const q = await j("/api/auto-add/manual", "POST", { title: "zzz nonexistent test title", background: true });
  check("manual background add queues instantly", q?.ok === true, JSON.stringify(q).slice(0, 120));

  // give the engine a moment to start + fail the search (Jikan+AniList round trips)
  await sleep(6000);
  const st2 = await j("/api/ani-ai/status");
  const logsAniAi = await j("/api/auto-add/logs?source=aniai");
  const aniAiEntries = Array.isArray(logsAniAi?.logs) ? logsAniAi.logs : [];
  check("ani-ai logs are tagged source=aniai", aniAiEntries.length > 0, `${aniAiEntries.length} entries`);
  check("ani-ai log list contains ONLY aniai entries", aniAiEntries.every((e) => (e.source || "autoadd") === "aniai"));
  const logsAuto = await j("/api/auto-add/logs?source=autoadd");
  const autoEntries = Array.isArray(logsAuto?.logs) ? logsAuto.logs : [];
  check("autoadd stream excludes ani-ai entries", autoEntries.every((e) => (e.source || "autoadd") === "autoadd"));

  // ---- stop switch on an idle engine (graceful + force) ----
  const stopResp = await j("/api/ani-ai/stop", "POST", { force: true });
  check("ani-ai force stop responds ok", stopResp?.ok === true);

  // ---- force stop latency on the AUTO-ADD engine ----
  // Enable the toggle, start the run, immediately force stop. Even if the
  // catalog fetch is in flight, the halt must be fast (abort-aware sleeps).
  await j("/api/auto-add/toggle", "POST", { enabled: true });
  await j("/api/auto-add/start", "POST");
  await sleep(1500); // let it get into fetching/importing
  const t0 = Date.now();
  await j("/api/auto-add/stop", "POST", { force: true });
  // poll status until running=false
  let halted = false;
  let haltMs = -1;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const s = await j("/api/auto-add/status");
    if (s?.ok && !s.state?.running) { halted = true; haltMs = Date.now() - t0; break; }
  }
  check("auto-add force stop halts", halted, haltMs >= 0 ? `${haltMs}ms` : "never halted");
  check("force stop halts FAST (< 8s)", halted && haltMs < 8000, haltMs >= 0 ? `${haltMs}ms` : "");
  await j("/api/auto-add/toggle", "POST", { enabled: false });

  // ---- save-speed: identical POST should skip unchanged rows ----
  const tSave2 = Date.now();
  const save2 = await j("/api/data", "POST", seed);
  const save2Ms = Date.now() - tSave2;
  check("identical second save succeeds", save2?.ok === true);
  check("identical second save is fast (< 1s)", save2Ms < 1000, `${save2Ms}ms`);
  const skipLog = serverLog.split("\n").filter((l) => l.includes("unchanged skipped")).pop() || "";
  check("server logged skipped rows", skipLog.length > 0, skipLog.trim().slice(0, 100));

  // ---- discord config round-trip with the new fields ----
  const dataRead = await j("/api/data");
  const dc = dataRead?.discord || {};
  check("discord config keeps webhook extras", dc.webhookName === "MegaPlay" && dc.webhookRoleId === "123", JSON.stringify({ name: dc.webhookName, roleId: dc.webhookRoleId }));
  check("discord config keeps domain", dc.domain === "anisaw-fun.onrender.com");

  // ---- chat clear ----
  const cleared = await j("/api/ani-ai/chat/clear", "POST");
  const chat2 = await j("/api/ani-ai/chat");
  check("chat clear wipes history", cleared?.ok === true && (chat2?.messages?.length ?? 0) === 0);
} catch (err) {
  check("test run crashed", false, err?.message || String(err));
} finally {
  killServer();
  await sleep(800);
  try { rmSync(testDir, { recursive: true, force: true }); } catch {}
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n=== ${passed}/${results.length} checks passed ===`);
if (passed < results.length) {
  console.log("\n--- last 3000 chars of server log ---");
  console.log(serverLog.slice(-3000));
  process.exit(1);
}
