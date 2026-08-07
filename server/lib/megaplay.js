// =============================================================================
//  MegaPlay URL builder
// -----------------------------------------------------------------------------
//  MegaPlay (https://megaplay.buzz) hosts streams keyed by MAL ID + episode
//  number + language. We build the streaming/embed URL:
//
//     https://megaplay.buzz/stream/mal/{malId}/{epNum}/{language}
//
//  where {language} is "sub" or "dub".
//
//  IMPORTANT: MegaPlay blocks direct browser access (returns Error 410 if
//  the request has no Referer). Iframes work fine because browsers send a
//  Referer for embedded cross-origin content. The iframe on the watch page
//  must NOT set referrerPolicy="no-referrer" — the default policy works.
// =============================================================================



const MEGAPLAY_BASE = "https://megaplay.buzz/stream/mal";
const MEGAPLAY_BASE_ANI = "https://megaplay.buzz/stream/ani";

/** Build the MegaPlay embed URL for a single episode using the MAL ID. */
function buildMegaPlayUrl(malId, epNum, language = "sub") {
  return `${MEGAPLAY_BASE}/${malId}/${epNum}/${language}`;
}

/** Build a MegaPlay URL using the AniList ID (fallback when no MAL ID). */
function buildMegaPlayUrlAniList(anilistId, epNum, language = "sub") {
  return `${MEGAPLAY_BASE_ANI}/${anilistId}/${epNum}/${language}`;
}

export {
  MEGAPLAY_BASE,
  MEGAPLAY_BASE_ANI,
  buildMegaPlayUrl,
  buildMegaPlayUrlAniList,
};
