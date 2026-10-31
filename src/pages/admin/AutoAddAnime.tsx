// ============================================================================
//  AutoAddAnime.tsx
//  ---------------------------------------------------------------------------
//  The dedicated "Auto Add Anime" admin page.
//
//  Layout:
//    * Large "Auto Add Anime" Start/Stop button (matches the tool's
//      ImporterPanel behaviour — when running, becomes a red "Stop" button)
//    * Persistent ON/OFF toggle (stored server-side in `appmeta`) — when OFF,
//      no background importing runs and Start is disabled
//    * Progress card: current label, current stage, progress bar,
//      {seasonsAdded} seasons · {moviesAdded} movies · {skipped} skipped ·
//      {failed} failed, last error (red)
//    * Live scrolling log panel — subscribes to the SSE stream
//      (/api/auto-add/events) and renders each log entry with color coding:
//        - info = grey/white
//        - success = green
//        - warn = yellow
//        - error = red
//      Auto-scrolls to the bottom on new entries (unless the user has
//      manually scrolled up to inspect something).
//    * Manual Add Anime form (uses the same importFranchise pipeline so
//      adding a single anime behaves identically to the auto flow)
//    * Danger zone: Restart (clear resume) + Clear library
// ============================================================================

import { useEffect, useMemo, useRef, useState } from "react";
import type { AppData, User } from "../../types";
import { clearCache } from "../../storage";

// ---------------------------------------------------------------------------
// Types — match the server-side AutoAddState shape from auto-add.js
// ---------------------------------------------------------------------------

interface QueuedFranchise {
  label: string;
  mal_id: number | null;
  anilist_id: number | null;
}

interface AutoAddWorker {
  id: number;
  label: string;
  status: string;
  current: string | null;
  stats?: WorkerStats | null;
}

// v26: per-worker stats block — completed / failed / retries / items /
// accumulated time / timing of the most recent item / last error.
interface WorkerStats {
  completed: number;
  failed: number;
  retries: number;
  items: number;
  msTotal: number;
  startedAt: number | null;
  lastItem: string | null;
  lastItemMs: number;
  lastError: string | null;
}

interface AutoAddState {
  running: boolean;
  phase: "idle" | "fetching" | "importing" | "verifying" | "enriching" | "done" | "stopped" | "stopping";
  queue: QueuedFranchise[];
  current: string | null;
  currentStage: string | null;
  franchisesDone: number;
  franchisesQueued: number;
  seasonsAdded: number;
  moviesAdded: number;
  hindiEpisodes: number;
  skipped: number;
  failed: number;
  stopRequested: boolean;
  forceStopRequested: boolean;
  genreFilter: string[];
  lastError: string | null;
  resumePage: number;
  enabled: boolean;
  workers?: AutoAddWorker[];
  // v26 VERIFIED STOP: true only when the backend confirms every worker
  // (importer shards, verifier, semi, credits, Hindi) is fully halted.
  allStopped?: boolean;
  // v26: which discovery source this run uses.
  discoverySource?: "anikoto" | "anilist";
}

// v25: the six workers (labels mirror the server's WORKER_DEFS).
const WORKER_LABELS: { id: number; label: string; hint: string }[] = [
  { id: 1, label: "Importer — start", hint: "Adds anime from the START of the catalog" },
  { id: 2, label: "Importer — mid", hint: "Adds anime from the MIDDLE of the catalog" },
  { id: 3, label: "Importer — end", hint: "Adds anime from the END of the catalog" },
  { id: 4, label: "Verifier", hint: "Always checks every franchise is fully complete — skips complete ones, tells the semi worker about the rest" },
  { id: 5, label: "Semi worker", hint: "Completes incomplete franchises (missing seasons, movies, staff, characters)" },
  { id: 6, label: "Staff & characters", hint: "Fetches staff + characters for every imported anime" },
];

