// ============================================================================
//  SpoilerEditor.tsx
//  ---------------------------------------------------------------------------
//  The admin edit form for a Sponsor / Spoiler popup. Renders ALL 16 fields
//  requested by the upgrade spec:
//    1.  Popup Title
//    2.  Subtitle
//    3.  Banner Image   (imageUrl)
//    4.  Poster Image   (posterUrl)
//    5.  GIF Upload     (gifUrl)
//    6.  Background Color
//    7.  Button Text
//    8.  Button Link
//    9.  Guide Items
//    10. Show Once / Always
//    11. Start Date     (grantedAt — kept as "Added at" read-only when editing)
//    12. End Date       (expiresAt — duration picker OR explicit datetime)
//    13. Priority
//    14. Auto Close Time
//    15. Enable Animation
//    16. Mobile Layout Toggle
//
//  Plus: Secondary Button (text + link), Video URL, Display Locations
//  (home / watch / all).
//
//  All media uploads go through the existing CropUpload component
//  (cropper.js) so the admin can crop images to the right aspect ratio.
//  Banner = 16:9, Poster = 9:16 (portrait), GIF = 16:9 (no crop for GIFs
//  is handled inside CropUpload — it preserves animation).
//
//  The editor is a CONTROLLED component — the parent owns the draft and
//  passes it down. onChange is called on every keystroke.
// ============================================================================

import { useState } from "react";
import type { Sponsor, SpoilerGuideItem } from "../../types";
import { makeId } from "../../storage";
import {
  CropUpload, formatIst, breakdownDuration, computePremiumExpiry,
} from "../../shared";

// ── Helpers ────────────────────────────────────────────────────────────────

const LOCATION_OPTIONS: { value: "home" | "watch" | "all"; label: string }[] = [
  { value: "home", label: "Homepage" },
  { value: "watch", label: "Watch page" },
  { value: "all", label: "Site-wide (every page)" },
];

// Predefined background color swatches the admin can pick from quickly.
const COLOR_SWATCHES = [
  "#ffffff", "#0f0f0f", "#1a1a2e", "#16213e", "#0f3460",
  "#e94560", "#f5a623", "#7bed9f", "#70a1ff", "#5352ed",
  "#ff6b9d", "#c44569", "#f8b500", "#00b894", "#0984e3",
];

// ── Duration picker (mirrors the premium-user picker) ─────────────────────

