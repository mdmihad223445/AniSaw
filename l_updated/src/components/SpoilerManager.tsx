// ============================================================================
//  SpoilerManager.tsx
//  ---------------------------------------------------------------------------
//  The top-level admin component for the Sponsor / Spoiler popup system.
//  Renders:
//    * The "Add Spoiler" button + section header
//    * The SpoilerEditor (when creating / editing)
//    * The SpoilerPreview (when the admin clicks "Preview")
//    * The list of SpoilerCard entries (with live countdowns)
//
//  This component is the ONLY thing SponsorAdmin (in Admin.tsx) renders.
//  It owns the editing state and delegates all data mutations to the
//  parent's commit() callback — so the existing save system is untouched.
// ============================================================================

import { useEffect, useState } from "react";
import type { AppData, Sponsor } from "../types";
import { makeId } from "../storage";
import { formatIst, breakdownDuration } from "../shared";
import { SpoilerCard } from "./SpoilerCard";
import { SpoilerEditor } from "../pages/admin/SpoilerEditor";
import { SpoilerPreview } from "../pages/admin/SpoilerPreview";

// Factory for a fresh blank sponsor with sensible defaults.
function blankSponsor(): Sponsor {
  return {
    id: makeId("sponsor"),
    title: "",
    subtitle: "",
    imageUrl: "",
    posterUrl: "",
    gifUrl: "",
    videoUrl: "",
    linkUrl: "",
    buttonText: "",
    buttonLink: "",
    secondaryButtonText: "",
    secondaryButtonLink: "",
    guideItems: [],
    backgroundColor: "#ffffff",
    priority: 1,
    showOnce: false,
    grantedAt: undefined,
    expiresAt: undefined,
    autoCloseSeconds: 0,
    enableAnimation: true,
    mobileLayout: false,
    displayLocations: ["home"],
    enabled: true,
    createdAt: new Date().toISOString(),
  };
}

