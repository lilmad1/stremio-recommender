import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCatalogMetas, getDynamicManifestMeta } from "../engine/pipeline.js";
import { CATALOG_IDS } from "../engine/scoring.js";
import { loadAnimeIdMap } from "../providers/anime_map.js";
import { loadImdbRatingsDb } from "../providers/imdb_ratings.js";
import { isNeuralEmbeddingsEnabled } from "../providers/neural_embed.js";
import { loadMlModel } from "../providers/spec_rdlae.js";
import { getGenreMap } from "../providers/tmdb.js";
import { isTraktEnabled } from "../providers/trakt.js";
import { loadAnalyzedUserHistory } from "../signals/history.js";
import { isDistributedCacheEnabled } from "../utils/cache.js";
import {
  DEFAULT_PREFS,
  decodeConfig,
  encodeConfig,
  normalizeConfig,
  resolveEffectiveConfig,
} from "./config.js";
import { buildManifest } from "./manifest.js";
import { renderConfigurePage } from "./ui.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO_PNG_PATH = path.join(__dirname, "../../assets/logo.png");
const MAX_BODY_BYTES = 64 * 1024;
const SAFE_HOST_REGEX = /^[a-z0-9.-]+(?::\d{1,5})?$/i;
const CATALOG_PATH_REGEX = /^\/catalog\/(movie|series)\/([^/]+?)(?:\/([^/]+))?\.json$/;
const NO_STORE_CACHE = "no-store, no-cache, must-revalidate, max-age=0";

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' https://image.tmdb.org https://link.stremio.com data:",
  "connect-src 'self' https://link.stremio.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const apiRateStore = new Map();
let cachedLogoPng = undefined;

function loadLogoPng() {
  if (cachedLogoPng !== undefined) return cachedLogoPng;
  try {
    cachedLogoPng = fs.existsSync(LOGO_PNG_PATH) ? fs.readFileSync(LOGO_PNG_PATH) : null;
  } catch {
    cachedLogoPng = null;
  }
  return cachedLogoPng;
}

function getClientIp(req) {
  const vercelIp = req.headers["x-vercel-forwarded-for"]
    ?.toString()
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .pop();
  if (vercelIp) return vercelIp;

  const realIp = req.headers["x-real-ip"]?.toString().trim();
  if (realIp) return realIp;

  const fwdParts = req.headers["x-forwarded-for"]
    ?.toString()
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (fwdParts && fwdParts.length > 0) return fwdParts[fwdParts.length - 1];

  return req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(req, bucket, maxRequests, windowMs = 60_000) {
  const key = `${bucket}:${getClientIp(req)}`;
  const now = Date.now();
  const entry = apiRateStore.get(key);

  if (!entry || now > entry.resetAt) {
    if (apiRateStore.size > 2000) {
      for (const [k, v] of apiRateStore.entries()) {
        if (now > v.resetAt) apiRateStore.delete(k);
      }
    }
    apiRateStore.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxRequests) return false;
  entry.count += 1;
  return true;
}

function isHttpsRequest(req) {
  const rawProto =
    req?.headers?.["x-forwarded-proto"]?.toString().split(",")[0].trim().toLowerCase() ||
    (req?.socket?.encrypted ? "https" : "http");
  return rawProto === "https";
}

function setSecurityHeaders(res, req) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (isHttpsRequest(req)) {
    res.setHeader("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
  }
}

function setCorsHeaders(res, req, allowPublicCors) {
  setSecurityHeaders(res, req);
  if (allowPublicCors) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  } else {
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  }
}

function sendJson(res, req, status, data, cacheControl = "no-store", allowPublicCors = true) {
  setCorsHeaders(res, req, allowPublicCors);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);
  if (cacheControl.includes("no-store")) {
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("CDN-Cache-Control", "no-store");
    res.setHeader("Vercel-CDN-Cache-Control", "no-store");
  }
  res.end(JSON.stringify(data));
}

function sendPrivateJson(res, req, status, data) {
  return sendJson(res, req, status, data, "no-store", false);
}

function sendHtml(res, req, status, html) {
  setSecurityHeaders(res, req);
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", HTML_CSP);
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.end(html);
}

