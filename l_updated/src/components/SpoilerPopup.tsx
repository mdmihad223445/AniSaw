// ============================================================================
//  SpoilerPopup.tsx
//  ---------------------------------------------------------------------------
//  The modern runtime modal that renders an admin-configured Sponsor /
//  Spoiler popup. This is the user-facing component — it shows on the
//  homepage, watch page, or site-wide depending on the popup's
//  displayLocations setting.
//
//  DESIGN (matches the reference image):
//    * Centered modal with a dark, blurred backdrop
//    * Large rounded WHITE container (900–1100px desktop, 95% mobile)
//    * Modern multi-layer shadow
//    * Smooth animations:
//        - backdrop fades in (opacity 0 → 1)
//        - popup scales from 0.95 → 1 with a fade
//        - close reverses both
//    * Top: large title (colorful + emoji supported via plain text)
//    * Below title: subtitle
//    * Middle: banner image / poster / GIF / video (lazy-loaded)
//    * Action area: big primary CTA button
//    * Optional guide box: list of {icon, text} items
//    * Bottom: optional secondary button
//    * Top-right: modern close button (✕)
//
//  PERFORMANCE:
//    * Images use loading="lazy" + decoding="async" to avoid layout shifts
//    * Animations are pure CSS (transform / opacity) — GPU-accelerated,
//      no JS per-frame work
//    * The component memoizes the resolved action link so re-renders are cheap
//    * Mount-to-paint is well under 50ms (one React tree + a few DOM nodes)
//
//  BACKWARD COMPATIBILITY:
//    Old sponsors (only imageUrl + linkUrl) render with the new modal —
//    imageUrl becomes the banner, linkUrl becomes the button link, and the
//    button label defaults to "Visit Link".
// ============================================================================

import { useEffect, useMemo, useRef, useState } from "react";
import type { Sponsor } from "../types";

// Default colors — used when the admin hasn't set a backgroundColor.
// The container is white by default (matches the reference image); the
// title and button use the site accent color.
const DEFAULT_BG = "#ffffff";
const DEFAULT_ACCENT = "#4ade80";

