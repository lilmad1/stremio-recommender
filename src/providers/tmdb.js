import { tmdbCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";

const TMDB_API_BASE = "https://api.themoviedb.org/3";
export const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p";

export const MOVIE_GENRES = {
  28: "Action",
  12: "Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  14: "Fantasy",
  36: "History",
  27: "Horror",
  10402: "Music",
  9648: "Mystery",
  10749: "Romance",
  878: "Science Fiction",
  10770: "TV Movie",
  53: "Thriller",
  10752: "War",
  37: "Western",
};

export const SERIES_GENRES = {
  10759: "Action & Adventure",
  16: "Animation",
  35: "Comedy",
  80: "Crime",
  99: "Documentary",
  18: "Drama",
  10751: "Family",
  10762: "Kids",
  9648: "Mystery",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
  37: "Western",
};

export function getGenreMap(type) {
  return type === "series" ? SERIES_GENRES : MOVIE_GENRES;
}

export function getGenreNames(genreIds = [], type = "movie") {
  const map = getGenreMap(type);
  return genreIds.map((id) => map[id]).filter(Boolean);
}

export function getGenreIdByName(name, type = "movie") {
  if (!name) return null;
  const target = name.trim().toLowerCase();
  const map = getGenreMap(type);
  for (const [id, label] of Object.entries(map)) {
    if (label.toLowerCase() === target) return Number(id);
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function tmdbFetch(
  path,
  tmdbKey,
  params = {},
  fetchImpl = fetch,
  { retries = 1, timeoutMs = 4500 } = {}
) {
  if (!tmdbKey) throw new Error("TMDB API key is required.");

  const url = new URL(`${TMDB_API_BASE}${path}`);
  const isBearer = tmdbKey.length > 60 || tmdbKey.includes(".");
  const headers = { Accept: "application/json" };

  if (isBearer) {
    headers.Authorization = `Bearer ${tmdbKey}`;
  } else {
    url.searchParams.set("api_key", tmdbKey);
  }

  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      url.searchParams.set(k, String(v));
    }
  }

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    let res;
    try {
      res = await fetchImpl(url.toString(), {
        headers,
        signal: createTimeoutSignal(timeoutMs),
      });
    } catch {
      // Never propagate raw fetch error strings that might contain ?api_key=...
      lastError = new Error("TMDB upstream request failed.");
      if (attempt === retries) throw lastError;
      await sleep(250 * Math.pow(2, attempt));
      continue;
    }

    if (res.ok) return res.json();

    const retryable =
      res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
    const errBody = await res.json().catch(() => ({}));
    lastError = new Error(errBody?.status_message || `TMDB HTTP ${res.status}`);
    lastError.status = res.status;

    if (!retryable || attempt === retries) throw lastError;

    const retryAfterSec = Number(res.headers?.get?.("retry-after") || 0);
    const delayMs =
      retryAfterSec > 0 ? Math.min(2000, retryAfterSec * 1000) : 250 * Math.pow(2, attempt);
    await sleep(delayMs);
  }

  throw lastError;
}

function tmdbMediaType(stremioType) {
  return stremioType === "series" ? "tv" : "movie";
}

const BOILERPLATE_KEYWORDS = new Set([
  "based on novel or book", "based on comic", "based on manga",
  "based on young adult novel", "based on video game", "based on true story",
  "based on tv series", "duringcreditsstinger", "aftercreditsstinger",
  "woman director", "remake", "reboot", "sequel", "prequel", "recap",
  "compilation", "spin off", "live action", "anime", "2d animation",
  "3d", "imax", "independent film", "feature film", "short film", "film",
]);

const GENERIC_MEGA_STUDIOS = new Set([
  "warner bros. pictures", "warner bros.", "warner bros. entertainment",
  "universal pictures", "columbia pictures", "paramount pictures", "paramount",
  "20th century fox", "20th century studios", "twentieth century fox",
  "walt disney pictures", "metro-goldwyn-mayer", "sony pictures",
  "sony pictures entertainment", "lionsgate", "summit entertainment",
  "canal+", "studiocanal", "new line cinema", "village roadshow pictures",
  "regency enterprises", "tsg entertainment", "dune entertainment",
  "ratpac entertainment", "relativity media", "ingenious media",
  "legendary pictures", "participant", "bbc film", "film4 productions",
  "working title films", "aniplex", "toho", "toho animation", "dentsu",
  "shueisha", "kodansha", "kadokawa",
]);

function extractKeywords(raw) {
  const kwContainer = raw?.keywords;
  const list = Array.isArray(kwContainer?.keywords)
    ? kwContainer.keywords
    : Array.isArray(kwContainer?.results)
    ? kwContainer.results
    : [];

  let isSequelOrRecapKeyword = false;
  const filtered = [];
  for (const k of list) {
    if (!k || !k.id || !k.name) continue;
    const lower = String(k.name).toLowerCase().trim();
    if (lower === "sequel" || lower === "recap" || lower === "compilation") {
      isSequelOrRecapKeyword = true;
    }
    if (BOILERPLATE_KEYWORDS.has(lower)) continue;
    filtered.push({ id: Number(k.id), name: String(k.name) });
    if (filtered.length >= 15) break;
  }
  return { keywords: filtered, isSequelOrRecapKeyword };
}

