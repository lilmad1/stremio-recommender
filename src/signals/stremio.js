import crypto from "node:crypto";
import { libraryCache, likesCache, likesKeyCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";

const STREMIO_API_BASE = "https://api.strem.io/api";
const STREMIO_LIKES_BASE = "https://likes.stremio.com";
const IMDB_REGEX = /^tt\d{5,10}/i;
const TMDB_ID_REGEX = /^tmdb:(?:(?:movie|series|tv):)?(\d+)$/i;
const HALF_LIFE_DAYS = 45;

export async function fetchStremioLibrary(
  authKey,
  { fetchImpl = fetch, bypassCache = false, timeoutMs = 8000 } = {}
) {
  if (!authKey) {
    const err = new Error("Stremio authKey is required.");
    err.isAuthError = true;
    throw err;
  }

  const cacheKey =
    "lib:" + crypto.createHash("sha256").update(authKey).digest("hex").slice(0, 32);

  const load = async () => {
    const res = await fetchImpl(`${STREMIO_API_BASE}/datastoreGet`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authKey,
        collection: "libraryItem",
        ids: [],
        all: true,
      }),
      signal: createTimeoutSignal(timeoutMs),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || !Array.isArray(data?.result)) {
      const msg =
        data?.error?.message ||
        data?.error ||
        `Failed to fetch Stremio library (HTTP ${res.status})`;
      const err = new Error(String(msg));
      if (
        res.status === 401 ||
        res.status === 403 ||
        /auth|session|token|unauthorized/i.test(err.message)
      ) {
        err.isAuthError = true;
      }
      throw err;
    }

    return data.result;
  };

  if (bypassCache) {
    const fresh = await load();
    await libraryCache.setAsync(cacheKey, fresh);
    return fresh;
  }

  return libraryCache.getOrSet(cacheKey, load);
}