function getBaseOrigin(req) {
  const rawProto =
    req.headers["x-forwarded-proto"]?.toString().split(",")[0].trim().toLowerCase() ||
    (req.socket?.encrypted ? "https" : "http");
  const proto = rawProto === "https" || rawProto === "http" ? rawProto : "https";

  const rawHost =
    req.headers["x-forwarded-host"]?.toString().split(",")[0].trim() ||
    req.headers.host?.toString().trim() ||
    "localhost:7000";
  const host = SAFE_HOST_REGEX.test(rawHost) ? rawHost : "localhost:7000";
  return { proto, host, origin: `${proto}://${host}` };
}

function isSameOriginRequest(req, { requireHeader = false } = {}) {
  const fetchSite = req.headers["sec-fetch-site"]?.toString().trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;

  const expectedHost = getBaseOrigin(req).host.toLowerCase();
  const originHeader = req.headers.origin;
  if (originHeader) {
    try {
      return new URL(originHeader).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const refererHeader = req.headers.referer;
  if (refererHeader) {
    try {
      return new URL(refererHeader).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return !requireHeader;
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body."));
      }
    });
    req.on("error", reject);
  });
}

function parseStremioExtra(extraSegment = "") {
  const params = new URLSearchParams(extraSegment.replace(/\.json$/i, ""));
  return {
    skip: Number(params.get("skip") || 0) || 0,
    genre: params.get("genre") || null,
  };
}

function extractInitialPrefs(decoded) {
  if (!decoded) return null;
  const prefs = {};
  for (const key of Object.keys(DEFAULT_PREFS)) {
    prefs[key] = decoded[key];
  }
  return prefs;
}

function serializeTaste(tp, type) {
  const gMap = getGenreMap(type);
  const toList = (map, max) =>
    map
      ? Array.from(map.entries())
          .map(([id, w]) => ({ name: gMap[id] || String(id), pct: Math.round(w * 100) }))
          .sort((a, b) => b.pct - a.pct)
          .slice(0, max)
      : [];

  return {
    genres: toList(tp?.genreWeights, 6),
    negGenres: toList(tp?.negativeGenreWeights, 4),
    preferredYear: tp?.preferredYear || null,
    preferredRating: tp?.preferredRating || null,
    animeRatio: tp?.animeRatio ?? 0,
  };
}

async function serveCatalog(req, res, config, type, catalogId, extraSeg, fetchImpl) {
  if (!config?.authKey || !config?.tmdbKey) {
    return sendJson(res, req, 200, { metas: [] }, "no-store");
  }
  try {
    const result = await getCatalogMetas(config, type, catalogId, {
      ...parseStremioExtra(extraSeg || ""),
      fetchImpl,
    });
    return sendJson(res, req, 200, result, NO_STORE_CACHE);
  } catch {
    return sendJson(res, req, 200, { metas: [] }, "no-store");
  }
}

