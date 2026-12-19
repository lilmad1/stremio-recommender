import { lookupAnimeByImdbOrTmdb } from "../providers/anime_map.js";

const FRANCHISE_STOPWORDS = new Set([
  "of", "the", "in", "on", "at", "to", "for", "and", "or", "by", "from",
  "with", "into", "my", "our", "his", "her", "its", "new", "old", "big",
  "last", "first", "one", "two", "all", "no", "not", "a", "an", "as",
  "is", "it", "be", "up", "out", "day", "night", "man", "men", "world",
  "life", "love", "house", "city", "tale", "story", "legend", "king",
  "queen", "son", "girl", "boy", "war", "dead", "dark", "black", "white",
  "red", "blue", "american", "little", "great", "good", "bad",
]);

const SEQUEL_TITLE_REGEX =
  /\b(?:part|vol\.?|volume|chapter|movie|film|act)\s*(?:[2-9]|1\d|ii|iii|iv|v|vi)\b|\s+(?:[2-4]|ii|iii|iv)(?:\s*[:\-]|$)/i;

export function normalizeTitle(title = "") {
  return String(title || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractFranchisePrefixes(title = "") {
  const clean = String(title || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9:\-\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return [];

  const prefixes = new Set();
  const sepIdx = clean.search(/[:]|(\s-\s)|(\sthe\s+movie\b)/);
  if (sepIdx >= 5) {
    const head = clean.slice(0, sepIdx).replace(/^the\s+/, "").trim();
    if (head.length >= 5 && !FRANCHISE_STOPWORDS.has(head)) prefixes.add(head);
  }

  const words = clean
    .replace(/^the\s+/, "")
    .split(/[\s:\-]+/)
    .filter((w) => w.length >= 2);
  if (
    words.length >= 2 &&
    words[1].length >= 3 &&
    !FRANCHISE_STOPWORDS.has(words[0]) &&
    !FRANCHISE_STOPWORDS.has(words[1])
  ) {
    const twoWords = `${words[0]} ${words[1]}`;
    if (twoWords.length >= 8) prefixes.add(twoWords);
  }
  return Array.from(prefixes);
}

/**
 * Authoritative TMDB /collection/{id} sequel & watched-franchise detector.
 * Keeps Part 1 of an unwatched franchise, hides Part 2+ and any franchise
 * the user already watched anywhere in their Stremio/Letterboxd library.
 */
export function isCollectionSequelOrWatched(
  details,
  collection,
  {
    watchedCollectionIds = new Set(),
    watchedTmdbIds = new Set(),
    watchedNormalizedTitles = new Set(),
    nowMs = Date.now(),
  } = {}
) {
  const cid = details?.collectionId || collection?.id;
  if (cid && watchedCollectionIds.has(cid)) return true;
  if (!collection || !Array.isArray(collection.parts) || collection.parts.length === 0) {
    return false;
  }

  for (const part of collection.parts) {
    if (part.tmdbId && watchedTmdbIds.has(part.tmdbId)) return true;
    const norm = normalizeTitle(part.title);
    if (norm.length >= 4 && watchedNormalizedTitles.has(norm)) return true;
  }

  const releasedParts = collection.parts.filter((p) => {
    if (!p.releaseDate) return false;
    const ts = Date.parse(p.releaseDate);
    return Number.isFinite(ts) && ts <= nowMs;
  });
  const ordered = (releasedParts.length > 0 ? releasedParts : collection.parts)
    .slice()
    .sort((a, b) => {
      const ta = a.releaseDate ? Date.parse(a.releaseDate) : Number.MAX_SAFE_INTEGER;
      const tb = b.releaseDate ? Date.parse(b.releaseDate) : Number.MAX_SAFE_INTEGER;
      if (ta !== tb) return ta - tb;
      return a.tmdbId - b.tmdbId;
    });

  if (ordered.length > 1 && ordered[0].tmdbId !== details.tmdbId) return true;
  return false;
}

/**
 * Authoritative AniList franchise-relation check: blocks anime recap movies,
 * OVAs, and sequel seasons linked via AniList SEQUEL/PREQUEL/SUMMARY/PARENT/SIDE_STORY
 * to any anime the user already watched (including TV-to-movie links!).
 */
export function isAnilistFranchiseBlocked(
  details,
  stremioType,
  blockedAnilistIds = new Set()
) {
  if (!blockedAnilistIds || blockedAnilistIds.size === 0 || !details) return false;
  if (details.anilistId && blockedAnilistIds.has(details.anilistId)) return true;
  const hit = lookupAnimeByImdbOrTmdb(details.imdbId, details.tmdbId, stremioType);
  if (!hit) return false;
  for (const alId of hit.allAnilistIds) {
    if (blockedAnilistIds.has(alId)) return true;
  }
  return false;
}

export function isObviousSequelOrRecap(details, { hasCollectionData = false } = {}) {
  if (details?.isSequelOrRecapKeyword) return true;
  for (const kw of details?.keywords || []) {
    const name = String(kw.name || "").toLowerCase();
    if (name === "sequel" || name === "recap" || name === "compilation") return true;
  }
  if (!hasCollectionData) {
    if (SEQUEL_TITLE_REGEX.test(details?.title || "")) return true;
  }
  return false;
}
