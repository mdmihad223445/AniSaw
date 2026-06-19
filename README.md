# Anisaw - Turso Edition

All anime, user, and site data is now stored in **Turso (libSQL)**.
LocalStorage, MongoDB, and the local `database.db` file have been completely removed.

## Quick start

```bash
npm install
npm run build
npm run node      # starts the Node server on port 8080
```

Then open http://127.0.0.1:8080, log in as founder, and go to
**Admin -> Database** to paste your Turso URL + token.

## Getting a Turso URL + token

1. Create a free account at https://turso.tech
2. Install the CLI: `brew install tursodatabase/tap/turso` (or `curl`)
3. Create a database:
   ```bash
   turso db create anisaw
   turso db show anisaw --url     # -> libsql://anisaw-<your-org>.turso.io
   turso db tokens create anisaw  # -> eyJhbGciOi...
   ```
4. Paste the URL and token into Admin -> Database.

## Changing the database anytime

You can swap databases from the admin UI:
1. Open Admin -> Database
2. Paste a new Turso URL (and optionally a new token)
3. Click **Save and Test Connection**
4. The server reconnects to the new Turso instance immediately, no restart needed.

You can also pre-configure via environment variables (handy for Docker):
```bash
TURSO_URL=libsql://anisaw-your-org.turso.io
TURSO_TOKEN=eyJhbGciOi...
TURSO_QUOTA_BYTES=1073741824   # optional, default 1 GB
```

## Status dot

A green pulsing dot appears in:
- Admin -> Dashboard (top-right pill)
- Admin -> Database (next to the title)

When the connection is lost, the dot turns red and shows the error.
The status is polled every 2-3 seconds.

## Storage stats (100% accurate)

Admin -> Database shows:
- **Used data** - actual bytes stored in Turso, displayed in MB
- **Available data** - total quota minus used, displayed in MB
- **Total data** - your configured quota, displayed in MB
- **Anime data** - bytes of `{animes, collections}`, displayed in MB
- **User data** - bytes of `{users, unlocks}`, displayed in MB
- **Site data** - bytes of everything else (settings, ads, discord, email, news, audit logs, api keys, etc.), displayed in MB

Sizes are measured from the actual JSON in Turso, not estimated. The stats
refresh every 2 seconds automatically.

### Turso plan selector

The quota auto-sets from your Turso plan:
- **Free** = 5 GB total
- **Developer** = 9 GB total
- **Scaler** = 24 GB total
- **Pro** = 50 GB total

Switching the plan dropdown in Admin -> Database immediately updates the quota
and the "Available data" metric. You can still pick `Custom` if you have an
override.

## API endpoints (server)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/db/status` | `{ connected, latencyMs, error }` - drives the green/red dot |
| GET | `/api/db/stats` | Full storage breakdown - used/available/total/per-section |
| GET | `/api/db/config` | Current Turso URL + quota (token is masked, never leaked) |
| POST | `/api/db/config` | Update Turso URL/token/quota; tests connection on save |
| GET | `/api/data` | Read full app data from Turso |
| POST | `/api/data` | Write full app data to Turso |

## File layout

```
server/index.js          # Node server, Turso-only
turso-config.json        # Auto-generated; stores URL + token + quota locally
                          # (only connection config; NO app data)
src/types.ts             # DatabaseConfig type (tursoUrl, tursoToken, totalQuotaBytes)
src/storage.ts           # Frontend data layer; talks only to /api/data
src/App.tsx              # DatabaseAdmin component with status dot + live stats
```
