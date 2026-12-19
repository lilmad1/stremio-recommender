import { getLatentMovieSimilarity } from "../providers/spec_rdlae.js";
import { getImdbRating } from "../providers/imdb_ratings.js";
import {
  extractFranchisePrefixes,
  isAnilistFranchiseBlocked,
  isCollectionSequelOrWatched,
  isObviousSequelOrRecap,
} from "./franchise.js";
import { isAnimeItem } from "./profile.js";

function genreJaccard(genresA = [], genresB = []) {
  if (genresA.length === 0 || genresB.length === 0) return 0;
  const setA = new Set(genresA);
  let intersection = 0;
  for (const g of genresB) if (setA.has(g)) intersection++;
  const union = setA.size + new Set(genresB).size - intersection;
  return union > 0 ? intersection / union : 0;
}

function keywordJaccard(kwsA = [], kwsB = []) {
  if (kwsA.length === 0 || kwsB.length === 0) return 0;
  const setA = new Set(kwsA.map((k) => k.id));
  let intersection = 0;
  const setB = new Set();
  for (const k of kwsB) {
    if (setB.has(k.id)) continue;
    setB.add(k.id);
    if (setA.has(k.id)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

/**
 * Stage 4 Deep Re-ranker, Authoritative Franchise Guard & Proportional MMR:
 *  1. Applies director, writer, studio/network, cast, theme, and IMDb rating calibration
 *  2. Removes sequels/recaps/watched franchises via TMDB /collection + AniList relations
 *  3. Diversifies via latent Spectral-96 / Neural BGE MMR + ML cluster balance
 *     + proportional anime vs live-action domain balancing!
 */
export function deepRerankAndDiversify(
  enrichedEntries = [],
  tasteProfile,
  {
    stremioType = "movie",
    mode = "rec-for-you",
    minRating = 0,
    diversifyResults = true,
    hideSequels = true,
    genreFilterActive = false,
    limit = 24,
    watchedTmdbIds = new Set(),
    watchedNormalizedTitles = new Set(),
    blockedAnilistIds = new Set(),
    synopsisModel = null,
    nowMs = Date.now(),
  } = {}
) {
  if (enrichedEntries.length === 0) return [];
  const isSeries = stremioType === "series";

  // 1. Deep feature scoring + official IMDb calibration refinement
  const rescored = enrichedEntries.map((entry) => {
    const details = entry.details;
    let directorBonus = 0;
    let writerBonus = 0;
    let studioBonus = 0;
    let castBonus = 0;
    let keywordBonus = 0;
    let negKeywordPenalty = 0;
    const matchedCreators = [];
    const matchedStudios = [];
    const matchedThemes = [];

    if (tasteProfile?.directorWeights?.size > 0) {
      let maxDirW = 0;
      for (const dir of details.directors || []) {
        const hit = tasteProfile.directorWeights.get(dir.id);
        if (hit) {
          matchedCreators.push(dir.name);
          if (hit.weight > maxDirW) maxDirW = hit.weight;
        }
      }
      directorBonus = maxDirW * 0.32;
    }

    if (tasteProfile?.writerWeights?.size > 0) {
      let maxWriterW = 0;
      for (const writer of details.writers || []) {
        const hit = tasteProfile.writerWeights.get(writer.id);
        if (hit) {
          if (!matchedCreators.includes(writer.name)) matchedCreators.push(writer.name);
          if (hit.weight > maxWriterW) maxWriterW = hit.weight;
        }
      }
      writerBonus = maxWriterW * 0.18;
    }

    if (tasteProfile?.studioWeights?.size > 0) {
      let maxStudioW = 0;
      for (const studio of details.studios || []) {
        const hit = tasteProfile.studioWeights.get(studio.id);
        if (hit) {
          matchedStudios.push(studio.name);
          if (hit.weight > maxStudioW) maxStudioW = hit.weight;
        }
      }
      studioBonus = maxStudioW * 0.22;
    }

    if (tasteProfile?.castWeights?.size > 0) {
      let castSum = 0;
      for (const actor of details.topCast || []) {
        const hit = tasteProfile.castWeights.get(actor.id);
        if (hit) castSum += hit.weight;
      }
      castBonus = Math.min(0.18, castSum * 0.11);
    }

    if (tasteProfile?.keywordWeights?.size > 0) {
      let kwSum = 0;
      for (const kw of details.keywords || []) {
        const hit = tasteProfile.keywordWeights.get(kw.id);
        if (hit) {
          kwSum += hit.weight;
          if (matchedThemes.length < 3) matchedThemes.push(kw.name);
        }
      }
      keywordBonus = Math.min(0.32, kwSum * 0.14);
    }

    if (tasteProfile?.negativeKeywordWeights?.size > 0) {
      let negKwSum = 0;
      for (const kw of details.keywords || []) {
        const negW = tasteProfile.negativeKeywordWeights.get(kw.id);
        if (negW) negKwSum += negW;
      }
      negKeywordPenalty = Math.min(0.25, negKwSum * 0.15);
    }

    // Refine quality with official IMDb lookup if imdbId wasn't available during coarse scoring
    let imdbRefinement = 1.0;
    let belowImdbFloor = false;
    const imdbInfo = details.imdbId ? getImdbRating(details.imdbId) : null;
    if (imdbInfo && !entry.breakdown?.imdbRating) {
      const priorM = isSeries ? 1500 : 2500;
      const imdbBayes = (imdbInfo.votes * imdbInfo.rating + priorM * 6.5) / (imdbInfo.votes + priorM);
      const tmdbBayes = entry.breakdown?.bayesianRating || details.voteAverage || 6.8;
      // Align score toward real IMDb consensus (bounds [0.68, 1.18])
      imdbRefinement = Math.max(0.68, Math.min(1.18, imdbBayes / Math.max(5.5, tmdbBayes)));
      if (minRating > 0 && imdbInfo.votes >= 1500 && imdbInfo.rating < minRating - 0.3) {
        belowImdbFloor = true;
        imdbRefinement = Math.min(imdbRefinement, 0.55);
      }
    }

    const deepBonus = directorBonus + writerBonus + studioBonus + castBonus + keywordBonus;
    const deepScore = Number(
      Math.max(0.01, entry.score * imdbRefinement * (1 + deepBonus - negKeywordPenalty)).toFixed(4)
    );

    const itemIsAnime = Boolean(entry.isAnime || isAnimeItem(details, stremioType));

    return {
      ...entry,
      isAnime: itemIsAnime,
      imdbInfo,
      belowImdbFloor,
      deepScore,
      matchedCreators,
      matchedStudios,
      matchedThemes,
      deepBreakdown: {
        directorBonus: Number(directorBonus.toFixed(3)),
        writerBonus: Number(writerBonus.toFixed(3)),
        studioBonus: Number(studioBonus.toFixed(3)),
        castBonus: Number(castBonus.toFixed(3)),
        keywordBonus: Number(keywordBonus.toFixed(3)),
        negKeywordPenalty: Number(negKeywordPenalty.toFixed(3)),
        imdbRefinement: Number(imdbRefinement.toFixed(2)),
        imdbRating: imdbInfo?.rating || entry.breakdown?.imdbRating || null,
        imdbVotes: imdbInfo?.votes || entry.breakdown?.imdbVotes || null,
        deepScore,
      },
    };
  });

  rescored.sort((a, b) => b.deepScore - a.deepScore);

  // Drop titles whose newly-resolved authoritative IMDb rating clearly fails minRating
  // (keep fallback if dropping would leave fewer than 6 items)
  const aboveFloor = rescored.filter((e) => !e.belowImdbFloor);
  let pool = aboveFloor.length >= Math.min(6, rescored.length) ? aboveFloor : rescored;

  // 2. Unified Franchise & Sequel Guard (TMDB /collection + AniList relations + prefixes)
  if (hideSequels) {
    const watchedCols = tasteProfile?.watchedCollectionIds || new Set();
    const watchedPrefixes = tasteProfile?.watchedFranchisePrefixes || new Set();
    const seenCollections = new Set();
    const seenPrefixes = new Set();

    pool = pool.filter((entry) => {
      const hasCollectionData = Boolean(entry.collection?.parts?.length);

      if (isAnilistFranchiseBlocked(entry.details, stremioType, blockedAnilistIds)) {
        return false;
      }

      if (
        isCollectionSequelOrWatched(entry.details, entry.collection, {
          watchedCollectionIds: watchedCols,
          watchedTmdbIds,
          watchedNormalizedTitles,
          nowMs,
        })
      ) {
        return false;
      }

      if (isObviousSequelOrRecap(entry.details, { hasCollectionData })) {
        return false;
      }

      const cid = entry.details.collectionId;
      if (cid) {
        if (seenCollections.has(cid)) return false;
        seenCollections.add(cid);
      }

      const prefixes = extractFranchisePrefixes(entry.details.title);
      for (const p of prefixes) {
        if (watchedPrefixes.has(p) || seenPrefixes.has(p)) return false;
      }
      for (const p of prefixes) seenPrefixes.add(p);

      return true;
    });
  }

  // 3. Latent/Neural MMR + Cluster Balance + Proportional Anime/Live-Action Quota
  if (!diversifyResults || genreFilterActive || pool.length <= 2) {
    return pool.slice(0, limit);
  }

  const normBase = Math.max(1e-6, pool.length >= 2 ? pool[1].deepScore : pool[0].deepScore);
  const lambda = 0.84;
  const remaining = [...pool];
  const selected = [];

  // Enable proportional domain balancing when user genuinely watches BOTH anime & live-action
  const animeRatio = tasteProfile?.animeRatio ?? 0;
  const balanceAnimeLive =
    mode !== "rec-anime" && animeRatio >= 0.08 && animeRatio <= 0.85;
  const targetAnimeShare = Math.max(0.15, Math.min(0.72, animeRatio));

  const pairwiseSimilarity = (a, b) => {
    const gSim = genreJaccard(a.details.genreIds, b.details.genreIds);
    const kSim = keywordJaccard(a.details.keywords, b.details.keywords);
    if (stremioType === "movie") {
      const lat = getLatentMovieSimilarity(a.details.tmdbId, b.details.tmdbId);
      if (lat !== null) {
        return 0.6 * Math.max(0, lat) + 0.25 * gSim + 0.15 * kSim;
      }
    }
    const textSim = synopsisModel ? synopsisModel.pairwiseSim(a.details, b.details) : 0;
    return 0.5 * gSim + 0.25 * kSim + 0.25 * textSim;
  };

  while (selected.length < limit && remaining.length > 0) {
    if (selected.length === 0) {
      selected.push(remaining.shift());
      continue;
    }

    const recentWindow = selected.slice(-5);
    const recentClusterWindow = selected.slice(-4);
    const selectedAnimeCount = selected.filter((s) => s.isAnime).length;
    const currentAnimeShare = selectedAnimeCount / selected.length;

    let bestIdx = 0;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const cand = remaining[i];
      const normRel = Math.min(1, cand.deepScore / normBase);

      let maxSim = 0;
      for (const prev of recentWindow) {
        const sim = pairwiseSimilarity(cand, prev);
        if (sim > maxSim) maxSim = sim;
      }

      let clusterPenalty = 0;
      if (cand.clusterIdx !== undefined) {
        let sameClusterCount = 0;
        for (const prev of recentClusterWindow) {
          if (prev.clusterIdx === cand.clusterIdx) sameClusterCount++;
        }
        if (sameClusterCount >= 2) clusterPenalty = 0.08;
      }

      // Soft proportional domain nudge so anime & live-action reflect the user's real watch ratio
      let domainAdjust = 0;
      if (balanceAnimeLive && selected.length >= 2) {
        if (cand.isAnime && currentAnimeShare > targetAnimeShare + 0.12) {
          domainAdjust = -0.14;
        } else if (!cand.isAnime && currentAnimeShare < targetAnimeShare - 0.12) {
          domainAdjust = -0.12;
        }
      }

      const mmr = lambda * normRel - (1 - lambda) * maxSim - clusterPenalty + domainAdjust;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]);
  }

  return selected;
}
