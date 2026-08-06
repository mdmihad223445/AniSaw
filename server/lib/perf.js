// ============================================================================
//  perf.js  —  Performance infrastructure for the Auto Add Anime pipeline
//  ---------------------------------------------------------------------------
//  This module provides three primitives that the rest of the importer uses
//  to go as fast as possible WITHOUT changing what gets imported:
//
//    1. ttlCache()       — a Map with per-entry expiry. Used to memoize
//                          AniList + MegaPlay responses so we never re-fetch
//                          the same MAL ID twice in one run.
//
//    2. tokenBucket()    — a token-bucket rate limiter. Replaces the old
//                          serialized promise-chain limiter. Allows short
//                          PARALLEL BURSTS (e.g. 5 concurrent AniList
//                          requests) while still respecting the long-term
//                          rate budget. Roughly 3-5× faster than a strict
//                          "one-at-a-time" queue.
//
//    3. workerPool()     — a fixed-size pool of concurrent workers that
//                          drain a shared queue. Used to import multiple
//                          franchises in parallel (default 3 workers).
//
//    4. setupHttpKeepAlive() — configures undici's global dispatcher (if
//                          available) for HTTP keep-alive + connection
//                          pooling. Cuts ~100ms per request on TLS reuse.
//
//    5. hashSignature()  — stable hash of an object's keys+values, used
//                          for the "skip unchanged anime" optimization.
//
//  Nothing here changes WHAT data is fetched — only HOW FAST.
// ============================================================================

// ---------------------------------------------------------------------------
// 1. TTL cache
// ---------------------------------------------------------------------------

/**
 * A Map where each entry has a TTL. After `ttlMs`, the entry is considered
 * stale and `get()` returns undefined. Stale entries are lazily evicted on
 * `get()` and proactively evicted every `sweepIntervalMs` (default 60s).
 *
 * Used to memoize:
 *   - AniList Media responses (key = `anilist:mal:${malId}` or `anilist:id:${id}`)
 *   - MegaPlay probe results (key = `megaplay:mal:${malId}:${lang}`)
 *   - MegaPlay episode-count probes (key = `megaplay:count:mal:${malId}:${lang}`)
 *
 * All caches default to 1 hour TTL — long enough to cover a full import
 * run, short enough to pick up AniList edits eventually.
 */
