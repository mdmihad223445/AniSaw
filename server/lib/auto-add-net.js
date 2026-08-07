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
 * Serial per-host limiter.  Calls are chained one after another; minGapMs is
 * the minimum gap between the START of consecutive calls.  penalize(ms)
 * pushes the next-allowed-start time forward (used on 429 responses).
 *
 * Identical to the tool's createLimiter — TURBO MODE v2 uses minGapMs = 0
 * and relies entirely on penalize() being called when 429s arrive.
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
