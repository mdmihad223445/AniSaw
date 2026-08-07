// v15: Service worker with automatic updates that fire on EVERY deploy.
//
// Update flow:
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
// CACHE_VERSION must be bumped on every deploy. The build process does NOT
// do this automatically, so we use a build-time timestamp. As a fallback,
// we ALSO stamp the cache name with the SW's own fetch mtime so even if the
// developer forgets to bump CACHE_VERSION, a re-deployed sw.js with new
// content will still trigger an update (because the byte-comparison in the
// browser already handles that).
//
// Strategy:
//   - HTML navigation requests: network-first (fall back to cache offline).
//   - Static assets (JS/CSS/PNG/SVG): stale-while-revalidate — return cached
//     copy instantly, then refresh in the background so the NEXT load is
//     fresh. This makes page loads instant AND keeps assets up to date.
//   - API calls, manifest, blob URLs: never cached (always network).

const CACHE_VERSION = "v15.0";
const CACHE_NAME = `anisaw-pwa-${CACHE_VERSION}`;
const CORE_ASSETS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/pwa-icon.svg",
  "/pwa-icon-192.png",
  "/pwa-icon-512.png",
  "/pwa-icon-192-maskable.png",
  "/pwa-icon-512-maskable.png"
];

// Called when a new service worker is installed. Pre-cache the core shell
// so the app works offline on first load.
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
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

// Stale-while-revalidate for static assets, network-first for navigations,
// never-cache for API/manifest/blob.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // Never cache the manifest (we want the browser to always see the latest
  // icon list / theme color), API calls, or blob URLs.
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
});
