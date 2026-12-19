import { fetchAnilistBatch } from "../providers/anilist.js";
import { lookupCanonicalByAnilistId } from "../providers/anime_map.js";
import { recommendFromMlModel } from "../providers/spec_rdlae.js";
import { fetchTraktRelated, isTraktEnabled } from "../providers/trakt.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { isAnimeItem } from "./profile.js";
import { CATALOG_IDS } from "./scoring.js";

/**
 * Multi-Expert Parallel Candidate Generator (Stage 2):
 * Combines up to 4 independent domain experts onto one canonical candidateMap:
 *   1. SpecRDLAE-MART (Movies — 17.5k MovieLens + IMDb + LightGBM LambdaMART)
 *   2. AniList GraphQL (Anime movies & series — community votes + franchise relations)
 *   3. TMDB /recommendations + 2-hop PageRank + Studio/Network/Director /discover
 *   4. Optional Trakt /related (TV & new movies when TRAKT_CLIENT_ID is set)
 */
export async function gatherMultiExpertCandidates({
  config,
  stremioType,
  mode,
  analyzed,
  allTypeSeeds,
  resolvedSeeds,
  resolvedDropped,
  tasteProfile,
  seedTmdbIds,
  droppedTmdbIds,
  tmdb,
  fetchImpl = fetch,
  nowMs = Date.now(),
}) {
  const candidateMap = new Map();
  const droppedSimilarTmdbIds = new Set();
  const blockedAnilistIds = new Set(analyzed.watchedAnilistIds || []);

  const addCandidate = (
    item,
    contribution,
    {
      source = "tmdb",
      seedTitle = null,
      reason = null,
      imdbId = null,
      anilistId = null,
      isAnime = false,
      mlSim = 0,
      easeNorm = 0,
      svdSim = 0,
      lgbmMargin = null,
      clusterIdx = undefined,
    } = {}
  ) => {
    if (!item || !item.tmdbId) return;
    const existing = candidateMap.get(item.tmdbId);
    if (existing) {
      existing.rawSignal += contribution;
      existing.sources.add(source);
      if (seedTitle) existing.seedTitles.add(seedTitle);
      if (reason) existing.reasons.add(reason);
      if (imdbId && !existing.imdbId) existing.imdbId = imdbId;
      if (anilistId && !existing.anilistId) existing.anilistId = anilistId;
      if (isAnime) existing.isAnime = true;
      if (mlSim > (existing.mlSim || 0)) existing.mlSim = mlSim;
      if (easeNorm > (existing.easeNorm || 0)) existing.easeNorm = easeNorm;
      if (svdSim > (existing.svdSim || 0)) existing.svdSim = svdSim;
      if (lgbmMargin !== null && (existing.lgbmMargin === null || lgbmMargin > existing.lgbmMargin)) {
        existing.lgbmMargin = lgbmMargin;
      }
      if (clusterIdx !== undefined && existing.clusterIdx === undefined) {
        existing.clusterIdx = clusterIdx;
      }
    } else {
      candidateMap.set(item.tmdbId, {
        item,
        rawSignal: contribution,
        sources: new Set([source]),
        imdbId: imdbId || item.imdbId || null,
        anilistId,
        isAnime,
        mlSim,
        easeNorm,
        svdSim,
        lgbmMargin,
        clusterIdx,
        reciprocalHits: 0,
        seedTitles: new Set(seedTitle ? [seedTitle] : []),
        reasons: new Set(reason ? [reason] : []),
      });
    }
  };

  // === EXPERT 1: SpecRDLAE-MART (Movies — 0 API calls, ~4ms!) ===
  let mlSummary = {
    clusters: [],
    matchedCount: 0,
    modelLoaded: false,
    hasEase: false,
    hasLgbm: false,
    architecture: null,
  };
  let mlCandidates = [];
  if (stremioType === "movie" && mode !== CATALOG_IDS.BECAUSE_YOU_WATCHED) {
    const resolvedTitleByImdb = new Map();
    const resolvedTitleByTmdb = new Map();
    for (const rs of resolvedSeeds) {
      if (rs.imdbId && rs.tmdb?.title) resolvedTitleByImdb.set(rs.imdbId.toLowerCase(), rs.tmdb.title);
      if (rs.tmdb?.tmdbId && rs.tmdb?.title) resolvedTitleByTmdb.set(rs.tmdb.tmdbId, rs.tmdb.title);
    }
    const mlSeeds = allTypeSeeds.map((s) => {
      const rawName = (s.name || "").trim();
      const looksLikeId = !rawName || /^tt\d+$/i.test(rawName) || /^tmdb:/i.test(rawName);
      if (!looksLikeId) return s;
      const betterTitle =
        (s.tmdbId && resolvedTitleByTmdb.get(s.tmdbId)) ||
        (s.imdbId && resolvedTitleByImdb.get(s.imdbId.toLowerCase())) ||
        rawName;
      return betterTitle ? { ...s, name: betterTitle } : s;
    });

    const mlOut = recommendFromMlModel(mlSeeds, analyzed.droppedByType?.movie || [], {
      excludedImdbIds: analyzed.excludedImdbIds,
      excludedTmdbIds: seedTmdbIds,
      topK: 56,
      mode,
      minRating: config.minRating || 6.0,
    });
    mlSummary = {
      clusters: mlOut.clusters,
      matchedCount: mlOut.matchedCount,
      modelLoaded: mlOut.modelLoaded,
      hasEase: mlOut.hasEase,
      hasLgbm: mlOut.hasLgbm,
      architecture: mlOut.architecture,
    };
    mlCandidates = mlOut.candidates || [];
  }

  // === EXPERT 2 (AniList) + EXPERT 3 (TMDB) + EXPERT 4 (Optional Trakt) ALL IN PARALLEL ===
  const similarWeight = mode === CATALOG_IDS.BECAUSE_YOU_WATCHED ? 0.2 : 0.28;

  // Collect anime seeds across library (same type first for recs, plus other type for franchise blocking!)
  const animeSeedsSameType = resolvedSeeds.filter((s) => s.anilistId);
  const crossAnimeSeeds = [
    ...(analyzed.seedsByType?.movie || []),
    ...(analyzed.seedsByType?.series || []),
  ].filter((s) => s.anilistId);
  const anilistQueryIds = [
    ...new Set([
      ...animeSeedsSameType.map((s) => s.anilistId),
      ...crossAnimeSeeds.slice(0, 4).map((s) => s.anilistId),
    ]),
  ].slice(0, 6);

  const anilistJob =
    anilistQueryIds.length > 0 && (config.includeAnime !== false || mode === CATALOG_IDS.ANIME)
      ? fetchAnilistBatch(anilistQueryIds, { fetchImpl }).catch(() => new Map())
      : Promise.resolve(new Map());

  const seedRecsJob = mapWithConcurrency(resolvedSeeds, 6, async (seed, idx) => {
    const isAnimeSeed = Boolean(
      seed.isAnime || seed.anilistId || isAnimeItem(seed.tmdb, stremioType)
    );
    const fetchPage2 = !isAnimeSeed && (idx < 3 || seed.reaction === "loved");
    // For anime seeds, let AniList + SpecRDLAE lead instead of TMDB's noisy anime /similar
    const tmdbRecMult = isAnimeSeed ? 0.5 : 1.0;

    const [recsP1, recsP2, similar] = await Promise.all([
      tmdb.getRecommendations(seed.tmdb.tmdbId, stremioType, { page: 1 }).catch(() => []),
      fetchPage2
        ? tmdb.getRecommendations(seed.tmdb.tmdbId, stremioType, { page: 2 }).catch(() => [])
        : Promise.resolve([]),
      isAnimeSeed
        ? Promise.resolve([])
        : tmdb.getSimilar(seed.tmdb.tmdbId, stremioType).catch(() => []),
    ]);

    const label = seed.tmdb.title || seed.name;
    recsP1.forEach((item, rank) => {
      const rankDecay = 1 / Math.log2(rank + 2);
      addCandidate(item, seed.seedWeight * tmdbRecMult * rankDecay, {
        source: "tmdb",
        seedTitle: label,
      });
    });
    recsP2.forEach((item, rank) => {
      const rankDecay = 1 / Math.log2(rank + 22);
      addCandidate(item, seed.seedWeight * 0.85 * rankDecay, {
        source: "tmdb",
        seedTitle: label,
      });
    });
    similar.forEach((item, rank) => {
      const rankDecay = 1 / Math.log2(rank + 2);
      addCandidate(item, seed.seedWeight * similarWeight * rankDecay, {
        source: "tmdb",
        seedTitle: label,
      });
    });
  });

  const droppedRecsJob =
    resolvedDropped.length > 0
      ? mapWithConcurrency(resolvedDropped, 3, async (drop) => {
          const recs = await tmdb.getRecommendations(drop.tmdb.tmdbId, stremioType).catch(() => []);
          for (const item of recs.slice(0, 12)) {
            if (item?.tmdbId) droppedSimilarTmdbIds.add(item.tmdbId);
          }
        })
      : Promise.resolve();

  const traktJob =
    isTraktEnabled() && mode !== CATALOG_IDS.BECAUSE_YOU_WATCHED
      ? mapWithConcurrency(
          resolvedSeeds.filter((s) => s.imdbId || s.tmdb?.imdbId).slice(0, 4),
          4,
          async (seed) => {
            const iid = seed.imdbId || seed.tmdb?.imdbId;
            const rel = await fetchTraktRelated(iid, stremioType, { fetchImpl });
            return { seed, rel };
          }
        )
      : Promise.resolve([]);

  const discoverJob = (async () => {
    if (mode === CATALOG_IDS.BECAUSE_YOU_WATCHED) return [];
    const todayIso = new Date(nowMs).toISOString().slice(0, 10);
    const maxDate = config.hideUnreleased ? todayIso : "";
    const isSeries = stremioType === "series";
    const discoverMinVotes =
      mode === CATALOG_IDS.HIDDEN_GEMS
        ? isSeries ? 60 : 120
        : isSeries ? 150 : 300;
    const jobs = [];

    if (mode === CATALOG_IDS.ANIME) {
      jobs.push(
        tmdb
          .discoverBySignals(stremioType, {
            withGenres: "16",
            withOriginalLanguage: "ja",
            minRating: Math.max(7.2, config.minRating || 6.0),
            minVotes: isSeries ? 120 : 200,
            maxDate,
            sortBy: "vote_average.desc",
          })
          .then((list) => ({ list, weight: 0.78, reason: "Top-rated anime pick", isAnime: true }))
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    }

    if (mode === CATALOG_IDS.TASTE_ROW && tasteProfile.topGenreIds?.length > 0) {
      const top2 = tasteProfile.topGenreIds.slice(0, 2);
      const label = tasteProfile.topGenres.slice(0, 2).join(" & ");
      jobs.push(
        tmdb
          .discoverBySignals(stremioType, {
            withGenres: top2.join(","),
            minRating: Math.max(6.5, config.minRating || 6.0),
            minVotes: isSeries ? 100 : 200,
            maxDate,
            sortBy: "popularity.desc",
          })
          .then(async (list) => {
            if (list.length >= 10 || top2.length < 2) {
              return { list, weight: 0.95, reason: `Top ${label} pick` };
            }
            const broader = await tmdb
              .discoverBySignals(stremioType, {
                withGenres: String(top2[0]),
                minRating: Math.max(6.5, config.minRating || 6.0),
                minVotes: isSeries ? 100 : 200,
                maxDate,
                sortBy: "popularity.desc",
              })
              .catch(() => []);
            return { list: [...list, ...broader], weight: 0.9, reason: `Top ${label} pick` };
          })
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    }

    if (tasteProfile.topKeywordIds.length > 0) {
      const themeLabel = tasteProfile.topThemes.slice(0, 2).join(", ");
      jobs.push(
        tmdb
          .discoverBySignals(stremioType, {
            withKeywords: tasteProfile.topKeywordIds.join("|"),
            minRating: Math.max(6.4, config.minRating || 6.0),
            minVotes: discoverMinVotes,
            maxDate,
            sortBy: mode === CATALOG_IDS.HIDDEN_GEMS ? "vote_average.desc" : "popularity.desc",
          })
          .then((list) => ({
            list,
            weight: 0.7,
            reason: themeLabel ? `Matches your themes: ${themeLabel}` : "Matches your taste",
          }))
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    }

    if (stremioType === "movie" && tasteProfile.topDirectorIds.length > 0) {
      const dirName = tasteProfile.topCreators[0];
      jobs.push(
        tmdb
          .discoverBySignals("movie", {
            withPeople: String(tasteProfile.topDirectorIds[0]),
            minRating: Math.max(6.4, config.minRating || 6.0),
            minVotes: 150,
            maxDate,
            sortBy: "vote_average.desc",
          })
          .then((list) => ({
            list,
            weight: 0.85,
            reason: dirName ? `Directed by ${dirName}` : "Favorite director",
          }))
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    }

    if (isSeries && tasteProfile.topNetworkIds?.length > 0) {
      const netName = tasteProfile.topNetworks?.[0];
      jobs.push(
        tmdb
          .discoverBySignals("series", {
            withNetworks: String(tasteProfile.topNetworkIds[0]),
            minRating: Math.max(6.8, config.minRating || 6.0),
            minVotes: discoverMinVotes,
            maxDate,
            sortBy: mode === CATALOG_IDS.HIDDEN_GEMS ? "vote_average.desc" : "popularity.desc",
          })
          .then((list) => ({
            list,
            weight: 0.72,
            reason: netName ? `From ${netName}` : "Favorite TV network",
          }))
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    } else if (tasteProfile.topStudioIds?.length > 0) {
      const studioName = tasteProfile.studioWeights.get(tasteProfile.topStudioIds[0])?.name;
      jobs.push(
        tmdb
          .discoverBySignals(stremioType, {
            withCompanies: String(tasteProfile.topStudioIds[0]),
            minRating: Math.max(6.6, config.minRating || 6.0),
            minVotes: discoverMinVotes,
            maxDate,
            sortBy: mode === CATALOG_IDS.HIDDEN_GEMS ? "vote_average.desc" : "popularity.desc",
          })
          .then((list) => ({
            list,
            weight: 0.72,
            reason: studioName ? `From ${studioName}` : "Favorite studio",
          }))
          .catch(() => ({ list: [], weight: 0, reason: "" }))
      );
    }

    return Promise.all(jobs);
  })();

  const [anilistMap, , , traktBatches, discoverResults] = await Promise.all([
    anilistJob,
    seedRecsJob,
    droppedRecsJob,
    traktJob,
    discoverJob,
  ]);

  for (const batch of discoverResults) {
    batch.list.forEach((item, rank) => {
      const rankDecay = 1 / Math.log2(rank + 2);
      addCandidate(item, batch.weight * rankDecay, {
        source: "tmdb_discover",
        reason: batch.reason,
        isAnime: Boolean(batch.isAnime),
      });
    });
  }

  // Process AniList exact franchise relations (blocks recaps/sequels across movies & series!)
  const anilistToFetch = [];
  let anilistCandidateCount = 0;
  for (const media of anilistMap.values()) {
    for (const rel of media.relatedFranchiseIds || []) {
      blockedAnilistIds.add(rel.anilistId);
    }
  }

  // Collect AniList recommendations for same-type anime seeds (resolved via offline anime_map!)
  const anilistSeedLookup = new Map(animeSeedsSameType.map((s) => [s.anilistId, s]));
  const seenAnilistRecs = new Set();
  for (const [alSeedId, seed] of anilistSeedLookup.entries()) {
    const media = anilistMap.get(alSeedId);
    if (!media) continue;
    const label = seed.tmdb?.title || seed.name;

    media.recommendations.forEach((rec, rank) => {
      if (blockedAnilistIds.has(rec.anilistId)) return;
      const mapped = lookupCanonicalByAnilistId(rec.anilistId);
      if (!mapped || !mapped.tmdbId) return;
      if (mapped.type !== stremioType) return;
      if (seedTmdbIds.has(mapped.tmdbId) || droppedTmdbIds.has(mapped.tmdbId)) return;
      if (mapped.imdbId && analyzed.excludedImdbIds.has(mapped.imdbId)) return;

      const voteConf = Math.min(1.5, Math.log10(2 + rec.votes) / 1.35);
      const contrib = seed.seedWeight * 1.15 * voteConf * (1 / Math.log2(rank + 2));
      const existing = candidateMap.get(mapped.tmdbId);
      const reasonTag = `AniList community match (${rec.votes} votes)`;

      if (existing) {
        addCandidate(existing.item, contrib, {
          source: "anilist",
          seedTitle: label,
          reason: reasonTag,
          imdbId: mapped.imdbId,
          anilistId: rec.anilistId,
          isAnime: true,
        });
        anilistCandidateCount++;
      } else if (!seenAnilistRecs.has(mapped.tmdbId) && anilistToFetch.length < 12) {
        seenAnilistRecs.add(mapped.tmdbId);
        anilistToFetch.push({
          tmdbId: mapped.tmdbId,
          imdbId: mapped.imdbId,
          anilistId: rec.anilistId,
          contrib,
          seedTitle: label,
          reasonTag,
        });
      }
    });
  }

  // Process optional Trakt /related results
  const traktToFetch = [];
  const seenTrakt = new Set();
  for (const batch of traktBatches || []) {
    if (!batch?.rel?.length) continue;
    const label = batch.seed.tmdb?.title || batch.seed.name;
    batch.rel.forEach((item, rank) => {
      if (!item.tmdbId) return;
      if (seedTmdbIds.has(item.tmdbId) || droppedTmdbIds.has(item.tmdbId)) return;
      if (item.imdbId && analyzed.excludedImdbIds.has(item.imdbId)) return;
      const contrib = batch.seed.seedWeight * 0.95 * (1 / Math.log2(rank + 2));
      const existing = candidateMap.get(item.tmdbId);
      if (existing) {
        addCandidate(existing.item, contrib, {
          source: "trakt",
          seedTitle: label,
          reason: `Trakt viewer match via ${label}`,
          imdbId: item.imdbId,
        });
      } else if (!seenTrakt.has(item.tmdbId) && traktToFetch.length < 10) {
        seenTrakt.add(item.tmdbId);
        traktToFetch.push({
          tmdbId: item.tmdbId,
          imdbId: item.imdbId,
          contrib,
          seedTitle: label,
        });
      }
    });
  }

  // Prepare unseen SpecRDLAE-MART discoveries + 2-hop PageRank bridges
  const mlOnlyToFetch = [];
  const mlTagPrefix = mlSummary.hasLgbm ? "SpecRDLAE-MART" : "RDLAE + Spectral";

  for (const mc of mlCandidates) {
    const reasonTag = `${mlTagPrefix} match (${Math.round(mc.mlSim * 100)}%)`;
    const existing = candidateMap.get(mc.tmdbId);
    if (existing) {
      addCandidate(existing.item, mc.mlScore * 2.55, {
        source: "ml",
        reason: reasonTag,
        imdbId: mc.imdbId,
        mlSim: mc.mlSim,
        easeNorm: mc.easeNorm || 0,
        svdSim: mc.svdSim || 0,
        lgbmMargin: mc.lgbmMargin ?? null,
        clusterIdx: mc.clusterIdx,
      });
    } else if (mlOnlyToFetch.length < 14) {
      mlOnlyToFetch.push({ mc, reasonTag });
    }
  }

  const bridges =
    mode !== CATALOG_IDS.BECAUSE_YOU_WATCHED && candidateMap.size > 0
      ? Array.from(candidateMap.values())
          .filter(
            (e) =>
              !seedTmdbIds.has(e.item.tmdbId) &&
              !droppedTmdbIds.has(e.item.tmdbId) &&
              e.item.voteAverage >= (config.minRating || 6.0)
          )
          .sort((a, b) => {
            if (b.seedTitles.size !== a.seedTitles.size) return b.seedTitles.size - a.seedTitles.size;
            return b.rawSignal - a.rawSignal;
          })
          .slice(0, 3)
      : [];

  const fetchMissingDetails = (entries, mediaType, concurrency, getTmdbId) =>
    entries.length > 0
      ? mapWithConcurrency(entries, concurrency, async (entry) => {
          const details = await tmdb
            .getDetailsWithExternalIds(getTmdbId(entry), mediaType)
            .catch(() => null);
          return details ? { entry, details } : null;
        })
      : Promise.resolve([]);

  // Run 2-hop PageRank + unseen ML / AniList / Trakt detail resolutions in parallel
  const [, mlDetails, anilistDetails, traktDetails] = await Promise.all([
    mapWithConcurrency(bridges, 3, async (bridge) => {
      const hop2 = await tmdb
        .getRecommendations(bridge.item.tmdbId, stremioType, { page: 1 })
        .catch(() => []);
      const bridgeWeight = Math.min(1.5, bridge.rawSignal) * 0.34;
      hop2.forEach((item, rank) => {
        if (!item || !item.tmdbId) return;
        if (seedTmdbIds.has(item.tmdbId)) {
          bridge.reciprocalHits = (bridge.reciprocalHits || 0) + 1;
          return;
        }
        if (rank < 12) {
          addCandidate(item, bridgeWeight * (1 / Math.log2(rank + 2)), {
            source: "tmdb_2hop",
            reason: `2-hop match via ${bridge.item.title}`,
          });
        }
      });
    }),
    fetchMissingDetails(mlOnlyToFetch, "movie", 10, (x) => x.mc.tmdbId),
    fetchMissingDetails(anilistToFetch, stremioType, 8, (x) => x.tmdbId),
    fetchMissingDetails(traktToFetch, stremioType, 8, (x) => x.tmdbId),
  ]);

  for (const hit of mlDetails) {
    if (!hit) continue;
    const { entry: { mc, reasonTag }, details } = hit;
    if (details.imdbId && analyzed.excludedImdbIds.has(details.imdbId)) continue;
    addCandidate(details, mc.mlScore * 2.65, {
      source: "ml",
      seedTitle: mc.topEaseSeedTitle || mc.clusterSeedTitles?.[0] || null,
      reason: reasonTag,
      imdbId: details.imdbId || mc.imdbId,
      mlSim: mc.mlSim,
      easeNorm: mc.easeNorm || 0,
      svdSim: mc.svdSim || 0,
      lgbmMargin: mc.lgbmMargin ?? null,
      clusterIdx: mc.clusterIdx,
    });
  }

  for (const hit of anilistDetails) {
    if (!hit) continue;
    const { entry, details } = hit;
    if (details.imdbId && analyzed.excludedImdbIds.has(details.imdbId)) continue;
    addCandidate(details, entry.contrib, {
      source: "anilist",
      seedTitle: entry.seedTitle,
      reason: entry.reasonTag,
      imdbId: details.imdbId || entry.imdbId,
      anilistId: entry.anilistId,
      isAnime: true,
    });
    anilistCandidateCount++;
  }

  for (const hit of traktDetails) {
    if (!hit) continue;
    const { entry, details } = hit;
    if (details.imdbId && analyzed.excludedImdbIds.has(details.imdbId)) continue;
    addCandidate(details, entry.contrib, {
      source: "trakt",
      seedTitle: entry.seedTitle,
      reason: `Trakt viewer match via ${entry.seedTitle}`,
      imdbId: details.imdbId || entry.imdbId,
    });
  }

  return {
    candidateMap,
    droppedSimilarTmdbIds,
    blockedAnilistIds,
    mlSummary,
    anilistMatchesCount: anilistCandidateCount,
  };
}
