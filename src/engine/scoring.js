import { getImdbRating } from "../providers/imdb_ratings.js";
import { isAnimeItem } from "./profile.js";

export const CATALOG_IDS = {
  FOR_YOU: "rec-for-you",
  TASTE_ROW: "rec-taste-row",
  HIDDEN_GEMS: "rec-hidden-gems",
  BECAUSE_YOU_WATCHED: "rec-because",
  ANIME: "rec-anime",
};

export function isUnreleased(item, nowMs = Date.now()) {
  if (!item) return true;
  if (item.releaseDate) {
    const ts = Date.parse(item.releaseDate);
    if (Number.isFinite(ts) && ts > nowMs) return true;
    return false;
  }
  return (item.voteCount || 0) < 50;
}

function isRecentRelease(item, nowMs = Date.now()) {
  if (!item?.releaseDate) return false;
  const ts = Date.parse(item.releaseDate);
  if (!Number.isFinite(ts)) return false;
  const ageDays = (nowMs - ts) / (86400 * 1000);
  return ageDays >= 0 && ageDays <= 365;
}

/**
 * Calibrates item quality by blending official bundled IMDb ratings (65%) with
 * TMDB Bayesian ratings (35%), eliminating TMDB's small-sample inflation across
 * movies, TV series, and anime.
 */
export function computeCalibratedQuality(item, imdbId, isSeries) {
  const tmdbBayes =
    ((item.voteCount || 0) * (item.voteAverage || 0) + 400 * 6.4) /
    ((item.voteCount || 0) + 400);

  const imdb = imdbId ? getImdbRating(imdbId) : null;
  if (imdb && imdb.votes >= 400) {
    const priorM = isSeries ? 1500 : 2500;
    const imdbBayes = (imdb.votes * imdb.rating + priorM * 6.5) / (imdb.votes + priorM);
    const blended = imdbBayes * 0.65 + tmdbBayes * 0.35;
    const voteConf = Math.min(1.0, Math.log10(Math.max(10, imdb.votes)) / 4.0);
    return {
      bayesianRating: blended,
      qualityMultiplier: Math.max(0.5, blended / 7.0),
      voteConfidence: Math.max(0.65, voteConf),
      imdbRating: imdb.rating,
      imdbVotes: imdb.votes,
    };
  }

  const voteConf = Math.min(1.0, Math.log10(Math.max(10, item.voteCount || 10)) / 3.0);
  return {
    bayesianRating: tmdbBayes,
    qualityMultiplier: Math.max(0.5, tmdbBayes / 7.0),
    voteConfidence: voteConf,
    imdbRating: null,
    imdbVotes: null,
  };
}

/**
 * Stage-2/3 Unified Hybrid Scorer:
 * Combines multi-expert signals (SpecRDLAE-MART + AniList + TMDB + Trakt),
 * cross-source consensus boost, IMDb/TMDB calibrated Bayesian quality,
 * genre/language/era alignment, reciprocal 2-hop verification, and
 * neural BGE (or TF-IDF) plot similarity.
 */