function extractWriters(raw) {
  const seen = new Set();
  const out = [];
  for (const member of Array.isArray(raw?.credits?.crew) ? raw.credits.crew : []) {
    if (!member || !member.id || !member.name || seen.has(member.id)) continue;
    if (member.job === "Screenplay" || member.job === "Writer" || member.job === "Story") {
      seen.add(member.id);
      out.push({ id: Number(member.id), name: String(member.name) });
      if (out.length >= 3) break;
    }
  }
  return out;
}

function extractNetworks(raw, stremioType) {
  if (stremioType !== "series" || !Array.isArray(raw?.networks)) return [];
  const seen = new Set();
  const out = [];
  for (const net of raw.networks.slice(0, 3)) {
    if (!net || !net.id || !net.name || seen.has(net.id)) continue;
    seen.add(net.id);
    out.push({ id: Number(net.id), name: String(net.name) });
  }
  return out;
}

function extractStudios(raw, stremioType) {
  const seen = new Set();
  const out = [];
  const add = (org, allowMega = false) => {
    if (!org || !org.id || !org.name || seen.has(org.id)) return;
    if (!allowMega && GENERIC_MEGA_STUDIOS.has(String(org.name).toLowerCase().trim())) return;
    seen.add(org.id);
    out.push({ id: Number(org.id), name: String(org.name) });
  };
  if (stremioType === "series" && Array.isArray(raw?.networks)) {
    for (const net of raw.networks.slice(0, 2)) add(net, true);
  }
  if (Array.isArray(raw?.production_companies)) {
    for (const co of raw.production_companies.slice(0, 5)) add(co, false);
  }
  return out.slice(0, 4);
}

function extractDirectors(raw, stremioType) {
  const seen = new Set();
  const out = [];
  const add = (person) => {
    if (!person || !person.id || !person.name || seen.has(person.id)) return;
    seen.add(person.id);
    out.push({ id: Number(person.id), name: String(person.name) });
  };
  if (stremioType === "series" && Array.isArray(raw?.created_by)) {
    for (const c of raw.created_by.slice(0, 3)) add(c);
  }
  for (const member of Array.isArray(raw?.credits?.crew) ? raw.credits.crew : []) {
    if (member.job === "Director") add(member);
    if (
      stremioType === "series" &&
      out.length < 2 &&
      (member.job === "Showrunner" || member.job === "Executive Producer")
    ) {
      add(member);
    }
  }
  return out.slice(0, 3);
}

function extractTopCast(raw) {
  return (Array.isArray(raw?.credits?.cast) ? raw.credits.cast : [])
    .filter((p) => p && p.id && p.name)
    .slice(0, 4)
    .map((p) => ({ id: Number(p.id), name: String(p.name) }));
}

