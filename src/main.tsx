import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

// v15: Service worker registration with aggressive automatic updates.
//
// Update flow:
//   1. On page load, register sw.js with `updateViaCache: 'none'` so the
//      browser always fetches sw.js from the network (never a stale cache).
//   2. When a new SW is installed (because sw.js changed), it calls
//      self.skipWaiting() — we detect this via the `updatefound` event and
//      also postMessage("SKIP_WAITING") to be safe.
//   3. When the new SW takes over (controllerchange), we reload the page
//      once so the user sees the new UI.
//   4. We call registration.update() every 60 minutes AND on every
//      visibilitychange (when the user tabs back to the app). This means
//      the SW re-checks for updates frequently — any deploy propagates to
//      all open tabs within minutes.
//
// This is the "PWA updates whenever the website updates" guarantee.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((registration) => {
        // Listen for new SW installations.
        registration.addEventListener("updatefound", () => {
          const newWorker = registration.installing;
          if (!newWorker) return;
          newWorker.addEventListener("statechange", () => {
            // When the new SW is installed and waiting, force it to activate.
            if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
              newWorker.postMessage("SKIP_WAITING");
            }
          });
        });

        // Periodically check for updates (every 60 minutes). This ensures
        // that even long-running tabs (someone leaving the site open
        // overnight) pick up new deploys without a manual refresh.
        setInterval(() => {
          registration.update().catch(() => undefined);
        }, 60 * 60 * 1000);

        // Also check for updates when the user tabs back to the app.
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") {
            registration.update().catch(() => undefined);
          }
        });
      })
      .catch((err) => {
        console.warn("[PWA] Service worker registration failed:", err);
      });

    // When the new SW takes over (controllerchange), reload the page once
    // so the user gets the new assets. We guard against the infinite-reload
    // loop by setting a flag.
    let refreshing = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (refreshing) return;
      refreshing = true;
      window.location.reload();
    });
  });
}
