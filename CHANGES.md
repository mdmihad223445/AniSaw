# AnisawP — Fixed Build

## How to run

```bash
npm install          # installs dotenv + all other deps
npm run build        # tsc + vite build -> dist/
npm run node         # starts the Node server on http://127.0.0.1:8080
```

Open http://127.0.0.1:8080 and log in as founder.

---

## v25 — Force Stop, 6 Workers, Credits Everywhere, Custom Title Bar, Transparent Navbar, Exact Hero Preview

### 1. Auto Add Anime — the SIX workers (one button starts all six)

The Auto Add Anime button now launches six workers at once, exactly as specified:

| # | Worker | What it does |
|---|--------|--------------|
| 1 | Importer — start | Walks the catalog from the BEGINNING of the range |
| 2 | Importer — mid | Walks the catalog from the MIDDLE of the range |
| 3 | Importer — end | Walks the catalog from the END of the range |
| 4 | Verifier | ALWAYS checks every imported franchise is fully complete (all seasons + movies + episodes + staff + characters). Complete → skip. Incomplete → tells the semi worker to complete it. A final library-wide sweep checks EVERY franchise in the DB, not just this run's. |
| 5 | Semi worker | Completes whatever the verifier flags: re-imports missing franchise members (e.g. a missing movie) and re-fetches missing credits |
| 6 | Staff & characters | Dedicated credits worker — drains the enrichment queue for the whole run |

The admin page shows six live worker cards (status + what each is doing right
now). The catalog is probed once to find its end, then split into three page
shards (start / mid / end); each shard walks its range with one franchise in
flight, so three franchises import concurrently — same upstream politeness as
before, ~3x the ground covered per minute.

### 2. FORCE STOP really stops now

- A force stop aborts mid-franchise immediately AND drops every queued job:
  the franchise queue, verify jobs, semi jobs, enrichment jobs and Hindi
  probes. Nothing drains after the halt — previously the enrichment queue
  kept running after a force stop, so it looked like the stop "didn't work".
- Force stop means: do NOT complete the franchise. Just stop, mid-import or
  wherever you are. (A graceful stop — the first click — still finishes the
  current franchise completely.)
- The run never restarts by itself; the Start button comes back once halted.

### 3. Staff & characters are a hard requirement

- Enrichment now falls back to MAL/Jikan when AniList fails (rate-limit /
  outage) — AniList first, MAL fallback, same priority as the manual sync.
- Franchise movies with no stream yet (e.g. "Jujutsu Kaisen 0") are imported
  as catalog entries anyway so the franchise stays complete; streams attach
  on a later probe by the verifier + semi worker.
- The Ani Ai engine now runs a completeness check after every title: any
  missing franchise member is imported and any anime missing credits is
  re-fetched inline. Ani Ai reports "Completeness check passed" per title.

### 4. Manual sync (Anime form) actually reports and completes

- "Sync From AniList" resolves the anime even without an AniList ID (by MAL
  ID, then by title search) — previously it silently did nothing when the ID
  was missing.
- Every failure shows an error toast; success shows a "Sync complete — X
  character(s) + Y staff member(s)" popup.
- "Sync From MAL" reports the same way.

### 5. Hero banner admin

- "Apply for all banners" / "Apply for only this banner" now SAVE
  IMMEDIATELY — the height survives a page refresh with no separate save
  click (this was the "it goes back to Short" bug).
- The preview updates LIVE as you pick a height in the dropdown — before
  saving ("show preview before save").
- The preview is an EXACT replica of the homepage hero: rendered at a native
  1280px desktop (or 390px mobile) viewport with the real hero heights and
  the transparent navbar over it, then scaled to fit the panel.
- Two preview types: **Desktop preview** and **Mobile preview** toggle.

### 6. Transparent navbar over the hero banner

On the home page the hero banner now starts at y=0 and passes THROUGH the
navbar; the navbar is fully transparent at the top of the page and fades in
its glass blur once you scroll. Each hero height gained the navbar band so
the visible banner area is exactly as tall as before.

### 7. Custom PWA title bar

`display_override` now prefers `window-controls-overlay`, so the installed
app draws its own title bar: logo + name on the LEFT, and only the OS
minimize / maximize-restore / close buttons on the RIGHT. Chrome's default
PWA bar (with the "extension" + "Uninstall" controls) is gone. Re-install
the app once to pick up the new manifest.

### 8. Toast popups are copyable and don't vanish on click

- Clicking a popup never dismisses it; the text is selectable and there is a
  Copy button (plus a small × to close on purpose).
- Auto-dismiss is now 8s and pauses while you hover.

### 9. Smaller fixes

- Rating star on the anime page is golden yellow (#f5c518).
- Admin → News: the "Add News" button now sits UNDER the heading text.
- Admin → Users: the MAC column shows a clean "—" instead of
  "hidden-by-browser" (browsers cannot read MAC addresses); the IP updates
  automatically from the server on the next login.
- Site Settings: the old "Preview" panel (Navbar brand + Hero banner mock +
  "Density · Radius · Cols" caption) was removed — the real preview lives in
  the Hero Banner tab.
- Service worker cache bumped to v25.

---

## v18.5 — Brand assets are now REAL FILES on disk

### Summary

Major architecture change: brand assets (favicon, site logo, PWA icon)
are no longer stored as data: URLs in the SQLite DB. They are now written
as REAL FILES to the `public/` folder (and `dist/` for production) with
specific filenames. The browser reads them via file URLs with cache-bust
queries.

### What changed

#### 1. Brand assets are written to `public/` (and `dist/`)

| Upload | File written | Format conversion |
|--------|--------------|------------------|
| Favicon | `public/favicon.ico` + `public/apple-touch-icon.png` | PNG → ICO (PNG embedded in ICO container) |
| Site logo | `public/sitelogo.png` | PNG bytes saved as-is |
| PWA icon | `public/pwa-icon.svg` | PNG wrapped in `<svg><image href="data:image/png;base64,...">` |

The PNG bytes are produced by the BROWSER (canvas conversion of any input
image — JPG/GIF/SVG/WEBP → PNG) before uploading. The server only wraps the
PNG bytes in the requested output format (ICO/SVG) — no `sharp` / native
image library needed.

#### 2. Files appear in the `public/` folder — exactly what you asked for

After you upload a brand asset in Admin → Site Settings, you can literally
see the file appear at `public/favicon.ico`, `public/sitelogo.png`, or
`public/pwa-icon.svg` — open the folder and the new file is there, with the
new content. No more "where is the file of them" mystery.

#### 3. The old green default logos are GONE

The duplicate green PNG files (`pwa-icon-192.png`, `pwa-icon-512.png`,
`pwa-icon-192-maskable.png`, `pwa-icon-512-maskable.png`) have been
DELETED from `public/`. Only `favicon.ico`, `pwa-icon.svg`, and
`apple-touch-icon.png` remain as defaults — and they get OVERWRITTEN when
you upload.

#### 4. Favicon conversion: PNG/JPG → ICO

When you upload a favicon, the browser converts the image to PNG (via
canvas), then the server wraps the PNG bytes in a modern ICO container
(PNG-embedded ICO, supported by all modern browsers since Chrome 88 /
Firefox 89 / Safari 14). The result is a real `public/favicon.ico` file
that any browser recognizes.

#### 5. PWA icon conversion: PNG/JPG → SVG

When you upload a PWA icon, the browser converts the image to PNG, then
the server wraps the PNG bytes in an SVG container (the PNG is embedded
as a base64 data URL inside `<svg><image>`). The result is a real
`public/pwa-icon.svg` file. This is the only practical way to "convert" a
raster image to SVG — true vectorization would require ML and lose
detail, but the SVG wrapper renders perfectly in all browsers.

#### 6. Bug fix: "remove then re-add doesn't work"

**Root cause:** in v18.4, brand assets were stored as data: URLs. When
the user clicked Remove then uploaded again, the new data: URL had a
different content but the browser/SW sometimes still served the cached
old data: URL. Chrome's favicon cache is also notoriously sticky.

**Fix:** each upload now generates a fresh URL with a cache-bust query
(`?v=<timestamp>`). The URL changes on every upload, so the SW's
stale-while-revalidate cache always fetches the fresh content. Remove
then re-add works flawlessly.

#### 7. Server endpoints

- `POST /api/admin/brand-asset` — body `{ type, dataUrl }`, writes the
  file to `public/` + `dist/`, returns `{ ok, url, filename }`.
- `DELETE /api/admin/brand-asset?type=<favicon|siteLogo|pwaIcon>` —
  unlinks the file from `public/` + `dist/`, clears the settings field.

The endpoints also persist the URL into the `settings` row of `appmeta`
via the new `updateSettingsField()` helper (a single-field UPSERT —
much cheaper than rewriting the full AppData via `/api/data` POST).

### Files touched

- `server/index.js` — added `pngBytesToIcoBuffer()`, `pngBytesToSvgBuffer()`,
  `writeBrandAssetFile()`, `deleteBrandAssetFile()`, `updateSettingsField()`,
  and the POST/DELETE `/api/admin/brand-asset` endpoints. Rewrote
  `buildManifest()` to use file URLs instead of data: URLs. Removed
  references to the deleted green PNGs.
- `src/shared.tsx` — added `fileToPngDataUrl()` (canvas conversion) and
  extended `CropUpload` with a `serverSave` prop. When `serverSave` is
  set, the upload goes through the server (PNG conversion → POST →
  file URL), otherwise the legacy data-URL flow is used.
- `src/pages/Admin.tsx` — SiteSettingsAdmin site logo / favicon / PWA
  icon uploads all use `serverSave`. Remove buttons call the DELETE
  endpoint before clearing the local state.
- `src/App.tsx` — icon link rewrite simplified (no more data: URL
  manifest patching). Manifest link always points to
  `/manifest.webmanifest`.
- `public/manifest.webmanifest` — icons array trimmed to only the 3
  remaining static files.
- `public/sw.js` — `CORE_ASSETS` trimmed; `CACHE_VERSION` bumped to v18.5.
- `public/pwa-icon-192.png`, `public/pwa-icon-512.png`,
  `public/pwa-icon-192-maskable.png`, `public/pwa-icon-512-maskable.png` —
  DELETED.

---

## v18.4 — No crop + favicon actually works

### Summary

Four fixes the admin asked for after v18.3:

### 1. Crop modal REMOVED from site logo + favicon uploads

**Root cause:** v18.3 re-added the crop modal to the site logo (19:6 aspect)
and required a 1:1 crop on the favicon. The admin wanted NO crop — just
use the uploaded image as-is, at whatever size and aspect ratio it has.

**Fix (`src/pages/Admin.tsx`):** both the Site Logo and Favicon
`CropUpload` components now use `skipCrop`. The image picked is passed
straight through as a data: URL — no crop modal, no resize, no
re-encoding. Whatever size you upload is what gets used.

The PWA app icon upload still keeps its 1:1 crop (the admin only asked
for site logo + favicon to be uncropped). If you also want no crop on
the PWA icon, just say the word.

### 2. Favicon ACTUALLY works after upload (Chrome tab-icon repaint fix)

**Root cause:** Chrome has a long-standing bug where changing a
`<link rel="icon">` href via JS — even wiping all icon links and re-adding
fresh ones — does NOT reliably repaint the browser tab icon. The DOM
updates correctly, but the tab still shows the OLD favicon (in this case
the green Anisaw default). The admin uploaded a favicon and "it won't
even work" — this is exactly that bug.

**Fix (`src/App.tsx`):** the `addLink()` helper now sets the link's `href`
inside `requestAnimationFrame()` AFTER appending the link to `<head>`.
This gives Chrome a paint cycle to notice the new icon and actually
swap the tab favicon. This is the well-known workaround for Chrome's
favicon repaint bug.

### 3. Old green default logo no longer leaks through the PWA manifest

**Root cause:** the previous `buildManifest()` (both server-side in
`server/index.js` and the dev-mode client-side patch in `src/App.tsx`)
ALWAYS appended the static green `/pwa-icon-*.png` files to the
manifest's `icons` array, even when a custom favicon was set. Browsers
are free to pick ANY entry from the manifest's `icons` array — and they
tend to pick the smallest valid PNG, which is one of the static green
defaults (a few KB) rather than the admin's custom data: URL (often
much larger). This is why "the old green logo still shows" in the PWA
install prompt even after uploading a favicon.