export function createTmdbClient(tmdbKey, fetchImpl = fetch) {
  return {
    async findByImdbId(imdbId, stremioType) {
      const cacheKey = `tmdb:find:${stremioType}:${imdbId}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(
            `/find/${encodeURIComponent(imdbId)}`,
            tmdbKey,
            { external_source: "imdb_id" },
            fetchImpl
          );
          const list = stremioType === "series" ? data.tv_results : data.movie_results;
          const match = Array.isArray(list) && list.length > 0 ? list[0] : null;
          return match ? normalizeTmdbItem(match, stremioType) : null;
        },
        undefined,
        { fetchImpl }
      );
    },

    async getRecommendations(tmdbId, stremioType, { page = 1 } = {}) {
      const media = tmdbMediaType(stremioType);
      const cacheKey = `tmdb:recs:${media}:${tmdbId}:p${page}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(
            `/${media}/${tmdbId}/recommendations`,
            tmdbKey,
            { language: "en-US", page },
            fetchImpl
          );
          return (data.results || []).map((item) => normalizeTmdbItem(item, stremioType));
        },
        12 * 60 * 60 * 1000,
        { fetchImpl }
      );
    },

    async getSimilar(tmdbId, stremioType) {
      const media = tmdbMediaType(stremioType);
      const cacheKey = `tmdb:sim:${media}:${tmdbId}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(
            `/${media}/${tmdbId}/similar`,
            tmdbKey,
            { language: "en-US", page: 1 },
            fetchImpl
          );
          return (data.results || []).map((item) => normalizeTmdbItem(item, stremioType));
        },
        12 * 60 * 60 * 1000,
        { fetchImpl }
      );
    },

    async getDetailsWithExternalIds(tmdbId, stremioType) {
      const media = tmdbMediaType(stremioType);
      const cacheKey = `tmdb:details:${media}:${tmdbId}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(
            `/${media}/${tmdbId}`,
            tmdbKey,
            { append_to_response: "external_ids,keywords,credits", language: "en-US" },
            fetchImpl
          );
          if (!data || !data.id) return null;
          const imdbId = data.imdb_id || data.external_ids?.imdb_id || null;
          const { keywords, isSequelOrRecapKeyword } = extractKeywords(data);
          return {
            ...normalizeTmdbItem(data, stremioType),
            imdbId: imdbId ? imdbId.toLowerCase() : null,
            genres: Array.isArray(data.genres)
              ? data.genres.map((g) => g.name).filter(Boolean)
              : getGenreNames(data.genre_ids, stremioType),
            runtime:
              data.runtime ||
              (Array.isArray(data.episode_run_time) ? data.episode_run_time[0] : null) ||
              null,
            keywords,
            isSequelOrRecapKeyword,
            directors: extractDirectors(data, stremioType),
            writers: extractWriters(data),
            topCast: extractTopCast(data),
            studios: extractStudios(data, stremioType),
            networks: extractNetworks(data, stremioType),
            collectionId: data.belongs_to_collection?.id
              ? Number(data.belongs_to_collection.id)
              : null,
            collectionName: data.belongs_to_collection?.name || null,
          };
        },
        undefined,
        { fetchImpl }
      );
    },

    async discoverBySignals(
      stremioType,
      {
        withKeywords = "",
        withPeople = "",
        withGenres = "",
        withCompanies = "",
        withNetworks = "",
        withOriginalLanguage = "",
        minRating = 6.0,
        minVotes = 50,
        maxDate = "",
        sortBy = "vote_average.desc",
      } = {}
    ) {
      const media = tmdbMediaType(stremioType);
      const params = {
        language: "en-US",
        include_adult: "false",
        sort_by: sortBy,
        "vote_count.gte": minVotes,
        "vote_average.gte": minRating,
        page: 1,
      };
      if (withKeywords) params.with_keywords = withKeywords;
      if (withPeople) params.with_people = withPeople;
      if (withGenres) params.with_genres = withGenres;
      if (withCompanies) params.with_companies = withCompanies;
      if (withNetworks && media === "tv") params.with_networks = withNetworks;
      if (withOriginalLanguage) params.with_original_language = withOriginalLanguage;
      if (maxDate) {
        if (media === "movie") params["primary_release_date.lte"] = maxDate;
        else params["first_air_date.lte"] = maxDate;
      }

      const cacheKey = `tmdb:discover:${media}:${JSON.stringify(params)}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(`/discover/${media}`, tmdbKey, params, fetchImpl);
          return (data.results || []).map((item) => normalizeTmdbItem(item, stremioType));
        },
        6 * 60 * 60 * 1000,
        { fetchImpl }
      );
    },

    async getCollection(collectionId) {
      if (!collectionId) return null;
      const cacheKey = `tmdb:collection:${collectionId}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(
            `/collection/${collectionId}`,
            tmdbKey,
            { language: "en-US" },
            fetchImpl
          );
          const parts = Array.isArray(data?.parts)
            ? data.parts
                .filter((p) => p && p.id)
                .map((p) => ({
                  tmdbId: Number(p.id),
                  title: p.title || p.name || "",
                  releaseDate: p.release_date || "",
                }))
            : [];
          return { id: Number(data.id), name: data.name || "", parts };
        },
        7 * 24 * 60 * 60 * 1000,
        { fetchImpl }
      );
    },

    async getTrending(stremioType) {
      const media = tmdbMediaType(stremioType);
      const cacheKey = `tmdb:trending:${media}`;
      return tmdbCache.getOrSet(
        cacheKey,
        async () => {
          const data = await tmdbFetch(`/trending/${media}/week`, tmdbKey, { language: "en-US" }, fetchImpl);
          return (data.results || []).map((item) => normalizeTmdbItem(item, stremioType));
        },
        6 * 60 * 60 * 1000,
        { fetchImpl }
      );
    },
  };
}

export function normalizeTmdbItem(raw, stremioType) {
  const date = raw.release_date || raw.first_air_date || "";
  const year = date ? Number(date.slice(0, 4)) : null;
  const genreIds = Array.isArray(raw.genre_ids)
    ? raw.genre_ids
    : Array.isArray(raw.genres)
    ? raw.genres.map((g) => g.id)
    : [];

  return {
    tmdbId: raw.id,
    type: stremioType,
    title: raw.title || raw.name || "Untitled",
    overview: raw.overview || "",
    genreIds,
    voteAverage: Number(raw.vote_average || 0),
    voteCount: Number(raw.vote_count || 0),
    popularity: Number(raw.popularity || 0),
    posterPath: raw.poster_path || null,
    backdropPath: raw.backdrop_path || null,
    releaseDate: date,
    year: Number.isFinite(year) && year > 1800 ? year : null,
    originalLanguage: raw.original_language || "",
  };
}

export function buildPosterUrl(posterPath) {
  return posterPath ? `${TMDB_IMAGE_BASE}/w500${posterPath}` : undefined;
}

export function buildBackdropUrl(backdropPath) {
  return backdropPath ? `${TMDB_IMAGE_BASE}/w1280${backdropPath}` : undefined;
}
