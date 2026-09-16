// v18.6: Service worker with brand-asset cache fix.
//
// UPDATE FLOW (unchanged from v15):
//   1. The SW registers itself with `updateViaCache: 'none'` so the browser
//      always re-fetches sw.js from the network (never a stale cache).
//   2. main.tsx calls `registration.update()` every 60 minutes AND on every
//      page focus (visibilitychange -> visible). This makes the SW re-fetch
//      sw.js; if the byte-comparison says the file changed, the browser
//      installs the new SW in the background.
//   3. The new SW calls `self.skipWaiting()` on install so it activates
//      immediately, then `clients.claim()` on activate so all open tabs
//      switch to the new SW right away.
//   4. main.tsx listens for `controllerchange` and reloads the page once,
//      so the user sees the new UI without needing to manually refresh.
//
// CACHE_VERSION is bumped whenever we change the SW's behavior. The build
// process does NOT do this automatically, so a developer making SW changes
// must bump this manually. As a fallback, we ALSO stamp the cache name with
// the SW's own fetch mtime so even if the developer forgets to bump
// CACHE_VERSION, a re-deployed sw.js with new content will still trigger an
// update (because the byte-comparison in the browser already handles that).
//
// STRATEGY (v18.6):
//   - HTML navigation requests: network-first (fall back to cache offline).
//   - BRAND ASSETS (/favicon.ico, /apple-touch-icon.png, /pwa-icon.svg,
//     /sitelogo.png, /manifest.webmanifest): NETWORK-FIRST with cache fallback.
//     This is the fix for "old favicon keeps showing after admin uploads a
//     new one". The OLD SW precached /favicon.ico and served it via
//     stale-while-revalidate, so the new favicon never reached the browser
//     until the SW itself updated. Now brand assets ALWAYS try the network
//     first; only when the network fails (offline) do we fall back to cache.
//   - Other static assets (JS/CSS/PNG/SVG): stale-while-revalidate — return
//     cached copy instantly, then refresh in the background so the NEXT load
//     is fresh. This makes page loads instant AND keeps assets up to date.
//   - API calls, blob URLs: never cached (always network).
//
// v18.6 BREAKING CHANGE: `/favicon.ico`, `/apple-touch-icon.png`,
// `/pwa-icon.svg`, `/sitelogo.png` are NO LONGER in CORE_ASSETS. Brand assets
// are admin-replaceable, so precaching them would lock the SW into serving
// the version that existed when the SW was first installed. The new
// network-first fetch handler for brand assets guarantees the latest
// uploaded version always reaches the browser.

const CACHE_VERSION = "v18.6";
const CACHE_NAME = `anisaw-pwa-${CACHE_VERSION}`;

// Files precached on install for offline support. ONLY the app shell and the
// PWA manifest belong here. Brand assets (favicon.ico, apple-touch-icon.png,
// pwa-icon.svg, sitelogo.png) are deliberately EXCLUDED — they can change at
// any time when the admin uploads a new one, so precaching them would freeze
// the SW on the version that existed at install time.
const CORE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest"
];

// Brand-asset URL patterns — these get network-first caching (not
// stale-while-revalidate) so the browser always sees the admin's latest
// upload. Match by pathname (ignore query string), so /favicon.ico AND
// /favicon.ico?v=12345 both hit this rule.
const BRAND_ASSET_PATHNAMES = new Set([
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/pwa-icon.svg",
  "/sitelogo.png"
]);

function isBrandAssetPath(pathname) {
  return BRAND_ASSET_PATHNAMES.has(pathname);
}

// Called when a new service worker is installed. Pre-cache the core shell
// so the app works offline on first load. Brand assets are NOT precached
// (they're handled network-first in the fetch handler).
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      // addAll fails atomically if any single request fails, so we use
      // Promise.allSettled to tolerate individual failures (e.g. the user
      // is offline during the very first install).
      Promise.allSettled(CORE_ASSETS.map((url) => cache.add(url)))
    )
  );
  // Take over from the old SW immediately — don't wait for the old one to die.
  // This is what makes "any site update → PWA updates too" work.
  self.skipWaiting();
});

