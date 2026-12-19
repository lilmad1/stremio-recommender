import { letterboxdCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";

const LETTERBOXD_USER_REGEX = /^[a-z0-9_]{1,40}$/i;
const MAX_RSS_BYTES = 1_500_000;

export function normalizeLetterboxdUsername(raw = "") {
  if (typeof raw !== "string") return "";
  let clean = raw.trim();
  if (!clean) return "";

  const urlMatch = clean.match(
    /^(?:https?:\/\/)?(?:www\.)?letterboxd\.com\/([a-z0-9_]{1,40})(?:\/.*)?$/i
  );
  if (urlMatch) {
    clean = urlMatch[1];
  } else {
    clean = clean.replace(/^@+/, "").replace(/^\/+|\/+$/g, "");
  }

  return LETTERBOXD_USER_REGEX.test(clean) ? clean.toLowerCase() : "";
}

function decodeXmlEntities(str = "") {
  return String(str)
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .trim();
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1]) : "";
}

export function parseLetterboxdRssXml(xml = "") {
  if (typeof xml !== "string" || !xml.includes("<item")) return [];

  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const byTmdbId = new Map();
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const tmdbStr = extractXmlTag(block, "tmdb:movieId");
    const tmdbId = /^\d+$/.test(tmdbStr) ? Number(tmdbStr) : null;
    if (!tmdbId) continue;

    const title = extractXmlTag(block, "letterboxd:filmTitle");
    const yearStr = extractXmlTag(block, "letterboxd:filmYear");
    const year = /^\d{4}$/.test(yearStr) ? Number(yearStr) : null;

    const ratingStr = extractXmlTag(block, "letterboxd:memberRating");
    const parsedRating = ratingStr ? Number(ratingStr) : NaN;
    const rating =
      Number.isFinite(parsedRating) && parsedRating >= 0.5 && parsedRating <= 5.0
        ? parsedRating
        : null;

    const liked = extractXmlTag(block, "letterboxd:memberLike").toLowerCase() === "yes";
    const rewatch = extractXmlTag(block, "letterboxd:rewatch").toLowerCase() === "yes";

    const watchedDateStr = extractXmlTag(block, "letterboxd:watchedDate");
    const pubDateStr = extractXmlTag(block, "pubDate");
    const tsMs = Date.parse(watchedDateStr || pubDateStr);
    const watchedMs = Number.isFinite(tsMs) ? tsMs : 0;

    const entry = {
      tmdbId,
      title: title || `tmdb:${tmdbId}`,
      year,
      rating,
      liked,
      rewatch,
      watchedMs,
    };

    const existing = byTmdbId.get(tmdbId);
    if (!existing || entry.watchedMs > existing.watchedMs) {
      byTmdbId.set(tmdbId, entry);
    }
  }

  return Array.from(byTmdbId.values());
}

export async function fetchLetterboxdRss(
  rawUsername,
  { fetchImpl = fetch, bypassCache = false, timeoutMs = 4500 } = {}
) {
  const username = normalizeLetterboxdUsername(rawUsername);
  if (!username) return [];

  const cacheKey = `rss:v1:${username}`;
  const load = async () => {
    try {
      const res = await fetchImpl(`https://letterboxd.com/${username}/rss/`, {
        headers: {
          Accept: "application/rss+xml, application/xml, text/xml;q=0.9",
          "User-Agent": "TasteMatch-Stremio/4.0 (+https://github.com/lilmad1/stremio-recommender)",
        },
        signal: createTimeoutSignal(timeoutMs),
      });
      if (res.status === 404) return [];
      // Return undefined on transient errors (429/5xx) so TTLCache skips caching
      if (!res.ok) return undefined;
      if (res.url) {
        const finalHost = new URL(res.url).hostname.toLowerCase();
        if (finalHost !== "letterboxd.com" && !finalHost.endsWith(".letterboxd.com")) {
          return undefined;
        }
      }
      const rawText = await res.text();
      if (!rawText || rawText.length > MAX_RSS_BYTES) return [];
      return parseLetterboxdRssXml(rawText);
    } catch {
      return undefined;
    }
  };

  if (bypassCache) {
    const fresh = await load();
    if (fresh !== undefined) letterboxdCache.set(cacheKey, fresh);
    return fresh || [];
  }

  return (await letterboxdCache.getOrSet(cacheKey, load)) || [];
}