export function ttlCache({ ttlMs = 60 * 60 * 1000, sweepIntervalMs = 60 * 1000 } = {}) {
  const store = new Map(); // key -> { value, expiresAt }
  let sweepTimer = null;

  function sweep() {
    const now = Date.now();
    for (const [k, v] of store) {
      if (v.expiresAt <= now) store.delete(k);
    }
  }

  function startSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(sweep, sweepIntervalMs);
    if (sweepTimer.unref) sweepTimer.unref(); // don't keep Node alive
  }

  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key, value, customTtlMs) {
      store.set(key, { value, expiresAt: Date.now() + (customTtlMs || ttlMs) });
      startSweep();
    },
    has(key) {
      const entry = store.get(key);
      if (!entry) return false;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return false;
      }
      return true;
    },
    delete(key) { return store.delete(key); },
    clear() { store.clear(); },
    size() { return store.size; },
    keys() {
      const now = Date.now();
      const out = [];
      for (const [k, v] of store) if (v.expiresAt > now) out.push(k);
      return out;
    },
    // Get-or-set: fetcher is only called on cache miss. Concurrent callers
    // share the same in-flight promise (de-dupes simultaneous requests).
    async getOrSet(key, fetcher, customTtlMs) {
      const existing = this.get(key);
      if (existing !== undefined) return existing;
      // Check if there's already an in-flight promise for this key.
      const inflightKey = `__inflight__${key}`;
      const inflight = store.get(inflightKey);
      if (inflight && inflight.expiresAt > Date.now()) {
        return inflight.value; // a promise — awaiting it de-dupes the call
      }
      const p = (async () => {
        try {
          const v = await fetcher();
          this.set(key, v, customTtlMs);
          return v;
        } finally {
          store.delete(inflightKey);
        }
      })();
      store.set(inflightKey, { value: p, expiresAt: Date.now() + 60 * 1000 });
      startSweep();
      return p;
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Token bucket rate limiter
// ---------------------------------------------------------------------------

/**
 * A token-bucket limiter. Tokens refill at `refillPerMs` (i.e. 1 token per
 * `refillIntervalMs`). The bucket starts with `capacity` tokens and can
 * never hold more. Each `await limit(fn)` consumes 1 token.
 *
 * Compared to the old serialized promise-chain limiter (one request at a
 * time, with a fixed gap), a token bucket allows short PARALLEL BURSTS:
 * if the bucket has 5 tokens, 5 concurrent requests fire instantly, then
 * the 6th waits ~`refillIntervalMs` for a token to refill.
 *
 * For AniList (90 req/min budget = 1 token per 666ms), a bucket of
 * capacity=5 + refillIntervalMs=666 means:
 *   - First 5 requests fire instantly (burst)
 *   - Then 1 new request every ~666ms (steady state)
 *   - Effective rate: 90 req/min (matches the limit exactly)
 *
 * `penalize(ms)` pushes the refill clock forward (used on 429 responses).
 */
export function tokenBucket({ capacity = 5, refillIntervalMs = 666 } = {}) {
  let tokens = capacity;
  let lastRefillAt = Date.now();
  const waiters = []; // queue of { resolve, tokensNeeded }

  function refill() {
    const now = Date.now();
    const elapsed = now - lastRefillAt;
    if (elapsed < refillIntervalMs) return;
    const newTokens = Math.floor(elapsed / refillIntervalMs);
    if (newTokens > 0) {
      tokens = Math.min(capacity, tokens + newTokens);
      lastRefillAt += newTokens * refillIntervalMs;
    }
  }

  function dispatch() {
    while (waiters.length > 0 && tokens > 0) {
      const w = waiters.shift();
      tokens -= 1;
      w.resolve();
    }
  }

  function penalize(ms) {
    // Push the refill clock back by `ms` — effectively pauses token
    // regeneration. Existing tokens stay (we don't punish past success).
    lastRefillAt += ms;
  }

  function waitForToken() {
    refill();
    if (tokens > 0) {
      tokens -= 1;
      return Promise.resolve();
    }
    // Compute time until next token.
    const msUntilNext = refillIntervalMs - (Date.now() - lastRefillAt);
    return new Promise((resolve) => {
      waiters.push({ resolve });
      setTimeout(() => {
        refill();
        dispatch();
      }, Math.max(10, msUntilNext));
    });
  }

  return Object.assign(
    async function limit(fn) {
      await waitForToken();
      try {
        return await fn();
      } finally {
        // After a request completes, opportunistically refill + dispatch
        // any waiters whose tokens have become available.
        refill();
        dispatch();
      }
    },
    {
      penalize,
      tokensAvailable() { refill(); return tokens; },
      capacity,
      refillIntervalMs,
    }
  );
}

// ---------------------------------------------------------------------------
// 3. Worker pool
// ---------------------------------------------------------------------------

/**
 * A fixed-size pool of concurrent workers that drain a shared queue.
 *
 * Usage:
 *   const pool = workerPool({ size: 3 });
 *   for (const item of items) pool.submit(async () => { await work(item); });
 *   await pool.drain(); // wait for all to finish
 *
 * - `size` defaults to 3 — a sweet spot for I/O-bound work that hits
 *   rate-limited APIs. Going higher risks 429 storms.
 * - If a task throws, the error is captured and returned in `drain()`'s
 *   errors array (the pool keeps running — one failure doesn't stop
 *   the others).
 * - `drain()` resolves when the queue is empty AND all workers are idle.
 */
export function workerPool({ size = 3 } = {}) {
  const queue = [];
  const errors = [];
  let active = 0;
  let resolveDrain = null;

  function maybeDone() {
    if (active === 0 && queue.length === 0 && resolveDrain) {
      const r = resolveDrain;
      resolveDrain = null;
      r();
    }
  }

  function next() {
    while (active < size && queue.length > 0) {
      const task = queue.shift();
      active++;
      Promise.resolve()
        .then(() => task.fn())
        .then(
          (v) => { task.resolve(v); },
          (e) => { errors.push(e); task.resolve(undefined); }
        )
        .finally(() => {
          active--;
          next();
          maybeDone();
        });
    }
  }

  return {
    submit(fn) {
      return new Promise((resolve) => {
        queue.push({ fn, resolve });
        next();
      });
    },
    drain() {
      return new Promise((resolve) => {
        if (active === 0 && queue.length === 0) return resolve();
        resolveDrain = resolve;
      }).then(() => errors);
    },
    pending() { return queue.length; },
    active() { return active; },
    size,
  };
}

// ---------------------------------------------------------------------------
// 4. HTTP keep-alive via undici global dispatcher
// ---------------------------------------------------------------------------

let _httpKeepAliveSetup = false;

/**
 * Configure Node.js's global fetch dispatcher for HTTP keep-alive +
 * connection pooling. Idempotent — safe to call multiple times.
 *
 * Native Node fetch (undici under the hood) already does keep-alive by
 * default, but with conservative connection limits. We bump:
 *   - connections per origin: 100 (default ~5)
 *   - keepAliveTimeout: 30s
 *   - pipelining: 1 (safe default)
 *
 * If undici isn't importable (rare on Node 16-), this is a no-op and the
 * default dispatcher is used. Native fetch in Node 18+ always has
 * keep-alive on.
 */
export function setupHttpKeepAlive() {
  if (_httpKeepAliveSetup) return;
  _httpKeepAliveSetup = true;
  try {
    // Try dynamic import — works on Node 18+ where undici is bundled.
    import("undici").then(({ setGlobalDispatcher, Agent }) => {
      setGlobalDispatcher(new Agent({
        keepAliveTimeout: 30 * 1000,
        keepAliveMaxTimeout: 60 * 1000,
        connections: 100,
        pipelining: 1,
      }));
      console.log("[perf] HTTP keep-alive + connection pooling enabled (undici)");
    }).catch(() => {
      console.log("[perf] undici not available — using native fetch defaults");
    });
  } catch {
    console.log("[perf] undici import failed — using native fetch defaults");
  }
}

// ---------------------------------------------------------------------------
// 5. Stable hash signature (for "skip unchanged anime" optimization)
// ---------------------------------------------------------------------------

/**
 * Produce a stable string hash of an object's keys + values, suitable for
 * detecting "has this franchise's MAL ID list changed since last import?".
 *
 * Not cryptographic — uses FNV-1a (32-bit). Fast and collision-resistant
 * enough for change detection.
 */
export function hashSignature(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h.toString(16);
}

// ---------------------------------------------------------------------------
// 6. Convenience: sleep
// ---------------------------------------------------------------------------

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