function WorkerCards({ workers, running }: { workers?: AutoAddWorker[]; running: boolean }) {
  return (
    <div className="auto-add-workers">
      {WORKER_LABELS.map((def) => {
        const live = workers?.find((w) => w.id === def.id);
        const status = live?.status || (running ? "waiting" : "idle");
        const current = live?.current;
        const stats = live?.stats;
        return (
          <div key={def.id} className={`auto-add-worker status-${status}`} title={def.hint}>
            <span className="worker-id">{def.id}</span>
            <span className="worker-info">
              <span className="worker-label">{def.label}</span>
              <span className="worker-status">{current ? `${status} · ${current}` : status}</span>
              {/* v26: live per-worker counters — completed / failed / retries */}
              {stats && (stats.items > 0 || stats.retries > 0) && (
                <span className="worker-stats-mini">
                  <span className="ok">✓{stats.completed}</span>
                  {stats.failed > 0 && <span className="err">✗{stats.failed}</span>}
                  {stats.retries > 0 && <span className="retry">↻{stats.retries}</span>}
                </span>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// v26 SIX SEPARATE WORKER LOGS — one dedicated log panel per worker, fed by
// the backend's per-worker ring buffers (GET /api/auto-add/worker-logs on
// load + SSE "workerLog" frames while connected). Each panel shows the
// worker's own stream PLUS its stats header: current task, completed /
// failed items, retries, accumulated time, timing of the last item and the
// last error — all reflecting REAL backend activity.
// ---------------------------------------------------------------------------
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function WorkerLogPanels({
  workerLogs,
  workers,
  running,
}: {
  workerLogs: Record<number, LogEntry[]>;
  workers?: AutoAddWorker[];
  running: boolean;
}) {
  const [activeWorker, setActiveWorker] = useState<number>(1);
  const logRef = useRef<HTMLDivElement | null>(null);
  const activeLogs = workerLogs[activeWorker] ?? [];
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeLogs.length, activeWorker]);
  const live = workers?.find((w) => w.id === activeWorker);
  const stats = live?.stats;
  return (
    <div className="admin-panel auto-add-workerlogs">
      <div className="auto-add-log-head">
        <h3>Worker Logs</h3>
        <div className="auto-add-log-meta">
          <span className="muted">one log per worker — live backend activity</span>
        </div>
      </div>
      <div className="auto-add-workerlog-tabs">
        {WORKER_LABELS.map((def) => {
          const w = workers?.find((x) => x.id === def.id);
          const count = workerLogs[def.id]?.length ?? 0;
          const isActive = activeWorker === def.id;
          return (
            <button
              key={def.id}
              className={`auto-add-workerlog-tab${isActive ? " active" : ""} wstat-${w?.status || (running ? "waiting" : "idle")}`}
              onClick={() => setActiveWorker(def.id)}
              title={`${def.label} — ${def.hint}`}
            >
              <span className="tab-id">W{def.id}</span>
              <span className="tab-label">{def.label}</span>
              <span className={`tab-dot dot-${w?.status || (running ? "waiting" : "idle")}`} />
              {count > 0 && <span className="tab-count">{count}</span>}
            </button>
          );
        })}
      </div>
      {/* The selected worker's stats header — real numbers from the engine. */}
      <div className="auto-add-workerlog-stats">
        <span className="wls-title">
          <strong>W{activeWorker} · {live?.label ?? WORKER_LABELS.find((d) => d.id === activeWorker)?.label}</strong>
          <span className="muted">{live?.current ? `working on: ${live.current}` : live?.status ?? "idle"}</span>
        </span>
        {stats && (
          <span className="wls-nums">
            <span className="ok">{stats.completed} completed</span>
            <span className="sep">·</span>
            <span className="err">{stats.failed} failed</span>
            <span className="sep">·</span>
            <span className="retry">{stats.retries} retries</span>
            <span className="sep">·</span>
            <span>{formatDuration(stats.msTotal)} total</span>
            {stats.lastItemMs > 0 && (
              <>
                <span className="sep">·</span>
                <span>last item {formatDuration(stats.lastItemMs)}</span>
              </>
            )}
          </span>
        )}
        {stats?.lastError && <span className="wls-error" title={stats.lastError}>last error: {stats.lastError}</span>}
      </div>
      <div className="auto-add-log-scroll auto-add-workerlog-scroll" ref={logRef}>
        {activeLogs.length === 0 ? (
          <div className="auto-add-log-empty muted">
            No entries for Worker {activeWorker} yet{running ? " — waiting for its first task…" : ". Press “Auto Add Anime” to start."}
          </div>
        ) : (
          activeLogs.map((entry, i) => (
            <div key={`${entry.ts}-${i}`} className={`auto-add-log-line auto-add-log-${entry.level}`}>
              <span className="auto-add-log-time">{new Date(entry.ts).toLocaleTimeString()}</span>
              {entry.dur != null && <span className="auto-add-log-dur">{formatDuration(entry.dur)}</span>}
              <span className="auto-add-log-msg">{entry.msg}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

type LogLevel = "info" | "success" | "warn" | "error";

interface LogEntry {
  ts: number;
  level: LogLevel;
  msg: string;
  dur?: number;   // v26: per-item duration shown in the worker logs
  worker?: number;
}

interface AutoAddAnimeProps {
  data: AppData;
  commit: (d: AppData) => void;
  currentUser: User | null;
  setMessage: (v: string) => void;
  refreshData?: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Helper: hit the auto-add API
// ---------------------------------------------------------------------------

async function apiPost(path: string, body: unknown = {}): Promise<any> {
  const resp = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return resp.json().catch(() => ({ ok: false, error: "Invalid JSON response" }));
}

async function apiGet(path: string): Promise<any> {
  const resp = await fetch(path);
  return resp.json().catch(() => ({ ok: false, error: "Invalid JSON response" }));
}

// ---------------------------------------------------------------------------
// The component
// ---------------------------------------------------------------------------

export function AutoAddAnime({ data, currentUser, setMessage, refreshData }: AutoAddAnimeProps) {
  const [state, setState] = useState<AutoAddState | null>(null);
  const [enabled, setEnabled] = useState<boolean>(false);
  const [resumable, setResumable] = useState<boolean>(false);
  const [libraryCount, setLibraryCount] = useState<number>(0);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  // v26: the six per-worker log streams (id → entries).
  const [workerLogs, setWorkerLogs] = useState<Record<number, LogEntry[]>>({});
  // v27 STOP BUTTON: optimistic flag flipped the moment a successful start
  // POST returns — the Stop button shows IMMEDIATELY (before the SSE state
  // round-trip confirms it).
  const [startingLocal, setStartingLocal] = useState<boolean>(false);

  // v23 FORCE STOP FIX: optimistic local flag. Previously the "Force Stop"
  // state only appeared after the SSE state round-tripped, so two quick
  // clicks could both send a GRACEFUL stop (the 2nd click did nothing). Now
  // the first click flips this flag immediately — the next click is a force
  // stop no matter how fast the user clicks.
  const [stopPendingLocal, setStopPendingLocal] = useState<boolean>(false);
  useEffect(() => {
    if (!state?.running) setStopPendingLocal(false);
  }, [state?.running]);
  // v27: once the backend confirms the run is live, the optimistic start
  // flag is no longer needed (the real state drives the button).
  useEffect(() => {
    if (state?.running) setStartingLocal(false);
    if (!state?.running && state?.allStopped !== false) setStartingLocal(false);
  }, [state?.running, state?.allStopped]);

  // v22 GENRE FILTER: the full option list + the persisted selection.
  // Empty selection = import every genre.
  const [genreOptions, setGenreOptions] = useState<string[]>([]);
  const [genreSelected, setGenreSelected] = useState<string[]>([]);

  // v17: Clear-library confirmation modal state.  Previously this used two
  // native confirm() dialogs — the user wanted a real confirmation BUTTON.
  // Now clicking "Clear library" opens a modal with a confirm button that
  // must be clicked explicitly before the wipe runs.  We also track a
  // "busy" state so the button is disabled while the request is in flight.
  const [confirmClearOpen, setConfirmClearOpen] = useState<boolean>(false);
  const [clearing, setClearing] = useState<boolean>(false);

  const logContainerRef = useRef<HTMLDivElement | null>(null);

  // -------------------------------------------------------------------------
  // Initial load: fetch status + toggle state + buffered logs.
  // -------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [status, toggle, logsResp, genresResp, workerLogsResp] = await Promise.all([
        apiGet("/api/auto-add/status"),
        apiGet("/api/auto-add/toggle"),
        apiGet("/api/auto-add/logs?source=autoadd"),
        apiGet("/api/auto-add/genres"),
        apiGet("/api/auto-add/worker-logs"), // v26: per-worker buffers
      ]);
      if (cancelled) return;
      if (status?.ok) {
        setState(status.state);
        setEnabled(Boolean(status.enabled));
        setResumable(Boolean(status.resumable));
        setLibraryCount(Number(status.libraryCount) || 0);
      }
      if (toggle?.ok) setEnabled(Boolean(toggle.enabled));
      // v24: only the IMPORTER's own log lines (source=autoadd) — Ani Ai's
      // chat-import logs live in their own panel.
      if (logsResp?.ok && Array.isArray(logsResp.logs)) setLogs(logsResp.logs);
      // v26: repopulate all six per-worker panels after a page refresh.
      if (workerLogsResp?.ok && workerLogsResp.logs && typeof workerLogsResp.logs === "object") {
        const next: Record<number, LogEntry[]> = {};
        for (const [id, entries] of Object.entries(workerLogsResp.logs)) {
          next[Number(id)] = Array.isArray(entries) ? (entries as LogEntry[]) : [];
        }
        setWorkerLogs(next);
      }
      if (genresResp?.ok) {
        if (Array.isArray(genresResp.options)) setGenreOptions(genresResp.options);
        if (Array.isArray(genresResp.selected)) setGenreSelected(genresResp.selected);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // -------------------------------------------------------------------------
  // SSE subscription: live state + live logs.
  // -------------------------------------------------------------------------
  useEffect(() => {
    // Don't open the SSE stream until we have at least one initial status
    // fetch (avoids duplicate initial state events).
    const es = new EventSource("/api/auto-add/events");

    es.onmessage = (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload.type === "state" && payload.state) {
          setState(payload.state);
          setEnabled(Boolean(payload.state.enabled));
        } else if (payload.type === "log" && payload.entry) {
          // v24: filter by source — the Ani Ai engine's own import logs are
          // only shown on the Ani Ai page, never here.
          if ((payload.entry.source || "autoadd") !== "autoadd") return;
          setLogs((prev) => {
            const next = [...prev, payload.entry];
            // Keep at most 500 entries on the client side too.
            if (next.length > 500) next.splice(0, next.length - 500);
            return next;
          });
        } else if (payload.type === "workerLog" && payload.worker && payload.entry) {
          // v26: append to THAT worker's own panel (the combined [W#] line
          // already arrives via the mirrored main log above).
          const workerId = Number(payload.worker);
          setWorkerLogs((prev) => {
            const own = prev[workerId] ? [...prev[workerId]] : [];
            own.push(payload.entry as LogEntry);
            if (own.length > 500) own.splice(0, own.length - 500);
            return { ...prev, [workerId]: own };
          });
        }
      } catch { /* ignore */ }
    };

    es.onerror = () => {
      // The browser auto-reconnects EventSource — nothing to do here.
    };

    return () => { es.close(); };
  }, []);

  // -------------------------------------------------------------------------
  // Auto-scroll the log panel to the bottom on new entries (unless the user
  // has scrolled up to inspect something).
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!autoScroll) return;
    const el = logContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs, autoScroll]);

  // -------------------------------------------------------------------------
  // v16 FIX: Poll the server every 3 seconds while the importer is running.
  // This ensures anime appear on the home/catalog/admin pages INSTANTLY as
  // they're added to data.db — no manual page refresh needed. The previous
  // approach only refreshed when a whole franchise finished (which can take
  // minutes), so the user had to refresh manually to see new anime.
  // -------------------------------------------------------------------------
  const running = Boolean(state?.running);
  useEffect(() => {
    if (!refreshData || !running) return;
    // v24: reduced from 3s to 10s — the franchise-completion effect below
    // already refreshes the moment each franchise finishes, and App.tsx's
    // global poll refreshes whenever the library count grows. This interval
    // is just a safety net now (and every refresh is save-guarded upstream).
    const interval = setInterval(() => {
      refreshData().catch(() => {});
    }, 10000);
    return () => clearInterval(interval);
  }, [running, refreshData]);

  // v15 FIX: When the background importer finishes a franchise (franchisesDone
  // increases) or the phase transitions to "done"/"stopped", refetch the
  // full AppData from the server so new anime appear in the frontend state
  // without requiring a manual page refresh.
  // (v22: the per-log-entry refresh was REMOVED — it re-fetched the whole
  // AppData several times per franchise, which caused the flicker/scroll
  // resets the user reported. The 3s poll above already keeps the UI fresh.)
  const prevDoneRef = useRef<number>(0);
  const prevPhaseRef = useRef<string>("idle");
  useEffect(() => {
    if (!refreshData) return;
    const done = state?.franchisesDone ?? 0;
    const phase = state?.phase ?? "idle";
    const doneIncreased = done > prevDoneRef.current;
    const phaseFinished = (phase === "done" || phase === "stopped") && prevPhaseRef.current !== phase;
    if (doneIncreased || phaseFinished) {
      refreshData().catch(() => {});
    }
    prevDoneRef.current = done;
    prevPhaseRef.current = phase;
  }, [state?.franchisesDone, state?.phase, refreshData]);

  // -------------------------------------------------------------------------
  // Track whether the user has scrolled up — if so, suspend auto-scroll
  // until they scroll back to the bottom.
  // -------------------------------------------------------------------------
  const onLogScroll = () => {
    const el = logContainerRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    setAutoScroll(atBottom);
  };

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  // v22 GENRE FILTER: persist the selection server-side (appmeta) so it
  // survives page refreshes AND is enforced by the background importer
  // itself (the filter runs on the SERVER, not just in this UI).
  const toggleGenre = async (genre: string) => {
    const next = genreSelected.includes(genre)
      ? genreSelected.filter((g) => g !== genre)
      : [...genreSelected, genre];
    setGenreSelected(next); // optimistic
    const r = await apiPost("/api/auto-add/genres", { genres: next });
    if (!r?.ok) {
      setGenreSelected(genreSelected); // revert on failure
      setMessage(r?.error || "Failed to save genre filter.");
    }
  };

  const selectAllGenres = async () => {
    const next = [...genreOptions];
    setGenreSelected(next);
    const r = await apiPost("/api/auto-add/genres", { genres: next });
    if (!r?.ok) setMessage(r?.error || "Failed to save genre filter.");
  };

  const deselectAllGenres = async () => {
    setGenreSelected([]);
    const r = await apiPost("/api/auto-add/genres", { genres: [] });
    if (!r?.ok) setMessage(r?.error || "Failed to save genre filter.");
  };

  const handleStart = async () => {
    if (!enabled) {
      setMessage("Turn ON the Auto Add Anime toggle first.");
      return;
    }
    if (state?.running || startingLocal) return;
    // v27: flip the button to Stop IMMEDIATELY — the backend accepted the
    // start; the SSE state will confirm it a moment later.
    setStartingLocal(true);
    const r = await apiPost("/api/auto-add/start");
    if (!r?.ok) {
      setStartingLocal(false);
      setMessage(r?.error || "Failed to start Auto Add.");
    } else {
      setMessage("Auto Add Anime started — the Stop button is live. Watch the worker logs below.");
    }
  };

  // v22 STOP SEMANTICS: 1st click = graceful (finish the current franchise,
  // then halt). If a graceful stop is ALREADY pending and the user clicks
  // again, send a FORCE stop that aborts mid-franchise immediately.
  // v23: `stopPendingLocal` makes the 2-click flow work even when the SSE
  // state hasn't round-tripped yet (fast double-click).
  // v27 FORCE-STOP DEDUP: once a force stop was requested (backend flag OR
  // our local flag), further clicks do NOT send duplicate requests and the
  // "Force stop requested" message is never shown twice.
  const stopPending = Boolean((running || startingLocal) && (state?.stopRequested || stopPendingLocal));
  const forceStopRequested = Boolean(state?.forceStopRequested);
  const handleStop = async () => {
    if (forceStopRequested) {
      setMessage("Force stop already requested — workers are halting. The button returns to Start once the backend confirms all six workers stopped.");
      return;
    }
    const force = stopPending;
    if (force) setStopPendingLocal(false);
    else setStopPendingLocal(true);
    const r = await apiPost("/api/auto-add/stop", force ? { force: true } : {});
    if (r?.alreadyRequested) {
      setMessage("Force stop already requested — workers are halting.");
      return;
    }
    setMessage(force
      ? "Force stop requested — halting immediately."
      : "Stop requested — the current franchise will finish, then the importer halts. Click again to force stop.");
  };

  const handleToggle = async (next: boolean) => {
    const r = await apiPost("/api/auto-add/toggle", { enabled: next });
    if (r?.ok) {
      setEnabled(next);
      setMessage(next
        ? "Auto Add Anime toggle is now ON. Background importing is enabled."
        : "Auto Add Anime toggle is now OFF. Background importing will stop.");
    } else {
      setMessage(r?.error || "Failed to update toggle.");
    }
  };

  const handleRestart = async () => {
    if (!confirm("Forget the resume point? Next run will start from catalog page 1.")) return;
    await apiPost("/api/auto-add/clear-resume");
    setResumable(false);
    setMessage("Resume point cleared.");
  };

  // v17: Clicking "Clear library" now opens a confirmation modal (instead
  // of using two native confirm() dialogs).  The actual wipe is performed
  // by doClearLibrary(), which is only called when the user clicks the
  // "Yes, delete everything" button inside the modal.
  const handleClearLibrary = () => {
    if (clearing) return;
    setConfirmClearOpen(true);
  };

  const doClearLibrary = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      const r = await apiPost("/api/auto-add/clear-library");
      if (!r?.ok) {
        setMessage(r?.error || "Failed to clear library.");
        setConfirmClearOpen(false);
        return;
      }
      // v17: CRITICAL — wipe the localStorage cache BEFORE refreshing.
      // The cache used to resurrect deleted anime on the next seedData()
      // call.  By wiping it here, the subsequent refreshData() is forced
      // to read the true (now-empty) state from data.db.
      clearCache();
      // v17: Re-fetch the full AppData from the server so the React state
      // immediately reflects the empty library.  Without this, the user
      // would still see all the "deleted" anime on screen until the next
      // manual page refresh, AND any commit() triggered in that window
      // would UPSERT the stale anime list back into data.db.
      if (refreshData) {
        await refreshData();
      }
      // Update the local library-count badge too (the SSE poll will catch
      // up shortly, but this gives instant feedback).
      setLibraryCount(0);
      setMessage("Library cleared — all anime removed from data.db.");
      setConfirmClearOpen(false);
    } catch (err: any) {
      setMessage(err?.message || "Failed to clear library.");
    } finally {
      setClearing(false);
    }
  };

  const cancelClearLibrary = () => {
    if (clearing) return;
    setConfirmClearOpen(false);
  };

  const handleClearLogs = async () => {
    // v24: clear ONLY the importer's stream — Ani Ai's logs stay put.
    await apiPost("/api/auto-add/logs/clear", { source: "autoadd" });
    setLogs([]);
  };

  // -------------------------------------------------------------------------
  // Derived display values
  // -------------------------------------------------------------------------
  // Note: `running` is already declared above (used by the polling effect).
  const phase = state?.phase ?? "idle";
  const current = state?.current ?? null;
  const currentStage = state?.currentStage ?? null;
  const franchisesDone = state?.franchisesDone ?? 0;
  const franchisesQueued = state?.franchisesQueued ?? 0;
  const seasonsAdded = state?.seasonsAdded ?? 0;
  const moviesAdded = state?.moviesAdded ?? 0;
  // v21: read the Hindi-source counter (animesalt.cx iframe URLs attached
  // to episodes during this run).  Falls back to 0 for older state objects
  // that don't have the field (e.g. mid-run server upgrade).
  const hindiEpisodes = state?.hindiEpisodes ?? 0;
  const skipped = state?.skipped ?? 0;
  const failed = state?.failed ?? 0;
  const lastError = state?.lastError ?? null;
  const resumePage = state?.resumePage ?? 0;

  const progressPct = useMemo(() => {
    if (!franchisesQueued) return 0;
    return Math.min(100, Math.round((franchisesDone / franchisesQueued) * 100));
  }, [franchisesDone, franchisesQueued]);

  // -----------------------------------------------------------------------
  // v27 VERIFIED STOP button logic:
  //   • running (or a start was just accepted) → STOP button, immediately.
  //   • not running but the backend hasn't confirmed all workers halted
  //     (allStopped === false) → a disabled "Stopping…" button — the Start
  //     button ONLY returns after the backend confirms every worker,
  //     verifier, semi-worker, credits job and Hindi probe is fully stopped.
  //   • not running + allStopped → START button.
  // -----------------------------------------------------------------------
  const allStopped = state?.allStopped !== false; // undefined (older state) = stopped
  const showStop = running || startingLocal || !allStopped;
  const stoppingOnly = !running && !startingLocal && !allStopped;

  // -------------------------------------------------------------------------

  return (
    <div className="auto-add-page">
      <div className="admin-section-head">
        <div>
          <h2>Auto Add Anime</h2>
          <p>Automatically imports complete anime franchises with English, Japanese and Hindi audio.</p>
        </div>
      </div>

      {/* ============================ Toggle ============================ */}
      <div className="admin-panel auto-add-toggle-row">
        <div className="auto-add-toggle-info">
          <strong>Background importer</strong>
          <span className="muted">
            ON — imports run automatically and resume after a restart. OFF — all importing stops.
          </span>
        </div>
        <label className="auto-add-switch">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => handleToggle(e.target.checked)}
            aria-label="Auto Add Anime toggle"
          />
          <span className="auto-add-switch-track">
            <span className="auto-add-switch-thumb" />
          </span>
          <span className="auto-add-switch-label">{enabled ? "ON" : "OFF"}</span>
        </label>
      </div>

      {/* ====================== Big Start/Stop button =================== */}
      {/* v27: the Stop button shows the moment a start is accepted and
          STAYS visible until the backend confirms allStopped — never a
          premature "Start Auto Add" while workers are still halting. */}
      <div className="admin-panel auto-add-controls">
        <div className="auto-add-big-button-wrap">
          {showStop ? (
            stoppingOnly ? (
              <button
                className="auto-add-big-btn auto-add-big-btn-stop"
                disabled
                title="The backend is halting the workers — Start returns as soon as every worker confirms it stopped."
              >
                <span className="auto-add-big-btn-icon">…</span>
                <span>Stopping — waiting for all 6 workers to halt…</span>
              </button>
            ) : (
              <button
                className={`auto-add-big-btn auto-add-big-btn-stop${stopPending || forceStopRequested ? " auto-add-big-btn-force" : ""}`}
                onClick={handleStop}
                disabled={!enabled}
                title={forceStopRequested
                  ? "Force stop already requested — workers are halting"
                  : stopPending
                    ? "A stop is already pending — click to FORCE stop now"
                    : "Stop after the current franchise finishes"}
              >
                <span className="auto-add-big-btn-icon">■</span>
                <span>{stopPending || forceStopRequested ? "Force Stop" : "Stop Auto Add Anime"}</span>
              </button>
            )
          ) : (
            <button
              className="auto-add-big-btn auto-add-big-btn-start"
              onClick={handleStart}
              disabled={!enabled}
              title={enabled ? "Start importing" : "Turn ON the toggle first"}
            >
              <span className="auto-add-big-btn-icon">▶</span>
              <span>
                {resumable
                  ? `Resume Auto Add Anime (from page ${resumePage})`
                  : "Auto Add Anime"}
              </span>
            </button>
          )}
        </div>
        {!enabled && (
          <p className="muted auto-add-hint">
            The toggle is OFF — turn it ON above to enable the Start button.
          </p>
        )}
        <div className="auto-add-aux-buttons">
          {resumable && !running && (
            <button className="btn-outline" onClick={handleRestart}>
              Restart from page 1
            </button>
          )}
          <button className="btn-outline" onClick={handleClearLogs}>
            Clear logs
          </button>
          <button className="danger" onClick={handleClearLibrary}>
            Clear library
          </button>
        </div>

        {/* ============ v25: the SIX live workers (one button starts all) ===
            1. importer from the start   2. importer from the mid
            3. importer from the end     4. franchise verifier
            5. semi worker (completer)   6. staff & characters            */}
        <WorkerCards workers={state?.workers} running={running} />
        <p className="muted auto-add-hint" style={{ marginTop: -4 }}>
          One button runs all 6 workers. The verifier checks every franchise is fully complete (all seasons, movies, episodes, staff &amp; characters) — complete ones are skipped, incomplete ones are completed by the semi worker.
        </p>
      </div>

      {/* ====================== Genre filter =========================== */}
      {genreOptions.length > 0 && (
        <div className="admin-panel auto-add-genre-panel">
          <div className="auto-add-genre-head">
            <h3>Genre filter</h3>
            <div className="auto-add-genre-actions">
              <button className="btn-outline" onClick={selectAllGenres}>Select all</button>
              <button className="btn-outline" onClick={deselectAllGenres}>Deselect all</button>
            </div>
          </div>
          <p className="muted auto-add-genre-hint">
            {genreSelected.length === 0
              ? "No filter — every franchise will be imported."
              : `Only franchises with ANY of the ${genreSelected.length} selected genre(s) will be imported.`}
          </p>
          <div className="auto-add-genre-grid">
            {genreOptions.map((g) => (
              <button
                key={g}
                className={`auto-add-genre-pill${genreSelected.includes(g) ? " active" : ""}`}
                onClick={() => toggleGenre(g)}
              >
                {g}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ======================= Progress card ========================== */}
      {(running || franchisesDone > 0) && (
        <div className="admin-panel auto-add-progress-card">
          <div className="auto-add-progress-head">
            <span className="auto-add-current" title={current ?? "Idle"}>
              {current ?? "Idle"}
            </span>
            <span className="auto-add-counter">
              {franchisesDone} / {franchisesQueued}
            </span>
          </div>
          <div className="auto-add-progress-bar-track">
            <div
              className="auto-add-progress-bar-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>
          <p className="muted auto-add-stage">
            {currentStage ?? phase}
          </p>
          <p className="auto-add-stats">
            <span className="auto-add-stat-ok">{seasonsAdded} seasons</span>
            <span className="auto-add-stat-sep">·</span>
            <span className="auto-add-stat-ok">{moviesAdded} movies</span>
            <span className="auto-add-stat-sep">·</span>
            <span className="auto-add-stat-ok">{hindiEpisodes} Hindi</span>
            <span className="auto-add-stat-sep">·</span>
            <span className="auto-add-stat-warn">{skipped} skipped</span>
            <span className="auto-add-stat-sep">·</span>
            <span className="auto-add-stat-err">{failed} failed</span>
          </p>
          {lastError && (
            <p className="auto-add-last-error" title={lastError}>
              {lastError}
            </p>
          )}
        </div>
      )}

      {/* ====================== Library summary ========================= */}
      <div className="admin-panel auto-add-summary-row">
        <div>
          <strong>Library size:</strong>{" "}
          <span className="auto-add-lib-count">{libraryCount}</span> anime
        </div>
        <div>
          <strong>Toggle:</strong>{" "}
          <span className={enabled ? "auto-add-stat-ok" : "auto-add-stat-err"}>
            {enabled ? "ON" : "OFF"}
          </span>
        </div>
        <div>
          <strong>Genres:</strong>{" "}
          <span className={genreSelected.length ? "auto-add-stat-ok" : "auto-add-stat-warn"}>
            {genreSelected.length === 0 ? "All" : `${genreSelected.length} selected`}
          </span>
        </div>
        <div>
          <strong>Resume point:</strong>{" "}
          {resumable ? `page ${resumePage}` : "none (will start fresh)"}
        </div>
      </div>

      {/* ================= v26: SIX SEPARATE WORKER LOGS =================
          One dedicated log panel per worker — each shows its own stream,
          current task, completed/failed items, retries, timing and errors,
          all reflecting real backend activity (per-worker ring buffers +
          SSE frames). */}
      <WorkerLogPanels workerLogs={workerLogs} workers={state?.workers} running={running} />

      {/* ====================== Live log panel ========================== */}
      <div className="admin-panel auto-add-log-panel">
        <div className="auto-add-log-head">
          <h3>Live Logs — all workers combined</h3>
          <div className="auto-add-log-meta">
            <span className="muted">{logs.length} entries</span>
            <label className="auto-add-autoscroll">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
              />
              auto-scroll
            </label>
          </div>
        </div>
        <div
          className="auto-add-log-scroll"
          ref={logContainerRef}
          onScroll={onLogScroll}
        >
          {logs.length === 0 ? (
            <div className="auto-add-log-empty muted">
              No logs yet. Press “Auto Add Anime” to start.
            </div>
          ) : (
            logs.map((entry, i) => (
              <div
                key={`${entry.ts}-${i}`}
                className={`auto-add-log-line auto-add-log-${entry.level}`}
              >
                <span className="auto-add-log-time">
                  {new Date(entry.ts).toLocaleTimeString()}
                </span>
                <span className="auto-add-log-msg">{entry.msg}</span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* =================== Clear Library confirmation modal ===================
          v17: Replaces the old two-step native confirm() dialogs.  The user
          must explicitly click the red "Yes, delete everything" button to
          proceed; Cancel closes the modal without any DB changes. */}
      {confirmClearOpen && (
        <div
          className="auto-add-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="auto-add-clear-title"
          onClick={() => { if (!clearing) cancelClearLibrary(); }}
        >
          <div
            className="auto-add-modal-card"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id="auto-add-clear-title" className="auto-add-modal-title">
              Clear entire library?
            </h3>
            <p className="auto-add-modal-text">
              This will permanently delete <strong>every anime</strong> and
              every season/episode from <code>data.db</code>. This cannot be
              undone.
            </p>
            <ul className="auto-add-modal-bullets">
              <li>All Auto-Add imported anime will be removed.</li>
              <li>All manually added anime will be removed.</li>
              <li>The resume point is reset (next run starts from page 1).</li>
              <li>Users, settings, news, and collections are kept.</li>
            </ul>
            <div className="auto-add-modal-actions">
              <button
                type="button"
                className="btn-outline"
                onClick={cancelClearLibrary}
                disabled={clearing}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger"
                onClick={doClearLibrary}
                disabled={clearing}
              >
                {clearing ? "Clearing…" : "Yes, delete everything"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
