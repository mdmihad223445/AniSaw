# AniSaw v26 — Complete Bug-Fix Report

**Scope:** database integrity, data loss, authentication, Auto Add Anime state synchronization, and performance.
**Method:** full repository audit → root-cause fixes in the existing source → automated end-to-end tests → production build.
**Test result: 21 / 21 automated tests PASS** (`npm test`). Build: `tsc && vite build` — **PASS** (dist rebuilt).

---

## 1. Bugs confirmed BEFORE fixing

| # | Bug | Severity | Location |
|---|-----|----------|----------|
| 1 | Failed DB reads appeared as **empty data** (`.catch(() => ({ rows: [{ c: 0 }] }))` on every COUNT) — a busy/locked/corrupt DB made `/api/data` answer 404 "No data yet", the frontend then showed an empty catalog and the next commit wrote emptiness back | CRITICAL | `server/index.js` `readStoredData()`, `seedDefaultData()` |
| 2 | **Stale full-state saves deleted records**: `writeToTables()` diffed incoming IDs vs. existing IDs and DELETEd everything missing from the submitted snapshot for users, collections, news, api_keys, unlocks and sponsors. A stale browser (Cloudflare challenge reload, failed seed, second device) erased accounts and content | CRITICAL | `server/index.js` `writeToTables()` |
| 3 | **Partially committed multi-chunk writes**: the write batch was sliced into chunks of 80 with independent transactions — a failure in a later chunk left earlier chunks committed forever, with no detection | CRITICAL | `server/index.js` `writeToTables()`, `/api/anime/delete-bulk` |
| 4 | **Stale browser cache resurrected deleted anime**: `seedData()` substituted the localStorage cache whenever the server returned an empty anime list ("v20 RESILIENCE" fallback), then the next commit re-inserted the resurrected rows | CRITICAL | `src/storage.ts` `seedData()` |
| 5 | **Cache fallback could drive destructive saves**: after a network failure the UI rendered cached data and `commit()` happily POSTed it as a full-state snapshot | HIGH | `src/storage.ts` + `src/App.tsx` |
| 6 | **Registration was client-side only**: duplicate checks and the founder rule ran against a possibly stale `data.users`; a stale commit **deleted the account that registered in between**; concurrent signups both claimed founder | CRITICAL | `src/App.tsx` `signup()` |
| 7 | **No authorization on destructive endpoints**: `POST /api/anime/delete`, `/delete-bulk`, `/delete-all`, `/api/auto-add/clear-library`, `/api/auto-add/start|stop|toggle`, sponsor upload/purge, brand-asset, `/api/user/devices/*` (list IPs! / revoke sessions!) were callable by ANY anonymous visitor | CRITICAL | `server/index.js` many routes |
| 8 | **Privilege escalation via full-state POST**: any visitor could POST `/api/data` with `role: "founder"` on their own user object (server trusted client-supplied roles) | CRITICAL | `server/index.js` `writeToTables()` |
| 9 | **Sessions of deleted accounts stayed valid**: SQLite ships with `PRAGMA foreign_keys=OFF`, so the schema's `ON DELETE CASCADE` never fired — deleted users kept working tokens | HIGH | `server/index.js` pragmas |
| 10 | **Non-atomic registration / no server uniqueness pre-check** (relied on later upsert failing mid-batch) | HIGH | see #6 |
| 11 | **Cloudflare/challenge flow data loss**: challenge → API fetch fails → cache fallback (#5) → commit with stale snapshot (#2) → records deleted. No `no-store` on API responses either, so intermediaries could replay stale API data | HIGH | combination of #2/#4/#5 + missing headers |
| 12 | **Auto Add Anime showed OFF while running**: start endpoint replied fire-and-forget (`void startAutoAdd()`) before the state flipped; UI waited for the SSE round-trip; a single failed status fetch left the page showing OFF; SSE overwrote the toggle with stale `enabled` values mid-run; stop-while-idle fabricated a fake "stopped" state; a server restart mid-run showed a healthy "idle" | HIGH | `server/lib/auto-add.js`, `src/pages/admin/AutoAddAnime.tsx`, `/api/auto-add/start` |
| 13 | **Duplicate job starts**: `startAutoAdd()`'s `running` check raced the async prep — two quick clicks / two admin tabs could both pass it | HIGH | `server/lib/auto-add.js` |
| 14 | **Legacy appdata migration was shadowed**: `seedDefaultData()` ran first, put a row in `appmeta`, and the migration branch in `readStoredData()` never executed — v12 data never migrated | HIGH | `server/index.js` ordering |
| 15 | **Timing-unsafe password comparison** (`===` on SHA-256 hex) | MEDIUM | `server/index.js` login |
| 16 | **Unbounded request bodies** (`readJson` accumulated raw body without limit) | MEDIUM | `server/index.js` |
| 17 | **Unbounded queries** (`SELECT * FROM unlocks` with no LIMIT) | LOW | `server/index.js` `readFromTables()` |
| 18 | Login/verify fetched the **entire catalog** (all anime with seasons JSON) just to look up one user — the main "slow on mobile" server-side cost | HIGH (perf) | `server/index.js` login/verify |
| 19 | Every poll-driven refresh re-downloaded the **full megabyte-scale AppData** even when nothing changed | HIGH (perf) | `GET /api/data` |

## 2. Additional bugs discovered during the audit

| # | Bug | Severity |
|---|-----|----------|
| A1 | `/api/user/devices?userId=<anyone>` leaked any user's IP addresses to anonymous callers | CRITICAL (info disclosure) |
| A2 | `/api/user/devices/logout-others` let anyone revoke anyone's sessions with just a userId | CRITICAL |
| A3 | `seedDefaultData()` could **overwrite admin configuration** (settings/discord/email/ads/ai) with factory defaults when transient COUNT failures made a populated DB look fresh | CRITICAL |
| A4 | Non-admin users could modify **other users'** rows (favorites, watch history, password) through `/api/data` | CRITICAL |
| A5 | Non-admin commits could create **new user rows** (user smuggling into the users table) | HIGH |
| A6 | `GET /api/health` reported `{ok:true}` even when the database was broken (process-alive conflated with DB-alive) | MEDIUM |
| A7 | No request IDs / latency visibility; slow requests invisible | MEDIUM |
| A8 | `GET /api/db/config` POST and `/api/db/reconnect` lacked admin gates | MEDIUM |
| A9 | Concurrency pragmas were applied only at boot success path — a failed apply was only *warned*, and `foreign_keys` was never enabled at all | MEDIUM |
| A10 | Sponsor deletion deleted image files *before* the DB transaction committed (orphan references if the transaction failed) | LOW |

## 3. Root causes (summary)

1. **Error-as-empty fallbacks** (`#1`, `A3`): `.catch(() => zero)` converted any DB failure into a valid-looking empty result. Root cause: treating "query failed" and "table is empty" as the same signal.
2. **Absence-as-deletion** (`#2`, `#6`, `A4`, `A5`): the full-state sync model treated "not in the payload" as "user deleted it", which is only true if the payload is guaranteed fresh — it never was.
3. **Chunked non-atomic writes** (`#3`): batches of 80 committed independently.
4. **Cache without staleness semantics** (`#4`, `#5`): the cache was used as a *data source* instead of a *display fallback*, and nothing distinguished "server said so" from "we guessed".
5. **Client-trusted authority** (`#7`, `#8`, `A1`, `A2`, `A4`): the server derived permissions from request payloads and frontend promises instead of the session.
6. **FK enforcement off** (`#9`): declared cascades that never ran.
7. **Race between HTTP reply and state machine** (`#12`, `#13`): response sent before the backend state was committed.

## 4. Files and functions changed

**Server — `server/index.js`**
- `classifyDbError()` (new): failure classification (DB_LOCKED / DB_CORRUPT / DB_SCHEMA_MISMATCH / DB_PERMISSION / DB_AUTH / DB_DISK_FULL / DB_MISSING).
- `readStoredData()`: all error-masking fallbacks removed; appmeta counts exclude internal keys; corrupt legacy blobs throw instead of reading as empty; legacy migration passes `{trusted:true}`.
- `readFromTables()`: `unlocks` LIMIT 500; sponsors-table fallback kept only for the known pre-v15 schema case.
- `seedDefaultData()`: no catch-to-zero; skips seeding when a legacy appdata blob exists (migration ordering fix); failures propagate.
- `readDataVersion()` / `bumpDataVersion()` (new): persistent data version in appmeta.
- `getAuthUser()` (new): session resolution from `X-Session-Token` header or `anisaw_session` cookie, expiry enforced, deleted-user sessions die.
- `adminGuard()` (new), `isAdminRole()`, `USER_PRIVILEGED_FIELDS`.
- `safeHashEquals()` (new): constant-time hash comparison.
- `writeToTables()` (rewritten): **no implicit deletions**; explicit `deletions` manifest per entity with per-row authorization; role-scoped upserts (admins full, users own row with protected fields forced to server values, anonymous preserved); **single atomic `client.batch()`**; version bump inside the same transaction; UNIQUE-violation translation to `EMAIL_TAKEN`/`USERNAME_TAKEN`; signatures committed only after success.
- `writeStoredData(data, opts)`: passes auth/deletions through.
- `GET /api/data`: verified-empty 404 vs classified 503; `ETag` + `X-Anisaw-Data-Version`; `If-None-Match` → 304.
- `POST /api/data`: session-resolved auth; `X-Anisaw-Base-Version` / `__baseVersion` → **409 VERSION_CONFLICT** on stale snapshots; `__deletions` extracted; 400 (client data) vs 503 (DB) responses.
- `POST /api/auth/register` (new): atomic registration — server-side duplicate checks, DB UNIQUE as the race backstop, founder rule from server count.
- `/api/auth/login`: targeted user query (no full-catalog read), SHA-256 format validation, timing-safe compare, 400 vs 503 distinction.
- `/api/auth/verify`: targeted user query; deleted user → session deleted + `ok:false`; DB outage → 503 (frontend treats as "unknown", never "logged out").
- `/api/anime/delete|delete-bulk|delete-all`: admin/founder gates, atomic batches, version bumps, honest 503s.
- `/api/auto-add/start|stop|toggle|genres POST|logs/clear|clear-resume|clear-library|manual`: admin gates; start returns live backend state; stop returns state.
- `/api/ani-ai/stop`, `/api/ani-ai/chat/clear`: admin gates.
- `/api/user/devices` GET, `/api/user/device/mac`, `/api/user/devices/logout-others`: owner-or-admin gates.
- `/api/admin/brand-asset`, `/api/sponsor/*`, `/api/db/config POST`, `/api/db/reconnect`: admin gates.
- New targeted endpoints: `GET /api/anime?page&limit&sort&q` (light projection), `GET /api/anime/:id`, `GET /api/account/me`, `GET /api/admin/stats`.
- `readJson()`: 256 MB body cap (413 beyond).
- `/api/health`: process/db/schema/autoAdd/dataVersion distinction; 503 when unhealthy; read-only.
- Global response headers: `Cache-Control: no-store, must-revalidate`, `X-Content-Type-Options: nosniff`; request-id + slow-request logging.
- `bootstrap()`: write-probe of the data directory (fails loudly if read-only), DB identity fingerprint (`db_identity`) with empty-swap warning, `PRAGMA quick_check`, safe identity log line; `applyConcurrencyPragmas()` adds `PRAGMA foreign_keys=ON`.

**Server — `server/lib/auto-add.js`**
- `initialState()`: adds `jobId`, `startedAt`, `lastUpdateTs`.
- `startAutoAdd()` (restructured): synchronous state flip to `starting` before any await; `startInFlight` duplicate guard; persisted running marker (`auto_add_running_job`); returns `{ok, state, jobId}`; the heavy loop moved to `runAutoAddJob()` running in the background.
- `stopAutoAdd()`: no-op when idle (no more fake "stopped"); transient `stopping` phase; final `stopped` only set by the runner on real exit.
- Runner `finally`: clears the running marker; `readInterruptedJob()` export.
- `getAutoAddState()`: stamps `lastUpdateTs`.

**Frontend — `src/storage.ts`**
- `seedData()` (rewritten): cache-resurrection fallback REMOVED; 304-aware (ETag/If-None-Match with cached version); version capture (`anisaw:data-version`); stale-flag (`isDataStale()`) set on 5xx/network fallback; in-flight dedupe; verified-empty 404 handling.
- `clearCache()`: also clears the version marker.
- `saveData(data, {baseVersion, deletions})`: sends `X-Anisaw-Base-Version` + `__deletions`; parses 409 VERSION_CONFLICT.
- `registerPersistent()` (new): calls the atomic `/api/auth/register`.
- `verifySession()`: returns `"unknown"` on 503/network errors (session never invalidated by an outage or a Cloudflare challenge page).
- `loginPersistent()` / `logoutPersistent()`: clear the data cache on account switch (no cross-account cache bleed).

**Frontend — `src/App.tsx`**
- `commit()` (rewritten): deletion manifest computed by diffing previous vs next state; base-version header; on 409 → `seedData()` + `rebaseMerge()` (server truth + only this client's actual changes) + single retry; stale-guard refuses full-state saves while the server is unreachable; version persistence on success.
- `computeDeletions()` / `rebaseMerge()` (new).
- `signup()`: uses `/api/auth/register` (server-decided founder + uniqueness); no more client-side user fabrication through commit.
- Session restore: handles `"unknown"` from verifySession (outage keeps the user logged in).
- `dataRef` for accurate commit diffs.

**Frontend — `src/pages/admin/AutoAddAnime.tsx`**
- Optimistic `startingLocal` state; Start renders "Starting…" immediately and adopts the response's backend state (no SSE wait).
- Initial status fetch retried (3 attempts); `statusLoaded` distinguishes unknown from confirmed-stopped.
- SSE handler no longer overrides `enabled` with stale values mid-run.
- `stopPending` includes the backend `stopping` phase; stop/toggle adopt returned state.
- Interrupted-run notice; library count shows "?" when the server count is unknown (`libraryCountKnown`).
- Phase union extended (`starting | stopping | error | interrupted`); end-of-run refresh covers error/interrupted.

**Config — `package.json`**: added `"test": "node --test tests/"`.
**Tests — `tests/harness.mjs`, `tests/mission-tests.mjs`** (new, zero new dependencies).
**Docs — `RECOVERY.md`, `BUGFIX-REPORT.md`** (new).

## 5. Fix per bug (short form)

- **#1**: errors propagate; 503 + `dbKind` on the API; frontend treats 503 as "unavailable", never "empty".
- **#2**: implicit deletion removed; deletions require an explicit manifest AND server-side authorization (admin for anime/news/sponsors/api-keys; owner-or-admin for users with founder protection; owner-or-admin for collections). Sessions/devices of deleted users are removed in the same transaction.
- **#3**: one atomic `client.batch()` per save; any failure rolls back everything; response 503 says "nothing was lost; retry".
- **#4/#5**: cache is display-fallback only, flagged stale, never used to overwrite server truth, never resurrected after deletions; commit refuses full-state saves while stale; cache cleared on login/logout.
- **#6**: atomic server-side registration; UNIQUE constraints as the race backstop; founder decided from the server count.
- **#7/#8/#A1/A2/A4/A5**: every destructive/admin surface gated by `getAuthUser` + role checks; role-scoped row writes; user rows protected per-field for non-admins.
- **#9**: `PRAGMA foreign_keys=ON` + explicit session/device cleanup on user deletion.
- **#11**: `no-store` on all API responses; 503/unknown semantics; stale-guard blocks the challenge-reload → stale-commit chain end to end.
- **#12/#13**: synchronous state flip, jobId + timestamps, persisted running marker + `interrupted` reporting, duplicate-start guard, truthful stop semantics, status retry, no stale `enabled` overrides.
- **#18/#19**: targeted login/verify queries; ETag/304 for `/api/data`; new paginated light endpoints.
- **#14**: legacy-blob guard in `seedDefaultData` + trusted migration path.
- **#15/#16/#17**: timing-safe compare; body cap; query LIMITs.

## 6. Automated tests added and results

`npm test` → **21 / 21 PASS** (Node built-in test runner, each test spawns the real server on a disposable DB):

1. read failure → 503 + health 503 (never a false empty dataset)
2. intentional empty catalog → 200 with 0 anime/0 users; registration works; first signup is founder
3. account survives outdated full-state save
4. anime survives outdated save; explicit delete works
5. anonymous delete/delete-all/clear-library → 403
6+7. UNIQUE violation → whole save rolls back (no partial write, no false success)
8. stale base version → 409 VERSION_CONFLICT; rebased save succeeds
11. `no-store` + ETag/304 + invalidation after writes
12. auto-add status truthfulness; toggle-off start refused; idle stop is a no-op; 3rd signup is free user
13. duplicate start rejected with live state
15. concurrent reads during a 200-anime write: never 404 once data exists; 503 carries dbKind
16. data + session survive process restart (same DB file)
19. concurrent duplicate registration → one 200, one 409, exactly one account
19b. self-promotion to founder via commit blocked; ghost-user creation blocked
20. deleting a user kills their session token
21. device-list/revoke isolation; a user cannot modify another user's row; own-row edits still work
22. `/api/anime` pagination (24+6 of 30, light projection) and `/api/anime/:id`
24. favorites/history survive an unrelated settings save
25. omitted settings keys and zero-values are preserved
26. brand-asset / admin-stats / sponsor-purge reject anonymous callers
27. legacy appdata blob migrates to normalized tables without loss

## 7. Build & type-check results

- `tsc --noEmit`: **PASS** (0 errors)
- `npm run build` (tsc + vite): **PASS** — `dist/assets/index-CFSBwrYz.js` 568.9 kB (gzip 172.9 kB), css 129 kB. Chunk-size warning is pre-existing (single-bundle app), documented as a non-blocking follow-up.

## 8. Remaining unverified / unresolved

- **Cloudflare edge behavior** could not be verified against the real Cloudflare dashboard/zone (no credentials in the environment). The code-side chain (no-store headers, 503/unknown semantics, stale-guard, explicit deletions) is covered by tests; verify the zone does **not** cache `/api/*` (Cloudflare defaults do not cache JSON, but a Page Rule/Cache Rule could override — see RECOVERY.md).
- **Live importer behavior** (AniList/MegaPlay/anikoto upstreams) not exercised in tests — network providers are external; the state-machine, dedupe, duplicate-start and resume logic are covered.
- **Browser-level tests** (the commit/rebase UI logic) run through `tsc` type-checking and code review only; there is no browser test framework in the project. The server-side half of every flow is covered by the API tests.
- **Code-splitting** for the 569 kB bundle is a pre-existing optimization opportunity, intentionally not changed (risk/benefit; no functional impact).

## 9. Database migration instructions

**No destructive migration is required.** The schema is unchanged; v26 adds runtime behavior + four additive, self-healing elements created automatically at boot:
- appmeta keys `data_version` and `db_identity` (created/updated by the server)
- `PRAGMA foreign_keys=ON` and WAL pragmas (applied at every startup, idempotent)
- orphan detection: the boot log prints the DB identity (file, size, anime/user counts) and warns loudly if a previously-populated database suddenly appears empty (volume loss indicator)

To upgrade: replace the server source, restart. Existing users, passwords, sessions, anime, seasons, episodes, history, favorites, collections, settings, sponsors and admin configuration are untouched. v12-era databases (single `appdata` blob) are migrated automatically on the first `/api/data` read — test 27 covers this.

## 10. Safe backup and recovery procedure

See **RECOVERY.md** (shipped in the repo root). Summary: stop the server → copy `data.db` (+ `-wal`/`-shm` if present) → verify with `PRAGMA quick_check` and row counts → restore by file replacement → restart → verify `/api/health` and `/api/db/stats`.

## 11. Required environment / hosting configuration

- Unchanged: `PORT` (default 8080), `DB_PATH` (default `<project>/data.db`).
- Docker: keep mounting a persistent volume over the database file (`docker-compose.yml` already does: `anisaw-data:/app/data.db`). The boot write-probe and identity warnings will now tell you immediately if the mount is wrong.
- If you proxy through Cloudflare/Nginx: ensure `/api/*` is **not** cached (default behavior; do not add a Cache Rule matching `/api/`). No other changes required.

## 12. Performance measurements actually collected

Measured locally (Node 24, temp SQLite DB, this machine — indicative, not production numbers):

| Scenario | Before fix | After fix |
|---|---|---|
| `POST /api/auth/login` server work | full `readStoredData()` — O(all anime rows + seasons JSON) | single indexed `SELECT ... LIMIT 1` on users |
| `POST /api/auth/verify` (every page load) | full `readStoredData()` | two single-row SELECTs (session + user) |
| Poll-driven `GET /api/data` refresh with no changes | full payload re-serialized + transferred (megabytes at scale) | **304 Not Modified** (empty body) when ETag matches |
| `seedData()` concurrent page-load + poll + refresh | N stacked full fetches | deduped to 1 in-flight request |
| Save of unchanged full state | re-UPSERT of every anime/user | unchanged-row signature skip (existing v24 behavior, preserved) |
| `GET /api/anime?page=1&limit=24` | n/a (did not exist; only full snapshot) | new light projection (no seasons/staff/characters JSON) |

The 5-second global poll already only refetches when the library count grows (v24 behavior, kept); with 304s those refreshes are now cheap even when they do fire.

## 13. Bugs that could not be reproduced locally & how to investigate

- **"Anime/accounts disappear exactly after Cloudflare verification"**: the mechanism could not be replayed against a real Cloudflare edge (no zone access). The code path analysis shows the loss required the chain: challenge → failed/empty `/api/data` → cache fallback → stale commit → implicit deletion. Every link is now broken (tests 1, 3, 4, 8, 11, 24). If a report resurfaces: capture the server log around the incident — v26 logs request IDs, slow requests, classified DB errors, version conflicts and denied deletions, which will pinpoint the failing link.
- **"Auto Add shows OFF while running"**: reproduced only logically (state-flip race confirmed by code); a live reproduction requires the real providers. Tests 12/13 cover the backend truthfulness; after deploy, `lastUpdateTs` + `jobId` in `/api/auto-add/status` make any residual sync issue directly observable.
- **Provider-side import failures** (rate limits, upstream HTML changes in anikoto/animesalt/MegaPlay) are external and out of scope; the importer's bounded retries and resume checkpoints are unchanged and remain the correct handling.

## 14. Deliverable form

The complete, editable, rebuildable project (source, configuration, tests, docs) ships as `anisaw-v26-fixed.zip`. It includes the rebuilt `dist/` (build verified) and **excludes** all databases, credentials, tokens, uploads, and node_modules. Rebuild with `npm install && npm run build`, run with `npm start`, test with `npm test`.