export async function fetchStremioLikes(
  authKey,
  { fetchImpl = fetch, bypassCache = false, timeoutMs = 4500 } = {}
) {
  const empty = {
    loved: { movie: [], series: [] },
    liked: { movie: [], series: [] },
  };
  if (!authKey) return empty;

  const userHash = crypto
    .createHash("sha256")
    .update(authKey)
    .digest("hex")
    .slice(0, 32);

  const getAddonKey = async (addonName) => {
    const keyCacheId = `${addonName}:${userHash}`;
    const key = await likesKeyCache.getOrSet(keyCacheId, async () => {
      try {
        const res = await fetchImpl(
          `${STREMIO_LIKES_BASE}/getAddonKey?key=${encodeURIComponent(authKey)}&addon=${addonName}`,
          { signal: createTimeoutSignal(timeoutMs) }
        );
        // Return undefined on transient failure so TTLCache does NOT cache null for 6 hours
        if (!res.ok) return undefined;
        const data = await res.json().catch(() => ({}));
        return data?.key ? String(data.key) : undefined;
      } catch {
        return undefined;
      }
    });
    return key || null;
  };

  const fetchReactionCatalog = async (addonName, addonKey, type) => {
    if (!addonKey) return [];
    try {
      const catId = `stremio-${addonName}-${type}`;
      const url = `${STREMIO_LIKES_BASE}/addons/${addonName}/movies-shows/user%3D${encodeURIComponent(addonKey)}/catalog/${type}/${catId}.json`;
      const res = await fetchImpl(url, { signal: createTimeoutSignal(timeoutMs) });
      if (!res.ok) return [];
      const data = await res.json().catch(() => ({}));
      const metas = Array.isArray(data?.metas) ? data.metas : [];
      return metas
        .map((m) => {
          const rawId = m?.id || m?._id || "";
          const imdbId = extractImdbId(rawId);
          const tmdbId = imdbId ? null : extractTmdbId(rawId);
          if (!imdbId && !tmdbId) return null;
          return {
            imdbId,
            tmdbId,
            name: m?.name || rawId,
            poster: m?.poster || null,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const load = async () => {
    const [lovedKey, likedKey] = await Promise.all([
      getAddonKey("loved"),
      getAddonKey("liked"),
    ]);

    if (!lovedKey && !likedKey) return undefined;

    const [lovedMovies, lovedSeries, likedMovies, likedSeries] =
      await Promise.all([
        fetchReactionCatalog("loved", lovedKey, "movie"),
        fetchReactionCatalog("loved", lovedKey, "series"),
        fetchReactionCatalog("liked", likedKey, "movie"),
        fetchReactionCatalog("liked", likedKey, "series"),
      ]);

    return {
      loved: { movie: lovedMovies, series: lovedSeries },
      liked: { movie: likedMovies, series: likedSeries },
    };
  };

  const cacheKey = `likes:${userHash}`;
  if (bypassCache) {
    const fresh = await load();
    if (fresh !== undefined) await likesCache.setAsync(cacheKey, fresh);
    return fresh || empty;
  }
  return (await likesCache.getOrSet(cacheKey, load)) || empty;
}

export function extractImdbId(rawId) {
  if (typeof rawId !== "string") return null;
  const base = rawId.split(":")[0].trim();
  const match = base.match(IMDB_REGEX);
  return match ? match[0].toLowerCase() : null;
}

export function extractTmdbId(rawId) {
  if (typeof rawId !== "string") return null;
  const match = rawId.trim().match(TMDB_ID_REGEX);
  return match ? Number(match[1]) : null;
}

export function analyzeStremioLibrary(
  items = [],
  nowMs = Date.now(),
  likesData = null
) {
  const excludedImdbIds = new Set();
  const excludedTmdbIds = new Set();
  const byTypeAndKey = { movie: new Map(), series: new Map() };
  const droppedByTypeAndKey = { movie: new Map(), series: new Map() };
  const reactionMap = { movie: new Map(), series: new Map() };

  const ingestReactions = (reaction, listByType) => {
    for (const type of ["movie", "series"]) {
      for (const r of listByType?.[type] || []) {
        const imdbId = r.imdbId || extractImdbId(r.id || r._id || "");
        const tmdbId = imdbId ? null : r.tmdbId || extractTmdbId(r.id || r._id || "");
        if (!imdbId && !tmdbId) continue;
        const key = imdbId || `tmdb:${tmdbId}`;
        if (imdbId) excludedImdbIds.add(imdbId);
        if (tmdbId) excludedTmdbIds.add(tmdbId);
        if (reactionMap[type].get(key)?.reaction === "loved") continue;
        reactionMap[type].set(key, {
          reaction,
          imdbId,
          tmdbId,
          name: r.name || key,
          poster: r.poster || null,
        });
      }
    }
  };

  if (likesData) {
    ingestReactions("loved", likesData.loved);
    ingestReactions("liked", likesData.liked);
  }

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rawType = typeof item.type === "string" ? item.type.toLowerCase() : "";
    const type = rawType === "movie" || rawType === "series" ? rawType : null;
    if (!type) continue;

    const imdbId = extractImdbId(item._id);
    const tmdbId = imdbId ? null : extractTmdbId(item._id);
    if (!imdbId && !tmdbId) continue;

    const key = imdbId || `tmdb:${tmdbId}`;
    const state = item.state || {};
    const timesWatched = Number(state.timesWatched || 0);
    const overallTimeWatched = Number(state.overallTimeWatched || 0);
    const timeWatched = Number(state.timeWatched || 0);
    const timeOffset = Number(state.timeOffset || 0);
    const duration = Number(state.duration || 0);
    const flaggedWatched = Number(state.flaggedWatched || 0);
    const hasWatchedBitfield =
      typeof state.watched === "string" ? state.watched.trim().length > 0 : Boolean(state.watched);
    const hasLastWatched = Boolean(state.lastWatched);
    const maxProgressMs = Math.max(overallTimeWatched, timeWatched, timeOffset);

    const hasWatchedActivity =
      timesWatched > 0 ||
      flaggedWatched > 0 ||
      hasWatchedBitfield ||
      maxProgressMs >= 2 * 60 * 1000 ||
      (hasLastWatched && Boolean(state.video_id));

    const isInLibrary = !item.removed && !item.temp;

    if (hasWatchedActivity || isInLibrary) {
      if (imdbId) excludedImdbIds.add(imdbId);
      if (tmdbId) excludedTmdbIds.add(tmdbId);
    }

    let engagement = 0;
    let status = "library";
    let isDropped = false;

    if (type === "movie") {
      const hasKnownDuration = duration >= 10 * 60 * 1000;
      const completion = hasKnownDuration
        ? Math.max(timeOffset, timeWatched) / duration
        : 0;

      if (
        timesWatched > 0 ||
        flaggedWatched > 0 ||
        hasWatchedBitfield ||
        completion >= 0.65
      ) {
        engagement = 1.0 + 0.25 * Math.min(Math.max(timesWatched - 1, 0), 4);
        status = "watched";
      } else if (
        completion >= 0.25 ||
        overallTimeWatched >= 20 * 60 * 1000 ||
        (!hasKnownDuration && maxProgressMs >= 5 * 60 * 1000)
      ) {
        engagement = 0.55;
        status = "in_progress";
      } else if (
        hasKnownDuration &&
        maxProgressMs >= 2 * 60 * 1000 &&
        completion < 0.22 &&
        (!isInLibrary || item.removed)
      ) {
        engagement = 0.05;
        status = "dropped";
        isDropped = true;
      } else if (hasLastWatched && Boolean(state.video_id)) {
        engagement = 0.7;
        status = "watched";
      } else if (isInLibrary) {
        engagement = 0.4;
        status = "library";
      }
    } else {
      const hoursWatched = Math.max(overallTimeWatched, timeWatched) / (3600 * 1000);
      const epMatch =
        typeof state.video_id === "string"
          ? state.video_id.match(/:(\d+):(\d+)$/)
          : null;
      const reachedSeason = epMatch ? Number(epMatch[1]) : 0;
      const reachedEpisode = epMatch ? Number(epMatch[2]) : 0;
      const estEpisodes =
        reachedSeason >= 1 && reachedEpisode >= 1
          ? (reachedSeason - 1) * 10 + Math.min(reachedEpisode, 24)
          : 0;
      const isDeepBinge = reachedSeason >= 2 || estEpisodes >= 4;

      if (timesWatched > 0 || hoursWatched >= 1.5 || flaggedWatched > 0 || isDeepBinge) {
        const timeBoost = Math.min(hoursWatched, 10) * 0.08;
        const bingeBoost =
          estEpisodes > 0 ? Math.min(0.65, Math.log2(1 + estEpisodes) * 0.14) : 0;
        engagement = Math.min(
          1.85,
          0.85 + Math.max(timeBoost, bingeBoost) + Math.min(timesWatched, 5) * 0.08
        );
        status = "watched";
      } else if (
        hoursWatched >= 0.35 ||
        estEpisodes >= 2 ||
        hasWatchedBitfield ||
        (hasLastWatched && Boolean(state.video_id) && maxProgressMs === 0)
      ) {
        engagement = 0.6;
        status = "in_progress";
      } else if (
        maxProgressMs >= 3 * 60 * 1000 &&
        hoursWatched < 0.35 &&
        (!isInLibrary || item.removed)
      ) {
        engagement = 0.08;
        status = "dropped";
        isDropped = true;
      } else if (isInLibrary) {
        engagement = 0.4;
        status = "library";
      }
    }

    const reactionEntry = reactionMap[type].get(key);
    const reaction = reactionEntry?.reaction || null;

    if (reaction === "loved") {
      isDropped = false;
      engagement = Math.max(engagement * 1.85, 2.2);
      status = "loved";
    } else if (reaction === "liked") {
      isDropped = false;
      engagement = Math.max(engagement * 1.35, 1.45);
      status = "liked";
    }

    const tsStr = state.lastWatched || item._mtime || item._ctime;
    const tsMs = tsStr ? Date.parse(tsStr) : NaN;
    const recencyFloor = reaction === "loved" ? 0.75 : reaction === "liked" ? 0.55 : 0.3;
    let recency = reaction === "loved" ? 0.85 : reaction === "liked" ? 0.65 : 0.5;
    if (Number.isFinite(tsMs) && tsMs > 0) {
      const ageDays = Math.max(0, (nowMs - tsMs) / (86400 * 1000));
      recency =
        recencyFloor +
        (1 - recencyFloor) * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    }

    if (isDropped) {
      if (imdbId) excludedImdbIds.add(imdbId);
      if (tmdbId) excludedTmdbIds.add(tmdbId);
      const droppedEntry = {
        imdbId,
        tmdbId,
        type,
        name: item.name || key,
        status: "dropped",
        recency: Number(recency.toFixed(3)),
        lastWatchedMs: Number.isFinite(tsMs) ? tsMs : 0,
      };
      const prevDrop = droppedByTypeAndKey[type].get(key);
      if (!prevDrop || droppedEntry.lastWatchedMs > prevDrop.lastWatchedMs) {
        droppedByTypeAndKey[type].set(key, droppedEntry);
      }
      continue;
    }

    if (engagement <= 0.1) continue;

    const seedWeight = Number((engagement * recency).toFixed(4));
    const parsed = {
      imdbId,
      tmdbId,
      type,
      name: item.name || reactionEntry?.name || key,
      poster: item.poster || reactionEntry?.poster || null,
      status,
      reaction,
      engagement: Number(engagement.toFixed(3)),
      recency: Number(recency.toFixed(3)),
      seedWeight,
      lastWatchedMs: Number.isFinite(tsMs) ? tsMs : 0,
      timesWatched,
    };

    const existing = byTypeAndKey[type].get(key);
    if (!existing || parsed.seedWeight > existing.seedWeight) {
      byTypeAndKey[type].set(key, parsed);
    }
  }

  for (const type of ["movie", "series"]) {
    for (const [key, r] of reactionMap[type].entries()) {
      if (byTypeAndKey[type].has(key)) continue;
      const isLoved = r.reaction === "loved";
      const engagement = isLoved ? 2.2 : 1.45;
      const recency = isLoved ? 0.85 : 0.65;
      byTypeAndKey[type].set(key, {
        imdbId: r.imdbId,
        tmdbId: r.tmdbId,
        type,
        name: r.name || key,
        poster: r.poster || null,
        status: r.reaction,
        reaction: r.reaction,
        engagement,
        recency,
        seedWeight: Number((engagement * recency).toFixed(4)),
        lastWatchedMs: 0,
        timesWatched: 0,
      });
    }
  }

  const sortSeeds = (map) =>
    Array.from(map.values()).sort((a, b) => b.seedWeight - a.seedWeight);
  const sortDropped = (map) =>
    Array.from(map.values()).sort((a, b) => b.lastWatchedMs - a.lastWatchedMs);

  const movieSeeds = sortSeeds(byTypeAndKey.movie);
  const seriesSeeds = sortSeeds(byTypeAndKey.series);
  const droppedMovies = sortDropped(droppedByTypeAndKey.movie).filter(
    (d) => !byTypeAndKey.movie.has(d.imdbId || `tmdb:${d.tmdbId}`)
  );
  const droppedSeries = sortDropped(droppedByTypeAndKey.series).filter(
    (d) => !byTypeAndKey.series.has(d.imdbId || `tmdb:${d.tmdbId}`)
  );

  return {
    seedsByType: { movie: movieSeeds, series: seriesSeeds },
    droppedByType: { movie: droppedMovies, series: droppedSeries },
    excludedImdbIds,
    excludedTmdbIds,
    stats: {
      totalLibraryItems: items.length,
      excludedCount: excludedImdbIds.size + excludedTmdbIds.size,
      movieSeedsCount: movieSeeds.length,
      seriesSeedsCount: seriesSeeds.length,
      watchedMoviesCount: movieSeeds.filter(
        (s) => s.status === "watched" || s.status === "loved" || s.status === "liked"
      ).length,
      watchedSeriesCount: seriesSeeds.filter(
        (s) => s.status === "watched" || s.status === "loved" || s.status === "liked"
      ).length,
      lovedCount: [...reactionMap.movie.values(), ...reactionMap.series.values()].filter(
        (r) => r.reaction === "loved"
      ).length,
      likedCount: [...reactionMap.movie.values(), ...reactionMap.series.values()].filter(
        (r) => r.reaction === "liked"
      ).length,
      droppedMoviesCount: droppedMovies.length,
      droppedSeriesCount: droppedSeries.length,
    },
  };
}

export function selectBalancedSeeds(seeds = [], limit = 10) {
  if (seeds.length === 0) return [];
  if (seeds.length <= limit) {
    return seeds.map((s) => ({ ...s, seedBucket: "recent" }));
  }

  const recentCount = Math.max(1, Math.ceil(limit * 0.6));
  const allTimeCount = Math.max(0, limit - recentCount);

  const recentPicks = seeds.slice(0, recentCount).map((s) => ({
    ...s,
    seedBucket: "recent",
  }));
  const pickedKeys = new Set(recentPicks.map((s) => s.imdbId || `tmdb:${s.tmdbId}`));

  const remaining = seeds
    .filter((s) => !pickedKeys.has(s.imdbId || `tmdb:${s.tmdbId}`))
    .sort((a, b) => {
      if (b.engagement !== a.engagement) return b.engagement - a.engagement;
      if ((b.timesWatched || 0) !== (a.timesWatched || 0)) {
        return (b.timesWatched || 0) - (a.timesWatched || 0);
      }
      return b.seedWeight - a.seedWeight;
    });

  const allTimePicks = remaining.slice(0, allTimeCount).map((s) => ({
    ...s,
    seedBucket: "all_time",
    seedWeight: Number(Math.max(s.seedWeight, s.engagement * 0.65).toFixed(4)),
  }));

  return [...recentPicks, ...allTimePicks];
}