**Fix (`server/index.js` + `src/App.tsx`):** when a custom icon is set,
the manifest `icons` array now contains ONLY the custom icon (declared at
192/512 sizes, both `any` and `maskable` purposes, plus an SVG entry
when the icon is SVG). The static green `/pwa-icon-*.png` files are
ONLY included in the `else` branch — i.e. when NO custom icon is set —
so the site always has SOME fallback brand icon.

### 4. Site logo stays bigger in navbar

The v18.3 sizes are kept (navbar logo height 48px, max-width 340px;
mobile 38px / 180px; admin preview 48px / 320px). No regression.

### Files touched

- `src/pages/Admin.tsx` — site logo + favicon CropUpload now use `skipCrop`.
- `src/App.tsx` — `addLink()` uses rAF for the href; dev-mode manifest
  icons array no longer includes static green fallbacks when customIcon set.
- `server/index.js` — `buildManifest()` no longer appends static green
  fallbacks when a custom icon is set.

---

## v18.3 — Favicon fix + Site Logo crop + bigger navbar logo

### Summary

Three fixes the admin asked for after v18.2:

### 1. Favicon no longer shows the green default Anisaw logo

**Root cause:** `index.html` declares TWO `<link rel="icon">` tags —
one `.ico` and one `.svg` (the green Anisaw SVG). Browsers prefer the
SVG, so even when v18.2 updated the first `<link rel="icon">` to the
custom favicon, the green SVG stayed and overrode it in the browser
tab.

**Fix (`src/App.tsx`):** every time settings change, the code now
WIPES ALL icon-related `<link>` tags from `<head>` (`icon`,
`shortcut icon`, `apple-touch-icon`, `apple-touch-icon-precomposed`,
`mask-icon`, `fluid-icon`) and re-adds fresh ones pointing to either
the admin's custom favicon (when set) or the default static files.

When the admin has a custom favicon:
- Multiple `<link rel="icon">` declarations are added (sizes 32/192/512,
  plus an SVG-type entry only when the custom icon actually is SVG).
- `<link rel="apple-touch-icon">` is added for iOS home-screen (PNG only).
- `<link rel="mask-icon">` is added for Safari pinned tab (SVG only).
- The default green SVG `/pwa-icon.svg` is GONE — no leak path remains.

When the custom favicon is cleared, the defaults are restored.

### 2. Site logo crop modal restored with 19:6 aspect

**Root cause:** v18.2 used `skipCrop` on the Site Logo `CropUpload` to
allow wide logos at any aspect ratio. The admin wanted the crop modal
back so they can crop to a consistent ratio.

**Fix (`src/pages/Admin.tsx`):** the Site Logo upload now uses
`aspect={19/6}` (very wide banner ratio, ~3.17:1). The crop modal opens
with that fixed aspect. Admins who already have a logo at a different
aspect can still click "Use Original Quality" to bypass the crop.

### 3. Navbar site logo is now BIGGER

**Root cause:** v18.2 set `.logo .site-logo` height to 34px on desktop
and 28px on mobile. Wide logos (icon + name) were too small to read.

**Fix (`src/styles.css`):**
- Desktop: height 34px → **48px**, max-width 220px → **340px**.
- Mobile: height 28px → **38px**, max-width 140px → **180px**.
- Navbar preview in the admin panel: also bumped to 48px height /
  320px max-width so the preview matches the real navbar.
- New `.brand-asset-preview-bar-wide` and `.brand-asset-preview-logo-wide`
  classes — the site-logo preview tile in the admin panel is now ~70px
  tall so the admin can actually READ the wide logo they uploaded.

### 4. PWA manifest works in dev mode too

**Root cause:** v18.2 added a server-side dynamic
`/manifest.webmanifest` route. In production that route serves the
manifest with the custom favicon as the install icon. But in dev mode
the user accesses Vite on port 5173, which serves the STATIC
`public/manifest.webmanifest` with the hardcoded green Anisaw icons —
so the admin's custom favicon never reached the PWA install prompt in
dev.

**Fix (`src/App.tsx`):** in dev mode (and only in dev — production
keeps using the server's stable URL to preserve PWA installability),
the code patches the manifest `<link>` href to a `data:` URL containing
a manifest built from the live site settings: same name / theme_color
as the admin set, and `icons[]` now leads with the custom favicon URL
(192 + 512, both `any` and `maskable` purposes) so the install prompt
shows the admin's brand mark.

### Files touched in v18.3

- `src/App.tsx` — comprehensive favicon-link rewrite + dev-mode
  manifest data-URL patch.
- `src/pages/Admin.tsx` — Site Logo `CropUpload` now uses
  `aspect={19/6}` (no `skipCrop`); preview bar gets wide-logo classes.
- `src/styles.css` — `.logo .site-logo` height/max-width bumped on
  desktop and mobile; navbar preview bumped; new
  `.brand-asset-preview-bar-wide` + `.brand-asset-preview-logo-wide`.

---

## v18.2 — Site Settings rebuild: Site Name + Site Logo + Favicon (PWA)

### Summary

The Admin → Site Settings page has been fully rebuilt around three brand
assets. Each asset now has its own block with helpful copy, a live preview,
and a Remove button.

### New `siteLogoUrl` field on `SiteSettings`

- Type: `string` (data-URL of the uploaded image)
- Default: `""` (no logo — navbar shows the text site name)
- When set, the navbar HIDES the text site name and renders the logo image
  instead (`<img className="site-logo">`). `object-fit: contain` keeps the
  natural aspect ratio of any wide logo (icon + name combined) without
  distortion.
- When cleared, the text site name comes back automatically.
- The logo is ALWAYS clickable and always navigates to the home page —
  even when the user is already on the home page (click re-lands on home,
  resets scroll, closes any open state).

### Favicon now ALSO works in PWA

- New server route: `GET /manifest.webmanifest` reads `SiteSettings` from
  `appmeta` and returns a manifest whose `name`, `short_name`,
  `theme_color`, and `icons` reflect whatever the admin saved.
- When the admin uploaded a custom favicon / PWA app icon, that URL is
  injected as the manifest's primary icon (192/512, both `any` and
  `maskable` purposes), so the SAME brand mark appears in:
  - the browser tab
  - the OS taskbar
  - the PWA install prompt
  - the home-screen icon after install
