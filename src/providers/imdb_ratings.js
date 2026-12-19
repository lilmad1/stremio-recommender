import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IMDB_BIN_PATH = path.join(__dirname, "../../model/imdb_ratings.bin");

let cachedDb = undefined;

/**
 * Lazily loads official IMDb ratings binary (~199k titles >= 400 votes, 1.71 MB).
 * Lookup is O(log N) binary search over a sorted Uint32Array (<0.001ms, 0 API calls).
 */
export function loadImdbRatingsDb(binPath = IMDB_BIN_PATH) {
  const isDefault = binPath === IMDB_BIN_PATH;
  if (isDefault && cachedDb !== undefined) return cachedDb;

  try {
    if (!fs.existsSync(binPath)) {
      if (isDefault) cachedDb = null;
      return null;
    }
    const buf = fs.readFileSync(binPath);
    if (buf.byteLength < 12) return null;
    if (buf.subarray(0, 4).toString("ascii") !== "IMDB") return null;

    const version = buf.readUInt32LE(4);
    const count = buf.readUInt32LE(8);
    if (version !== 1 || !count || buf.byteLength < 12 + count * 9) return null;

    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const ids = new Uint32Array(ab, 12, count);
    const votes = new Uint32Array(ab, 12 + count * 4, count);
    const ratings10 = new Uint8Array(ab, 12 + count * 8, count);

    const db = { count, ids, votes, ratings10 };
    if (isDefault) cachedDb = db;
    return db;
  } catch {
    if (isDefault) cachedDb = null;
    return null;
  }
}

/**
 * Looks up official IMDb rating & vote count for an IMDb ID like "tt1375666".
 * Returns { rating: 8.8, votes: 2899347 } or null if not found.
 */
export function getImdbRating(imdbId, db = loadImdbRatingsDb()) {
  if (!db || typeof imdbId !== "string") return null;
  const clean = imdbId.trim().toLowerCase();
  if (!clean.startsWith("tt")) return null;
  const target = Number(clean.slice(2));
  if (!Number.isInteger(target) || target <= 0) return null;

  const { ids, votes, ratings10, count } = db;
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = ids[mid];
    if (val === target) {
      return {
        rating: Number((ratings10[mid] / 10).toFixed(1)),
        votes: votes[mid],
      };
    }
    if (val < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return null;
}
