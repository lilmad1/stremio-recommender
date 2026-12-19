import { configFingerprint } from "../addon/config.js";
import { lookupAnimeByImdbOrTmdb } from "../providers/anime_map.js";
import { buildSemanticPlotModel } from "../providers/neural_embed.js";
import {
  buildBackdropUrl,
  buildPosterUrl,
  createTmdbClient,
  getGenreIdByName,
  getGenreNames,
} from "../providers/tmdb.js";
import { loadAnalyzedUserHistory } from "../signals/history.js";
import { selectBalancedSeeds } from "../signals/stremio.js";
import { catalogCache, catalogResponseCache } from "../utils/cache.js";
import { mapWithConcurrency } from "../utils/concurrency.js";
import { buildSynopsisModel } from "../utils/text_sim.js";
import { gatherMultiExpertCandidates } from "./candidates.js";
import { deepRerankAndDiversify } from "./diversity.js";
import { extractFranchisePrefixes, normalizeTitle } from "./franchise.js";
import { buildTasteProfile, isAnimeItem } from "./profile.js";
import { CATALOG_IDS, isUnreleased, scoreCandidates } from "./scoring.js";

const PAGE_SIZE = 24;
const MAX_DROPPED_SEEDS = 3;

async function resolveTmdbSeed(tmdb, seed, type, { enrich = false } = {}) {
  if (!seed) return null;
  try {
    if (seed.tmdbId) return await tmdb.getDetailsWithExternalIds(seed.tmdbId, type);
    if (!seed.imdbId) return null;
    const found = await tmdb.findByImdbId(seed.imdbId, type);
    if (!found) return null;
    if (!enrich) return found;
    return (await tmdb.getDetailsWithExternalIds(found.tmdbId, type).catch(() => null)) || found;
  } catch {
    return null;
  }
}

export async function getDynamicManifestMeta(
  config,
  { fetchImpl = fetch, nowMs = Date.now() } = {}
) {
  const analyzed = await loadAnalyzedUserHistory(config.authKey, {
    letterboxdUsername: config.letterboxdUsername || "",
    fetchImpl,
    nowMs,
  });
  const tmdb = createTmdbClient(config.tmdbKey, fetchImpl);

  const resolveTopTitle = async (seed, type) => {
    if (!seed) return null;
    const rawName = (seed.name || "").trim();
    const looksLikeRawId = !rawName || /^tt\d+$/i.test(rawName) || /^tmdb:/i.test(rawName);
    if (!looksLikeRawId) return rawName;
    const item = await resolveTmdbSeed(tmdb, seed, type);
    return item?.title || null;
  };

  const buildTasteRowName = async (seeds, type) => {
    if (!seeds || seeds.length === 0) return null;
    const sample = selectBalancedSeeds(seeds, 5);
    const items = (
      await mapWithConcurrency(sample, 5, async (s) => {
        const tmdbItem = await resolveTmdbSeed(tmdb, s, type);
        return tmdbItem ? { ...s, tmdb: tmdbItem } : null;
      })
    ).filter(Boolean);
    if (items.length === 0) return null;

    const profile = buildTasteProfile(items, type);
    const top = profile.topGenres.slice(0, 2).map((g) => (g === "Science Fiction" ? "Sci-Fi" : g));
    if (top.length >= 2) return `${top[0]} & ${top[1]} For You`;
    if (top.length === 1) return `Top ${top[0]} For You`;
    return null;
  };

  const [topMovieTitle, topSeriesTitle, movieTasteRowName, seriesTasteRowName] =
    await Promise.all([
      resolveTopTitle(analyzed.seedsByType.movie[0], "movie"),
      resolveTopTitle(analyzed.seedsByType.series[0], "series"),
      config.includeTasteRow ? buildTasteRowName(analyzed.seedsByType.movie, "movie") : Promise.resolve(null),
      config.includeTasteRow ? buildTasteRowName(analyzed.seedsByType.series, "series") : Promise.resolve(null),
    ]);

  return { topMovieTitle, topSeriesTitle, movieTasteRowName, seriesTasteRowName };
}