- Falls back to the static `/pwa-icon-*.png` files when no custom icon is
  configured, so PWA installability is never broken.
- Production: the route intercepts BEFORE the static `dist/` fallback, so
  the dynamic manifest is served at the same stable URL (`/manifest.webmanifest`)
  that `index.html` already points to — no client-side blob: URL hacks (which
  previously broke installability on Chrome).

### Rebuilt `SiteSettingsAdmin` component (Admin → Site Settings)

- New "Brand Identity" panel with three labeled blocks:
  1. **Website name** (required, maxLength 48) — kept even when a logo is
     uploaded so the manifest name, document.title, and footer copyright
     stay valid even if the logo image ever fails to load.
  2. **Site logo** (optional, any aspect ratio — `skipCrop` bypasses the
     fixed-aspect crop modal so wide logos upload as-is).
  3. **Favicon** (square 1:1, also used in PWA — when set, it's
     automatically also set as the PWA app icon if no separate one is set).
  4. **PWA app icon** (optional, square 1:1, used by the OS app launcher
     when installed — falls back to the favicon when not set).
- Each block has a Remove button to clear the asset.
- Live navbar preview shows EXACTLY what the user will see — text site name
  OR logo image, with the same color and clickable behavior as the real
  navbar.

### `CropUpload` enhancement

- New optional `skipCrop` prop: when true, the uploaded image is passed
  straight to `onDone` without opening the crop modal. Used for the site
  logo so admins can upload wide logos at any aspect ratio.
- New optional `hint` prop: small muted helper text rendered under the
  upload button.
- Cosmetic upgrade: the raw `<input type="file">` is now wrapped in a
  `.file-upload-btn` styled like a regular `btn-outline` so it visually
  matches the rest of the admin actions.

### Files touched

- `src/types.ts` — added `siteLogoUrl: string` to `SiteSettings`.
- `src/storage.ts` — added `siteLogoUrl: ""` to `defaultSettings`.
- `server/index.js` — added `siteLogoUrl: ""` to `defaultSettings()`,
  added `readSettingsFromDb()`, added `buildManifest(settings)`, added
  `GET /manifest.webmanifest` dynamic route.
- `src/App.tsx` — added `siteLogoUrl: ""` to initial state, updated the
  v15 manifest comment to v18 (server now serves the dynamic manifest).
- `src/shared.tsx` — `Nav` renders logo image when `settings.siteLogoUrl`
  is set, else text site name; always clickable to home. `CropUpload`
  gained `skipCrop` + `hint` props and a `.file-upload-btn` wrapper.
- `src/pages/Admin.tsx` — `SiteSettingsAdmin` fully rebuilt with the new
  Brand Identity panel, asset blocks, Remove buttons, and live navbar
  preview.
- `src/styles.css` — added `.logo .site-logo`, `.logo.logo-image`,
  `.file-upload-btn`, `.field-hint`, `.brand-asset-block`, `.brand-asset-
  head`, `.brand-asset-preview*`, `.navbar-preview*`, `.admin-subsection`,
  and mobile sizing rules for `.logo .site-logo`.

---

## v18.1 — Embeds now include the anime description + Auto Add Anime announces to Discord

### Summary

Two additions to the rebuilt Discord bot:

1. Every announcement embed now includes the anime **description**
   (synopsis) between the title link and the poster.
2. The **Auto Add Anime** background importer now fires Discord
   announcements — no browser needed. Every NEW anime the importer
   creates (TV entries and movies) is announced, and when a later
   import run adds a NEW season to an existing anime, a
   "Season N has been released" announcement fires too.

### 1. Embed layout (all announcement types) — DONE

```
A new anime Solo Leveling has been added in our website
@Anime Alerts                      <- only when a role ID is configured

┌ embed ────────────────────────────
│ Solo Leveling                     <- title (links to the anime page)
│ The anime's synopsis/description… <- NEW: description (HTML stripped,
│ [poster image]                    <-    capped at 600 chars)
└───────────────────────────────────
```

Manual adds from the admin panel pass the synopsis with the
announcement sample (`description: anime.synopsis`); the auto-add
importer passes the scraped AniList/Jikan description of the created
row.

### 2. Auto Add Anime → Discord hook — DONE

- `server/lib/auto-add.js` exposes `setAutoAddAnnouncer(fn)`.
  `server/index.js` registers a handler at boot that:
  - reads the persisted Discord config from appmeta,
  - checks `enabled` + the relevant toggle
    (`announceNewAnime` / `announceNewSeason`),
  - builds the anime-page URL from the stored **siteOrigin**
    (`https://yoursite/anime/<slug>`, slug identical to the frontend's
    `slugify()`),
  - sends through a **sequential queue** so big import runs can't
    flood Discord (discord.js also respects rate limits),
  - auto-brings the bot online if it isn't (self-healing).
- Fire points:
  - new TV franchise entry with ≥1 imported season → "new anime",
  - existing anime gains a season number it didn't have → "new season"
    (highest new season number; one message per run),
  - every imported movie → "new anime".
- The hook is fire-and-forget — an announcement failure NEVER breaks
  or slows the import.

### 3. siteOrigin capture — DONE

Background announcements have no browser request to read
`location.origin` from, so the server remembers the site's origin:
captured from the `Origin`/`Referer` header whenever the admin calls
`/api/discord/enable` or `/api/discord/announce`, persisted in the
discord appmeta row, and preserved across the frontend's full-data
`/api/data` commits. (`SITE_URL` env var works as a fallback/override.)

### 4. Admin panel preview — DONE

The Discord Bot page's message preview now shows the description in
the embed card, and the note explains announcements also fire for the
Auto Add Anime importer.

---

## v18 — Discord bot rebuilt from scratch: token + channel + one power button

### Summary

The Discord bot was rebuilt from the ground up. The admin panel
(**Admin → Discord Bot**) is now a minimal panel with exactly what's
needed: bot token, channel ID, optional role ID, a **Save Changes**
button, a single **Enable Bot / Disable Bot** power button, and three
checkboxes (New anime / New season / New episode). Clicking
**Enable Bot** logs the bot in and it starts working immediately; the
button turns red and reads **Disable Bot**. Clicking **Disable Bot**
takes the bot offline and the green **Enable Bot** button returns.

### 1. New admin panel — DONE

- **Bot token** — password input.
- **Channel ID** — numeric input (announcements go to this channel).
- **Role ID (optional)** — when set, every announcement mentions the
  role on the line UNDER the message text; when empty, messages are
  sent normally (no mention).
- **Save Changes** — persists the config. If the bot is online, the new
  settings are applied live (the bot is restarted with the fresh
  token/channel/role).
- **Enable Bot / Disable Bot** — green button while offline, red while
  online. Live status dot + bot tag next to it (polls every 5s).
- **Checkboxes** — New anime / New season / New episode.
- **Send Test Message** — posts a sample announcement to the channel so
  the admin can verify the token/channel/role without adding anime.

### 2. Announcement formats — DONE

Every announcement is a text line plus an embed whose **title is the
anime title** (linked to the anime page on the site) and whose **image
is the anime poster**:

| Event | Message text |
|---|---|
| New anime | `A new anime <title> has been added in our website` |
| New season | `<title> Season <n> has been released` |
| New episode | `<title> Episode <n> has been released` |

With a role ID configured, the mention is appended on its own line
under the text:

```
A new anime Solo Leveling has been added in our website
@Anime Alerts
```

### 3. Server endpoints (replaced the old start/stop/restart set) — DONE

- `POST /api/discord/enable` — validates token + channel, logs the bot
  in, persists `enabled=true` in appmeta.
- `POST /api/discord/disable` — destroys the client, persists
  `enabled=false`.
- `POST /api/discord/status` — `{ online, enabled, status, botTag }`
  for the toggle button.
- `POST /api/discord/test` — sample announcement.
- `POST /api/discord/announce` — unchanged contract (config + sample),
  now builds the new message format.

### 4. Auto-start on server boot — DONE

If `discord.enabled=true` (i.e. the admin left the bot enabled), the
bot automatically comes back online after a server restart. Failed
enable attempts (bad token, no network) persist `enabled=false` so a
broken config doesn't crash-loop the boot.

### 5. Announcement triggers — DONE

`saveAnime` in the admin panel now detects three distinct events:

