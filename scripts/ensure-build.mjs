// =============================================================================
//  ensure-build.mjs
// -----------------------------------------------------------------------------
//  Runs automatically before `npm start` (via the "prestart" script).
//
//  Purpose:
//    `npm start` runs only the Node server on port 8080. The Node server
//    serves the built frontend from `dist/`. If `dist/` is missing (e.g.
//    fresh clone, or after `rm -rf dist`), the server would return HTTP 503
//    with a "frontend not built" error.
//
//  This script prevents that by:
//    1. Checking if `dist/index.html` exists.
//    2. If yes → do nothing, let `npm start` proceed.
//    3. If no  → run `npm run build` automatically, so the user can run
//                `npm start` on a fresh checkout without remembering to
//                build first.
//
//  Skip with:  SKIP_BUILD=1 npm start
// =============================================================================

import { existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distIndex = path.join(root, "dist", "index.html");

if (process.env.SKIP_BUILD === "1") {
  console.log("[prestart] SKIP_BUILD=1 set, skipping build check.");
  process.exit(0);
}

function isFresh() {
  if (!existsSync(distIndex)) return true;
  try {
    const srcHtml = path.join(root, "index.html");
    if (!existsSync(srcHtml)) return false;
    return statSync(srcHtml).mtimeMs > statSync(distIndex).mtimeMs;
  } catch {
    return false;
  }
}

if (!isFresh()) {
  console.log("[prestart] dist/ is up to date, skipping build.");
  process.exit(0);
}

console.log("[prestart] dist/ missing or stale — running `npm run build`...");
const result = spawnSync("npm", ["run", "build"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (result.status !== 0) {
  console.error("[prestart] Build failed. Run `npm run build` manually to see the error.");
  process.exit(result.status ?? 1);
}

console.log("[prestart] Build complete. Starting server on port 8080...");