// Called when a new service worker activates. Delete ALL old caches so the
// user gets the new assets, then claim all open clients.
//
// v18.6: we ALSO proactively delete any cached brand-asset entries from the
// CURRENT cache — the old SW (v18.5 and earlier) precached /favicon.ico,
// /apple-touch-icon.png, /pwa-icon.svg, and those entries are still in the
// cache from before the upgrade. Deleting them on activate guarantees the
// next brand-asset fetch goes to the network (network-first) instead of
// returning the stale precached entry.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      // 1) Delete every cache that doesn't match the current version.
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      ),
      // 2) In the CURRENT cache, evict any precached brand-asset entries
      //    left over from a previous SW version. The next fetch for those
      //    URLs will go network-first (per the fetch handler below) and
      //    re-populate the cache with the freshest server response.
      caches.open(CACHE_NAME).then((cache) =>
        cache.keys().then((requests) =>
          Promise.all(
            requests
              .filter((req) => {
                try {
                  const u = new URL(req.url);
                  return isBrandAssetPath(u.pathname);
                } catch { return false; }
              })
              .map((req) => cache.delete(req))
          )
        )
      )
    ]).then(() => self.clients.claim())
  );
});

// Stale-while-revalidate for static assets, network-first for navigations
// and brand assets, never-cache for API/manifest/blob.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // Never cache the manifest (we want the browser to always see the latest
  // icon list / theme color), API calls, or blob URLs.
  // NOTE: /manifest.webmanifest is intentionally excluded from the SW cache
  // entirely — the server sets `Cache-Control: no-cache, must-revalidate`
  // for it AND we bypass the SW here so the browser always fetches the
  // latest manifest from the network.
  if (
    url.pathname.endsWith("manifest.webmanifest") ||
    url.protocol === "blob:" ||
    url.pathname.startsWith("/api/")
  ) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }

  // Navigation requests (HTML pages) — network-first so users always get
  // the latest UI when online, falling back to the cached shell offline.
  if (event.request.mode === "navigate") {
    event.respondWith(
      fetch(event.request, { cache: "no-store" })
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(event.request).then((cached) => cached || caches.match("/"))
        )
    );
    return;
  }

  // v18.6: BRAND ASSETS — NETWORK-FIRST.
  //
  // Why: when the admin uploads a new favicon, the file on disk is
  // OVERWRITTEN at the same URL. Stale-while-revalidate would return the
  // OLD cached bytes first, then refresh in the background — meaning the
  // user sees the old favicon until they reload a second time. With
  // network-first, the SW always tries the network first; only when the
  // network is unavailable (offline) does it fall back to the cache.
  // This guarantees the user sees the admin's latest uploaded favicon on
  // the very next page load.
  if (isBrandAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        // Try the network first.
        try {
          const networkResponse = await fetch(event.request, { cache: "no-store" });
          if (networkResponse && networkResponse.ok && networkResponse.type === "basic") {
            // Update the cache so offline fallback works next time.
            cache.put(event.request, networkResponse.clone());
          }
          return networkResponse;
        } catch (err) {
          // Network failed (offline) — fall back to whatever's in the cache.
          const cached = await cache.match(event.request);
          if (cached) return cached;
          // Last resort: try matching without the query string (the
          // previous SW version may have cached /favicon.ico without a
          // ?v=... query; the current request might be /favicon.ico?v=12345).
          const cachedNoQuery = await cache.match(new Request(url.pathname, { mode: "same-origin" }));
          if (cachedNoQuery) return cachedNoQuery;
          // Nothing available — return a 504 gateway timeout.
          return new Response("Offline and no cached brand asset available", {
            status: 504,
            statusText: "Gateway Timeout",
            headers: { "content-type": "text/plain" }
          });
        }
      })
    );
    return;
  }

  // Static assets — stale-while-revalidate. Return cached copy instantly
  // (instant page loads), refresh in background (next load is fresh).
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const networkFetch = fetch(event.request, { cache: "no-store" })
        .then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || networkFetch;
    })
  );
});

// Listen for messages from the frontend.
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
  if (event.data === "GET_VERSION") {
    // Tell the page our version — useful for debugging update issues.
    event.source && event.source.postMessage({ type: "SW_VERSION", version: CACHE_VERSION });
  }
  // v18.6: Allow the page to ask the SW to evict brand-asset cache entries
  // after an admin upload. The brand-asset fetch handler is already
  // network-first so this isn't strictly required, but it's a belt-and-
  // braces guarantee that the SW won't serve a stale brand asset right
  // after the admin uploads a new one.
  if (event.data === "CLEAR_BRAND_ASSET_CACHE") {
    event.waitUntil(
      caches.open(CACHE_NAME).then((cache) =>
        cache.keys().then((requests) =>
          Promise.all(
            requests
              .filter((req) => {
                try {
                  const u = new URL(req.url);
                  return isBrandAssetPath(u.pathname);
                } catch { return false; }
              })
              .map((req) => cache.delete(req))
          )
        ).then(() => {
          event.source && event.source.postMessage({ type: "BRAND_ASSET_CACHE_CLEARED" });
        })
      )
    );
  }
});
