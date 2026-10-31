import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Vite dev server config.
//
// In v14+, `npm run dev` starts BOTH the Node server (port 8080, API +
// data.db) AND Vite (port 5173, frontend hot-reload) via `concurrently`.
// Vite proxies every `/api/*` request to the Node server.
//
// If you start Vite alone (`npm run vite-dev`), every API call will fail
// with ECONNREFUSED — that means the Node server is not running. Use
// `npm run dev` to start both at once.
export default defineConfig({
  plugins: [react()],
  // v27.2 PERFORMANCE: vendor libraries get their own cacheable chunks so a
  // site update only re-downloads the app code that actually changed. The
  // route pages themselves are split via React.lazy in src/App.tsx.
  // (hls.js is deliberately NOT listed — the watch page embeds an external
  // player iframe, so hls.js is tree-shaken out of the bundle entirely.)
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom"],
          "vendor-editor": ["cropperjs", "gifenc", "gifuct-js"],
          "vendor-qr": ["qrcode", "qrcode.react", "otplib"],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8080",
        changeOrigin: true,
        // Retry on ECONNREFUSED so the very first API calls (fired while
        // the Node server is still booting) don't show a hard error in the
        // browser console. Vite will retry for ~5 seconds before giving up.
        configure: (proxy) => {
          proxy.on("error", (err, req, res) => {
            if (err.code === "ECONNREFUSED") {
              if (res && !res.headersSent && typeof res.writeHead === "function") {
                res.writeHead(503, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                  ok: false,
                  error: "Node server (port 8080) is not running yet. If you started Vite alone, run `npm run dev` instead to start both Vite and the Node server together. If you already ran `npm run dev`, the Node server is still booting — refresh the page in a few seconds."
                }));
              }
            } else {
              console.warn("[vite proxy] error:", err.message);
            }
          });
        }
      },
      // Sponsor images (and any other uploaded assets) live on the Node
      // server under /uploads/.  Without this proxy entry, Vite would
      // serve the SPA index.html for /uploads/* requests in dev mode,
      // which means sponsor posters would appear broken (the <img> would
      // load HTML instead of the actual image bytes).  In production
      // (npm start) this isn't needed because the Node server serves
      // everything from one port.
      "/uploads": {
        target: "http://127.0.0.1:8080",
        changeOrigin: true,
      }
    }
  }
});
