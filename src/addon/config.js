import crypto from "node:crypto";
import { normalizeLetterboxdUsername } from "../signals/letterboxd.js";

export const DEFAULT_PREFS = {
  includeMovies: true,
  includeSeries: true,
  includeTasteRow: true,
  includeHiddenGems: true,
  includeBecauseYouWatched: true,
  includeAnime: true,
  includeAnimeRow: false,
  hideUnreleased: true,
  hideSequels: true,
  diversifyResults: true,
  minRating: 6.0,
  seedCount: 10,
  letterboxdUsername: "",
};

const scryptKeyCache = new Map();

function deriveLegacySha256Key(secret) {
  return crypto.createHash("sha256").update(String(secret)).digest();
}

function deriveScryptKey(secret) {
  const s = String(secret);
  const cached = scryptKeyCache.get(s);
  if (cached) return cached;
  const derived = crypto.scryptSync(s, "tastematch-aes256gcm-v2", 32, {
    N: 16384,
    r: 8,
    p: 1,
  });
  if (scryptKeyCache.size >= 16) {
    const first = scryptKeyCache.keys().next().value;
    if (first !== undefined) scryptKeyCache.delete(first);
  }
  scryptKeyCache.set(s, derived);
  return derived;
}

export function encodeConfig(config, secret = process.env.APP_SECRET || "") {
  const clean = normalizeConfig(config);
  const payload = JSON.stringify(clean);

  if (secret) {
    const key = deriveScryptKey(secret);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return "enc2." + Buffer.concat([iv, tag, encrypted]).toString("base64url");
  }

  return "cfg." + Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeConfig(token, secret = process.env.APP_SECRET || "") {
  if (!token || typeof token !== "string") return null;

  try {
    if (token.startsWith("enc2.") || token.startsWith("enc.")) {
      if (!secret) return null;
      const isV2 = token.startsWith("enc2.");
      const raw = Buffer.from(token.slice(isV2 ? 5 : 4), "base64url");
      if (raw.length < 29) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const encrypted = raw.subarray(28);
      const key = isV2 ? deriveScryptKey(secret) : deriveLegacySha256Key(secret);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
      return normalizeConfig(JSON.parse(decrypted));
    }

    // When APP_SECRET is configured, require AES-256-GCM encrypted tokens only
    if (secret) return null;

    const rawStr = token.startsWith("cfg.") ? token.slice(4) : token;
    const json = Buffer.from(rawStr, "base64url").toString("utf8");
    return normalizeConfig(JSON.parse(json));
  } catch {
    return null;
  }
}

function boolPref(input, key) {
  return input[key] !== undefined ? Boolean(input[key]) : DEFAULT_PREFS[key];
}

export function normalizeConfig(input = {}) {
  const minRating = Number(input.minRating);
  const seedCount = Number(input.seedCount);

  return {
    authKey: typeof input.authKey === "string" ? input.authKey.trim() : "",
    tmdbKey: typeof input.tmdbKey === "string" ? input.tmdbKey.trim() : "",
    includeMovies: boolPref(input, "includeMovies"),
    includeSeries: boolPref(input, "includeSeries"),
    includeTasteRow: boolPref(input, "includeTasteRow"),
    includeHiddenGems: boolPref(input, "includeHiddenGems"),
    includeBecauseYouWatched: boolPref(input, "includeBecauseYouWatched"),
    includeAnime: boolPref(input, "includeAnime"),
    includeAnimeRow: boolPref(input, "includeAnimeRow"),
    hideUnreleased: boolPref(input, "hideUnreleased"),
    hideSequels: boolPref(input, "hideSequels"),
    diversifyResults: boolPref(input, "diversifyResults"),
    minRating: Number.isFinite(minRating) ? Math.max(0, Math.min(9.5, minRating)) : DEFAULT_PREFS.minRating,
    seedCount: Number.isFinite(seedCount) ? Math.max(3, Math.min(20, Math.round(seedCount))) : DEFAULT_PREFS.seedCount,
    letterboxdUsername: normalizeLetterboxdUsername(input.letterboxdUsername || ""),
  };
}

export function resolveEffectiveConfig(config) {
  const normalized = normalizeConfig(config || {});
  return {
    ...normalized,
    authKey: normalized.authKey || (process.env.STREMIO_AUTH_KEY || "").trim(),
    tmdbKey: normalized.tmdbKey || (process.env.TMDB_API_KEY || "").trim(),
  };
}

export function configFingerprint(config) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(config))
    .digest("hex")
    .slice(0, 32);
}
