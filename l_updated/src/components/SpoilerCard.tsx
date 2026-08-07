// ============================================================================
//  SpoilerCard.tsx
//  ---------------------------------------------------------------------------
//  A single card in the admin "Sponsor / Spoiler" list. Shows a thumbnail,
//  title, status badge (Active / Scheduled / Disabled / Expired), priority,
//  time window, and the action buttons (Edit / Enable-Disable / Delete /
//  Preview).
//
//  This is a pure presentational component — all mutations are delegated to
//  the parent via callbacks. It does NOT call commit() directly.
// ============================================================================

import type { Sponsor } from "../types";
import { formatIst, breakdownDuration } from "../shared";

export function SpoilerCard({
  sponsor,
  nowTick,
  onEdit,
  onToggle,
  onDelete,
  onPreview,
}: {
  sponsor: Sponsor;
  nowTick: number;                     // live "now" so the countdown updates
  onEdit: () => void;
  onToggle: () => void;
  onDelete: () => void;
  onPreview: () => void;
}) {
  const now = nowTick;
  const startMs = sponsor.grantedAt ? new Date(sponsor.grantedAt).getTime() : -Infinity;
  const endMs = sponsor.expiresAt ? new Date(sponsor.expiresAt).getTime() : Infinity;
  const inWindow = now >= startMs && now <= endMs;
  const expired = sponsor.expiresAt ? now > endMs : false;

  let status = "Active";
  let statusColor = "#4ade80";
  if (!sponsor.enabled) { status = "Disabled"; statusColor = "#888"; }
  else if (expired) { status = "Expired"; statusColor = "#ef4444"; }
  else if (!inWindow) { status = "Scheduled"; statusColor = "#eab308"; }

  // Live countdown to expiry.
  const remainingMs = sponsor.expiresAt ? endMs - now : Infinity;
  const cd = breakdownDuration(remainingMs);

  // Thumbnail — use the best available visual.
  const thumb = sponsor.gifUrl?.trim() || sponsor.posterUrl?.trim() || sponsor.imageUrl?.trim();

  // Display locations badge.
  const locs = Array.isArray(sponsor.displayLocations) && sponsor.displayLocations.length > 0
    ? sponsor.displayLocations
    : ["home"];
  const locLabel = locs.includes("all") ? "Site-wide" : locs.map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(", ");

  return (
    <div className="admin-panel spoiler-card" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", gap: 12 }}>
        {/* Thumbnail */}
        <div style={{
          width: 72, height: 96, flexShrink: 0,
          background: "#0a0a0a", borderRadius: 8, overflow: "hidden",
          display: "flex", alignItems: "center", justifyContent: "center",
        }}>
          {thumb
            ? <img src={thumb} alt={sponsor.title} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            : <span style={{ color: "#666", fontSize: 10 }}>No image</span>}
        </div>

        {/* Title + meta */}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
            <strong style={{ fontSize: 14, wordBreak: "break-word" }}>{sponsor.title || "Untitled popup"}</strong>
            <span style={{
              fontSize: 10, padding: "2px 8px", borderRadius: 999,
              background: `${statusColor}22`, color: statusColor, fontWeight: 700,
              whiteSpace: "nowrap", flexShrink: 0,
            }}>{status}</span>
          </div>
          {sponsor.subtitle && (
            <p style={{ fontSize: 11, color: "#888", margin: "4px 0 0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {sponsor.subtitle}
            </p>
          )}
          <div style={{ fontSize: 11, color: "#aaa", display: "flex", flexDirection: "column", gap: 2, marginTop: 6 }}>
            <span>📍 {locLabel}</span>
            <span>⚡ Priority: {Number(sponsor.priority) || 1}</span>
            {sponsor.buttonText && <span>🔘 {sponsor.buttonText}</span>}
            {sponsor.grantedAt && <span><strong style={{ color: "#d4af37" }}>Added:</strong> {formatIst(sponsor.grantedAt) || "—"}</span>}
            {sponsor.expiresAt && <span><strong style={{ color: "#d4af37" }}>End:</strong> {formatIst(sponsor.expiresAt) || "—"}</span>}
            {sponsor.expiresAt && (
              <span style={{ fontFamily: "monospace", color: remainingMs > 0 ? "#4ade80" : "#ef4444" }}>
                {remainingMs > 0
                  ? `⏳ ${String(cd.days).padStart(2, "0")}d ${String(cd.hours).padStart(2, "0")}h ${String(cd.minutes).padStart(2, "0")}m ${String(cd.seconds).padStart(2, "0")}s`
                  : "Expired"}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Action buttons */}
      <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
        <button className="btn-outline" style={{ flex: 1 }} onClick={onEdit}>Edit</button>
        <button className="btn-outline" style={{ flex: 1 }} onClick={onPreview}>Preview</button>
        <button className="btn-outline" style={{ flex: 0 }} onClick={onToggle} title={sponsor.enabled ? "Disable" : "Enable"}>
          {sponsor.enabled ? "⚫" : "⚪"}
        </button>
        <button className="danger" style={{ flex: 0 }} onClick={onDelete} title="Delete">🗑</button>
      </div>
    </div>
  );
}
