import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ANIME_MAP_PATH = path.join(__dirname, "../../model/anime_id_map.json");

let cachedMap = undefined;

/**
 * Lazily loads our compact offline Fribb/anime-lists map (~8,300 anime, 220 KB)
 * providing O(1) bidirectional mapping between AniList ID, IMDb ID, and TMDB ID
 * with Season-1 priority so zero title-search API calls are needed.
 */
export function loadAnimeIdMap(mapPath = ANIME_MAP_PATH) {
  const isDefault = mapPath === ANIME_MAP_PATH;
  if (isDefault && cachedMap !== undefined) return cachedMap;

  try {
    if (!fs.existsSync(mapPath)) {
      if (isDefault) cachedMap = null;
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    const count = Number(raw.count || 0);
    if (!count || !Array.isArray(raw.a)) return null;

    const anilistToMeta = new Map();
    const imdbToAnilist = new Map(); // imdbId -> Array<{ alId, isS1, type }>
    const tmdbToAnilist = new Map(); // `${type}:${tmdbId}` -> Array<{ alId, isS1, type }>

    for (let k = 0; k < count; k++) {
      const alId = Number(raw.a[k]);
      const imdbId = raw.i[k] ? String(raw.i[k]).toLowerCase() : null;
      const tmdbId = raw.t[k] ? Number(raw.t[k]) : null;
      const type = raw.m[k] === 1 ? "movie" : "series";
      const isS1 = raw.s ? raw.s[k] === 1 : true;

      anilistToMeta.set(alId, { anilistId: alId, imdbId, tmdbId, type, isS1 });

      if (imdbId) {
        let list = imdbToAnilist.get(imdbId);
        if (!list) {
          list = [];
          imdbToAnilist.set(imdbId, list);
        }
        list.push({ alId, isS1, type });
      }

      if (tmdbId) {
        const key = `${type}:${tmdbId}`;
        let list = tmdbToAnilist.get(key);
        if (!list) {
          list = [];
          tmdbToAnilist.set(key, list);
        }
        list.push({ alId, isS1, type });
      }
    }

    // Sort Season 1 + lowest AniList ID first for deterministic primary resolution
    const sortEntries = (arr) =>
      arr.sort((a, b) => {
        if (a.isS1 !== b.isS1) return a.isS1 ? -1 : 1;
        return a.alId - b.alId;
      });
    for (const arr of imdbToAnilist.values()) sortEntries(arr);
    for (const arr of tmdbToAnilist.values()) sortEntries(arr);

    const map = { count, anilistToMeta, imdbToAnilist, tmdbToAnilist };
    if (isDefault) cachedMap = map;
    return map;
  } catch {
    if (isDefault) cachedMap = null;
    return null;
  }
}

export function lookupAnimeByImdbOrTmdb(
  imdbId,
  tmdbId,
  stremioType = "series",
  map = loadAnimeIdMap()
) {
  if (!map) return null;
  let hits = null;
  if (imdbId) {
    hits = map.imdbToAnilist.get(String(imdbId).toLowerCase()) || null;
  }
  if (!hits && tmdbId) {
    hits = map.tmdbToAnilist.get(`${stremioType}:${tmdbId}`) || null;
  }
  if (!hits || hits.length === 0) return null;

  // Prefer matching media type when an IMDb ID spans both a TV show and special
  const typed = hits.filter((h) => h.type === stremioType);
  const chosen = typed.length > 0 ? typed : hits;

  return {
    primaryAnilistId: chosen[0].alId,
    allAnilistIds: hits.map((h) => h.alId),
  };
}

export function lookupCanonicalByAnilistId(anilistId, map = loadAnimeIdMap()) {
  if (!map || !anilistId) return null;
  return map.anilistToMeta.get(Number(anilistId)) || null;
}

export function isKnownAnime(imdbId, tmdbId, stremioType = "series", map = loadAnimeIdMap()) {
  return Boolean(lookupAnimeByImdbOrTmdb(imdbId, tmdbId, stremioType, map));
}
