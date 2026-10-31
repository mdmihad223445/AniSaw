// =============================================================================
//  AniSaw automated test suite — tests/helpers.mjs
// -----------------------------------------------------------------------------
//  Shared helpers: every test file gets a DISPOSABLE temp database (mkdtemp)
//  and a freshly-initialised schema identical to the production one (imported
//  from server/lib/schema.js — single source of truth). No test ever touches
//  the production data.db. Run with:  npm test   (node --test tests/)
// =============================================================================

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { fileURLToPath } from "node:url";
import { initSchema } from "../server/lib/schema.js";
import { invalidateWriteSigs } from "../server/lib/persistence.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.resolve(__dirname, "..");

export async function makeTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "anisaw-test-"));
  const dbFile = path.join(dir, "data.db");
  const client = createClient({ url: `file:${dbFile}` });
  await initSchema(client);
  // The skip-unchanged signature maps are process-global (in production one
  // process owns exactly one database). Each test database must start with
  // a clean slate so rows from a previous test's DB are not considered
  // "already written" here.
  invalidateWriteSigs();
  return { client, dbFile, dir };
}

export async function cleanupTempDb(ctx) {
  try { ctx.client.close(); } catch { /* ignore */ }
  await rm(ctx.dir, { recursive: true, force: true }).catch(() => {});
}
