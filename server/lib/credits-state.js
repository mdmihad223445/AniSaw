// =============================================================================
//  AniSaw credits completeness — server/lib/credits-state.js
// -----------------------------------------------------------------------------
//  v27.2 — CHARACTERS AND STAFF ARE TRACKED INDEPENDENTLY.
//
//  ROOT CAUSES THIS FIXES (v27.1 and earlier):
//    1. enrichWithCharacters() skipped enrichment when EITHER list was
//       non-empty — an anime with characters but no staff was treated as
//       "already enriched" and its staff was NEVER fetched.
//    2. AniList pagination stopped silently after a failed page and kept the
//       PARTIAL result — nothing recorded "this list is incomplete", so…
//    3. the completeness verifier compared fetched-vs-fetched (always equal)
//       and creditGapsByFranchise() only flagged rows missing BOTH lists —
//       "characters but no staff" never looked like a gap.
//
//  THE MODEL — per category ("chars" | "staff"), one of:
//    "not_fetched"   never attempted (or the source failed before any data)
//    "partial"       some pages fetched, pagination stopped early (page error)
//    "complete"      all pages fetched (AniList said hasNextPage=false)
//    "verified_empty"  the source was reached successfully and genuinely has
//                    zero entries (after enough observations to trust it) —
//                    treated as complete so we never retry forever.
//
//  A title is FULLY ENRICHED only when BOTH categories are "complete" or
//  "verified_empty". The state is persisted on the anime row (credits_state
//  JSON column) so later Auto Add runs can fill exactly the missing half.
// =============================================================================

export const CREDIT_CATEGORIES = ["chars", "staff"];

// The number of genuine "source reached, zero entries" observations before we
// believe a category is truly empty. AniList occasionally returns an empty
// page set for a valid id (cache lag on new titles), so one observation is
// not enough; five is plenty without being an endless-retry machine.
const EMPTY_CONFIRMATIONS = 5;

export const DEFAULT_CREDITS_STATE = { chars: "not_fetched", staff: "not_fetched" };

const TERMINAL_STATES = new Set(["complete", "verified_empty"]);
const VALID_STATES = new Set(["not_fetched", "partial", "complete", "verified_empty"]);

/** Parse a stored credits_state JSON value; unknown shapes fall back to
 *  inferred state from the row's actual lists (back-compat for rows written
 *  before the column existed). */
export function parseCreditsState(raw, characters, staff) {
  let parsed = null;
  if (typeof raw === "string" && raw.trim()) {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  } else if (raw && typeof raw === "object") {
    parsed = raw;
  }
  // Back-compat inference: rows created before v27.2 have no state at all.
  // A non-empty list was fully paginated by the old code OR partially — we
  // cannot know which, so a NON-EMPTY list is treated as "complete" (the
  // no-downgrade rule protects it regardless) and an empty list as
  // "not_fetched" (so the verifier re-checks it and can mark it empty).
  const infer = (list) => (Array.isArray(list) && list.length > 0 ? "complete" : "not_fetched");
  return {
    chars: VALID_STATES.has(parsed?.chars) ? parsed.chars : infer(characters),
    staff: VALID_STATES.has(parsed?.staff) ? parsed.staff : infer(staff),
    emptyObservations: {
      chars: Number(parsed?.emptyObservations?.chars ?? 0),
      staff: Number(parsed?.emptyObservations?.staff ?? 0),
    },
    updatedAt: parsed?.updatedAt ?? undefined,
  };
}

export function isCategoryComplete(state, category) {
  if (!state) return false;
  return TERMINAL_STATES.has(state[category]);
}

export function isFullyEnriched(state) {
  if (!state) return false;
  return TERMINAL_STATES.has(state.chars) && TERMINAL_STATES.has(state.staff);
}

/** Which categories still need work? Empty array = fully enriched. */
export function missingCategories(state) {
  if (!state) return ["chars", "staff"];
  const out = [];
  if (!TERMINAL_STATES.has(state.chars)) out.push("chars");
  if (!TERMINAL_STATES.has(state.staff)) out.push("staff");
  return out;
}

/** Record one genuine "source reached, list is empty" observation. Returns
 *  the updated state (possibly promoting the category to verified_empty). */
export function observeEmpty(state, category) {
  const emptyObservations = {
    ...(state.emptyObservations ?? {}),
    [category]: Number(state.emptyObservations?.[category] ?? 0) + 1,
  };
  const confirmed = emptyObservations[category] >= EMPTY_CONFIRMATIONS;
  return {
    ...state,
    [category]: confirmed ? "verified_empty" : (state[category] === "complete" ? "complete" : "not_fetched"),
    emptyObservations,
    updatedAt: new Date().toISOString(),
  };
}

/** Merge a fetch outcome into the state for one category.
 *  outcome.sourceReached      — did we get a real answer from the provider?
 *  outcome.count              — how many entries the provider returned.
 *  outcome.paginationComplete — did pagination run to hasNextPage=false? */
export function applyFetchOutcome(state, category, outcome) {
  if (!outcome.sourceReached) {
    // Transport/source failure — the category keeps a NON-terminal state so a
    // later run retries it. If it previously looked complete we keep that
    // (its data was written from a fully paginated fetch at some point).
    return {
      ...state,
      [category]: state[category] === "complete" ? "complete" : "partial",
      updatedAt: new Date().toISOString(),
    };
  }
  if (outcome.count === 0) {
    // Source reached and truly empty — count the observation (multiple
    // observations promote to verified_empty).
    return observeEmpty(state, category);
  }
  return {
    ...state,
    [category]: outcome.paginationComplete ? "complete" : "partial",
    emptyObservations: { ...(state.emptyObservations ?? {}), [category]: 0 },
    updatedAt: new Date().toISOString(),
  };
}
