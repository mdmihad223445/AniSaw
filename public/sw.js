// v13.1: Service worker with automatic updates.
// - Versioned cache name: bump the version on every deploy to trigger update.
// - skipWaiting() + clients.claim() so the new SW activates immediately.
// - Network-first strategy for HTML/JS/CSS so users always get the latest UI.
// - The frontend (main.tsx) listens for controllerchange and auto-reloads.

const CACHE_VERSION = "v13.1";
const CACHE_NAME = `anisaw-pwa-${CACHE_VERSION}`;
const CORE_ASSETS = ["/", "/pwa-icon.svg"];

// Called when a new service worker is installed.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS).catch(() => undefined))
  );
  // Take over from the old SW immediately — don't wait for the old one to die.
  self.skipWaiting();
});

// Called when a new service worker activates.
// Delete ALL old caches so the user gets the new assets.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  // Claim all open clients so they use the new SW immediately.
  self.clients.claim();
});

// Network-first strategy: try network, fall back to cache.
// This ensures users always get the latest version when online, but can still
// use the app offline.
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // Never cache the manifest, API calls, or blob URLs.
  if (
    url.pathname.endsWith("manifest.webmanifest") ||
    url.protocol === "blob:" ||
    url.pathname.startsWith("/api/")
  ) {
    event.respondWith(fetch(event.request, { cache: "no-store" }));
    return;
  }

  event.respondWith(
    fetch(event.request, { cache: "no-store" })
      .then((response) => {
        // Cache a copy for offline use.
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
});

// Listen for messages from the frontend (e.g. "SKIP_WAITING" to force update).
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});
