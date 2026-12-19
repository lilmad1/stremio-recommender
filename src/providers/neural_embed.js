import { embedCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";
import { buildSynopsisModel } from "../utils/text_sim.js";

const CF_MODEL = "@cf/baai/bge-small-en-v1.5";

export function isNeuralEmbeddingsEnabled() {
  return Boolean(
    (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim() &&
      (process.env.CLOUDFLARE_API_TOKEN || "").trim()
  );
}

function buildItemTextForEmbedding(item) {
  if (!item) return "";
  const parts = [];
  if (item.title) parts.push(`${item.title}${item.year ? ` (${item.year})` : ""}`);
  if (Array.isArray(item.genres) && item.genres.length > 0) {
    parts.push(`Genres: ${item.genres.slice(0, 4).join(", ")}`);
  }
  if (Array.isArray(item.keywords) && item.keywords.length > 0) {
    parts.push(`Themes: ${item.keywords.slice(0, 8).map((k) => k.name).join(", ")}`);
  }
  if (Array.isArray(item.studios) && item.studios.length > 0) {
    parts.push(`Studio: ${item.studios.slice(0, 2).map((s) => s.name).join(", ")}`);
  }
  if (item.overview) parts.push(item.overview.slice(0, 380));
  return parts.join(". ").trim();
}

function normalizeVec(arr) {
  let sq = 0;
  for (let i = 0; i < arr.length; i++) sq += arr[i] * arr[i];
  const n = Math.sqrt(sq);
  if (n < 1e-8) return null;
  const out = new Float32Array(arr.length);
  const inv = 1 / n;
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] * inv;
  return out;
}

function dot(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

async function fetchCloudflareEmbeddings(
  items,
  stremioType,
  { fetchImpl = fetch, timeoutMs = 4000 } = {}
) {
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || "").trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
  if (!accountId || !apiToken) return null;

  const vecById = new Map();
  const toEmbed = [];

  for (const item of items) {
    if (!item?.tmdbId) continue;
    if (vecById.has(item.tmdbId)) continue;
    const key = `bge:v1:${stremioType}:${item.tmdbId}`;
    const cached = await embedCache.getAsync(key, { fetchImpl });
    if (Array.isArray(cached) && cached.length > 0) {
      vecById.set(item.tmdbId, new Float32Array(cached));
    } else {
      const text = buildItemTextForEmbedding(item);
      if (text.length >= 20) toEmbed.push({ tmdbId: item.tmdbId, key, text });
    }
  }

  // Cap per-request batch to 36 texts so free 10k daily Neurons last thousands of requests
  const batch = toEmbed.slice(0, 36);
  if (batch.length > 0) {
    try {
      const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CF_MODEL}`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: batch.map((b) => b.text) }),
        signal: createTimeoutSignal(timeoutMs),
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const vectors = json?.result?.data;
        if (Array.isArray(vectors) && vectors.length === batch.length) {
          for (let i = 0; i < batch.length; i++) {
            const unit = normalizeVec(vectors[i]);
            if (!unit) continue;
            vecById.set(batch[i].tmdbId, unit);
            // Store rounded floats to keep cache compact
            const compact = Array.from(unit, (v) => Math.round(v * 10000) / 10000);
            await embedCache.setAsync(batch[i].key, compact, 7 * 24 * 60 * 60 * 1000, {
              fetchImpl,
            });
          }
        }
      }
    } catch {
      // Fail open to TF-IDF
    }
  }

  return vecById;
}

/**
 * Builds the best available semantic plot/vibe similarity model:
 *  - When CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN are configured, uses
 *    real 384-dim Neural Transformer embeddings (@cf/baai/bge-small-en-v1.5)
 *    cached 7 days per title!
 *  - Automatically falls back to zero-cost local TF-IDF synopsis cosine if
 *    Cloudflare AI is not configured or rate-limited.
 */
export async function buildSemanticPlotModel(
  positiveSeeds = [],
  droppedSeeds = [],
  candidateItems = [],
  stremioType = "movie",
  { fetchImpl = fetch } = {}
) {
  const tfidf = buildSynopsisModel(positiveSeeds, droppedSeeds, candidateItems);

  if (!isNeuralEmbeddingsEnabled()) {
    return { ...tfidf, mode: "tfidf" };
  }

  const seedItems = positiveSeeds.slice(0, 10).map((s) => s.tmdb || s).filter(Boolean);
  const dropItems = droppedSeeds.slice(0, 3).map((d) => d.tmdb || d).filter(Boolean);
  const topCands = candidateItems.slice(0, 28);

  const vecById = await fetchCloudflareEmbeddings(
    [...seedItems, ...dropItems, ...topCands],
    stremioType,
    { fetchImpl }
  );

  if (!vecById || vecById.size < 2) {
    return { ...tfidf, mode: "tfidf" };
  }

  const posVecs = [];
  let dims = 0;
  for (const s of positiveSeeds.slice(0, 10)) {
    const t = s.tmdb || s;
    const v = t?.tmdbId ? vecById.get(t.tmdbId) : null;
    if (!v) continue;
    dims = v.length;
    posVecs.push({ vec: v, weight: Math.max(0.2, s.seedWeight || 0.5) });
  }
  if (posVecs.length === 0 || !dims) {
    return { ...tfidf, mode: "tfidf" };
  }

  const posSum = new Float32Array(dims);
  for (const p of posVecs) {
    for (let d = 0; d < dims; d++) posSum[d] += p.vec[d] * p.weight;
  }
  const posCentroid = normalizeVec(posSum);

  let dropCentroid = null;
  const dropSum = new Float32Array(dims);
  let hasDrop = false;
  for (const dr of droppedSeeds.slice(0, 3)) {
    const t = dr.tmdb || dr;
    const v = t?.tmdbId ? vecById.get(t.tmdbId) : null;
    if (!v) continue;
    hasDrop = true;
    const w = dr.recency || 0.5;
    for (let d = 0; d < dims; d++) dropSum[d] += v[d] * w;
  }
  if (hasDrop) dropCentroid = normalizeVec(dropSum);

  return {
    mode: "neural-bge",
    scoreItem(item) {
      const v = item?.tmdbId ? vecById.get(item.tmdbId) : null;
      if (!v || !posCentroid) return tfidf.scoreItem(item);

      // BGE cosine typically lies in [0.45, 0.88]; rescale excess above 0.50 into [0, 1]
      const rawCent = dot(v, posCentroid);
      let bestSeed = 0;
      for (const p of posVecs) {
        const s = dot(v, p.vec);
        if (s > bestSeed) bestSeed = s;
      }
      const rawPos = Math.max(rawCent, bestSeed * 0.92);
      const posSim = Math.max(0, Math.min(1, (rawPos - 0.52) / 0.36));

      let negSim = 0;
      if (dropCentroid) {
        const rawNeg = dot(v, dropCentroid);
        negSim = Math.max(0, Math.min(1, (rawNeg - rawPos - 0.03) / 0.25));
      }
      return {
        posSim: Number(posSim.toFixed(3)),
        negSim: Number(negSim.toFixed(3)),
      };
    },

    pairwiseSim(itemA, itemB) {
      const va = itemA?.tmdbId ? vecById.get(itemA.tmdbId) : null;
      const vb = itemB?.tmdbId ? vecById.get(itemB.tmdbId) : null;
      if (va && vb) {
        return Math.max(0, Math.min(1, (dot(va, vb) - 0.45) / 0.45));
      }
      return tfidf.pairwiseSim(itemA, itemB);
    },
  };
}