export function mergeLetterboxdIntoHistory(
  analyzed,
  letterboxdEntries = [],
  nowMs = Date.now()
) {
  if (!analyzed || !Array.isArray(letterboxdEntries) || letterboxdEntries.length === 0) {
    return analyzed;
  }

  const HALF_LIFE_DAYS = 60;
  const normName = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  const positiveByTmdb = new Map();
  const positiveByName = new Map();
  const seeds = [...(analyzed.seedsByType?.movie || [])];
  for (let i = 0; i < seeds.length; i++) {
    if (seeds[i].tmdbId) positiveByTmdb.set(seeds[i].tmdbId, i);
    const nn = normName(seeds[i].name);
    if (nn.length >= 3) positiveByName.set(nn, i);
  }

  const dropped = [...(analyzed.droppedByType?.movie || [])];
  const droppedTmdb = new Set(dropped.map((d) => d.tmdbId).filter(Boolean));
  const droppedNames = new Set(dropped.map((d) => normName(d.name)).filter(Boolean));
  const indicesToRemoveFromPositive = new Set();

  let dislikedCount = 0;

  for (const lb of letterboxdEntries) {
    if (!lb || !lb.tmdbId) continue;
    analyzed.excludedTmdbIds.add(lb.tmdbId);

    const nn = normName(lb.title);
    const existingIdx =
      positiveByTmdb.get(lb.tmdbId) ??
      (nn.length >= 3 ? positiveByName.get(nn) : undefined);

    if (lb.rating !== null && lb.rating <= 2.0 && !lb.liked) {
      dislikedCount++;
      if (existingIdx !== undefined) indicesToRemoveFromPositive.add(existingIdx);
      if (!droppedTmdb.has(lb.tmdbId) && (!nn || !droppedNames.has(nn))) {
        droppedTmdb.add(lb.tmdbId);
        if (nn) droppedNames.add(nn);
        dropped.push({
          imdbId: null,
          tmdbId: lb.tmdbId,
          type: "movie",
          name: lb.title,
          status: `lb_${lb.rating.toFixed(1)}★`,
          recency: lb.rating <= 1.0 ? 1.0 : 0.85,
          lastWatchedMs: lb.watchedMs || nowMs,
        });
      }
      continue;
    }

    let engagement = 0.9;
    let status = "letterboxd";
    let reaction = null;
    if (lb.rating !== null) {
      status = `lb_${lb.rating.toFixed(1)}★`;
      if (lb.rating >= 5.0) {
        engagement = 2.4;
        reaction = "loved";
      } else if (lb.rating >= 4.5) {
        engagement = 2.1;
        reaction = "loved";
      } else if (lb.rating >= 4.0) {
        engagement = 1.65;
        reaction = "liked";
      } else if (lb.rating >= 3.5) {
        engagement = 1.25;
      } else if (lb.rating >= 3.0) {
        engagement = 0.75;
      } else {
        engagement = 0.35;
      }
    }

    if (lb.liked) {
      engagement = Math.max(engagement, 1.95);
      reaction = "loved";
      if (status === "letterboxd") status = "lb_liked";
    }
    if (lb.rewatch) {
      engagement = Math.min(2.7, engagement + 0.35);
    }

    const recencyFloor =
      reaction === "loved" ? 0.78 : reaction === "liked" ? 0.6 : 0.35;
    let recency = reaction === "loved" ? 0.88 : reaction === "liked" ? 0.7 : 0.55;
    if (lb.watchedMs > 0) {
      const ageDays = Math.max(0, (nowMs - lb.watchedMs) / (86400 * 1000));
      recency =
        recencyFloor +
        (1 - recencyFloor) * Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
    }
    const seedWeight = Number((engagement * recency).toFixed(4));

    if (existingIdx !== undefined) {
      const prev = seeds[existingIdx];
      seeds[existingIdx] = {
        ...prev,
        tmdbId: prev.tmdbId || lb.tmdbId,
        status: lb.rating !== null || lb.liked ? status : prev.status,
        reaction: reaction || prev.reaction,
        engagement: Number(Math.max(prev.engagement, engagement).toFixed(3)),
        recency: Number(Math.max(prev.recency, recency).toFixed(3)),
        seedWeight: Number(Math.max(prev.seedWeight, seedWeight).toFixed(4)),
        lastWatchedMs: Math.max(prev.lastWatchedMs || 0, lb.watchedMs || 0),
      };
    } else if (engagement >= 0.5) {
      const idx = seeds.length;
      seeds.push({
        imdbId: null,
        tmdbId: lb.tmdbId,
        type: "movie",
        name: lb.title,
        poster: null,
        status,
        reaction,
        engagement: Number(engagement.toFixed(3)),
        recency: Number(recency.toFixed(3)),
        seedWeight,
        lastWatchedMs: lb.watchedMs || 0,
        timesWatched: lb.rewatch ? 2 : 1,
      });
      positiveByTmdb.set(lb.tmdbId, idx);
      if (nn.length >= 3) positiveByName.set(nn, idx);
    }
  }

  const finalSeeds = seeds
    .filter((_, idx) => !indicesToRemoveFromPositive.has(idx))
    .sort((a, b) => b.seedWeight - a.seedWeight);
  const finalDropped = dropped.sort((a, b) => (b.lastWatchedMs || 0) - (a.lastWatchedMs || 0));

  return {
    ...analyzed,
    seedsByType: { ...analyzed.seedsByType, movie: finalSeeds },
    droppedByType: { ...analyzed.droppedByType, movie: finalDropped },
    stats: {
      ...analyzed.stats,
      movieSeedsCount: finalSeeds.length,
      droppedMoviesCount: finalDropped.length,
      letterboxdCount: letterboxdEntries.length,
      letterboxdDislikedCount: dislikedCount,
    },
  };
}