function DurationPicker({
  value, onChange, label,
}: {
  value: { days: number; hours: number; minutes: number; seconds: number };
  onChange: (v: { days: number; hours: number; minutes: number; seconds: number }) => void;
  label?: string;
}) {
  return (
    <div>
      {label && <div style={{ fontSize: 12, color: "#aaa", marginBottom: 6 }}>{label}</div>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8 }}>
        <label className="field"><span>Days</span><input type="number" min={0} value={value.days} onChange={(e) => onChange({ ...value, days: Math.max(0, Number(e.target.value) || 0) })} /></label>
        <label className="field"><span>Hours</span><input type="number" min={0} max={23} value={value.hours} onChange={(e) => onChange({ ...value, hours: Math.max(0, Math.min(23, Number(e.target.value) || 0)) })} /></label>
        <label className="field"><span>Minutes</span><input type="number" min={0} max={59} value={value.minutes} onChange={(e) => onChange({ ...value, minutes: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
        <label className="field"><span>Seconds</span><input type="number" min={0} max={59} value={value.seconds} onChange={(e) => onChange({ ...value, seconds: Math.max(0, Math.min(59, Number(e.target.value) || 0)) })} /></label>
      </div>
    </div>
  );
}

// ── Guide items editor ────────────────────────────────────────────────────

function GuideItemsEditor({
  items, onChange,
}: {
  items: SpoilerGuideItem[];
  onChange: (items: SpoilerGuideItem[]) => void;
}) {
  const add = () => {
    onChange([...items, { id: makeId("guide"), icon: "✅", text: "" }]);
  };
  const update = (id: string, patch: Partial<SpoilerGuideItem>) => {
    onChange(items.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  };
  const remove = (id: string) => {
    onChange(items.filter((it) => it.id !== id));
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {items.length === 0 && (
        <p className="muted" style={{ fontSize: 12 }}>No guide items. Add tips, instructions, or feature highlights.</p>
      )}
      {items.map((item) => (
        <div key={item.id} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
          <input
            value={item.icon}
            onChange={(e) => update(item.id, { icon: e.target.value })}
            placeholder="✅"
            style={{ width: 48, textAlign: "center", fontSize: 16 }}
            maxLength={4}
          />
          <input
            value={item.text}
            onChange={(e) => update(item.id, { text: e.target.value })}
            placeholder="Instruction / tip text"
            style={{ flex: 1 }}
          />
          <button className="danger" style={{ flex: 0 }} onClick={() => remove(item.id)} title="Remove">✕</button>
        </div>
      ))}
      <button className="btn-outline" style={{ alignSelf: "flex-start" }} onClick={add}>+ Add guide item</button>
    </div>
  );
}

// ── Main editor ───────────────────────────────────────────────────────────

export function SpoilerEditor({
  draft,
  onChange,
  onSave,
  onCancel,
  onPreview,
  isNew,
}: {
  draft: Sponsor;
  onChange: (next: Sponsor) => void;
  onSave: () => void;
  onCancel: () => void;
  onPreview: () => void;
  isNew: boolean;
}) {
  // Duration picker state for the "active window" — when the admin picks a
  // duration, we compute expiresAt = now + duration on save. We keep the
  // picker state LOCAL to the editor and only commit it to the draft when
  // saving (via onSave in the parent, which reads this state through a ref).
  const [duration, setDuration] = useState(() => {
    if (draft.expiresAt) {
      const remainingMs = new Date(draft.expiresAt).getTime() - Date.now();
      const bd = breakdownDuration(remainingMs);
      return { days: bd.days, hours: bd.hours, minutes: bd.minutes, seconds: bd.seconds };
    }
    return { days: 30, hours: 0, minutes: 0, seconds: 0 };
  });
  // Expose the duration to the parent via a hidden field on the draft.
  // The parent reads this on save. (Using a closure ref would be cleaner
  // but requires forwardRef; the hidden field is simpler and works.)
  // We store it as a non-rendered property on the draft object.
  // Actually, simpler: we just call onChange with the updated expiresAt
  // whenever the duration changes. That way the draft is always the source
  // of truth.
  const handleDurationChange = (next: { days: number; hours: number; minutes: number; seconds: number }) => {
    setDuration(next);
    const allZero = !next.days && !next.hours && !next.minutes && !next.seconds;
    if (allZero) {
      // Keep existing expiresAt (if any) — don't reset.
      return;
    }
    onChange({
      ...draft,
      grantedAt: draft.grantedAt || new Date().toISOString(),
      expiresAt: computePremiumExpiry(next.days, next.hours, next.minutes, next.seconds),
    });
  };

  // Live "End at" preview.
  const endAtPreview = formatIst(draft.expiresAt);
  const addedAtPreview = formatIst(draft.grantedAt);
  const countdownMs = draft.expiresAt ? new Date(draft.expiresAt).getTime() - Date.now() : 0;
  const cd = breakdownDuration(countdownMs);

  // ── Field update helpers ──
  const set = <K extends keyof Sponsor>(key: K, value: Sponsor[K]) => {
    onChange({ ...draft, [key]: value });
  };

  const toggleLocation = (loc: "home" | "watch" | "all") => {
    const current = Array.isArray(draft.displayLocations) ? [...draft.displayLocations] : ["home"];
    // "all" is exclusive — if selected, replace the whole list.
    if (loc === "all") {
      set("displayLocations", ["all"]);
      return;
    }
    // If "all" was previously selected and the user picks a specific page,
    // remove "all" and add the specific page.
    const withoutAll = current.filter((l) => l !== "all");
    if (withoutAll.includes(loc)) {
      const next = withoutAll.filter((l) => l !== loc);
      set("displayLocations", next.length === 0 ? ["home"] : next);
    } else {
      set("displayLocations", [...withoutAll, loc]);
    }
  };

  const locations = Array.isArray(draft.displayLocations) && draft.displayLocations.length > 0
    ? draft.displayLocations
    : ["home"];

  return (
    <section className="admin-panel" style={{ marginBottom: 16, border: "1px solid var(--accent)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <h3>{isNew ? "New Spoiler / Popup" : "Edit Spoiler / Popup"}</h3>
        <button className="btn-outline" onClick={onPreview} title="Preview the popup as users will see it">👁 Preview</button>
      </div>

      {/* ── Section 1: Text content ── */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12, marginBottom: 16 }}>
        <label className="field">
          <span>1. Popup Title <span style={{ color: "#888" }}>(emoji + colorful text supported)</span></span>
          <input value={draft.title} onChange={(e) => set("title", e.target.value)} placeholder="🎉 Big Anime Marathon!" />
        </label>
        <label className="field">
          <span>2. Subtitle</span>
          <input value={draft.subtitle || ""} onChange={(e) => set("subtitle", e.target.value)} placeholder="Join the weekend marathon — 48 hours non-stop" />
        </label>
      </div>

      {/* ── Section 2: Media (banner / poster / gif / video) ── */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--accent, #4ade80)" }}>Media</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: 16 }}>
          {/* Banner image (16:9) */}
          <div>
            <label className="field">
              <span>3. Banner Image URL <span style={{ color: "#888" }}>(16:9, shown at top)</span></span>
              <input
                value={draft.imageUrl.startsWith("data:") ? "" : draft.imageUrl}
                onChange={(e) => set("imageUrl", e.target.value)}
                placeholder="https://example.com/banner.jpg"
              />
            </label>
            <CropUpload label="Upload & crop banner (16:9)" aspect={16 / 9} onDone={(url) => set("imageUrl", url)} />
          </div>

          {/* Poster image (9:16 portrait) */}
          <div>
            <label className="field">
              <span>4. Poster Image URL <span style={{ color: "#888" }}>(9:16 portrait, optional)</span></span>
              <input
                value={(draft.posterUrl || "").startsWith("data:") ? "" : (draft.posterUrl || "")}
                onChange={(e) => set("posterUrl", e.target.value)}
                placeholder="https://example.com/poster.jpg"
              />
            </label>
            <CropUpload label="Upload & crop poster (9:16)" aspect={9 / 16} onDone={(url) => set("posterUrl", url)} />
          </div>

          {/* GIF upload (16:9, animation preserved) */}
          <div>
            <label className="field">
              <span>5. GIF URL <span style={{ color: "#888" }}>(animation preserved through cropper)</span></span>
              <input
                value={(draft.gifUrl || "").startsWith("data:") ? "" : (draft.gifUrl || "")}
                onChange={(e) => set("gifUrl", e.target.value)}
                placeholder="https://example.com/anim.gif"
              />
            </label>
            <CropUpload label="Upload GIF (16:9)" aspect={16 / 9} onDone={(url) => set("gifUrl", url)} />
          </div>

          {/* Video URL */}
          <div>
            <label className="field">
              <span>Video URL <span style={{ color: "#888" }}>(mp4 / webm, optional — overrides images)</span></span>
              <input
                value={draft.videoUrl || ""}
                onChange={(e) => set("videoUrl", e.target.value)}
                placeholder="https://example.com/clip.mp4"
              />
            </label>
            <p className="muted" style={{ fontSize: 11, marginTop: 4 }}>If set, the popup plays this video instead of showing an image. Auto-plays muted + looped.</p>
          </div>
        </div>
      </div>

      {/* ── Section 3: Background color + buttons ── */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--accent, #4ade80)" }}>Appearance & Actions</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          {/* Background color */}
          <label className="field">
            <span>6. Background Color</span>
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="color"
                value={draft.backgroundColor || "#ffffff"}
                onChange={(e) => set("backgroundColor", e.target.value)}
                style={{ width: 40, height: 32, padding: 0, border: "1px solid #333", borderRadius: 6, background: "transparent" }}
              />
              <input
                value={draft.backgroundColor || ""}
                onChange={(e) => set("backgroundColor", e.target.value)}
                placeholder="#ffffff"
                style={{ flex: 1, minWidth: 80 }}
              />
            </div>
            <div style={{ display: "flex", gap: 4, marginTop: 6, flexWrap: "wrap" }}>
              {COLOR_SWATCHES.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => set("backgroundColor", c)}
                  style={{
                    width: 22, height: 22, borderRadius: 4, border: "1px solid #333",
                    background: c, cursor: "pointer", padding: 0,
                  }}
                  title={c}
                />
              ))}
            </div>
          </label>

          {/* Button text */}
          <label className="field">
            <span>7. Button Text</span>
            <input value={draft.buttonText || ""} onChange={(e) => set("buttonText", e.target.value)} placeholder="Play Now" />
          </label>

          {/* Button link */}
          <label className="field">
            <span>8. Button Link</span>
            <input value={draft.buttonLink || ""} onChange={(e) => set("buttonLink", e.target.value)} placeholder="https://example.com/play" />
          </label>

          {/* Secondary button text */}
          <label className="field">
            <span>Secondary Button Text <span style={{ color: "#888" }}>(optional)</span></span>
            <input value={draft.secondaryButtonText || ""} onChange={(e) => set("secondaryButtonText", e.target.value)} placeholder="Learn More" />
          </label>

          {/* Secondary button link */}
          <label className="field">
            <span>Secondary Button Link <span style={{ color: "#888" }}>(optional)</span></span>
            <input value={draft.secondaryButtonLink || ""} onChange={(e) => set("secondaryButtonLink", e.target.value)} placeholder="https://example.com/about" />
          </label>
        </div>
      </div>

      {/* ── Section 4: Guide items ── */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--accent, #4ade80)" }}>9. Guide / Tips Box <span style={{ color: "#888", fontWeight: 400 }}>(optional)</span></div>
        <GuideItemsEditor
          items={Array.isArray(draft.guideItems) ? draft.guideItems : []}
          onChange={(items) => set("guideItems", items)}
        />
      </div>

      {/* ── Section 5: Behaviour ── */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--accent, #4ade80)" }}>Behaviour</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          {/* Show once / always */}
          <label className="field">
            <span>10. Show Once / Always</span>
            <select
              value={draft.showOnce ? "once" : "session"}
              onChange={(e) => set("showOnce", e.target.value === "once")}
            >
              <option value="session">Once per session (default)</option>
              <option value="once">Once ever (localStorage)</option>
            </select>
          </label>

          {/* Priority */}
          <label className="field">
            <span>13. Priority <span style={{ color: "#888" }}>(higher = shown first)</span></span>
            <input
              type="number"
              min={1}
              max={100}
              value={Number(draft.priority) || 1}
              onChange={(e) => set("priority", Math.max(1, Number(e.target.value) || 1))}
            />
          </label>

          {/* Auto close */}
          <label className="field">
            <span>14. Auto Close Time <span style={{ color: "#888" }}>(seconds, 0 = never)</span></span>
            <input
              type="number"
              min={0}
              value={Number(draft.autoCloseSeconds) || 0}
              onChange={(e) => set("autoCloseSeconds", Math.max(0, Number(e.target.value) || 0))}
            />
          </label>

          {/* Enable animation */}
          <label className="field">
            <span>15. Enable Animation</span>
            <select
              value={draft.enableAnimation === false ? "off" : "on"}
              onChange={(e) => set("enableAnimation", e.target.value === "on")}
            >
              <option value="on">On (fade + scale)</option>
              <option value="off">Off (instant)</option>
            </select>
          </label>

          {/* Mobile layout */}
          <label className="field">
            <span>16. Mobile Layout</span>
            <select
              value={draft.mobileLayout ? "compact" : "default"}
              onChange={(e) => set("mobileLayout", e.target.value === "compact")}
            >
              <option value="default">Default (same as desktop)</option>
              <option value="compact">Compact (mobile-optimized)</option>
            </select>
          </label>
        </div>

        {/* Display locations */}
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 12, color: "#aaa", marginBottom: 6 }}>Display Locations (where the popup can appear)</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {LOCATION_OPTIONS.map((opt) => {
              const active = locations.includes(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => toggleLocation(opt.value)}
                  style={{
                    padding: "6px 14px", borderRadius: 999, border: `1px solid ${active ? "var(--accent, #4ade80)" : "#333"}`,
                    background: active ? "rgba(74,222,128,.12)" : "transparent",
                    color: active ? "var(--accent, #4ade80)" : "#aaa",
                    fontSize: 12, fontWeight: 600, cursor: "pointer",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* ── Section 6: Time window ── */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--accent, #4ade80)" }}>Active Window</div>
        <DurationPicker
          value={duration}
          onChange={handleDurationChange}
          label="11 / 12. Quick duration from now (sets Start = now, End = now + duration)"
        />
        <div style={{ marginTop: 12, display: "flex", gap: 24, flexWrap: "wrap", fontSize: 13 }}>
          {draft.grantedAt && (
            <span><strong style={{ color: "#d4af37" }}>Added at (start):</strong> {addedAtPreview || "—"}</span>
          )}
          <span><strong style={{ color: "#d4af37" }}>End at:</strong> {endAtPreview || "—"}</span>
          {draft.expiresAt && (
            <span style={{ fontFamily: "monospace", color: countdownMs > 0 ? "#4ade80" : "#ef4444" }}>
              {countdownMs > 0
                ? `⏳ ${String(cd.days).padStart(2, "0")}d ${String(cd.hours).padStart(2, "0")}h ${String(cd.minutes).padStart(2, "0")}m ${String(cd.seconds).padStart(2, "0")}s`
                : "Expired / not yet active"}
            </span>
          )}
        </div>
        {/* Explicit datetime override for end date */}
        <div style={{ marginTop: 12 }}>
          <label className="field">
            <span>Explicit End Date / Time <span style={{ color: "#888" }}>(optional — overrides the duration picker)</span></span>
            <input
              type="datetime-local"
              value={draft.expiresAt ? toLocalInput(draft.expiresAt) : ""}
              onChange={(e) => {
                const iso = fromLocalInput(e.target.value);
                set("expiresAt", iso);
                if (iso && !draft.grantedAt) set("grantedAt", new Date().toISOString());
              }}
            />
          </label>
        </div>
        <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>
          Leave duration at 0 and the explicit End Date empty to make the popup always active. Saving with a duration re-stamps "Added at" to now.
        </p>
      </div>

      {/* ── Section 7: Enabled toggle ── */}
      <div style={{ marginBottom: 16 }}>
        <label className="field">
          <span>Enabled</span>
          <select value={String(draft.enabled)} onChange={(e) => set("enabled", e.target.value === "true")}>
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </label>
      </div>

      {/* ── Action buttons ── */}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn-primary" onClick={onSave}>Save Spoiler</button>
        <button className="btn-outline" onClick={onPreview}>👁 Preview</button>
        <button className="btn-outline" onClick={onCancel}>Cancel</button>
      </div>
    </section>
  );
}

// ── datetime-local helpers (kept local to this file) ──────────────────────
// Format an ISO timestamp as YYYY-MM-DDTHH:mm in Asia/Kolkata for
// <input type="datetime-local">. Returns "" for falsy/invalid input.
function toLocalInput(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(d);
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  } catch { return ""; }
}

// Parse a datetime-local value (Asia/Kolkata) back to ISO.
function fromLocalInput(value: string): string | undefined {
  if (!value) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi] = m;
  const fakeUtc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi));
  const trueUtc = fakeUtc - (5 * 60 + 30) * 60 * 1000;
  return new Date(trueUtc).toISOString();
}