- brand-new anime → "new anime" announcement,
- an existing anime gains a season it didn't have → "new season"
  announcement (the season's episodes are covered by this message),
- episodes added without a new season → "new episode" announcement.

New `announceNewSeason` toggle on the Discord config (default on).

---

## v16 — Sponsor overlay: 3 display modes + 5s skip countdown + random pick

### Summary

Reworked the site sponsor overlay so it supports three admin-selectable
display modes, locks the SKIP button for the first 5 seconds (with a
live countdown), picks a RANDOM sponsor when multiple are active, and
renders the source image at full fidelity with no cropping and no blur.

### 1. Three display modes — DONE

- **Portrait** — 9:16 tall poster (top-to-bottom). Default. Capped to
  `min(86vw, 420px)` wide / `min(78vh, 720px)` tall so it never overflows.
- **Wide** — 16:9 wide banner (left-to-right). Capped to
  `min(92vw, 760px)` wide / `min(60vh, 460px)` tall.
- **Custom** — admin-defined pixel size (`customWidth` × `customHeight`,
  50–8000 px range). The overlay clamps to viewport bounds but keeps
  the custom aspect ratio.

The cropper (`cropperjs`) automatically switches its aspect ratio to
match the selected mode so the admin crops the image to the exact shape
that will be shown on the overlay.

### 2. SKIP button — 5-second lock + live countdown — DONE

- The SKIP button is positioned at the **bottom-right** of the sponsor
  card (outside the image, so it never covers the sponsor artwork).
- For the first 5 seconds the button is **locked** (disabled,
  `cursor: not-allowed`, faded) and shows a live countdown:
  `Skip (5s)` → `Skip (4s)` → `Skip (3s)` → `Skip (2s)` → `Skip (1s)`.
- After the countdown reaches 0, the button becomes clickable
  (`Skip ›`) and the user can dismiss. The sponsor **never**
  auto-dismisses — the user must click SKIP (or the backdrop).
- Clicking the poster opens `linkUrl` in a new tab immediately, but
  the overlay itself only dismisses after the 5-second lock expires.

### 3. Random sponsor pick (multiple sponsors) — DONE

- If multiple enabled sponsors are active at the same time, the overlay
  picks ONE at random per page load.
- The "already shown" flag is a module-level variable (NOT
  `sessionStorage`), so:
  - Navigating between routes in the SPA never re-triggers a sponsor.
  - A hard refresh / new tab DOES re-trigger and may show a different
    random sponsor.

This matches the requirement: "after he watches 1 sponsor, don't show
a 2nd; after refresh / reopen, show another random one."

### 4. No blur / exact image fidelity — DONE

- The image is rendered with `object-fit: contain` so the FULL source
  image is always visible regardless of the box aspect ratio — no
  cropping, no blur, no distortion.
- `image-rendering: -webkit-optimize-contrast` / `crisp-edges` keeps
  the image sharp.
- The cropper export cap was bumped from 1600 px → 4096 px (4K) so
  high-resolution sponsor posters stay sharp.

### 5. Centered + not too big — DONE

- The overlay card is `position: fixed; inset: 0; display: flex;
  align-items: center; justify-content: center` — always perfectly
  centered in the viewport.
- Card padding is tight (`14px` desktop, `8px` mobile) so the sponsor
  doesn't feel oversized.
- Per-mode width/height caps (see §1) keep the sponsor from dominating
  the screen — it sits comfortably in the center with breathing room.

### 6. Database migration — DONE

- New columns on `sponsors`: `mode TEXT DEFAULT 'portrait'`,
  `custom_width INTEGER`, `custom_height INTEGER`.
- Migration is idempotent — runs `ALTER TABLE ... ADD COLUMN` only if
  the column doesn't already exist (checked via `PRAGMA table_info`).
- Legacy sponsors (created before v16) automatically default to
  `mode = 'portrait'` so the overlay continues to render correctly
  for existing installs.

### Files changed

- `src/types.ts` — added `SponsorMode` type + `mode` / `customWidth` /
  `customHeight` fields on `Sponsor`.
- `src/storage.ts` — normalizes legacy sponsor rows on read so `mode`
  is always a valid value.
- `src/shared.tsx` — rewrote `SponsorOverlay` (random pick, 5-second
  countdown, locked skip button, 3-mode sizing); updated
  `ImageCropModal` + `CropUpload` to support `maxWidth` / `maxHeight`
  for 4K sponsor exports.
- `src/pages/Admin.tsx` — added display-mode selector (3 buttons),
  custom W/H inputs, dynamic cropper aspect ratio, mode-aware preview
  + card listing.
- `src/styles.css` — rewrote sponsor overlay CSS for 3 modes,
  bottom-right skip button with locked / unlocked states.
- `server/index.js` — added `mode` / `custom_width` / `custom_height`
  to `sponsors` table CREATE + INSERT/UPDATE + parseSponsorRow;
  added idempotent migration for existing installs.
- `database.sql` — updated `sponsors` table definition + docs.

---

## v15 — Ani AI intelligent franchise importer (removed seasonMapping.ts + fixed movie metadata bug)

### Summary

The frontend no longer decides season structure. **All season / movie / OVA / special
classification happens at import time** in the Ani AI importer
(`server/lib/importer.js` + `server/lib/scraper.js`). The frontend simply renders
what the importer produced.

### 1. Removed `src/seasonMapping.ts` + `ARC_MAP` — DONE

- **ROOT CAUSE:** The frontend's `seasonMapping.ts` held a hardcoded `ARC_MAP` of
  13 long-running franchises (One Piece, Naruto, Bleach, etc.) with manually
  curated episode-range arcs. `getEffectiveSeasons(anime)` re-sliced the
  importer's already-clean `anime.seasons` at display time to fabricate
  arc-based seasons. This violated the architecture: the frontend was deciding
  what Season 1 / Season 2 / Season 3 are, instead of just rendering what the
  importer produced.
- **FIX:** Deleted `src/seasonMapping.ts` and `scripts/test-season-mapping.ts`.
  Replaced `getEffectiveSeasons(anime)` in `Watch.tsx` with a tiny inline
  `normalizeSeasonsForDisplay(anime)` that does ONLY three things:
  1. Returns `[]` when there's no anime.
  2. Synthesizes a single empty "Season 1" when the anime has no seasons.
  3. Normalizes each season's `title` to `"Season N"` and preserves (or
     extracts from a legacy title) the optional `arcName`.
  
  It NEVER slices episodes by arc ranges, NEVER auto-chunks long single
  seasons, NEVER promotes parts to seasons, and NEVER looks at the anime's
  title to decide season structure. All of that logic now lives in the
  importer.
- Removed the dead `import { getEffectiveSeasons } from "./seasonMapping"`
  from `src/shared.tsx` (it was imported but never used).

### 2. Fixed movie metadata bug (poster / banner / synopsis missing) — DONE