export function SpoilerManager({
  data,
  commit,
  setMessage,
}: {
  data: AppData;
  commit: (d: AppData) => void;
  setMessage: (v: string) => void;
}) {
  const sponsors = Array.isArray(data.sponsors) ? data.sponsors : [];
  const [editing, setEditing] = useState<Sponsor | null>(null);
  const [previewing, setPreviewing] = useState<Sponsor | null>(null);
  // Live "now" tick so the card countdowns update every second.
  const [nowTick, setNowTick] = useState(Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // ── Save logic ────────────────────────────────────────────────────────
  // Mirrors the premium-user applyRoleChange logic: when saving, if the
  // draft has a non-zero duration we re-stamp grantedAt = now and
  // expiresAt = now + duration (handled inside SpoilerEditor via the
  // duration picker). When saving an existing sponsor whose expiresAt
  // hasn't changed, we preserve both timestamps.
  const saveDraft = () => {
    if (!editing) return;
    if (!editing.title?.trim()) { setMessage("Popup title is required."); return; }
    if (!editing.imageUrl?.trim() && !editing.posterUrl?.trim() && !editing.gifUrl?.trim() && !editing.videoUrl?.trim()) {
      setMessage("At least one media (banner / poster / GIF / video) is required."); return;
    }

    const exists = sponsors.some((s) => s.id === editing.id);
    const cleaned: Sponsor = {
      ...editing,
      // If no buttonLink is set but linkUrl is (legacy), keep linkUrl.
      // If buttonLink is set, also copy it to linkUrl for backward compat
      // with old SponsorOverlay code paths.
      linkUrl: editing.buttonLink?.trim() || editing.linkUrl,
      guideItems: Array.isArray(editing.guideItems) ? editing.guideItems.filter((g) => g.text.trim()) : [],
      priority: Number(editing.priority) || 1,
      autoCloseSeconds: Math.max(0, Number(editing.autoCloseSeconds) || 0),
    };

    const nextSponsors = exists
      ? sponsors.map((s) => (s.id === cleaned.id ? cleaned : s))
      : [...sponsors, cleaned];
    commit({ ...data, sponsors: nextSponsors });
    setEditing(null);
    setMessage(exists ? "Spoiler updated." : "Spoiler created.");
  };

  const addNew = () => {
    setEditing(blankSponsor());
  };

  const deleteSponsor = (sponsor: Sponsor) => {
    if (!confirm(`Delete spoiler "${sponsor.title || "Untitled"}"? This cannot be undone.`)) return;
    commit({ ...data, sponsors: sponsors.filter((s) => s.id !== sponsor.id) });
    setMessage("Spoiler deleted.");
  };

  const toggleEnabled = (sponsor: Sponsor) => {
    const updated = { ...sponsor, enabled: !sponsor.enabled };
    commit({ ...data, sponsors: sponsors.map((s) => (s.id === sponsor.id ? updated : s)) });
  };

  const openEdit = (sponsor: Sponsor) => {
    setEditing({ ...sponsor });
  };

  const openPreview = (sponsor: Sponsor) => {
    setPreviewing({ ...sponsor });
  };

  const isNew = editing ? !sponsors.some((s) => s.id === editing.id) : false;

  // ── Render ────────────────────────────────────────────────────────────
  return (
    <div>
      <div className="admin-section-head">
        <div>
          <h2>Spoiler / Popup</h2>
          <p>Create modern, animated popups that appear on the homepage, watch page, or site-wide. Each popup uses a premium modal design (dark blurred overlay, large rounded container, smooth scale-in animation). Supports banner / poster / GIF / video, primary + secondary buttons, guide box, priority, auto-close, and show-once logic.</p>
        </div>
        <button className="btn-primary" onClick={addNew}>+ Add Spoiler</button>
      </div>

      {/* Editor */}
      {editing && (
        <SpoilerEditor
          draft={editing}
          onChange={(next) => setEditing(next)}
          onSave={saveDraft}
          onCancel={() => setEditing(null)}
          onPreview={() => setPreviewing({ ...editing })}
          isNew={isNew}
        />
      )}

      {/* Empty state */}
      {sponsors.length === 0 && !editing && (
        <div className="empty-state" style={{ padding: 40, textAlign: "center", color: "#888" }}>
          <p>No spoilers yet. Click "Add Spoiler" to create your first popup.</p>
        </div>
      )}

      {/* List */}
      {sponsors.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: 16 }}>
          {sponsors.map((sponsor) => (
            <SpoilerCard
              key={sponsor.id}
              sponsor={sponsor}
              nowTick={nowTick}
              onEdit={() => openEdit(sponsor)}
              onToggle={() => toggleEnabled(sponsor)}
              onDelete={() => deleteSponsor(sponsor)}
              onPreview={() => openPreview(sponsor)}
            />
          ))}
        </div>
      )}

      {/* Live preview overlay — renders the REAL SpoilerPopup so the admin
          sees exactly what users will see. */}
      {previewing && (
        <SpoilerPreview
          sponsor={previewing}
          onClose={() => setPreviewing(null)}
        />
      )}

      {/* Hidden helper: summary of active popups for the admin's convenience.
          Shown at the bottom so it doesn't push the list down. */}
      {sponsors.length > 0 && (
        <div style={{ marginTop: 24, padding: 12, background: "rgba(255,255,255,.03)", borderRadius: 8, fontSize: 12, color: "#888" }}>
          <strong style={{ color: "#aaa" }}>Active now:</strong>{" "}
          {sponsors.filter((s) => {
            if (!s.enabled) return false;
            const now = Date.now();
            const startMs = s.grantedAt ? new Date(s.grantedAt).getTime() : -Infinity;
            const endMs = s.expiresAt ? new Date(s.expiresAt).getTime() : Infinity;
            return now >= startMs && now <= endMs;
          }).length}
          {" / "}
          {sponsors.length}
          {" — "}
          {sponsors.filter((s) => {
            if (!s.enabled) return false;
            const now = Date.now();
            const startMs = s.grantedAt ? new Date(s.grantedAt).getTime() : -Infinity;
            const endMs = s.expiresAt ? new Date(s.expiresAt).getTime() : Infinity;
            return now >= startMs && now <= endMs;
          }).map((s) => s.title || "Untitled").join(", ") || "(none)"}
        </div>
      )}
    </div>
  );
}
