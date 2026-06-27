# AnisawP — Fixed Build

## How to run

```bash
npm install          # installs otplib, qrcode, qrcode.react, cropperjs (+ existing deps)
npm run build        # tsc + vite build -> dist/
npm run node         # starts the Node server on http://127.0.0.1:8080
```

Open http://127.0.0.1:8080 and log in as founder.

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