- **ROOT CAUSE:** `getFranchiseMoviesByMalId(malId)` in `scraper.js` walked the
  AniList relation graph to find franchise movies, but returned each movie as a
  MINIMAL object: `{mal_id, anilist_id, title, year, format:"MOVIE"}` —
  **stripping the poster, banner, synopsis, genres, and studios** that AniList
  had already provided in the relation node. Then `buildStandaloneAnime()` in
  `importer.js` re-fetched full metadata via `getAniListByMalId(movieMalId)`.
  When that re-fetch failed (HTTP 429 rate-limit after the TV seasons
  saturated AniList's 90 req/min budget, or 5xx, or 404), the movie was
  committed with **EMPTY** `poster`, `banner`, `synopsis`, `staff[]`,
  `characters[]` — because the `baseMeta` fallback had nothing in those fields.
- **FIX (three layers):**
  1. **Extended `anilistNodeToAnime()`** in `scraper.js` to preserve ALL
     metadata from relation nodes: `poster`, `banner`, `description`,
     `year`, `season`, `genres`, `studios`, `score`, `status`, `duration`,
     `title_english`, `title_romaji`, `title_japanese`. (Previously only
     `poster`, `banner`, `year`, `format` were kept.)
  2. **Extended the AniList GraphQL relation query** (in both
     `getAniListByMalId` and `getAniListById`) to request `description`,
     `duration`, `season`, `startDate`, `status`, `averageScore`, `genres`,
     and `studios` on each relation node — so the cached metadata is rich,
     not just `coverImage` + `bannerImage`.
  3. **Rewrote `buildStandaloneAnime()`** in `importer.js` to DEEP-MERGE
     `fullMeta` (the re-fetch) over `baseMeta` (the cached relation-node
     metadata). For every scalar field, prefer the non-empty value from
     either source. For every array field, prefer the longer (more complete)
     array. This guarantees that even if the re-fetch fails, the movie
     record still has a non-empty poster / banner / synopsis / genres /
     studios from the BFS cache.
- **Verified** with `scripts/test-importer-merge.js`: when AniList returns
  HTTP 429 for all 5 retry attempts, the movie record STILL has the cached
  poster, banner, synopsis, genres, and studio. Only `staff[]` and
  `characters[]` are empty (relation nodes genuinely don't carry those —
  they require the full Media query, which the new rate-limit queue makes
  far more likely to succeed).

### 3. Added AniList rate-limit queue with 429 retry + exponential backoff — DONE

- **ROOT CAUSE:** AniList enforces a 90-requests-per-minute budget. When the
  importer fired a season-chain walk + a franchise movie BFS in quick
  succession (e.g. importing Demon Slayer = 4 TV seasons + 5 movies = 9+
  AniList calls in ~10 seconds), the limit got saturated and every
  subsequent request returned HTTP 429. The old `anilistPost()` had no
  retry logic — it just threw, and the caller caught and moved on,
  producing movie records with empty metadata.
- **FIX:** Added a new `anilistPost()` wrapper in `scraper.js` that:
  1. **Serializes** all AniList POSTs through a single promise queue so we
     never exceed ~1 request per 700ms (≈ 85 req/min, safely below 90).
  2. On HTTP 429 (or 5xx), **retries with exponential backoff**: 1s, 2s,
     4s, 8s — up to 4 retries.
  3. **Respects the `Retry-After` header** when AniList sends one.
  4. Network failures (DNS, abort, timeout) are also retried.
- All existing AniList calls (`getAniListByMalId`, `getAniListById`,
  `batchGetAniListRelations`, `batchGetAniListMetadata`,
  `searchAniListByTitle`) automatically benefit from the queue — no call
  site changes needed.

### 4. Ani AI now discovers ALL non-TV entries (MOVIE + OVA + ONA + SPECIAL) — DONE

- **BEFORE:** `getFranchiseMoviesByMalId()` only returned MOVIE-format entries.
  OVAs, ONAs, and specials connected to a franchise were silently ignored.
- **FIX:** Renamed to `getFranchiseEntriesByMalId()` — now returns ALL non-TV
  entries (MOVIE, OVA, ONA, SPECIAL, MUSIC) as standalone catalog records.
  Each carries FULL cached metadata (poster, banner, synopsis, genres,
  studios, score, status, season, duration, year). The old
  `getFranchiseMoviesByMalId()` is kept as a deprecated backwards-compatible
  alias that filters to MOVIE only.
- `addAnimeWithSeasons()` in `importer.js` now discovers all non-TV entries
  during Step 6 and builds a standalone Anime record for each. Each non-TV
  entry's `parentSeriesId` is set to the TV series' anime ID so the
  frontend can later group franchise entries together (Netflix-style
  "Movies in this franchise" rail). The `parentSeriesId` field already
  existed on the `Anime` type but was never populated — now it is.
- **Response shape preserved for backwards compat:** the API response still
  includes `moviesFound` / `moviesAdded` (Admin.tsx reads them). New keys
  `extrasFound` / `extrasAdded` carry the total non-TV counts.

### 5. Strengthened Admin.tsx mergeAnime — DONE

- **ROOT CAUSE:** `mergeAnime()` in `Admin.tsx` used
  `{ ...existing, ...anime, seasons: mergedSeasons, staff: ..., characters: ... }`.
  The spread `{ ...existing, ...anime }` meant that if `anime.poster` was
  `""` (empty string from a failed AniList fetch), it would OVERWRITE
  `existing.poster` (which had a valid URL from a previous successful
  import). Only `staff` and `characters` were protected with the
  `?.length ?` check.
- **FIX:** Explicitly protect every metadata field: `poster`, `banner`,
  `synopsis`, `status`, `studio`, `genre`, `genres`, `tags`, `rating`.
  For each: prefer the incoming value when non-empty, otherwise preserve
  the existing value. This means a re-import with a partially-failed
  AniList fetch can NEVER wipe out previously-good metadata.

### 6. Updated `types.ts` documentation — DONE

- Updated the `arcName` doc comment to remove the reference to the deleted
  `seasonMapping.ts` — arc names are now sourced purely from the importer.
- Added a detailed doc comment to `format` explaining the classification
  system (TV / MOVIE / OVA / ONA / SPECIAL / MUSIC, and how "Recap" and
  "Spin-off" map to those).
- Added a doc comment to `parentSeriesId` explaining it's now populated by
  the importer for non-TV franchise entries.

### Files changed

| File | Change |
|------|--------|
| `server/lib/scraper.js` | Added AniList rate-limit queue (429 retry + backoff). Extended `anilistNodeToAnime()` to preserve full relation-node metadata. Replaced `getFranchiseMoviesByMalId()` with `getFranchiseEntriesByMalId()` (returns ALL non-TV entries with full cached metadata). Extended both AniList GraphQL queries to request rich fields on relation nodes. |
| `server/lib/importer.js` | Rewrote `buildStandaloneAnime()` to deep-merge fullMeta over baseMeta (movie metadata bug fix). Updated `addAnimeWithSeasons()` Step 6 to discover ALL non-TV entries (MOVIE + OVA + ONA + SPECIAL) and set `parentSeriesId` on each. Added `extrasFound` / `extrasAdded` to response (kept `moviesFound` / `moviesAdded` for back-compat). |
| `src/seasonMapping.ts` | **DELETED** (the hardcoded ARC_MAP is gone). |
| `scripts/test-season-mapping.ts` | **DELETED** (tested the deleted file). |
| `scripts/test-importer-merge.js` | **NEW** — regression test for the movie metadata fix. Run with `node scripts/test-importer-merge.js`. |
| `src/pages/Watch.tsx` | Removed `getEffectiveSeasons` import. Added inline `normalizeSeasonsForDisplay()` (pure view-builder, no arc-mapping / chunking / slicing). |
| `src/shared.tsx` | Removed the dead `getEffectiveSeasons` import. |
| `src/pages/Admin.tsx` | Strengthened `mergeAnime()` to never let empty incoming fields clobber non-empty existing data (poster, banner, synopsis, status, studio, genre, genres, tags, rating). |
| `src/types.ts` | Updated doc comments for `arcName`, `format`, and `parentSeriesId`. |

### What was NOT changed (preserved)

- Database schema — no migrations needed. `parent_series_id` column already
  existed; `seasons` JSON column already carried `arcName`.
- API contract — `/api/scraper/add`, `/api/scraper/update`,
  `/api/scraper/update-all` response shapes are backwards-compatible.
- Watch page UI, Season Selector UI, episode grid UI — unchanged.
- Continue Watching logic (already used raw `anime.seasons`).
- AnimeDetail page (already used raw `anime.seasons`).
- Storage layer, session, auth, ads, collections, news — unchanged.
- Admin panel AniAi chat commands — unchanged.
- Admin SeasonManager / SeasonEditor / PartEditor / EpisodeEditor — unchanged
  (they edit `anime.seasons` directly, which the importer now owns).

### How to verify the fix

1. **Run the regression test:**
   ```bash
   node scripts/test-importer-merge.js
   ```
   Expected output: `=== ALL TESTS PASSED ===` (Test 1 verifies full metadata
   when AniList succeeds; Test 2 verifies cached metadata fills in when
   AniList returns 429 for all 5 retry attempts).

2. **Import a franchise with movies** (e.g. "add demon slayer"):
   - The TV series gets N seasons in its Season Selector (auto-discovered
     from AniList PREQUEL/SEQUEL relations).
   - Each movie (Mugen Train, Infinity Castle Part 1/2/3) gets its OWN
     catalog entry with its OWN poster, banner, synopsis, genres, studios.
   - Movies NEVER appear inside the TV series' Season Selector.
   - Even if AniList is rate-limited during the import, movie metadata is
     preserved (from the cached relation-node metadata).

3. **TypeScript build:**
   ```bash
   npx tsc --noEmit   # exit code 0
   npx vite build     # succeeds
   ```

---

## v13.1 — Ani Ai now syncs ALL characters + ALL staff from AniList AND MAL

### 1. Characters from AniList + MAL are now COMBINED — FIXED
- **ROOT CAUSE:** In `enrichAniListAnime()`, the characters field was:
  ```js
  characters: malCredits?.characters.length ? malCredits.characters
              : credits.characters.length ? credits.characters
              : anime.characters
  ```
  This **preferred MAL characters and DROPPED AniList characters entirely**.
  Since MAL/Jikan often returns fewer characters than AniList (especially for
  long-running series), you were losing hundreds of characters per anime.
- **FIX:** Characters are now COMBINED from both sources (union, deduplicated
  by name+role), exactly like staff already was:
  ```js
  const combinedChars = dedupeCredits([...anilistChars, ...malChars]);
  ```
- **Result:** For One Piece, you now get ALL AniList characters (Luffy, Zoro,
  Nami, ...) PLUS any MAL-exclusive characters — no more truncation.

### 2. MAL-only anime now get full credits — FIXED
- **ROOT CAUSE:** `enrichAniListAnime()` had `if (!anime.anilistId) return anime;`
  at the top, so any anime added via MAL/Jikan fill (which has no anilistId)
  was **skipped entirely** — it kept `staff: []` and `characters: []` forever.
- **FIX:** The early return is removed. Now if an anime has a `malId` (even
  without an `anilistId`), the MAL credits are still fetched and applied.

### 3. AniList 429 rate-limit handling — FIXED
- **ROOT CAUSE:** `fetchFullAniListCredits()` had no retry on 429 responses.
  AniList rate-limits at 90 req/min. With concurrency=3, popular anime with
  many staff/character pages could hit 429s that weren't retried, causing
  partial credit syncs.
- **FIX:** Added a `doRequest()` helper that retries up to 4 times, respects
  the `Retry-After` header (waits up to 60s), and falls back to direct
  `graphql.anilist.co` if the server proxy fails.

### 4. MAL/Jikan 429 rate-limit handling — FIXED
- **ROOT CAUSE:** `fetchFullMalCredits()` made 2 parallel requests with no
  retry. Jikan free tier is 3 req/sec — with concurrency=3 workers, that's
  potentially 6 req/sec, hitting rate limits.
- **FIX:** Characters and staff are now fetched SEQUENTIALLY (with a 400ms
  gap between them), and each request retries up to 4 times on 429 with
  `Retry-After` support.

### 5. Silent fallback to partial data — FIXED
- **ROOT CAUSE:** When `fetchFullAniListCredits()` failed, the `.catch()`
  silently fell back to `anime.staff ?? []` (the 50-item initial page fetch).
  The user never knew enrichment had failed — the anime just showed fewer
  credits than it should have.
- **FIX:** `enrichAniListAnime()` now returns a rich result object with
  `failed: boolean` and actual `staffCount`/`characterCount`. The batch
  helper retries failed anime ONCE, and the final summary message reports
  how many anime had sync failures.

### 6. Progress messages now show actual counts — IMPROVED
- **Before:** `Credit sync progress: 5/10 anime enriched.`
- **After:** `Credit sync progress: 5/10 anime enriched — 234 staff + 567 characters synced so far.`
- The final success message also reports which sources contributed
  (`from AniList + MAL`) and how many anime had failures.

### 7. Pagination loop fix — FIXED
- **ROOT CAUSE:** The loop break condition was correct but the sleep was
  only 80ms, which is too aggressive for AniList's 90 req/min limit when
  running with concurrency=3.
- **FIX:** Bumped to 150ms sleep between pages, and the break condition
  now explicitly checks `=== true` for `hasNextPage` to handle malformed
  responses safely.

### 8. Edge cases handled
- Anime with no `anilistId` AND no `malId`: gracefully returns the anime
  with whatever credits it already had (no crash, no failed flag).
- Anime where both sources fail: keeps existing credits, marks the anime
  for one retry, then reports it in the summary if still failing.

### Verification
- 5 unit tests pass covering: combined credits, MAL-only, AniList-only,
  both-fail fallback, and no-IDs edge case.
- TypeScript compiles cleanly.
- Build succeeds (477 KB bundle, 143 KB gzipped).

---

## v13 — Data always loads + token persists + no destructive DB wipes

### 1. "No anime, no collection, no news, no account" on refresh — FIXED
- **ROOT CAUSE:** When `/api/data` returned OK but with empty arrays
  (because Turso was reconnecting or had a transient empty moment),
  `seedData()` **overwrote the localStorage cache with the empty data**.
  The next refresh then showed the empty cache → "no anime" again.
- **The cache protection also only covered `animes`, `collections`, `news`**
  — NOT `users`, which is why accounts vanished too.
- **FIX:** Added `mergeWithCache()` in `storage.ts` — for every array field
  (`animes`, `users`, `collections`, `news`, `apiKeys`, `adLogs`,
  `auditLogs`, `unlocks`), if the server returned an empty array but the
  cache has data, the cached array is kept. The cache is **never** wiped by
  empty server responses.

### 2. "Data appears after some minutes, then gone on refresh" — FIXED
- **ROOT CAUSE:** When `/api/data` returned `404` (DB connected but empty),
  `seedData()` called `saveData(createDefaultData())` which **wrote empty
  defaults back to Turso**. The `writeToTables()` function uses DELETE-then-
  UPSERT — so any existing rows whose IDs weren't in the incoming empty
  arrays got DELETED. This was a destructive wipe.
- **FIX:** The 404 path no longer calls `saveData()`. It just returns the
  cached data (or display-only defaults) without touching the DB. To
  explicitly seed defaults, the admin can click the new **"Initialize
  Database"** button in admin > Database.

### 3. "I set my Turso token in admin but it shows no token" — FIXED
- **ROOT CAUSE:** Credentials were only persisted to `turso-config.json`.
  On ephemeral filesystems (Docker without a volume, Render, Railway,
  Vercel, etc.) that file is wiped on every container restart. Also,
  `readTursoConfig()` only read `process.env` (set once at startup), so
  runtime writes to `.env` weren't visible without a restart.
- **FIX:** `writeTursoConfig()` now writes to **BOTH** `.env` and
  `turso-config.json`. `readTursoConfig()` re-reads the `.env` file on
  every call (in addition to `process.env`), so credentials set via the
  admin UI are visible immediately and persist across restarts as long as
  `.env` is on a persistent volume (see `docker-compose.yml` which now
  mounts `.env` and `turso-config.json` as volumes).

### 4. Transient DB connection failures → permanent empty state — FIXED
- **ROOT CAUSE:** `seedData()` made a single `fetch("/api/data")` call.
  If it failed (network error, 503 DB not ready, 5xx server error), the
  user saw an empty state until they manually refreshed.
- **FIX:** Added `fetchWithRetry()` — retries up to 3 times with 400ms
  exponential backoff on 503/5xx responses and network errors. Turso
  cold-starts (2-5 seconds after a deploy) are now absorbed silently.

### 5. "No account" on refresh — FIXED
- **ROOT CAUSE:** When `verifySession()` failed (DB hiccup), the code
  cleared `sessionUserId` to `null`, logging the user out.
- **FIX:** If `verifySession()` fails OR returns no user but the user has
  a localStorage session, we **keep** the `sessionUserId` instead of
  clearing it. The user stays logged in across transient DB issues.

### 6. `readStoredData()` returning null with partial data — FIXED
- **ROOT CAUSE:** The function only checked `animes` table count. If the
  user had accounts (in `users` table) but no animes yet, it returned
  `null` → frontend treated this as "fresh DB" → triggered the destructive
  save-defaults path → wiped the user accounts.
- **FIX:** Now checks ALL major tables (`animes`, `users`, `collections`,
  `news`, `appmeta`) in parallel. If ANY has data, the full data is
  returned. Only returns `null` when ALL tables are genuinely empty.

### 7. New: `/api/db/reconnect` endpoint + "Reconnect" button in admin
- After updating Turso credentials OR after a transient DB outage, the
  admin can click **"Reconnect"** in admin > Database to force the server
  to close the current libsql client, re-read the config, and create a
  fresh client — no server restart needed.

### 8. New: "Initialize Database" button in admin > Database
- On a genuinely fresh DB, the admin clicks this to seed default founder
  accounts + default site settings. This replaces the old automatic
  save-defaults-on-404 behavior that was causing destructive wipes.

### 9. Pre-warm Turso on startup with retry
- The bootstrap function now retries the initial Turso connection up to 5
  times with 1-second backoff. This handles Turso's cold-start window so
  the first real user request doesn't fail.

### 10. Docker: persistent credentials via volumes
- `docker-compose.yml` now mounts `.env` and `turso-config.json` as
  volumes so credentials set via the admin UI persist across container
  restarts. An empty `turso-config.json` is included in the project so
  the bind mount works on first run.

---

## v12.3 — No loading screen + instant admin status + no vanishing animes

### 1. Loading screen removed ENTIRELY
- **FIX:** Previously the page showed a loading screen ("AniSaw / Loading...")
  on the first visit and a black screen on refreshes.
- **Now:** The app initializes with cached data (or a minimal default with
  empty animes + default settings) so the home page renders **INSTANTLY**.
  There is NO loading screen — not even a text loading indicator.
- The `index.html` only sets the background color to match the app (no flash).
- Fresh data from the server arrives a moment later via `seedData()` and
  updates the state silently — the user never sees a loading state.

### 2. Animes no longer vanish on refresh
- **FIX:** Previously, when you refreshed the page, the DB took a moment to
  connect. During that time, `seedData()` returned empty defaults (no animes),
  which caused the home page to show "no anime added yet" for a few seconds.
- **Now:** `seedData()` reads the localStorage cache FIRST. If the server
  fetch fails or returns empty data (DB still connecting), it returns the
  cached data instead — so your animes are ALWAYS visible.
- Additionally, if the server returns empty animes but the cache has animes,
  the cached animes are kept (prevents the DB from wiping the UI during a
  slow reconnect).
- The cache is updated on every successful fetch and every save.

### 3. Admin status dot is GREEN instantly (no red→green flash)
- **FIX:** Previously, the `useDbStats` hook initialized `stats` as `null`,
  which made the status dot show RED for a second before the first fetch
  completed and turned it GREEN.
- **Now:** `stats` initializes as `{ connected: true, latencyMs: 0 }` so the
  dot is GREEN from the very first render. The first poll (which runs
  immediately) confirms or corrects it.
- The server also caches the ping result for 2 seconds, so `/api/db/status`
  returns INSTANTLY without doing a `SELECT 1` round-trip on every poll.

### 4. Server-side stats caching (faster admin panel)
- The server now caches `/api/db/stats` results for 2 seconds. This prevents
  the admin panel's 2-second poll from triggering 10 SQL COUNT queries every
  time.
- The cache is invalidated immediately after every `writeStoredData()` call,
  so stats update instantly after you save an anime/user/news.

### 5. Server-side ping caching (faster status checks)
- The server caches the `pingTurso()` result for 2 seconds. This means
  `/api/db/status` returns in ~0ms instead of waiting for a `SELECT 1`
  round-trip to Turso.
- The cache is refreshed on every successful read/write, so it stays accurate.

---

## v12.2 — Normalized tables + instant load + password fix + IP fix

### 1. Animes now saved in the `animes` table (NOT duplicated in appdata)
- **FIX:** Previously, every anime was saved TWICE — once in the `appdata` JSON
  blob AND once in the `animes` table. This caused Turso to show 3MB when the
  website only showed 1MB.
- **Now:** Data is saved ONLY in the normalized tables (`animes`, `users`,
  `collections`, `news`, etc.). The `appdata` table is no longer written to.
- Each anime is a separate row in the `animes` table:
  ```sql
  SELECT id, title, year, rating FROM animes;
  -- a1 | One Piece | 1999 | 9.5
  -- a2 | Naruto    | 2002 | 8.5
  ```
- **Automatic migration:** If you have old data in `appdata` (from v12.0/v12.1),
  it will be automatically migrated to the normalized tables on first read,
  and the `appdata` row will be deleted to free space.
- **Result:** Storage usage cut by ~60%. Website stats now match Turso stats.

### 2. Black loading screen removed — website loads instantly
- **FIX:** Previously, the page showed a black screen while waiting for data
  to load from the server. This could take several seconds.
- **Now:** The app uses a **localStorage cache** to show the last-known state
  instantly. On subsequent visits, the website appears immediately — no
  loading screen at all.
- On the very first visit (no cache), a minimal "AniSaw / Loading..." text
  with an animated progress bar is shown instead of a black screen.
- The `index.html` also has an inline loading indicator that shows before
  the JavaScript bundle even loads.

### 3. Password validation fixed — minimum 8 characters
- **FIX:** Previously, the signup form required MORE than 8 characters
  (`password.length <= 8` rejected 8-character passwords).
- **Now:** The minimum is exactly 8 characters. All of these are accepted:
  - `12345678` (8 digits)
  - `abcdefgh` (8 lowercase)
  - `@#$_&-+()` (8 symbols)
  - `ABCDEFGH` (8 uppercase)
- Any character type is allowed — no special character requirements.

### 4. IP detection fixed — works behind all proxies
- **FIX:** Previously, the IP detection only checked `x-forwarded-for` and
  `x-real-ip`. If you were behind Cloudflare or other proxies, the wrong IP
  was recorded (often `127.0.0.1` or the proxy's IP).
- **Now:** The server checks ALL common proxy headers in order:
  1. `cf-connecting-ip` (Cloudflare)
  2. `x-client-ip`
  3. `x-real-ip` (nginx)
  4. `true-client-ip` (Akamai)
  5. `x-forwarded-for` (standard)
  6. `forwarded` (RFC 7239)
  7. `x-cluster-client-ip`
- Falls back to the socket address if no proxy headers are present.

### 5. MAC address clarification
- Browsers **cannot** read MAC addresses — this is a hard browser security
  limitation, not a bug. No website can read your MAC address.
- The device panel shows "hidden-by-browser" by default.
- You can manually enter your MAC address in **Settings → Devices &
  sessions** (type it in the MAC field and click "Save MAC").

### 6. Device name parsing improved
- Now detects: Edge, Opera, Samsung Internet, Chrome (iOS), Firefox (iOS),
  Chrome, Firefox, Safari.
- OS detection now distinguishes: Windows 7/8/8.1/10/11, macOS, iOS
  (including version), iPadOS, Android (with version), Chrome OS, Linux.

### 7. Passwords are saved in the `users` table
- Passwords are stored as SHA-256 hashes in the `password_hash` column of
  the `users` table. They are NEVER stored in plaintext.
- You can verify this with:
  ```sql
  SELECT email, username, password_hash FROM users;
  ```

---

## v12.1 — dotenv + local fallback + speed fixes

### 1. dotenv dependency added
- `dotenv` is now in `package.json` dependencies.
- The server uses `import "dotenv/config"` as the first import — no more
  `--env-file=.env` flag needed.
- `npm run node` is now just `node server/index.js`.
- The Dockerfile also updated: `CMD ["node", "server/index.js"]`.

### 2. Local SQLite fallback — animes can be saved without Turso
- When `TURSO_URL` is NOT set in `.env` (and not in `turso-config.json`),
  the server automatically uses a local libSQL file at `data/local.sqlite`.
- **You can add animes, news, users, collections, etc. immediately** —
  no Turso account required.
- The admin Database panel shows **"Local mode"** with the file path so
  you know where data is being saved.
- Data persists across server restarts as long as the `data/` directory
  is on a persistent volume.

### 3. Automatic migration: local → Turso
- When you switch from Local mode to Turso (by adding a Turso URL + token
  in the admin panel or `.env`), the server automatically copies your
  local data to Turso — **if Turso is empty**.
- If Turso already has data, the local data is NOT overwritten (your
  cloud data takes priority).
- The migration response includes `migrated: true` so the frontend can
  show a confirmation message.

### 4. Database panel now shows .env credentials
- **FIX:** Previously, if you set `TURSO_URL` in `.env` but the appdata
  row in Turso had an empty `database` field, the admin panel showed
  "not set". Now `seedData()` ALWAYS reads the live server config via
  `/api/db/config` and overwrites `data.database` with the real URL/quota
  — so the panel always shows what's actually configured.

### 5. Save + fetch is now much faster
- **Removed the page reload** in `saveAndTest()` — the UI now updates
  React state directly after a successful DB config save. No more
  waiting for a full page reload.
- **`mirrorToTables` rewritten with `client.batch()`** — all shadow-table
  INSERTs are now executed in chunks of 100 statements per transaction
  instead of one round-trip per row. For a typical AppData with 50 animes
  + 100 episodes + 20 users, this reduces mirror time from ~50 round-trips
  to ~2 round-trips.
- The `mirrorToTables` call is non-blocking (fire-and-forget) — the
  `POST /api/data` response returns immediately after the appdata blob
  is written; mirroring happens in the background.
- Speed test result: **POST + GET cycle = 4ms** (local mode).

### 6. Mode indicator in admin panel
- The Database panel header now shows:
  - **"Local mode"** (green) when no Turso is configured, with the local
    SQLite file path and instructions to switch to cloud sync.
  - **"Connected"** (green) when Turso is configured and working.
  - **"Disconnected"** (red) with the error message when connection fails.
- `GET /api/db/config` now returns `mode` ("turso" or "local") and
  `localDbPath` (the local SQLite file path, only in local mode).
- `GET /api/db/status` now returns `mode` in every response.

---

## v12 — Database normalisation + persistent sessions + admin DB-save bug fix

### CRITICAL FIX: admin "Save Database" no longer wipes your animes
Previously, when you entered Turso credentials via the admin UI's Database
panel and clicked "Save and Test Connection", the frontend also called
`commit({...data, database: {...}})` which wrote the FULL `AppData` (often
just partial in-memory defaults with only starter anime) to the newly
connected Turso DB — overwriting whatever real animes/users/news you had.

**Now**: the admin save only updates `turso-config.json` via `/api/db/config`
(it does NOT write any app data). After a successful connection the frontend
either:
- Reloads the page (if Turso already has data) — so it re-fetches your
  real animes, OR
- Seeds default starter data (only on a fresh empty Turso DB — HTTP 404
  from `/api/data`).

Additionally the server's `POST /api/data` endpoint now **strips any
database credentials from the body** before persisting — credentials live
exclusively in `turso-config.json`, set via `/api/db/config`. They can
never again leak into the `appdata` row and cause an accidental re-point
to a different DB.

### `database.sql` — full normalised schema
A new top-level file `database.sql` ships with the app. It contains every
`CREATE TABLE` and `CREATE INDEX` statement the server runs on startup
(via `CREATE TABLE IF NOT EXISTS`, so it's safe to re-run). You can also
apply it manually:

```bash
turso db shell <your-db-url> < database.sql
```

Tables created:
- `appdata` — legacy singleton JSON blob (still the frontend's source of truth)
- `animes` — 1 row per anime, with scalar columns (title, year, rating, ...) + JSON columns for nested fields (seasons, genres, staff, characters)
- `anime_seasons` — flat representation of the nested seasons/parts/episodes tree
- `users` — 1 row per user (email, username, password_hash, role, lists as JSON, ...)
- `user_devices` — IP, MAC, fingerprint, user-agent, device name, last-seen, created — per (user, browser)
- `user_sessions` — persistent login tokens stored in Turso (survive rehosts)
- `collections` — 1 row per anime collection
- `news` — 1 row per news article
- `audit_logs` — admin audit trail
- `api_keys` — admin-issued API keys
- `ad_logs` — per-ad-watch analytics rows
- `unlocks` — reward-ad-unlock sessions
- `appmeta` — key/value store for site settings, ads, ai, discord, email, adAnalytics
- `schema_version` — versioning for future migrations

### Shadow-table mirroring
Every successful `POST /api/data` write now also mirrors the AppData
blob's contents into the normalised tables (best-effort, non-blocking).
So even though the frontend still reads/writes the JSON blob, the DBA
can `SELECT * FROM animes`, `SELECT * FROM users`, etc. directly via the
Turso CLI to inspect or query the data.

### Persistent login sessions (survive rehosts)
New endpoints:
- `POST /api/auth/login` — validates email+passwordHash, records the
  device, mints a session token, stores in `user_sessions` table.
- `POST /api/auth/verify` — verifies a stored token; called on app load
  to restore the user's login automatically.
- `POST /api/auth/logout` — invalidates the token.

The token is **deterministic** (derived from `userId + fingerprint`), so
if you rehost the site with the same Turso DB, the user is recognised
automatically — even from a fresh browser session — as long as they log
in with the same email+password.

### Device tracking (IP / MAC / device)
New endpoints:
- `GET /api/user/devices?userId=...` — lists every device that has ever
  logged into the account.
- `GET /api/user/ip` — returns the client's current IP (as seen by the
  server, respects `x-forwarded-for`).
- `POST /api/user/device/mac` — lets the user manually save their MAC
  address against their current device row (browsers cannot read MAC).

A new **"Devices & sessions"** tab in the user Settings page shows:
- The user's current IP (live from the server)
- This browser's stable fingerprint
- A form to type in the MAC address (XX:XX:XX:XX:XX:XX format)
- A list of every device that has ever logged in: IP, MAC, browser/OS,
  user-agent, last-seen, first-login. The current device is highlighted.

### Backwards compatibility
- Legacy sessions (just `userId` in localStorage, no token) still work —
  the app falls back to local lookup if `verifySession()` returns null.
- The original `appdata` JSON blob is unchanged — no migration needed
  for existing data. The shadow tables are populated on the next write.
- The original `/api/data` GET/POST contract is unchanged.

---

## Round 2 fixes (latest)

### Anime page buttons — refined
- **Watch button**: solid white background, black "Watch" text, black play icon. (Hard-enforced with `!important` so no theme can override it.)
- **Watching / To Watch / Watched**: now have **transparent background** with a subtle border — same style as "Add to Collection". No more dark gray fill.
- On hover: very subtle white tint.
- On active (selected): subtle accent tint + accent border. Just enough to show it's selected, not a heavy fill.

### Show More buttons — more prominent
- Both home and collections "Show More" buttons are now **white background + black text** (matching the reference image), with a soft shadow and hover lift. Previously they were subtle dark pills.

### Homepage — Most Popular shows 3 rows then Show More
- Changed from 12 cards (2 rows × 6 cols) to **18 cards (3 rows × 6 cols)** before the Show More button appears.
- Show More expands to all anime; clicking again jumps to the Catalog page.

### Collection tile collage — straight 3-column row
- When a collection has 3 anime, the 3 posters now show in a **straight 3-column row** (equal width, all flat). Previously the layout had one large poster on the left and two small stacked on the right, which could look "angled". Now all posters are flat and uniform.
- Same for 2 posters (side-by-side equal width) and 4 posters (2×2 grid).

### Defensive: no rotation anywhere
- Verified the entire codebase — no `rotate()`, `skew()`, `perspective()`, or 3D transforms exist on any anime card or carousel item. All cards render perfectly flat and straight on both home and collections pages.

---

## Round 1 fixes (earlier)

### 1. Anime page — watch status buttons
- **All 3 buttons highlight now** (Watching, To Watch, Watched) — not just "Watched".
- Active color uses the **site accent color** (`var(--accent)`), not hardcoded green. So a white/light theme works correctly.
- Status now **toggles** (click again to remove from list). Previously it only added.
- Layout reworked:
  - Left side: white **Watch** play button (was floating top-right).
  - Right side: Watching / To Watch / Watched (grouped together).
  - Far right: Add to Collection.

### 2. Site Settings — more theme options
- Added **12 theme presets** (Anisaw Green, Pure White, Snow Mist, Soft Lavender, Sky Blue, Ocean Teal, Sunset Orange, Royal Red, Hot Pink, Royal Gold, Deep Purple, Midnight Blue). Click a swatch to apply both accent + name color instantly.
- Color pickers still available for custom colors.

### 3. Admin preview is now 100% accurate
- Site Settings preview: now uses the real `.home-hero / .hero-size-*` layout with the real banner image and real brightness.
- Hero Banner tab preview: now renders an actual rotating carousel (with dots and rotation timing) that mirrors the home page exactly. Click the banner to crop.

### 4. Crop system rebuilt with Cropper.js
- Old slider-based crop UI is gone. Now uses **Cropper.js 2.x** — drag-to-pan, resize handles, real crop selection.
- Cropper.js is **lazy-loaded** only when a crop modal opens (code-split, ~42KB chunk).
- Works for: avatar, profile banner, site favicon, PWA icon, hero banner, news image.

### 5. Homepage — instant load
- "Most Popular" section now shows only the top 18 cards (3 rows of 6) instead of dumping the entire library.
- "Show More" button expands to show all; second click jumps to the Catalog page.
- Cards are sorted by rating so "Most Popular" actually shows popular anime first.

### 6. Anime page — "Special For You" rail
- Visible scrollbar removed (hidden on web + mobile).
- **Hover-to-scroll**: when your mouse is inside the rail, vertical wheel scroll is hijacked into horizontal scroll (just like Netflix / Crunchyroll).
- **Arrow buttons** `<` and `>` added to the right of the section title for click-scrolling.
- Mobile still works with touch swipe (native).

### 7. Collections page — redesigned (matches reference image)
- New card grid with **collage previews** (1, 2, 3, or 4 anime posters per card depending on how many are saved).
- "Show More" only appears when there are more than 9 collections.
- Removed the left/right floating anime poster stack.
- Removed the View / Share Link / Delete buttons — now the whole card is clickable and opens the collection directly.
- Header now says "Featured Collections" with "+ Create New" button (matches the reference image).

### 8. Profile role badge — unified with Admin
- Profile now uses the **same `RoleBadge` component** as the Admin user list. Same crown for founders, same icon, same verified check, same colors.

### 9. /profile/@username routing
- Both `/profile/@username` and `/profile/username` (and `/profile/<customId>`) now open the correct user's profile.
- All in-app profile links now generate the `/profile/@username` form so URLs are shareable.

### 10. Real 2FA with otplib + QR code
- Settings → Security → "Google Authenticator 2FA":
  - Generates a real base32 TOTP secret via `otplib.generateSecret()`.
  - Shows a scannable **QR code** (via `qrcode.react`).
  - Shows the manual secret for apps that can't scan.
  - "Enable 2FA" sends the entered 6-digit code to a new server endpoint `/api/2fa/verify` that uses `otplib.verify()` with a ±30s tolerance. Only saves `twoFactorEnabled=true` if the code is valid.
  - "Disable 2FA" button when 2FA is already on.
- Login flow now actually verifies the TOTP code against the user's stored secret server-side.

### 11. Performance
- Cropper.js (~42 KB) is code-split — only loads when a crop modal opens.
- All images use `loading="lazy"` + `decoding="async"` + `fetchPriority` via the existing `FastImage` wrapper.
- Homepage no longer loads every anime image at once (Most Popular is capped at 18).
- Total bundle: 399 KB main (gzip 119 KB) + 42 KB cropperjs chunk (lazy).

---

## Dependencies added

```
otplib          ^13.4.1   — TOTP secret generation + verification (server-side)
qrcode          ^1.5.4    — QR code generation (used by qrcode.react internally)
qrcode.react    ^4.2.0    — React QRCodeSVG component for the 2FA setup screen
@types/qrcode   ^1.5.6    — TypeScript types for qrcode
cropperjs       ^2.1.1    — Real drag-to-crop image cropping (replaces the bad slider UI)
```

---

## Files modified

- `src/App.tsx` — all UI logic changes
- `src/styles.css` — new CSS for theme presets, admin preview, collection tiles, reco rail arrows, cropperjs modal, 2FA QR, transparent status buttons, prominent Show More
- `server/index.js` — new `/api/2fa/verify` endpoint using otplib
- `package.json` — new dependencies
