// ============================================================================
// v28 one-time banner backfill — repairs records whose banner column holds
// the PORTRAIT POSTER (the "blurry banner" root cause) by fetching the real
// AniList bannerImage. Additive only: no deletions, no overwrites of real
// banner art, users/settings/seasons untouched. Makes a VACUUM INTO backup
// before touching anything.
// ============================================================================
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const { createClient } = require(ROOT + "node_modules/@libsql/client");

const DB = "file:" + ROOT + "data.db";
const c = createClient({ url: DB });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function anilistBannerBatch(entries) {
  // entries: [{ key, by: "al"|"mal", id }] → Map(key → bannerImage)
  const out = new Map();
  if (entries.length === 0) return out;
  const aliases = entries
    .map((e) => `a${e.idx}: Media(${e.by === "mal" ? `idMal: ${e.id}` : `id: ${e.id}`}, type: ANIME) { bannerImage }`)
    .join("\n");
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query: `query { ${aliases} }`, variables: {} }),
  });
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`);
  const json = await res.json();
  for (const e of entries) {
    const banner = json?.data?.[`a${e.idx}`]?.bannerImage;
    if (banner) out.set(e.key, banner);
  }
  return out;
}

(async () => {
  // 1) Backup (VACUUM INTO — consistent snapshot even while the server runs).
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${ROOT}data.db.backup-${stamp}`;
  await c.execute({ sql: `VACUUM INTO '${backupPath}'` });
  console.log("backup written:", backupPath);

  // 2) Find offenders: banner === poster OR banner empty, with an id to query.
  const rows = await c.execute(`
    SELECT id, anilist_id, mal_id, title, poster, banner
    FROM animes
    WHERE (banner = '' OR banner = poster OR banner IS NULL)
      AND (anilist_id IS NOT NULL AND anilist_id != '' OR mal_id IS NOT NULL AND mal_id != '')
  `);
  const offenders = rows.rows.map((r) => ({
    dbId: String(r.id),
    anilistId: String(r.anilist_id || "").trim(),
    malId: String(r.mal_id || "").trim(),
    title: String(r.title || ""),
  }));
  console.log("records to repair:", offenders.length);

  // 3) Fetch real banner art in batches of 40.
  let repaired = 0, noArt = 0, failed = 0;
  for (let i = 0; i < offenders.length; i += 40) {
    const batch = offenders.slice(i, i + 40).map((o, j) => o.anilistId
      ? { idx: j, key: o.dbId, by: "al", id: Number(o.anilistId) }
      : { idx: j, key: o.dbId, by: "mal", id: Number(o.malId) });
    let banners = new Map();
    try {
      banners = await anilistBannerBatch(batch);
    } catch (e) {
      failed += batch.length;
      console.log("  batch failed:", e.message);
      await sleep(3000);
      continue;
    }
    for (const o of offenders.slice(i, i + 40)) {
      const banner = banners.get(o.dbId);
      if (banner) {
        await c.execute({ sql: "UPDATE animes SET banner = ?, updated_at = ? WHERE id = ?", args: [banner, new Date().toISOString(), o.dbId] });
        repaired++;
      } else {
        noArt++;
      }
    }
    console.log(`  progress: ${Math.min(i + 40, offenders.length)}/${offenders.length} (repaired ${repaired}, no art ${noArt})`);
    await sleep(1200); // stay gentle with AniList while the importer also runs
  }

  // 4) Verify.
  const after = await c.execute("SELECT COUNT(*) as c FROM animes WHERE banner != '' AND banner = poster");
  console.log(`\ndone: repaired=${repaired} noArtOnAniList=${noArt} failed=${failed}`);
  console.log("remaining banner=poster records:", after.rows[0].c, "(these have no AniList banner art at all — the poster fallback display applies)");
  process.exit(0);
})().catch((e) => { console.error("backfill crashed:", e); process.exit(1); });
