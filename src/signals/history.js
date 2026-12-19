import { lookupAnimeByImdbOrTmdb } from "../providers/anime_map.js";
import { fetchLetterboxdRss, mergeLetterboxdIntoHistory } from "./letterboxd.js";
import {
  analyzeStremioLibrary,
  fetchStremioLibrary,
  fetchStremioLikes,
} from "./stremio.js";

/**
 * Unified Stage-1 User Signal Collector:
 * Fetches Stremio library, Stremio Loved/Liked reactions, and optional public
 * Letterboxd RSS ratings in parallel, merges explicit +/- signals, and tags
 * anime seeds offline via Fribb/anime-lists (0 extra API calls).
 */
export async function loadAnalyzedUserHistory(
  authKey,
  {
    letterboxdUsername = "",
    fetchImpl = fetch,
    bypassCache = false,
    nowMs = Date.now(),
  } = {}
) {
  const [rawLibrary, likesData, letterboxdEntries] = await Promise.all([
    fetchStremioLibrary(authKey, { fetchImpl, bypassCache }),
    fetchStremioLikes(authKey, { fetchImpl, bypassCache }),
    letterboxdUsername
      ? fetchLetterboxdRss(letterboxdUsername, { fetchImpl, bypassCache })
      : Promise.resolve([]),
  ]);

  const analyzed = analyzeStremioLibrary(rawLibrary, nowMs, likesData);
  const merged = mergeLetterboxdIntoHistory(analyzed, letterboxdEntries, nowMs);

  // Offline zero-cost anime tagging + domain ratio estimation across full library
  const watchedAnilistIds = new Set();
  for (const type of ["movie", "series"]) {
    const tagList = (list) =>
      list.map((s) => {
        const hit = lookupAnimeByImdbOrTmdb(s.imdbId, s.tmdbId, type);
        if (!hit) return s;
        for (const alId of hit.allAnilistIds) watchedAnilistIds.add(alId);
        return {
          ...s,
          isAnime: true,
          anilistId: hit.primaryAnilistId,
          allAnilistIds: hit.allAnilistIds,
        };
      });

    merged.seedsByType[type] = tagList(merged.seedsByType[type] || []);
    merged.droppedByType[type] = tagList(merged.droppedByType[type] || []);
  }

  merged.watchedAnilistIds = watchedAnilistIds;
  return merged;
}