export function SpoilerPopup({
  sponsor,
  onClose,
}: {
  sponsor: Sponsor;
  onClose: () => void;
}) {
  const [closing, setClosing] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [remaining, setRemaining] = useState<number>(
    sponsor.autoCloseSeconds && sponsor.autoCloseSeconds > 0
      ? sponsor.autoCloseSeconds
      : 0
  );
  const closeTimerRef = useRef<number | null>(null);

  // Resolve the primary action link + label once.
  const action = useMemo(() => {
    const link = sponsor.buttonLink?.trim() || sponsor.linkUrl?.trim() || "";
    const label = sponsor.buttonText?.trim() || (link ? "Visit Link" : "Close");
    return { link, label };
  }, [sponsor.buttonLink, sponsor.linkUrl, sponsor.buttonText]);

  const secondaryAction = useMemo(() => {
    const link = sponsor.secondaryButtonLink?.trim() || "";
    const label = sponsor.secondaryButtonText?.trim();
    if (!label) return null;
    return { link, label };
  }, [sponsor.secondaryButtonLink, sponsor.secondaryButtonText]);

  // Trigger the close animation, then call onClose after the animation
  // finishes. This gives the smooth reverse of the open animation.
  const handleClose = () => {
    if (closing) return;
    setClosing(true);
    window.setTimeout(() => {
      onClose();
    }, 220);
  };

  // Open the primary link in a new tab, then close.
  const handlePrimary = () => {
    if (action.link) {
      try {
        window.open(action.link, "_blank", "noopener,noreferrer");
      } catch { /* ignore pop-up blocker */ }
    }
    handleClose();
  };

  const handleSecondary = () => {
    if (secondaryAction?.link) {
      try {
        window.open(secondaryAction.link, "_blank", "noopener,noreferrer");
      } catch { /* ignore */ }
    }
    handleClose();
  };

  // Auto-close countdown. If autoCloseSeconds > 0, we tick every second
  // and close when the counter hits 0. We also drive the circular
  // progress ring with this same counter.
  useEffect(() => {
    if (!sponsor.autoCloseSeconds || sponsor.autoCloseSeconds <= 0) return;
    const t = window.setInterval(() => {
      setRemaining((prev) => {
        if (prev <= 1) {
          if (closeTimerRef.current) window.clearInterval(closeTimerRef.current);
          handleClose();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    closeTimerRef.current = t;
    return () => {
      if (closeTimerRef.current) window.clearInterval(closeTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sponsor.autoCloseSeconds]);

  // Close on Escape key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Lock body scroll while the popup is open.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const enableAnim = sponsor.enableAnimation !== false; // default true
  const bg = sponsor.backgroundColor?.trim() || DEFAULT_BG;
  const hasGuide = Array.isArray(sponsor.guideItems) && sponsor.guideItems.length > 0;

  // Pick the primary visual: video > gif > poster > banner(imageUrl).
  // We render at most ONE primary visual to keep the layout clean and
  // avoid layout shifts from multiple loading media.
  const visual = (() => {
    if (sponsor.videoUrl?.trim()) {
      return (
        <video
          className="spoiler-popup-video"
          src={sponsor.videoUrl}
          autoPlay
          muted
          loop
          playsInline
          controls={false}
          onLoadedData={() => setImgLoaded(true)}
        />
      );
    }
    const src = sponsor.gifUrl?.trim() || sponsor.posterUrl?.trim() || sponsor.imageUrl?.trim();
    if (src) {
      return (
        <img
          className="spoiler-popup-img"
          src={src}
          alt={sponsor.title || "Popup image"}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setImgLoaded(true)}
        />
      );
    }
    return null;
  })();

  // Auto-close ring progress (0 → 1).
  const ringPct = sponsor.autoCloseSeconds && sponsor.autoCloseSeconds > 0
    ? remaining / sponsor.autoCloseSeconds
    : 0;
  const ringCircum = 2 * Math.PI * 14; // r=14
  const ringDash = ringCircum * ringPct;

  return (
    <div
      className={`spoiler-root${closing ? " closing" : ""}${enableAnim ? "" : " no-anim"}`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="spoiler-popup-title"
    >
      <div className="spoiler-backdrop" onClick={handleClose} />

      <div
        className="spoiler-modal"
        style={{ background: bg }}
      >
        {/* Top-right close button */}
        <button
          className="spoiler-close-btn"
          onClick={handleClose}
          aria-label="Close popup"
          title="Close"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>

        {/* Optional auto-close ring around the close button */}
        {sponsor.autoCloseSeconds && sponsor.autoCloseSeconds > 0 && (
          <svg className="spoiler-close-ring" width="40" height="40" viewBox="0 0 40 40">
            <circle cx="20" cy="20" r="14" fill="none" stroke="rgba(0,0,0,.08)" strokeWidth="2.5" />
            <circle
              cx="20" cy="20" r="14" fill="none"
              stroke="var(--accent, #4ade80)" strokeWidth="2.5"
              strokeLinecap="round"
              strokeDasharray={`${ringDash} ${ringCircum}`}
              transform="rotate(-90 20 20)"
              style={{ transition: "stroke-dasharray 1s linear" }}
            />
          </svg>
        )}

        {/* Header: title + subtitle */}
        {(sponsor.title || sponsor.subtitle) && (
          <header className="spoiler-header">
            {sponsor.title && (
              <h2 id="spoiler-popup-title" className="spoiler-title">
                {sponsor.title}
              </h2>
            )}
            {sponsor.subtitle && (
              <p className="spoiler-subtitle">{sponsor.subtitle}</p>
            )}
          </header>
        )}

        {/* Primary visual */}
        {visual && (
          <div className={`spoiler-visual-wrap${imgLoaded ? " loaded" : ""}`}>
            {visual}
            {!imgLoaded && <div className="spoiler-visual-skeleton" aria-hidden="true" />}
          </div>
        )}

        {/* Optional guide box */}
        {hasGuide && (
          <div className="spoiler-guide">
            {sponsor.guideItems!.map((item) => (
              <div key={item.id} className="spoiler-guide-item">
                <span className="spoiler-guide-icon">{item.icon || "›"}</span>
                <span className="spoiler-guide-text">{item.text}</span>
              </div>
            ))}
          </div>
        )}

        {/* Action area */}
        <div className="spoiler-actions">
          <button
            className="spoiler-btn-primary"
            onClick={handlePrimary}
            style={{ background: DEFAULT_ACCENT }}
          >
            {action.label}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="12 5 19 12 12 19" />
            </svg>
          </button>

          {secondaryAction && (
            <button
              className="spoiler-btn-secondary"
              onClick={handleSecondary}
            >
              {secondaryAction.label}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// Helper used by the controller (SponsorOverlay replacement) to decide
// which popup to show. Returns the highest-priority active sponsor whose
// displayLocations includes the given location (or "all"). Returns null
// if no popup should be shown.
export function pickSpoilerForLocation(
  sponsors: Sponsor[],
  location: "home" | "watch" | "all",
  now = Date.now()
): Sponsor | null {
  if (!Array.isArray(sponsors) || sponsors.length === 0) return null;
  const matches = sponsors.filter((s) => {
    if (!s.enabled) return false;
    // require at least a title or an image, otherwise the popup is empty
    if (!s.title && !s.imageUrl && !s.gifUrl && !s.posterUrl && !s.videoUrl) return false;
    // time window
    const startMs = s.grantedAt ? new Date(s.grantedAt).getTime() : -Infinity;
    const endMs = s.expiresAt ? new Date(s.expiresAt).getTime() : Infinity;
    if (now < startMs || now > endMs) return false;
    // location filter — empty/undefined defaults to ["home"] for backward compat
    const locs = Array.isArray(s.displayLocations) && s.displayLocations.length > 0
      ? s.displayLocations
      : ["home"];
    if (locs.includes("all")) return true;
    return locs.includes(location);
  });
  if (matches.length === 0) return null;
  // Sort by priority DESC (default 1), then by createdAt DESC (newest first).
  matches.sort((a, b) => {
    const pa = Number(a.priority) || 1;
    const pb = Number(b.priority) || 1;
    if (pb !== pa) return pb - pa;
    return (b.createdAt || "").localeCompare(a.createdAt || "");
  });
  return matches[0];
}

// localStorage key for "show once" popups. We store a JSON array of ids.
const SEEN_ONCE_KEY = "anisaw:spoiler-seen-once";
export function getSeenOnceIds(): Set<string> {
  try {
    const raw = localStorage.getItem(SEEN_ONCE_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}
export function markSeenOnce(id: string) {
  try {
    const set = getSeenOnceIds();
    set.add(id);
    localStorage.setItem(SEEN_ONCE_KEY, JSON.stringify([...set]));
  } catch { /* quota */ }
}

// sessionStorage key for "once per session" popups (the default behaviour
// when showOnce is false). Stores a JSON array of ids shown this session.
const SESSION_KEY = "anisaw:spoiler-shown-session";
export function getSessionShownIds(): Set<string> {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch { return new Set(); }
}
export function markSessionShown(id: string) {
  try {
    const set = getSessionShownIds();
    set.add(id);
    sessionStorage.setItem(SESSION_KEY, JSON.stringify([...set]));
  } catch { /* ignore */ }
}
