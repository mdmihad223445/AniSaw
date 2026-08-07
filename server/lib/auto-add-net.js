// ============================================================================
//  auto-add-net.js
//  ---------------------------------------------------------------------------
//  Ported from the standalone "anime-site" tool's `src/lib/net.ts`, with
//  v18 TURBO upgrades.
//
//  Provides:
//    * fetchWithTimeout          - fetch + AbortController
//    * sleep                     - Promise setTimeout
//    * createLimiter             - serial per-host limiter (back-compat)
//    * createConcurrentLimiter   - N-slot concurrent limiter (v18 TURBO)
//
//  v18 CHANGE: The old createLimiter(minGapMs=0) was secretly SERIAL —
//  `chain = chain.then(run, run)` makes every call wait for the previous to
//  finish.  This meant `Promise.all([probe1, probe2, probe3])` actually ran
//  sequentially through the chain.  For MegaPlay probing (4 seasons × 13
//  checkpoints = 52 probes), this was the #1 wall-clock killer.
//
//  The new `createConcurrentLimiter(maxConcurrent, minGapMs)` allows up to
//  `maxConcurrent` requests in flight at the same time, while still
//  respecting the penalize() backoff for 429s.  This is what the AniList
//  and MegaPlay callers now use.
//
//  The original createLimiter is kept for back-compat (scraper.js still
//  imports it indirectly through auto-add-scraper.js — though that file
//  now uses createConcurrentLimiter too).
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
 * fetch with an AbortController timeout.  Identical to the tool's version.
 */
export async function fetchWithTimeout(url, opts = {}, timeout = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Serial per-host limiter (LEGACY — kept for back-compat).
 *
 * Calls are chained one after another; minGapMs is the minimum gap between
 * the START of consecutive calls.  penalize(ms) pushes the next-allowed-start
 * time forward (used on 429 responses).
 *
 * v18 WARNING: This is SERIAL.  For new code, use createConcurrentLimiter()
 * instead — it allows N parallel slots while still respecting penalize().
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
    function limit(fn) {
      const run = async () => {
        const wait = nextAllowed - Date.now();
        if (wait > 0) await sleep(wait);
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

/**
 * v18 TURBO: Concurrent limiter with N parallel slots.
 *
 * Allows up to `maxConcurrent` requests to run in flight at the same time.
 * When a 429 / 5xx arrives, call `penalize(ms)` — every slot waits `ms`
 * before its next request, which gives the upstream API time to recover
 * without forcing a full serial stall.
 *
 * This is the right limiter for hosts that can handle concurrent requests
 * (AniList handles ~5 concurrent fine in bursts; MegaPlay handles ~5–8).
 *
 * @param {number} maxConcurrent  Max requests in flight at once.
 * @param {number} minGapMs       Min gap between consecutive starts WITHIN a slot.
 *                                0 = no gap (rely on penalize() for 429s).
 */
export function createConcurrentLimiter(maxConcurrent, minGapMs = 0) {
  const max = Math.max(1, Number(maxConcurrent) || 1);
  let nextAllowed = 0;
  let active = 0;
  const waiters = [];

  function penalize(ms) {
    const target = Date.now() + ms;
    if (target > nextAllowed) nextAllowed = target;
    // Penalize doesn't preempt in-flight requests, but the NEXT dispatch
    // from any slot will honour the new nextAllowed.
  }
  function nextAllowedAt() {
    return nextAllowed;
  }

  function dispatch() {
    // If we have capacity AND there are waiters, dispatch the next one.
    while (active < max && waiters.length > 0) {
      const { resolve } = waiters.shift();
      active++;
      resolve();
    }
  }

  const limit = Object.assign(
    function limit(fn) {
      // Acquire a slot.
      const acquire = new Promise((resolve) => {
        if (active < max) {
          active++;
          resolve();
        } else {
          waiters.push({ resolve });
        }
      });

      return acquire.then(async () => {
        // Honour any active penalty (e.g. from a previous 429).
        const wait = nextAllowed - Date.now();
        if (wait > 0) await sleep(wait);
        nextAllowed = Date.now() + minGapMs;
        try {
          return await fn();
        } finally {
          active--;
          dispatch();
        }
      });
    },
    { penalize, nextAllowedAt }
  );
  return limit;
}
