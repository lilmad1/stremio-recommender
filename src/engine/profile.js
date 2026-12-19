import { getGenreNames } from "../providers/tmdb.js";
import { isKnownAnime } from "../providers/anime_map.js";
import { extractFranchisePrefixes } from "./franchise.js";

export function isAnimeItem(item, stremioType = "movie") {
  if (!item) return false;
  if (item.isAnime) return true;
  if (
    Array.isArray(item.genreIds) &&
    item.genreIds.includes(16) &&
    item.originalLanguage === "ja"
  ) {
    return true;
  }
  return isKnownAnime(item.imdbId, item.tmdbId, stremioType);
}

/**
 * Builds the unified TasteProfile from positive seeds, dropped/low-rated seeds,
 * and cross-media seeds (Movies <-> Series 25% transfer), including the user's
 * natural anime vs live-action share for proportional domain balancing.
 */
export function buildTasteProfile(
  resolvedSeeds = [],
  stremioType = "movie",
  droppedSeeds = [],
  crossMediaSeeds = []
) {
  const genreTotals = new Map();
  const keywordTotals = new Map();
  const directorTotals = new Map();
  const writerTotals = new Map();
  const studioTotals = new Map();
  const networkTotals = new Map();
  const castTotals = new Map();
  const languageTotals = new Map();
  const watchedCollectionIds = new Set();
  const watchedFranchisePrefixes = new Set();

  let totalWeight = 0;
  let animeWeight = 0;
  let weightedYearSum = 0;
  let yearWeightSum = 0;
  let weightedRatingSum = 0;
  let ratingWeightSum = 0;

  for (const seed of resolvedSeeds) {
    const w = seed.seedWeight || 0.5;
    totalWeight += w;
    const t = seed.tmdb || {};

    if (seed.isAnime || isAnimeItem(t, stremioType)) {
      animeWeight += w;
    }

    if (t.collectionId) watchedCollectionIds.add(t.collectionId);
    for (const p of extractFranchisePrefixes(t.title || seed.name)) {
      watchedFranchisePrefixes.add(p);
    }

    for (const gid of t.genreIds || []) {
      genreTotals.set(gid, (genreTotals.get(gid) || 0) + w);
    }
    for (const kw of t.keywords || []) {
      const prev = keywordTotals.get(kw.id);
      keywordTotals.set(kw.id, { score: (prev ? prev.score : 0) + w, name: kw.name });
    }
    for (const dir of t.directors || []) {
      const prev = directorTotals.get(dir.id);
      directorTotals.set(dir.id, { score: (prev ? prev.score : 0) + w, name: dir.name });
    }
    for (const writer of t.writers || []) {
      const prev = writerTotals.get(writer.id);
      writerTotals.set(writer.id, { score: (prev ? prev.score : 0) + w, name: writer.name });
    }
    for (const studio of t.studios || []) {
      const prev = studioTotals.get(studio.id);
      studioTotals.set(studio.id, { score: (prev ? prev.score : 0) + w, name: studio.name });
    }
    for (const net of t.networks || []) {
      const prev = networkTotals.get(net.id);
      networkTotals.set(net.id, { score: (prev ? prev.score : 0) + w, name: net.name });
    }
    for (const actor of t.topCast || []) {
      const prev = castTotals.get(actor.id);
      castTotals.set(actor.id, { score: (prev ? prev.score : 0) + w * 0.7, name: actor.name });
    }
    if (t.originalLanguage) {
      languageTotals.set(t.originalLanguage, (languageTotals.get(t.originalLanguage) || 0) + w);
    }
    if (t.year) {
      weightedYearSum += t.year * w;
      yearWeightSum += w;
    }
    if (t.voteAverage > 0) {
      weightedRatingSum += t.voteAverage * w;
      ratingWeightSum += w;
    }
  }

  // Soft 25% cross-media taste transfer (Movies <-> Series)
  for (const cross of crossMediaSeeds) {
    const cw = (cross.seedWeight || 0.5) * 0.25;
    const t = cross.tmdb || {};
    for (const kw of t.keywords || []) {
      const prev = keywordTotals.get(kw.id);
      keywordTotals.set(kw.id, { score: (prev ? prev.score : 0) + cw, name: kw.name });
    }
    for (const studio of t.studios || []) {
      const prev = studioTotals.get(studio.id);
      studioTotals.set(studio.id, { score: (prev ? prev.score : 0) + cw, name: studio.name });
    }
    if (t.originalLanguage) {
      languageTotals.set(t.originalLanguage, (languageTotals.get(t.originalLanguage) || 0) + cw);
    }
  }

  const normalizeSimpleMap = (map) => {
    const maxVal = Math.max(1e-6, ...map.values());
    const out = new Map();
    for (const [k, v] of map.entries()) out.set(k, v / maxVal);
    return out;
  };

  const normalizeNamedMap = (map) => {
    let maxVal = 1e-6;
    for (const entry of map.values()) if (entry.score > maxVal) maxVal = entry.score;
    const out = new Map();
    for (const [id, entry] of map.entries()) {
      out.set(id, { weight: entry.score / maxVal, name: entry.name });
    }
    return out;
  };

  const genreWeights = normalizeSimpleMap(genreTotals);
  const keywordWeights = normalizeNamedMap(keywordTotals);
  const directorWeights = normalizeNamedMap(directorTotals);
  const writerWeights = normalizeNamedMap(writerTotals);
  const studioWeights = normalizeNamedMap(studioTotals);
  const networkWeights = normalizeNamedMap(networkTotals);
  const castWeights = normalizeNamedMap(castTotals);
  const languageWeights = normalizeSimpleMap(languageTotals);

  // Soft negative weights from dropped / low-rated titles (protecting liked traits)
  const negGenreRaw = new Map();
  const negKeywordRaw = new Map();
  for (const drop of droppedSeeds) {
    const w = drop.recency || 0.6;
    const t = drop.tmdb || {};
    for (const gid of t.genreIds || []) negGenreRaw.set(gid, (negGenreRaw.get(gid) || 0) + w);
    for (const kw of t.keywords || []) negKeywordRaw.set(kw.id, (negKeywordRaw.get(kw.id) || 0) + w);
  }

  const negGenreNorm = normalizeSimpleMap(negGenreRaw);
  const negativeGenreWeights = new Map();
  for (const [gid, negW] of negGenreNorm.entries()) {
    const net = Math.max(0, negW - (genreWeights.get(gid) || 0) * 0.8);
    if (net > 0.05) negativeGenreWeights.set(gid, net);
  }

  const negKwNorm = normalizeSimpleMap(negKeywordRaw);
  const negativeKeywordWeights = new Map();
  for (const [kid, negW] of negKwNorm.entries()) {
    const net = Math.max(0, negW - (keywordWeights.get(kid)?.weight || 0) * 0.7);
    if (net > 0.05) negativeKeywordWeights.set(kid, net);
  }

  const topGenreIds = Array.from(genreWeights.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([gid]) => gid);

  const sortedKeywords = Array.from(keywordWeights.entries()).sort((a, b) => b[1].weight - a[1].weight);
  const sortedDirectors = Array.from(directorWeights.entries()).sort((a, b) => b[1].weight - a[1].weight);
  const sortedStudios = Array.from(studioWeights.entries()).sort((a, b) => b[1].weight - a[1].weight);
  const sortedNetworks = Array.from(networkWeights.entries()).sort((a, b) => b[1].weight - a[1].weight);
  const networkIdSet = new Set(networkWeights.keys());

  return {
    genreWeights,
    keywordWeights,
    directorWeights,
    writerWeights,
    studioWeights,
    networkWeights,
    castWeights,
    languageWeights,
    negativeGenreWeights,
    negativeKeywordWeights,
    watchedCollectionIds,
    watchedFranchisePrefixes,
    topGenreIds,
    topGenres: getGenreNames(topGenreIds, stremioType),
    topThemes: sortedKeywords.slice(0, 6).map(([, v]) => v.name),
    topKeywordIds: sortedKeywords.slice(0, 4).map(([id]) => id),
    topCreators: sortedDirectors.slice(0, 4).map(([, v]) => v.name),
    topDirectorIds: sortedDirectors.slice(0, 2).map(([id]) => id),
    topStudios: sortedStudios.slice(0, 4).map(([, v]) => v.name),
    topStudioIds: sortedStudios.filter(([id]) => !networkIdSet.has(id)).slice(0, 2).map(([id]) => id),
    topNetworkIds: sortedNetworks.slice(0, 2).map(([id]) => id),
    topNetworks: sortedNetworks.slice(0, 3).map(([, v]) => v.name),
    topLanguages: Array.from(languageWeights.entries()).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l]) => l),
    animeRatio: totalWeight > 0 ? Number((animeWeight / totalWeight).toFixed(3)) : 0,
    preferredYear: yearWeightSum > 0 ? Math.round(weightedYearSum / yearWeightSum) : null,
    preferredRating: ratingWeightSum > 0 ? Number((weightedRatingSum / ratingWeightSum).toFixed(2)) : 7.0,
    totalWeight,
  };
}
