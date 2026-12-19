import { traktCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";

const TRAKT_API_BASE = "https://api.trakt.tv";

export function isTraktEnabled() {
  return Boolean((process.env.TRAKT_CLIENT_ID || "").trim());
}

/**
 * Optional zero-login Trakt public crowd-graph provider.
 * Automatically activates when TRAKT_CLIENT_ID is set (free Trakt app: 1,000 GETs / 5 min).
 * Pulls real viewer co-watch /movies/{imdbId}/related and /shows/{imdbId}/related —
 * especially valuable for TV series and brand-new 2024-2026 releases.
 */
export async function fetchTraktRelated(
  imdbId,
  stremioType = "series",
  {
    clientId = (process.env.TRAKT_CLIENT_ID || "").trim(),
    fetchImpl = fetch,
    timeoutMs = 3500,
    limit = 12,
  } = {}
) {
  if (!clientId || !imdbId) return [];
  const media = stremioType === "series" ? "shows" : "movies";
  const cacheKey = `rel:v1:${media}:${imdbId.toLowerCase()}`;

  const result = await traktCache.getOrSet(
    cacheKey,
    async () => {
      try {
        const url = `${TRAKT_API_BASE}/${media}/${encodeURIComponent(imdbId)}/related?limit=${limit}`;
        const res = await fetchImpl(url, {
          headers: {
            "Content-Type": "application/json",
            "trakt-api-version": "2",
            "trakt-api-key": clientId,
          },
          signal: createTimeoutSignal(timeoutMs),
        });
        // Only cache real 404s as empty; return undefined on 429/5xx/network errors so cache is not poisoned
        if (res.status === 404) return [];
        if (!res.ok) return undefined;
        const data = await res.json().catch(() => null);
        if (!Array.isArray(data)) return undefined;
        return data
          .map((item) => ({
            imdbId: item?.ids?.imdb ? String(item.ids.imdb).toLowerCase() : null,
            tmdbId: item?.ids?.tmdb ? Number(item.ids.tmdb) : null,
            title: item?.title || "",
            year: item?.year ? Number(item.year) : null,
          }))
          .filter((x) => x.tmdbId || x.imdbId);
      } catch {
        return undefined;
      }
    },
    12 * 60 * 60 * 1000,
    { fetchImpl }
  );
  return result || [];
}