export function toStremioMetaPreview(
  details,
  stremioType,
  {
    seedTitles = [],
    reasons = [],
    matchedCreators = [],
    matchedStudios = [],
    matchedThemes = [],
    imdbInfo = null,
  } = {}
) {
  const parts = [];
  if (seedTitles.length > 0) {
    parts.push(`Because you watched ${seedTitles.slice(0, 2).join(" & ")}`);
  } else if (reasons.length > 0) {
    parts.push(reasons[0]);
  }
  if (matchedCreators.length > 0) {
    parts.push(`${stremioType === "series" ? "From" : "Directed by"} ${matchedCreators[0]}`);
  }
  if (matchedStudios.length > 0) parts.push(`Studio: ${matchedStudios[0]}`);
  if (matchedThemes.length > 0) parts.push(`Themes: ${matchedThemes.slice(0, 2).join(", ")}`);

  const reasonPrefix = parts.length > 0 ? `${parts.join(" • ")}.\n\n` : "";
  const displayRating = imdbInfo?.rating
    ? imdbInfo.rating.toFixed(1)
    : details.voteAverage > 0
    ? details.voteAverage.toFixed(1)
    : undefined;

  const meta = {
    id: details.imdbId,
    type: stremioType,
    name: details.title,
    poster: buildPosterUrl(details.posterPath),
    posterShape: "poster",
    background: buildBackdropUrl(details.backdropPath),
    releaseInfo: details.year ? String(details.year) : undefined,
    imdbRating: displayRating,
    genres:
      details.genres && details.genres.length > 0
        ? details.genres
        : getGenreNames(details.genreIds, stremioType),
    description: `${reasonPrefix}${details.overview || ""}`.trim(),
  };

  if (details.runtime) meta.runtime = `${details.runtime} min`;
  return meta;
}

function libraryStateFingerprint(analyzed, stremioType) {
  const excluded = Array.from(analyzed.excludedImdbIds || []).sort().join(",");
  const excludedTmdb = Array.from(analyzed.excludedTmdbIds || []).sort((a, b) => a - b).join(",");
  const topSeeds = (analyzed.seedsByType?.[stremioType] || [])
    .slice(0, 12)
    .map((s) => `${s.imdbId || s.tmdbId}:${s.status}:${s.reaction || ""}:${s.timesWatched}`)
    .join(",");
  return configFingerprint({ excluded, excludedTmdb, topSeeds });
}