export function createAppHandler({ fetchImpl = fetch } = {}) {
  return async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", "http://localhost");
    let rawPathname = parsedUrl.pathname;
    if (
      (rawPathname === "/api/index.js" || rawPathname === "/api/index") &&
      parsedUrl.searchParams.has("__path")
    ) {
      rawPathname = parsedUrl.searchParams.get("__path") || "/";
    }
    const pathname = rawPathname.replace(/\/+$/, "") || "/";
    const isPrivateApi = pathname.startsWith("/api/");

    if (req.method === "OPTIONS") {
      if (isPrivateApi) {
        if (!isSameOriginRequest(req, { requireHeader: true })) {
          res.statusCode = 403;
          res.end();
          return;
        }
        setSecurityHeaders(res, req);
      } else {
        setCorsHeaders(res, req, true);
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    const hasServerTmdbKey = Boolean((process.env.TMDB_API_KEY || "").trim());
    const encryptionEnabled = Boolean((process.env.APP_SECRET || "").trim());

    try {
      if (req.method === "GET" && pathname === "/health") {
        const ml = loadMlModel();
        const imdb = loadImdbRatingsDb();
        const animeMap = loadAnimeIdMap();
        return sendJson(res, req, 200, {
          ok: true,
          hasServerTmdbKey,
          encryptionEnabled,
          distributedCacheEnabled: isDistributedCacheEnabled(),
          mlModelLoaded: Boolean(ml),
          mlModelMovies: ml?.count || 0,
          mlHasEase: Boolean(ml?.hasEase),
          mlHasLgbm: Boolean(ml?.hasLgbm),
          mlArchitecture: ml?.architecture || null,
          imdbRatingsCount: imdb?.count || 0,
          animeMapCount: animeMap?.count || 0,
          traktEnabled: isTraktEnabled(),
          neuralEmbeddingsEnabled: isNeuralEmbeddingsEnabled(),
        });
      }

      if (req.method === "GET" && (pathname === "/logo.png" || pathname === "/favicon.ico")) {
        const png = loadLogoPng();
        if (!png) return sendJson(res, req, 404, { error: "Not found" });
        setCorsHeaders(res, req, true);
        res.statusCode = 200;
        res.setHeader("Content-Type", "image/png");
        res.setHeader("Cache-Control", "public, max-age=86400");
        res.end(png);
        return;
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/configure")) {
        return sendHtml(res, req, 200, renderConfigurePage({ hasServerTmdbKey, encryptionEnabled }));
      }

      if (req.method === "POST" && pathname === "/api/config/encode") {
        if (!isSameOriginRequest(req, { requireHeader: true })) {
          return sendPrivateJson(res, req, 403, { error: "Cross-origin requests are not allowed." });
        }
        if (!checkRateLimit(req, "encode", 25, 60_000)) {
          return sendPrivateJson(res, req, 429, { error: "Too many requests. Please wait a minute." });
        }
        const body = await readJsonBody(req);
        const rawCfg = normalizeConfig(body);
        const effective = resolveEffectiveConfig(rawCfg);

        if (!effective.authKey) {
          return sendPrivateJson(res, req, 400, { error: "Stremio authKey is required." });
        }
        if (!effective.tmdbKey) {
          return sendPrivateJson(res, req, 400, { error: "TMDB API key is required." });
        }

        const token = encodeConfig({ ...rawCfg, tmdbKey: rawCfg.tmdbKey || "" });
        const { host, origin } = getBaseOrigin(req);

        return sendPrivateJson(res, req, 200, {
          token,
          encrypted: token.startsWith("enc2.") || token.startsWith("enc."),
          manifestUrl: `${origin}/${token}/manifest.json`,
          stremioUrl: `stremio://${host}/${token}/manifest.json`,
          configureUrl: `${origin}/${token}/configure`,
        });
      }

      if (req.method === "POST" && pathname === "/api/preview") {
        if (!isSameOriginRequest(req, { requireHeader: true })) {
          return sendPrivateJson(res, req, 403, { error: "Cross-origin requests are not allowed." });
        }
        if (!checkRateLimit(req, "preview", 15, 60_000)) {
          return sendPrivateJson(res, req, 429, { error: "Too many preview requests. Please wait a minute." });
        }
        const body = await readJsonBody(req);
        const config = resolveEffectiveConfig(body);

        if (!config.authKey) {
          return sendPrivateJson(res, req, 400, { error: "Stremio authKey is required." });
        }
        if (!config.tmdbKey) {
          return sendPrivateJson(res, req, 400, { error: "TMDB API key is required." });
        }

        let analyzed;
        try {
          analyzed = await loadAnalyzedUserHistory(config.authKey, {
            letterboxdUsername: config.letterboxdUsername || "",
            fetchImpl,
          });
        } catch (err) {
          if (err?.isAuthError) {
            return sendPrivateJson(res, req, 401, {
              error: "Your Stremio session key expired or is invalid. Click Switch account and sign in again.",
            });
          }
          throw err;
        }

        const emptyDebug = {
          metas: [],
          explain: [],
          stats: analyzed.stats,
          tasteProfile: { topGenres: [], topThemes: [], topCreators: [], topStudios: [] },
          resolvedSeeds: [],
          resolvedDropped: [],
          mlSummary: null,
        };

        const [movieRes, seriesRes] = await Promise.all([
          config.includeMovies
            ? getCatalogMetas(config, "movie", CATALOG_IDS.FOR_YOU, {
                limit: 8,
                fetchImpl,
                includeDebug: true,
                preAnalyzed: analyzed,
              })
            : Promise.resolve(emptyDebug),
          config.includeSeries
            ? getCatalogMetas(config, "series", CATALOG_IDS.FOR_YOU, {
                limit: 8,
                fetchImpl,
                includeDebug: true,
                preAnalyzed: analyzed,
              })
            : Promise.resolve(emptyDebug),
        ]);

        return sendPrivateJson(res, req, 200, {
          stats: analyzed.stats,
          movieGenres: movieRes.tasteProfile?.topGenres || [],
          seriesGenres: seriesRes.tasteProfile?.topGenres || [],
          basedOnMovies: (movieRes.resolvedSeeds || []).slice(0, 5).map((s) => s.title),
          basedOnSeries: (seriesRes.resolvedSeeds || []).slice(0, 5).map((s) => s.title),
          topThemes: [...new Set([...(movieRes.tasteProfile?.topThemes || []), ...(seriesRes.tasteProfile?.topThemes || [])])].slice(0, 8),
          topCreators: [...new Set([...(movieRes.tasteProfile?.topCreators || []), ...(seriesRes.tasteProfile?.topCreators || [])])].slice(0, 6),
          topStudios: [...new Set([...(movieRes.tasteProfile?.topStudios || []), ...(seriesRes.tasteProfile?.topStudios || [])])].slice(0, 6),
          previewMovies: movieRes.metas,
          previewSeries: seriesRes.metas,
          calculation: {
            mlSummary: movieRes.mlSummary || null,
            movieSeeds: movieRes.resolvedSeeds || [],
            seriesSeeds: seriesRes.resolvedSeeds || [],
            droppedMovies: movieRes.resolvedDropped || [],
            droppedSeries: seriesRes.resolvedDropped || [],
            movieTaste: serializeTaste(movieRes.tasteProfile, "movie"),
            seriesTaste: serializeTaste(seriesRes.tasteProfile, "series"),
            movieBreakdown: movieRes.explain || [],
            seriesBreakdown: seriesRes.explain || [],
          },
        });
      }

      if (req.method === "GET" && pathname === "/manifest.json") {
        const envConfig = resolveEffectiveConfig({});
        const configured = Boolean(envConfig.authKey && envConfig.tmdbKey);
        const { origin } = getBaseOrigin(req);
        return sendJson(
          res,
          req,
          200,
          buildManifest(envConfig, { configured, logoUrl: `${origin}/logo.png` }),
          "public, max-age=300"
        );
      }

      const rootCatalogMatch = pathname.match(CATALOG_PATH_REGEX);
      if (req.method === "GET" && rootCatalogMatch) {
        const [, type, catalogId, extraSeg] = rootCatalogMatch;
        return serveCatalog(req, res, resolveEffectiveConfig({}), type, catalogId, extraSeg, fetchImpl);
      }

      const segments = pathname.slice(1).split("/");
      const configToken = segments[0];
      const restPath = "/" + segments.slice(1).join("/");

      if (configToken && restPath === "/configure" && req.method === "GET") {
        const decoded = decodeConfig(configToken);
        return sendHtml(
          res,
          req,
          200,
          renderConfigurePage({
            hasServerTmdbKey,
            encryptionEnabled,
            initialPrefs: extractInitialPrefs(decoded),
          })
        );
      }

      if (configToken && restPath === "/manifest.json" && req.method === "GET") {
        const decoded = decodeConfig(configToken);
        if (!decoded) {
          return sendJson(res, req, 400, {
            error: "Invalid or expired addon configuration token. Please reconfigure.",
          });
        }
        const effective = resolveEffectiveConfig(decoded);
        const configured = Boolean(effective.authKey && effective.tmdbKey);
        let dynamicMeta = {
          topMovieTitle: null,
          topSeriesTitle: null,
          movieTasteRowName: null,
          seriesTasteRowName: null,
        };
        if (configured && (effective.includeBecauseYouWatched || effective.includeTasteRow)) {
          dynamicMeta = await getDynamicManifestMeta(effective, { fetchImpl }).catch(() => dynamicMeta);
        }
        const { origin } = getBaseOrigin(req);
        return sendJson(
          res,
          req,
          200,
          buildManifest(effective, { configured, logoUrl: `${origin}/logo.png`, ...dynamicMeta }),
          NO_STORE_CACHE
        );
      }

      const catalogMatch = restPath.match(CATALOG_PATH_REGEX);
      if (configToken && catalogMatch && req.method === "GET") {
        const decoded = decodeConfig(configToken);
        if (!decoded) return sendJson(res, req, 200, { metas: [] });
        const [, type, catalogId, extraSeg] = catalogMatch;
        return serveCatalog(
          req,
          res,
          resolveEffectiveConfig(decoded),
          type,
          catalogId,
          extraSeg,
          fetchImpl
        );
      }

      return sendJson(res, req, 404, { error: "Not found" }, "no-store", !isPrivateApi);
    } catch (err) {
      const safeStatus =
        err?.message === "Invalid JSON body." || err?.message === "Request body too large."
          ? 400
          : 500;
      return sendJson(
        res,
        req,
        safeStatus,
        { error: safeStatus === 400 ? err.message : "Internal server error." },
        "no-store",
        !isPrivateApi
      );
    }
  };
}
