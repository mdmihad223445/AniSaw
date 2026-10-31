// =============================================================================
//  run-dev-server.mjs
// -----------------------------------------------------------------------------
//  Tiny wrapper that sets ANISAW_DEV=1 and then runs `node server/index.js`.
//  Used by the "node-dev" npm script, which is in turn called by "dev" via
//  concurrently. This lets the server print a dev-mode-specific banner
//  (mentioning port 5173) without needing cross-env or any new dependency.
// =============================================================================

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, "..", "server", "index.js");

const child = spawn(process.execPath, [serverPath, ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, ANISAW_DEV: "1" },
});

child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => child.kill(sig));
}