export function scoreCandidates(
  candidateMap,
  tasteProfile,
  {
    mode = CATALOG_IDS.FOR_YOU,
    stremioType = "movie",
    minRating = 6.0,
    includeAnime = true,
    hideUnreleased = true,
    genreIdFilter = null,
    seedTmdbIds = new Set(),
    droppedTmdbIds = new Set(),
    droppedSimilarTmdbIds = new Set(),
    synopsisModel = null,
    nowMs = Date.now(),
  } = {}
) {
  const scored = [];
  const isSeries = stremioType === "series";
  const likesTvMovies = (tasteProfile?.genreWeights?.get(10770) || 0) > 0.2;

  for (const entry of candidateMap.values()) {
    const item = entry.item;

    if (seedTmdbIds.has(item.tmdbId)) continue;
    if (droppedTmdbIds.has(item.tmdbId)) continue;
    if (!item.posterPath) continue;
    if (hideUnreleased && isUnreleased(item, nowMs)) continue;
    if (!isSeries && !likesTvMovies && item.genreIds.includes(10770)) continue;

    const itemIsAnime = Boolean(entry.isAnime || isAnimeItem(item, stremioType));
    if (mode === CATALOG_IDS.ANIME && !itemIsAnime) continue;
    if (!includeAnime && mode !== CATALOG_IDS.ANIME && itemIsAnime) continue;

    if (genreIdFilter !== null && !item.genreIds.includes(genreIdFilter)) continue;

    let tasteRowBoost = 1.0;
    if (mode === CATALOG_IDS.TASTE_ROW && tasteProfile?.topGenreIds?.length > 0) {
      const top2 = tasteProfile.topGenreIds.slice(0, 2);
      const matches = top2.filter((gid) => item.genreIds.includes(gid)).length;
      if (matches === 0) continue;
      if (matches >= 2) tasteRowBoost = 1.25;
    }

    const knownImdbId = entry.imdbId || item.imdbId || null;
    const quality = computeCalibratedQuality(item, knownImdbId, isSeries);
    const effectiveRating = quality.imdbRating ?? item.voteAverage;

    if (effectiveRating < minRating) continue;

    const recent = isRecentRelease(item, nowMs);
    if (mode === CATALOG_IDS.HIDDEN_GEMS) {
      const gemMinRating = Math.max(isSeries ? 7.2 : 7.0, minRating);
      const gemMinVotes = isSeries ? 50 : 100;
      const gemMaxVotes = isSeries ? 1500 : 2500;
      if (effectiveRating < gemMinRating) continue;
      if (item.voteCount < gemMinVotes || item.voteCount > gemMaxVotes) continue;
      if (quality.imdbVotes && quality.imdbVotes > 85000) continue;
    } else {
      const minVotes = isSeries ? (recent ? 30 : 80) : (recent ? 50 : 150);
      const hasStrongImdbFloor = Boolean(quality.imdbVotes && quality.imdbVotes >= (isSeries ? 1500 : 3000));
      if (!hasStrongImdbFloor && item.voteCount < minVotes) continue;
      if (!hasStrongImdbFloor && item.popularity > 0 && item.popularity < 3 && item.voteCount < 500) {
        continue;
      }
    }

    const uniqueSeeds = Math.max(1, entry.seedTitles.size);
    const coOccurrenceBoost = 1 + 0.45 * Math.log2(uniqueSeeds);

    // Cross-source consensus boost when 2+ independent experts agree (e.g. SpecRDLAE + TMDB, or AniList + TMDB)
    const sourceCount = entry.sources ? entry.sources.size : 1;
    const consensusBoost = sourceCount >= 2 ? Math.min(1.28, 1 + 0.14 * (sourceCount - 1)) : 1.0;

    // Genre alignment
    let genreAlignment = 0;
    if (item.genreIds.length > 0 && tasteProfile.genreWeights.size > 0) {
      let sum = 0;
      for (const gid of item.genreIds) sum += tasteProfile.genreWeights.get(gid) || 0;
      genreAlignment = Math.min(1, sum / Math.max(1, Math.min(item.genreIds.length, 3)));
    }

    let negGenrePenalty = 0;
    if (item.genreIds.length > 0 && tasteProfile.negativeGenreWeights?.size > 0) {
      let negSum = 0;
      for (const gid of item.genreIds) negSum += tasteProfile.negativeGenreWeights.get(gid) || 0;
      negGenrePenalty = Math.min(0.28, (negSum / item.genreIds.length) * 0.35);
    }
    const genreMultiplier = Math.max(0.5, 0.75 + 0.5 * genreAlignment - negGenrePenalty);

    // Language affinity
    let langMultiplier = 1.0;
    if (item.originalLanguage && tasteProfile?.languageWeights?.size > 0) {
      const langW = tasteProfile.languageWeights.get(item.originalLanguage) || 0;
      if (langW > 0) langMultiplier = 1.0 + 0.08 * langW;
      else if (item.originalLanguage !== "en") langMultiplier = 0.78;
    }

    // Era affinity
    let eraBonus = 0;
    if (tasteProfile.preferredYear && item.year) {
      const diff = Math.abs(item.year - tasteProfile.preferredYear);
      if (diff <= 12) eraBonus = 0.08 * (1 - diff / 12);
    }

    // Neural BGE or TF-IDF plot similarity
    let synopsisPos = 0;
    let synopsisNeg = 0;
    let synopsisMultiplier = 1.0;
    if (synopsisModel) {
      const syn = synopsisModel.scoreItem(item);
      synopsisPos = syn.posSim || 0;
      synopsisNeg = syn.negSim || 0;
      synopsisMultiplier = Math.max(
        0.86,
        1.0 + Math.min(0.18, synopsisPos * 0.48) - Math.min(0.12, synopsisNeg * 0.35)
      );
    }

    const reciprocalHits = entry.reciprocalHits || 0;
    const reciprocalBoost =
      reciprocalHits > 0 ? Math.min(1.24, 1.0 + 0.14 * reciprocalHits) : 1.0;

    let finalScore =
      entry.rawSignal *
        coOccurrenceBoost *
        consensusBoost *
        genreMultiplier *
        quality.qualityMultiplier *
        quality.voteConfidence *
        langMultiplier *
        synopsisMultiplier *
        reciprocalBoost *
        tasteRowBoost +
      eraBonus;

    const droppedPenalty = droppedSimilarTmdbIds.has(item.tmdbId) ? 0.45 : 1.0;
    if (droppedPenalty < 1.0) finalScore *= droppedPenalty;

    if (mode === CATALOG_IDS.HIDDEN_GEMS) {
      const obscurityBoost = 1 / Math.log10(12 + Math.max(0, item.popularity));
      finalScore = finalScore * (1 + obscurityBoost * 1.4);
    }

    scored.push({
      item,
      score: Number(finalScore.toFixed(4)),
      seedTitles: Array.from(entry.seedTitles),
      reasons: Array.from(entry.reasons || []),
      sources: entry.sources ? Array.from(entry.sources) : [],
      matchedSeedsCount: entry.seedTitles.size,
      isAnime: itemIsAnime,
      anilistId: entry.anilistId || null,
      mlSim: entry.mlSim || 0,
      easeNorm: entry.easeNorm || 0,
      svdSim: entry.svdSim || 0,
      lgbmMargin: entry.lgbmMargin ?? null,
      clusterIdx: entry.clusterIdx,
      breakdown: {
        rawSignal: Number(entry.rawSignal.toFixed(3)),
        mlSim: entry.mlSim || 0,
        easeNorm: entry.easeNorm || 0,
        svdSim: entry.svdSim || 0,
        lgbmMargin: entry.lgbmMargin ?? null,
        consensusBoost: Number(consensusBoost.toFixed(2)),
        sources: entry.sources ? Array.from(entry.sources) : [],
        synopsisSim: synopsisPos,
        synopsisMultiplier: Number(synopsisMultiplier.toFixed(2)),
        reciprocalBoost: Number(reciprocalBoost.toFixed(2)),
        coOccurrenceBoost: Number(coOccurrenceBoost.toFixed(3)),
        genreAlignment: Number(genreAlignment.toFixed(3)),
        negGenrePenalty: Number(negGenrePenalty.toFixed(3)),
        genreMultiplier: Number(genreMultiplier.toFixed(3)),
        langMultiplier: Number(langMultiplier.toFixed(2)),
        bayesianRating: Number(quality.bayesianRating.toFixed(2)),
        imdbRating: quality.imdbRating,
        imdbVotes: quality.imdbVotes,
        qualityMultiplier: Number(quality.qualityMultiplier.toFixed(3)),
        voteConfidence: Number(quality.voteConfidence.toFixed(3)),
        eraBonus: Number(eraBonus.toFixed(3)),
        droppedPenalty,
        coarseScore: Number(finalScore.toFixed(4)),
        voteCount: item.voteCount,
        voteAverage: item.voteAverage,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored;
}
