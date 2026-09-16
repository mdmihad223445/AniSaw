// Smoke test: verify data.db is actually empty after /api/auto-add/clear-library
import { createClient } from "@libsql/client";
import path from "node:path";

const dbFile = path.resolve(process.argv[2] || "./data.db");
const c = createClient({ url: `file:${dbFile}` });

const r1 = await c.execute("SELECT COUNT(*) AS n FROM animes");
const r2 = await c.execute("SELECT COUNT(*) AS n FROM anime_seasons");
console.log(`DB file: ${dbFile}`);
console.log(`animes row count:        ${r1.rows[0].n}`);
console.log(`anime_seasons row count: ${r2.rows[0].n}`);

const r3 = await c.execute("SELECT id, title FROM animes LIMIT 10");
if (r3.rows.length > 0) {
  console.log("--- leftover anime (BUG!) ---");
  for (const row of r3.rows) console.log(`  ${row.id}  ${row.title}`);
} else {
  console.log("OK — animes table is truly empty.");
}
