# AniSaw — Safe Backup & Recovery Procedure (v26)

This document describes how to back up, verify, restore, and reconcile the
AniSaw database (`data.db`) without losing accounts, anime, or settings.

---

## 1. What is persisted, and where

| Data | Location |
|---|---|
| Entire application state (anime, users, sessions, devices, collections, news, sponsors, settings, ads/ai/discord/email config, ad logs, audit logs, unlocks, data version, DB identity) | **`data.db`** — a single SQLite file (WAL mode: `data.db-wal` / `data.db-shm` alongside it) |
| Default path | `<project>/data.db` — override with the `DB_PATH` environment variable |
| Sponsor images | `<project>/uploads/sponsors/<imageId>.<ext>` |
| Brand assets (favicon, logo, PWA icon) | `public/` + `dist/` (regular files) |

Everything else (code, frontend build) is stateless and replaceable.

## 2. Backup (cold, verified — recommended)

1. **Stop the server** (`docker compose stop anisaw-node` or stop the Node process). A stopped DB guarantees a consistent file.
2. **Copy** the database *and* its WAL sidecars if present:
   ```bash
   cp data.db data.db-wal data.db-shm /backup/dir/ 2>/dev/null || cp data.db /backup/dir/
   ```
   Also back up `uploads/` if sponsors are used.
3. **Verify the backup before relying on it**:
   ```bash
   sqlite3 /backup/dir/data.db "PRAGMA quick_check;"          # must print: ok
   sqlite3 /backup/dir/data.db "SELECT COUNT(*) FROM animes;" # note the count
   sqlite3 /backup/dir/data.db "SELECT COUNT(*) FROM users;"  # note the count
   ```
4. Record the counts + date. A backup without verified counts is not a backup.

### Hot backup (server running, WAL mode)
WAL mode allows copying while running, but the file alone may miss recent
commits. Prefer the SQLite backup command, which takes a consistent snapshot:
```bash
sqlite3 data.db ".backup '/backup/dir/data.db'"
```
(Or simply stop-copy-start — with the sizes this app handles, downtime is seconds.)

### Container deployments
The database lives on the `anisaw-data` volume mounted at `/app/data.db`:
```bash
docker compose exec anisaw-node sh -c "cp /app/data.db /tmp/"   # inside container
docker cp $(docker compose ps -q anisaw-node):/tmp/data.db ./backup-data.db
```
or back up the named volume from the host. **Do not** recreate the volume —
that is the "empty database after redeploy" failure mode, and v26's boot log
will now warn `DATABASE IDENTITY CHANGE DETECTED` if it happens.

## 3. Restore

1. Stop the server.
2. Replace the file: `cp /backup/dir/data.db data.db` (and remove stale
   `data.db-wal` / `data.db-shm` that belonged to the OLD database — a WAL
   from a different file corrupts the restore).
3. Restore sponsor images: `cp -r /backup/dir/uploads .` (merge, do not delete).
4. Start the server.
5. Verify:
   - `GET /api/health` → `200` with `"db":"reachable","schema":"valid"`
   - `GET /api/db/stats` → counts match your recorded backup counts
   - Log in with an existing account (sessions table was restored too — most
     users stay logged in without re-entering passwords).

## 4. Reconciling records damaged by the pre-v26 bugs

The historical bugs deleted whole rows (accounts/collections/news missing) or
resurrected rows (deleted anime back). After restoring a pre-incident backup:

- **Missing accounts**: they exist only in a newer backup, if one exists. The
  v26 register endpoint can recreate them (`POST /api/auth/register`), and
  admins can re-promote roles from the admin panel. Sessions are re-issued on
  next login — no manual session repair is needed or possible (tokens are
  random per login by design).
- **Resurrected anime** (deleted titles that came back): delete them via the
  admin "Delete Anime" button (`POST /api/anime/delete`, admin-gated). v26
  cache semantics guarantee they will not reappear.
- **Orphaned rows diagnostics (report only — the server never auto-deletes)**:
  ```bash
  sqlite3 data.db "SELECT id FROM anime_seasons WHERE anime_id NOT IN (SELECT id FROM animes);"
  sqlite3 data.db "SELECT id FROM user_sessions WHERE user_id NOT IN (SELECT id FROM users);"
  sqlite3 data.db "SELECT id FROM collections WHERE owner_id IS NOT NULL AND owner_id NOT IN (SELECT id FROM users);"
  ```
  With v26 running, new orphans should not appear (explicit deletion cleans
  dependents in the same transaction). Investigate any found rows manually
  before removing them.

## 5. Health checks (all read-only, never mutate data)

| Endpoint | Tells you |
|---|---|
| `GET /api/health` | process alive / db reachable / schema valid / importer state / dataVersion — `503` if the DB is broken |
| `GET /api/db/status` | live DB ping + latency |
| `GET /api/db/stats` | file size, per-table sizes, anime/user/episode counts |
| Server log | `[AniSaw] DB identity: file=data.db ... animes=N users=M` at every boot — compare across restarts; `DATABASE IDENTITY CHANGE DETECTED` = volume loss warning; `PRAGMA quick_check` failures = corruption warning |

## 6. Cloudflare / reverse-proxy checklist

- Do **not** create Cache Rules that match `/api/*` (Cloudflare's default does
  not cache JSON — keep it that way). v26 also sends `Cache-Control: no-store`
  on every API response.
- If you see HTML where JSON is expected (a challenge page), that is a
  Cloudflare interstitial, not app data — v26's frontend treats it as
  "unknown/temporarily unavailable" and never as empty data or a logout.

## 7. What v26 changed that affects recovery

- Saves are **atomic** — a failed save leaves the previous state intact; retry freely.
- Deletions are **explicit and authorized** — an old browser tab can no longer
  wipe records by saving a stale snapshot.
- A persistent `data_version` (in appmeta) powers conflict detection; the boot
  `db_identity` fingerprint detects volume loss.
- Deleted users' sessions die with them; expired/invalid sessions can never
  reach protected endpoints.