export async function computeRecommendationsForType(
  config,
  stremioType,
  {
    mode = CATALOG_IDS.FOR_YOU,
    genreName = null,
    fetchImpl = fetch,
    bypassCache = false,
    nowMs = Date.now(),
    preAnalyzed = null,
  } = {}
) {
  const tmdb = createTmdbClient(config.tmdbKey, fetchImpl);
  const analyzed =
    preAnalyzed ||
    (await loadAnalyzedUserHistory(config.authKey, {
      letterboxdUsername: config.letterboxdUsername || "",
      fetchImpl,
      bypassCache,
      nowMs,
    }));

  const libFp = libraryStateFingerprint(analyzed, stremioType);
  const fp = configFingerprint({
    authKey: config.authKey,
    letterboxdUsername: config.letterboxdUsername || "",
    minRating: config.minRating,
    includeAnime: config.includeAnime,
    hideUnreleased: config.hideUnreleased,
    diversifyResults: config.diversifyResults,
    seedCount: config.seedCount,
    libFp,
  });
  const cacheKey = `recs:${fp}:${stremioType}:${mode}:${genreName || "all"}`;

  const compute = async () => {
    const seeds = analyzed.seedsByType[stremioType] || [];
    const dropped = (analyzed.droppedByType?.[stremioType] || []).slice(0, MAX_DROPPED_SEEDS);

    if (seeds.length === 0) {
      const todayIso = new Date(nowMs).toISOString().slice(0, 10);
      const maxDate = config.hideUnreleased ? todayIso : "";
      const genreIdFilter = genreName ? getGenreIdByName(genreName, stremioType) : null;

      let fallbackList = [];
      if (mode === CATALOG_IDS.BECAUSE_YOU_WATCHED || mode === CATALOG_IDS.TASTE_ROW) {
        fallbackList = [];
      } else if (mode === CATALOG_IDS.ANIME) {
        fallbackList = await tmdb
          .discoverBySignals(stremioType, {
            withGenres: "16",
            withOriginalLanguage: "ja",
            minRating: Math.max(7.4, config.minRating || 6.0),
            minVotes: 150,
            maxDate,
            sortBy: "vote_average.desc",
          })
          .catch(() => []);
      } else if (mode === CATALOG_IDS.HIDDEN_GEMS) {
        fallbackList = await tmdb
          .discoverBySignals(stremioType, {
            withGenres: genreIdFilter ? String(genreIdFilter) : "",
            minRating: Math.max(7.4, config.minRating || 6.0),
            minVotes: 80,
            maxDate,
            sortBy: "vote_average.desc",
          })
          .catch(() => []);
        fallbackList = fallbackList.filter((item) => item.voteCount <= 3500);
      } else {
        fallbackList = await tmdb.getTrending(stremioType);
        if (genreIdFilter !== null) {
          fallbackList = fallbackList.filter((item) => item.genreIds.includes(genreIdFilter));
        }
      }

      let filtered = config.hideUnreleased
        ? fallbackList.filter((item) => !isUnreleased(item, nowMs))
        : fallbackList;
      if (config.includeAnime === false && mode !== CATALOG_IDS.ANIME) {
        filtered = filtered.filter((item) => !isAnimeItem(item, stremioType));
      }
      if ((config.minRating || 0) > 0) {
        const rated = filtered.filter((item) => (item.voteAverage || 0) >= config.minRating);
        if (rated.length > 0) filtered = rated;
      }

      return {
        scored: filtered.map((item, idx) => ({
          item,
          score: Number((10 - idx * 0.2).toFixed(4)),
          seedTitles: [],
          reasons: [mode === CATALOG_IDS.HIDDEN_GEMS ? "Top-rated hidden gem" : "Trending this week"],
          matchedSeedsCount: 0,
        })),
        excludedImdbIds: analyzed.excludedImdbIds,
        seedTmdbIds: new Set(analyzed.excludedTmdbIds || []),
        droppedTmdbIds: new Set(),
        blockedAnilistIds: new Set(),
        tasteProfile: {
          topGenres: [],
          topThemes: [],
          topCreators: [],
          topStudios: [],
          animeRatio: 0,
          preferredYear: null,
          preferredRating: 7.0,
        },
        topSeedName: null,
        stats: analyzed.stats,
        resolvedSeeds: [],
        resolvedDropped: [],
        mlSummary: null,
        semanticModel: null,
        semanticMode: "tfidf",
      };
    }

    const baseSeeds =
      mode === CATALOG_IDS.ANIME
        ? seeds.filter((s) => s.isAnime || s.anilistId)
        : seeds;
    const effectivePool = baseSeeds.length > 0 ? baseSeeds : seeds;

    const targetSeeds =
      mode === CATALOG_IDS.BECAUSE_YOU_WATCHED
        ? effectivePool.slice(0, 1).map((s) => ({ ...s, seedBucket: "recent" }))
        : selectBalancedSeeds(effectivePool, config.seedCount || 10);

    const attachResolvedAnime = (seed, resolved) => {
      if (!resolved) return null;
      if (resolved.imdbId) analyzed.excludedImdbIds.add(resolved.imdbId);
      if (!seed.anilistId && resolved.tmdbId) {
        const hit = lookupAnimeByImdbOrTmdb(
          seed.imdbId || resolved.imdbId,
          resolved.tmdbId,
          stremioType
        );
        if (hit) {
          if (analyzed.watchedAnilistIds) {
            for (const alId of hit.allAnilistIds) analyzed.watchedAnilistIds.add(alId);
          }
          return {
            ...seed,
            isAnime: true,
            anilistId: hit.primaryAnilistId,
            allAnilistIds: hit.allAnilistIds,
            tmdb: resolved,
          };
        }
      }
      return { ...seed, tmdb: resolved };
    };

    const resolveSeed = async (seed, enrich) =>
      attachResolvedAnime(seed, await resolveTmdbSeed(tmdb, seed, stremioType, { enrich }));

    const otherType = stremioType === "movie" ? "series" : "movie";
    const otherSeeds = (analyzed.seedsByType[otherType] || []).slice(0, 3);

    const [resolvedSeedsRaw, resolvedDroppedRaw, resolvedCrossRaw] = await Promise.all([
      mapWithConcurrency(targetSeeds, 8, async (seed, idx) => resolveSeed(seed, idx < 8)),
      mapWithConcurrency(dropped, 3, async (drop) => resolveSeed(drop, true)),
      mode === CATALOG_IDS.BECAUSE_YOU_WATCHED || otherSeeds.length === 0
        ? Promise.resolve([])
        : mapWithConcurrency(otherSeeds, 3, async (seed) => {
            const d = await resolveTmdbSeed(tmdb, seed, otherType, { enrich: true });
            return d ? { ...seed, tmdb: d } : null;
          }),
    ]);

    const resolvedSeeds = resolvedSeedsRaw.filter(Boolean);
    const resolvedDropped = resolvedDroppedRaw.filter(Boolean);
    const resolvedCross = resolvedCrossRaw.filter(Boolean);

    const tasteProfile = buildTasteProfile(
      resolvedSeeds,
      stremioType,
      resolvedDropped,
      resolvedCross
    );

    for (const s of [...(analyzed.seedsByType.movie || []), ...(analyzed.seedsByType.series || [])]) {
      for (const p of extractFranchisePrefixes(s.name)) {
        tasteProfile.watchedFranchisePrefixes.add(p);
      }
    }

    const seedTmdbIds = new Set([
      ...resolvedSeeds.map((s) => s.tmdb.tmdbId),
      ...(analyzed.excludedTmdbIds || []),
    ]);
    const droppedTmdbIds = new Set(resolvedDropped.map((d) => d.tmdb.tmdbId));

    const {
      candidateMap,
      droppedSimilarTmdbIds,
      blockedAnilistIds,
      mlSummary,
      anilistMatchesCount,
    } = await gatherMultiExpertCandidates({
      config,
      stremioType,
      mode,
      analyzed,
      allTypeSeeds: seeds,
      resolvedSeeds,
      resolvedDropped,
      tasteProfile,
      seedTmdbIds,
      droppedTmdbIds,
      tmdb,
      fetchImpl,
      nowMs,
    });

    const genreIdFilter = genreName ? getGenreIdByName(genreName, stremioType) : null;
    const candidateItems = Array.from(candidateMap.values())
      .sort((a, b) => b.rawSignal - a.rawSignal)
      .map((e) => e.item);

    const semanticModel = await buildSemanticPlotModel(
      resolvedSeeds,
      resolvedDropped,
      candidateItems,
      stremioType,
      { fetchImpl }
    );

    const scored = scoreCandidates(candidateMap, tasteProfile, {
      mode,
      stremioType,
      minRating: config.minRating,
      includeAnime: config.includeAnime,
      hideUnreleased: config.hideUnreleased,
      genreIdFilter,
      seedTmdbIds,
      droppedTmdbIds,
      droppedSimilarTmdbIds,
      synopsisModel: semanticModel,
      nowMs,
    });

    return {
      scored,
      excludedImdbIds: analyzed.excludedImdbIds,
      seedTmdbIds,
      droppedTmdbIds,
      blockedAnilistIds,
      tasteProfile,
      topSeedName: resolvedSeeds[0]?.tmdb?.title || seeds[0]?.name || null,
      stats: analyzed.stats,
      resolvedSeeds: resolvedSeeds.map((s) => ({
        imdbId: s.imdbId || s.tmdb?.imdbId || null,
        title: s.tmdb.title,
        status: s.status,
        reaction: s.reaction || null,
        seedBucket: s.seedBucket || "recent",
        engagement: s.engagement,
        recency: s.recency,
        seedWeight: s.seedWeight,
        timesWatched: s.timesWatched,
      })),
      resolvedDropped: resolvedDropped.map((d) => ({
        title: d.tmdb?.title || d.name,
        recency: d.recency,
      })),
      mlSummary: {
        ...mlSummary,
        anilistMatchesCount,
        semanticMode: semanticModel.mode,
      },
      semanticModel,
    };
  };

  if (bypassCache) {
    const fresh = await compute();
    catalogCache.set(cacheKey, fresh);
    return fresh;
  }

  return catalogCache.getOrSet(cacheKey, compute);
}

