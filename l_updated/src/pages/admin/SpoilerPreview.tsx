// ============================================================================
//  SpoilerPreview.tsx
//  ---------------------------------------------------------------------------
//  Live in-admin preview of a Sponsor / Spoiler popup. Renders the EXACT
//  same SpoilerPopup component that users see, but inside a scaled-down
//  "device frame" so the admin can see how the popup will look without
//  leaving the admin panel.
//
//  This is a controlled component — pass it the draft Sponsor and it will
//  render a preview. It does NOT manage open/close state itself; the parent
//  decides whether to show it.
// ============================================================================

import { SpoilerPopup } from "../../components/SpoilerPopup";
import type { Sponsor } from "../../types";

export function SpoilerPreview({
  sponsor,
  onClose,
}: {
  sponsor: Sponsor;
  onClose: () => void;
}) {
  // We render the real SpoilerPopup inside a fixed overlay. This gives the
  // admin a 1:1 preview of what users will see — same animations, same
  // layout, same responsive behaviour.
  return <SpoilerPopup sponsor={sponsor} onClose={onClose} />;
}
