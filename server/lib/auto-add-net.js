// ============================================================================
//  auto-add-net.js
//  ---------------------------------------------------------------------------
//  Ported VERBATIM from the standalone "anime-site" tool's `src/lib/net.ts`.
//
//  Provides:
//    * fetchWithTimeout  - fetch + AbortController
//    * sleep             - Promise setTimeout
//    * createLimiter     - serial per-host limiter with penalize() for 429s
//
//  The tool runs entirely client-side (browser) and proxies every upstream
//  call through `/api/public/proxy?url=...`.  This server-side port strips
//  the proxy indirection — the website talks DIRECTLY to the upstream APIs
//  (no CORS to worry about server-side) and re-uses the exact same limiter
//  + retry semantics that the tool uses.  An optional `proxied()` helper is
//  kept for parity but is a no-op (returns the URL unchanged).
// ============================================================================

export const DEFAULT_TIMEOUT_MS = 15000;

/**
 * No-op on the server (no CORS proxy needed).  Kept so franchise.js /
 * auto-add-scraper.js can be ported line-for-line from the tool without
 * touching their fetch sites.
 */
export function proxied(url) {
  return url;
}

/**
 * fetch with an AbortController timeout. Identical to the tool's version.
 *
 * v24 FORCE STOP: an optional `shouldAbort` callback is polled every 100ms —
 * the moment it returns true the in-flight HTTP request is ABORTED at the
 * socket level and this rejects with Error("FORCE_STOP"). Without this, a
 * single slow request (AniList's fuzzy search can take 30s+) held the
 * serialized per-host limiter hostage and delayed a force stop by its full
 * duration, because queued tasks can only abort when they START.
 */
export async function fetchWithTimeout(url, opts = {}, timeout = DEFAULT_TIMEOUT_MS, shouldAbort = null) {
  // No abort hook — original behaviour.
  if (typeof shouldAbort !== "function") {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await fetch(url, { ...opts, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }
  // Abort-aware path: timeout + shouldAbort, whichever fires first.
  const controller = new AbortController();
  let abortedByStop = false;
  const timer = setTimeout(() => controller.abort(), timeout);
  const poll = setInterval(() => {
    let stop = false;
    try { stop = shouldAbort() === true; } catch { stop = false; }
    if (stop) {
      abortedByStop = true;
      controller.abort();
    }
  }, 100);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (err) {
    if (abortedByStop) throw new Error("FORCE_STOP");
    throw err;
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * v24 FORCE STOP: abort-aware sleep.
 *
 * The old `await sleep(backoff)` calls inside the AniList 429 backoff (up to
 * 90s) and the MegaPlay 429 backoff (up to 15s) were the single biggest reason
 * a force stop "didn't stop" — the abort flag was only checked BETWEEN sleeps,
 * so an in-flight backoff always ran to completion.
 *
 * abortableSleep polls the caller's `shouldAbort()` every 100ms and rejects
 * with Error("FORCE_STOP") the moment it flips true. Latency to abort is now
 * bounded at ~100ms regardless of how long the sleep was.
 */
export function abortableSleep(ms, shouldAbort) {
  if (typeof shouldAbort !== "function") return sleep(ms);
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      let aborted = false;
      try { aborted = shouldAbort() === true; } catch { aborted = false; }
      if (aborted) {
        clearInterval(timer);
        reject(new Error("FORCE_STOP"));
        return;
      }
      if (Date.now() - startedAt >= ms) {
        clearInterval(timer);
        resolve();
      }
    }, 100);
  });
}

/**
 * Serial per-host limiter.  Calls are chained one after another; minGapMs is
 * the minimum gap between the START of consecutive calls.  penalize(ms)
 * pushes the next-allowed-start time forward (used on 429 responses).
 *
 * Identical to the tool's createLimiter — TURBO MODE v2 uses minGapMs = 0
 * and relies entirely on penalize() being called when 429s arrive.
 *
 * v28 FORCE STOP: limit(fn, shouldAbort) — when a caller provides its abort
 * check, the PENALTY WAIT (up to 90s after an AniList 429) is abortable:
 * the moment shouldAbort() flips true the queued task rejects with
 * FORCE_STOP instead of sitting out the whole penalty window before its
 * own start-of-task abort check could fire. This is what kept workers
 * "alive" for 1-2 minutes after a force stop under heavy rate limiting.
 */
export function createLimiter(minGapMs) {
  let chain = Promise.resolve();
  let nextAllowed = 0;

  function penalize(ms) {
    const target = Date.now() + ms;
    if (target > nextAllowed) nextAllowed = target;
  }
  function nextAllowedAt() {
    return nextAllowed;
  }

  const limit = Object.assign(
    function limit(fn, shouldAbort = null) {
      const run = async () => {
        const wait = nextAllowed - Date.now();
        if (wait > 0) {
          if (typeof shouldAbort === "function") {
            await abortableSleep(wait, shouldAbort); // rejects FORCE_STOP on abort
          } else {
            await sleep(wait);
          }
        }
        nextAllowed = Date.now() + minGapMs;
        return fn();
      };
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    },
    { penalize, nextAllowedAt }
  );
  return limit;
}