export async function getCatalogMetas(
  config,
  stremioType,
  catalogId,
  {
    skip = 0,
    genre = null,
    limit = PAGE_SIZE,
    fetchImpl = fetch,
    nowMs = Date.now(),
    bypassCache = false,
    includeDebug = false,
    preAnalyzed = null,
  } = {}
) {
  const sliceStart = Math.max(0, Number(skip) || 0);
  const analyzed =
    preAnalyzed ||
    (await loadAnalyzedUserHistory(config.authKey, {
      letterboxdUsername: config.letterboxdUsername || "",
      fetchImpl,
      bypassCache,
      nowMs,
    }));
  const libFp = libraryStateFingerprint(analyzed, stremioType);

  const respFp = configFingerprint({
    authKey: config.authKey,
    letterboxdUsername: config.letterboxdUsername || "",
    minRating: config.minRating,
    includeAnime: config.includeAnime,
    hideUnreleased: config.hideUnreleased,
    hideSequels: config.hideSequels,
    diversifyResults: config.diversifyResults,
    seedCount: config.seedCount,
    libFp,
  });
  const respCacheKey = `metas:${respFp}:${stremioType}:${catalogId}:${genre || "all"}:${sliceStart}:${limit}`;

  if (!bypassCache && !includeDebug) {
    const cachedResp = await catalogResponseCache.getAsync(respCacheKey);
    if (cachedResp) return cachedResp;
  }

  const tmdb = createTmdbClient(config.tmdbKey, fetchImpl);
  const needPrimaryDedup =
    catalogId !== CATALOG_IDS.FOR_YOU && catalogId !== CATALOG_IDS.ANIME && !genre;

  const [computed, primary] = await Promise.all([
    computeRecommendationsForType(config, stremioType, {
      mode: catalogId,
      genreName: genre,
      fetchImpl,
      nowMs,
      bypassCache,
      preAnalyzed: analyzed,
    }),
    needPrimaryDedup
      ? computeRecommendationsForType(config, stremioType, {
          mode: CATALOG_IDS.FOR_YOU,
          fetchImpl,
          nowMs,
          bypassCache,
          preAnalyzed: analyzed,
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  const { scored, excludedImdbIds, seedTmdbIds, droppedTmdbIds, blockedAnilistIds, tasteProfile } =
    computed;

  let dedupedScored = scored;
  if (needPrimaryDedup && primary?.scored?.length > 0) {
    const topPrimaryIds = new Set(primary.scored.slice(0, 15).map((e) => e.item.tmdbId));
    const uniqueOnly = scored.filter((e) => !topPrimaryIds.has(e.item.tmdbId));
    dedupedScored =
      uniqueOnly.length >= Math.min(8, scored.length)
        ? uniqueOnly
        : [...uniqueOnly, ...scored.filter((e) => topPrimaryIds.has(e.item.tmdbId))];
  }

  const hideSequels = config.hideSequels !== false;
  // For pages 1-3 (skip <= 48), enrich deterministically from index 0 (page-1 items are already L1 cached)
  // so sequel filtering never causes page-2 items to repeat page-1 tail items.
  const deterministicPaging = sliceStart <= 48;
  const sequelBuffer = hideSequels ? 12 : 6;
  const window = deterministicPaging
    ? dedupedScored.slice(0, Math.min(84, sliceStart + limit + sequelBuffer))
    : dedupedScored.slice(sliceStart, sliceStart + Math.min(36, limit + sequelBuffer));

  const enrichedRaw = await mapWithConcurrency(window, 12, async (entry) => {
    const details = await tmdb.getDetailsWithExternalIds(entry.item.tmdbId, stremioType);
    if (!details || !details.imdbId) return null;
    if (excludedImdbIds.has(details.imdbId)) return null;
    if (config.hideUnreleased && isUnreleased(details, nowMs)) return null;
    return { ...entry, details };
  });

  const enriched = enrichedRaw.filter(Boolean);

  const watchedCols = tasteProfile?.watchedCollectionIds || new Set();
  const collectionMap = new Map();

  if (hideSequels && stremioType === "movie") {
    const uniqueColIds = [
      ...new Set(
        enriched.map((e) => e.details.collectionId).filter((cid) => cid && !watchedCols.has(cid))
      ),
    ];
    await mapWithConcurrency(uniqueColIds, 6, async (cid) => {
      const col = await tmdb.getCollection(cid).catch(() => null);
      if (col) collectionMap.set(cid, col);
    });
  }

  const watchedNormalizedTitles = new Set();
  for (const s of [
    ...(analyzed.seedsByType.movie || []),
    ...(analyzed.seedsByType.series || []),
    ...(analyzed.droppedByType?.movie || []),
    ...(analyzed.droppedByType?.series || []),
  ]) {
    const norm = normalizeTitle(s.name);
    if (norm.length >= 4) watchedNormalizedTitles.add(norm);
  }
  const watchedTmdbIds = new Set([
    ...(analyzed.excludedTmdbIds || []),
    ...(seedTmdbIds || []),
    ...(droppedTmdbIds || []),
  ]);

  const withCollections = enriched.map((entry) => ({
    ...entry,
    collection: entry.details.collectionId
      ? collectionMap.get(entry.details.collectionId) || null
      : null,
  }));

  const enrichedSynopsisModel =
    computed.semanticModel?.mode === "neural-bge"
      ? computed.semanticModel
      : buildSynopsisModel(
          [],
          [],
          enriched.map((e) => e.details)
        );

  const rerankedFull = deepRerankAndDiversify(withCollections, tasteProfile, {
    stremioType,
    mode: catalogId,
    minRating: config.minRating || 0,
    diversifyResults: config.diversifyResults !== false,
    hideSequels,
    genreFilterActive: Boolean(genre),
    limit: deterministicPaging ? sliceStart + limit : limit,
    watchedTmdbIds,
    watchedNormalizedTitles,
    blockedAnilistIds,
    synopsisModel: enrichedSynopsisModel,
    nowMs,
  });

  const reranked = deterministicPaging
    ? rerankedFull.slice(sliceStart, sliceStart + limit)
    : rerankedFull.slice(0, limit);

  const metas = reranked.map((entry) =>
    toStremioMetaPreview(entry.details, stremioType, {
      seedTitles: entry.seedTitles,
      reasons: entry.reasons,
      matchedCreators: entry.matchedCreators,
      matchedStudios: entry.matchedStudios,
      matchedThemes: entry.matchedThemes,
      imdbInfo: entry.imdbInfo,
    })
  );

  const response = { metas, cacheMaxAge: 0 };
  await catalogResponseCache.setAsync(respCacheKey, response);

  if (includeDebug) {
    return {
      metas,
      stats: computed.stats,
      tasteProfile: computed.tasteProfile,
      resolvedSeeds: computed.resolvedSeeds || [],
      resolvedDropped: computed.resolvedDropped || [],
      mlSummary: computed.mlSummary || null,
      explain: reranked.map((entry, idx) => ({
        rank: idx + 1,
        id: entry.details.imdbId,
        title: entry.details.title,
        year: entry.details.year,
        finalScore: entry.deepScore,
        seedTitles: entry.seedTitles,
        reasons: entry.reasons,
        sources: entry.sources || [],
        matchedCreators: entry.matchedCreators,
        matchedStudios: entry.matchedStudios,
        matchedThemes: entry.matchedThemes,
        breakdown: entry.breakdown || null,
        deepBreakdown: entry.deepBreakdown || null,
      })),
    };
  }

  return response;
}
