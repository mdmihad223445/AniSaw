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

interface AutoAddState {
  running: boolean;
  phase: "idle" | "fetching" | "importing" | "done" | "stopped";
  queue: QueuedFranchise[];
  current: string | null;
  currentStage: string | null;
  franchisesDone: number;
  franchisesQueued: number;
  seasonsAdded: number;
  moviesAdded: number;
  // v21: count of Hindi sources attached this run. Surfaced in the
  // progress-card stats line so the admin can see at a glance how
  // many Hindi dubs from animesalt.cx were attached.
  hindiEpisodes: number;
  skipped: number;
  failed: number;
  stopRequested: boolean;
  forceStopRequested: boolean;
  lastError: string | null;
  resumePage: number;
  enabled: boolean;
}

type LogLevel = "info" | "success" | "warn" | "error";

interface LogEntry {
  ts: number;
  level: LogLevel;
  msg: string;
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
  const [manualTitle, setManualTitle] = useState<string>("");
  const [manualBusy, setManualBusy] = useState<boolean>(false);
  const [manualMessage, setManualMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [autoScroll, setAutoScroll] = useState<boolean>(true);

  // ── Genre filter state ────────────────────────────────────────────────
  // Available genres are derived from the existing library's anime (so the
  // admin sees genres they actually have catalog coverage for).  Selected
  // genres persist server-side in appmeta so they survive restarts.  When
  // non-empty, the importer skips any franchise whose root genres do NOT
  // include at least one of the selected genres (ANY-match semantics).
  const availableGenres = useMemo(() => {
    const set = new Set<string>();
    for (const a of data?.animes ?? []) {
      const gs = a.genres?.length ? a.genres : (a.genre ? [a.genre] : []);
      for (const g of gs) if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [data?.animes]);
  const [selectedGenres, setSelectedGenres] = useState<Set<string>>(new Set());
  const [genresDirty, setGenresDirty] = useState<boolean>(false);

  // ── 2-click stop state ────────────────────────────────────────────────
  // 1st click on Stop  = graceful stop (finishes current franchise, then halts)
  // 2nd click within FORCE_STOP_WINDOW ms = force stop (halts immediately,
  //   even mid-franchise / mid-probe).  The button label + title change to
  //   tell the user a second click will force-stop.
  const FORCE_STOP_WINDOW = 4000;
  const [firstStopAt, setFirstStopAt] = useState<number>(0);

  // v17: Clear-library confirmation modal state.  Previously this used two
  // native confirm() dialogs — the user wanted a real confirmation BUTTON.
  // Now clicking "Clear library" opens a modal with a confirm button that
  // must be clicked explicitly before the wipe runs.  We also track a
  // "busy" state so the button is disabled while the request is in flight.
  const [confirmClearOpen, setConfirmClearOpen] = useState<boolean>(false);
  const [clearing, setClearing] = useState<boolean>(false);

  const logContainerRef = useRef<HTMLDivElement | null>(null);

  // -------------------------------------------------------------------------
  // Initial load: fetch status + toggle state + buffered logs + saved genres.
  // -------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [status, toggle, logsResp, genresResp] = await Promise.all([
        apiGet("/api/auto-add/status"),
        apiGet("/api/auto-add/toggle"),
        apiGet("/api/auto-add/logs"),
        apiGet("/api/auto-add/genres"),
      ]);
      if (cancelled) return;
      if (status?.ok) {
        setState(status.state);
        setEnabled(Boolean(status.enabled));
        setResumable(Boolean(status.resumable));
        setLibraryCount(Number(status.libraryCount) || 0);
      }
      if (toggle?.ok) setEnabled(Boolean(toggle.enabled));
      if (logsResp?.ok && Array.isArray(logsResp.logs)) setLogs(logsResp.logs);
      if (genresResp?.ok && Array.isArray(genresResp.genres)) {
        setSelectedGenres(new Set(genresResp.genres));
        setGenresDirty(false);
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
          setLogs((prev) => {
            const next = [...prev, payload.entry];
            // Keep at most 500 entries on the client side too.
            if (next.length > 500) next.splice(0, next.length - 500);
            return next;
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
    const interval = setInterval(() => {
      refreshData().catch(() => {});
    }, 3000);
    return () => clearInterval(interval);
  }, [running, refreshData]);

  // -------------------------------------------------------------------------
  // v16 FIX: Also refresh immediately whenever a "Saved" or "Importing" log
  // entry arrives — these indicate an anime was just written to data.db.
  // This gives near-instant feedback (no need to wait for the 3-second poll).
  // -------------------------------------------------------------------------
  const lastLogTsRef = useRef<number>(0);
  useEffect(() => {
    if (!refreshData || !running) return;
    if (logs.length === 0) return;
    const lastLog = logs[logs.length - 1];
    if (!lastLog || lastLog.ts <= lastLogTsRef.current) return;
    lastLogTsRef.current = lastLog.ts;
    // Only refresh on log entries that indicate anime were saved to the DB
    const msg = (lastLog.msg || "").toLowerCase();
    const indicatesSave = msg.includes("saved") || msg.includes("importing season")
      || msg.includes("importing movie") || msg.includes("finished:");
    if (indicatesSave) {
      refreshData().catch(() => {});
    }
  }, [logs, running, refreshData]);

  // -------------------------------------------------------------------------
  // v15 FIX: When the background importer finishes a franchise (franchisesDone
  // increases) or the phase transitions to "done"/"stopped", refetch the
  // full AppData from the server so new anime appear in the frontend state
  // without requiring a manual page refresh.
  // -------------------------------------------------------------------------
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

  const handleStart = async () => {
    if (!enabled) {
      setMessage("Turn ON the Auto Add Anime toggle first.");
      return;
    }
    if (state?.running) return;
    // Pass the currently-selected genres so the server has them even if the
    // admin navigates away after starting.  The server also persists them.
    const r = await apiPost("/api/auto-add/start", {
      genres: Array.from(selectedGenres),
    });
    if (!r?.ok) {
      setMessage(r?.error || "Failed to start Auto Add.");
    } else {
      setMessage(
        selectedGenres.size > 0
          ? `Auto Add Anime started — filtering to ${selectedGenres.size} genre(s).`
          : "Auto Add Anime started."
      );
    }
  };

  // 2-click stop:
  //   1st click  → graceful stop (server sets stopRequested; finishes current
  //                franchise then halts).  We remember the click timestamp.
  //   2nd click  → if it happens within FORCE_STOP_WINDOW ms of the 1st, send
  //                a force-stop.  Server sets forceStopRequested which breaks
  //                out of the current franchise / probe immediately.
  //   The "Stop" button label changes to "Force Stop" after the 1st click so
  //   the user knows a second click will halt instantly.
  const handleStop = async () => {
    const now = Date.now();
    const withinWindow = now - firstStopAt < FORCE_STOP_WINDOW;
    if (withinWindow) {
      // 2nd click — force stop.
      setFirstStopAt(0);
      await apiPost("/api/auto-add/force-stop");
      setMessage("Force stop requested — halting immediately.");
      return;
    }
    // 1st click — graceful stop.
    setFirstStopAt(now);
    await apiPost("/api/auto-add/stop");
    setMessage("Stop requested — click again to force stop immediately.");
  };

  // Reset the 2-click window when the run actually stops (so the next run's
  // first click is treated as a graceful stop, not a force-stop).
  useEffect(() => {
    if (!state?.running) setFirstStopAt(0);
  }, [state?.running]);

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
    await apiPost("/api/auto-add/logs/clear");
    setLogs([]);
  };

  // ── Genre filter actions ──────────────────────────────────────────────
  const toggleGenre = (g: string) => {
    setSelectedGenres((prev) => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g); else next.add(g);
      return next;
    });
    setGenresDirty(true);
  };
  const selectAllGenres = () => {
    setSelectedGenres(new Set(availableGenres));
    setGenresDirty(true);
  };
  const deselectAllGenres = () => {
    setSelectedGenres(new Set());
    setGenresDirty(true);
  };
  const saveGenres = async () => {
    const r = await apiPost("/api/auto-add/genres", { genres: Array.from(selectedGenres) });
    if (r?.ok) {
      setGenresDirty(false);
      setMessage(
        selectedGenres.size > 0
          ? `Genre filter saved — only franchises matching ANY of ${selectedGenres.size} genre(s) will import.`
          : "Genre filter cleared — all franchises will import."
      );
    } else {
      setMessage(r?.error || "Failed to save genre filter.");
    }
  };

  const handleManualAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualTitle.trim() || manualBusy) return;
    setManualBusy(true);
    setManualMessage(null);
    try {
      const r = await apiPost("/api/auto-add/manual", { title: manualTitle.trim() });
      if (r?.ok) {
        const res = r.result;
        setManualMessage({
          kind: "ok",
          text: `Added ${res.title} — ${res.seasonsImported} season(s), ${res.moviesImported} movie(s).`,
        });
        setManualTitle("");
        // v15 FIX: Refetch the full AppData from the server so the new anime
        // appears in the frontend state immediately (no manual refresh needed).
        if (refreshData) await refreshData();
      } else {
        setManualMessage({ kind: "err", text: r?.error || "Failed to add anime." });
      }
    } catch (err: any) {
      setManualMessage({ kind: "err", text: err?.message || "Network error." });
    } finally {
      setManualBusy(false);
    }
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

  // -------------------------------------------------------------------------

  return (
    <div className="auto-add-page">
      <div className="admin-section-head">
        <div>
          <h2>Auto Add Anime</h2>
        </div>
      </div>

      {/* ============================ Toggle ============================ */}
      <div className="admin-panel auto-add-toggle-row">
        <div className="auto-add-toggle-info">
          <strong>Auto Add Anime toggle</strong>
          <span className="muted">
            When ON, the background importer runs and auto-resumes after a
            server restart. When OFF, the Start button is disabled.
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

      {/* ====================== Genre filter ========================== */}
      <div className="admin-panel auto-add-genre-filter">
        <div className="auto-add-genre-head">
          <div>
            <strong>Genre filter</strong>
            <span className="muted">
              Only import franchises matching ANY selected genre. Leave empty
              to import everything.
            </span>
          </div>
          <div className="auto-add-genre-bulk">
            <button
              type="button"
              className="btn-outline"
              onClick={selectAllGenres}
              disabled={availableGenres.length === 0}
            >
              Select all
            </button>
            <button
              type="button"
              className="btn-outline"
              onClick={deselectAllGenres}
              disabled={selectedGenres.size === 0}
            >
              Deselect all
            </button>
            <span className="auto-add-genre-count">
              {selectedGenres.size} / {availableGenres.length} selected
            </span>
          </div>
        </div>
        {availableGenres.length === 0 ? (
          <p className="muted auto-add-genre-empty">
            No genres available yet — genres appear here once your library has
            anime.
          </p>
        ) : (
          <div className="auto-add-genre-pills">
            {availableGenres.map((g) => (
              <button
                key={g}
                type="button"
                className={`auto-add-genre-pill${selectedGenres.has(g) ? " active" : ""}`}
                onClick={() => toggleGenre(g)}
              >
                {g}
              </button>
            ))}
          </div>
        )}
        <div className="auto-add-genre-save-row">
          <button
            type="button"
            className="btn-primary"
            onClick={saveGenres}
            disabled={!genresDirty}
          >
            {genresDirty ? "Save genre filter" : "Saved"}
          </button>
          {selectedGenres.size > 0 && !genresDirty && (
            <span className="muted auto-add-genre-active-note">
              Active — only matching franchises will be imported.
            </span>
          )}
        </div>
      </div>

      {/* ====================== Big Start/Stop button =================== */}
      <div className="admin-panel auto-add-controls">
        <div className="auto-add-big-button-wrap">
          {running ? (
            <button
              className={`auto-add-big-btn ${firstStopAt ? "auto-add-big-btn-force" : "auto-add-big-btn-stop"}`}
              onClick={handleStop}
              disabled={!enabled}
              title={firstStopAt ? "Click again to force-stop immediately" : "Stop after the current franchise finishes"}
            >
              <span className="auto-add-big-btn-icon">{firstStopAt ? "⏹" : "■"}</span>
              <span>{firstStopAt ? "Force Stop Now" : "Stop Auto Add Anime"}</span>
            </button>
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
      </div>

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
          <strong>Resume point:</strong>{" "}
          {resumable ? `page ${resumePage}` : "none (will start fresh)"}
        </div>
      </div>

      {/* ====================== Manual add ============================== */}
      <div className="admin-panel auto-add-manual">
        <h3>Manual Add Anime</h3>
        <form className="auto-add-manual-form" onSubmit={handleManualAdd}>
          <input
            type="text"
            value={manualTitle}
            onChange={(e) => setManualTitle(e.target.value)}
            placeholder="e.g. Attack on Titan"
            aria-label="Anime title"
            disabled={manualBusy}
          />
          <button type="submit" className="btn-primary" disabled={manualBusy || !manualTitle.trim()}>
            {manualBusy ? "Working…" : "Add"}
          </button>
        </form>
        {manualMessage && (
          <p className={manualMessage.kind === "ok" ? "auto-add-stat-ok" : "auto-add-stat-err"}>
            {manualMessage.text}
          </p>
        )}
      </div>

      {/* ====================== Live log panel ========================== */}
      <div className="admin-panel auto-add-log-panel">
        <div className="auto-add-log-head">
          <h3>Live Logs</h3>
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
