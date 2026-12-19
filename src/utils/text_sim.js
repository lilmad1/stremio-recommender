/**
 * Zero-dependency TF-IDF plot synopsis & theme semantic similarity engine.
 * Fallback semantic engine when optional Cloudflare Workers AI BGE embeddings
 * are not configured, and always available at 0 extra API calls (~1ms CPU).
 */

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "they",
  "their", "them", "who", "whom", "whose", "which", "what", "where", "while",
  "after", "before", "about", "over", "under", "between", "through", "during",
  "against", "without", "within", "along", "across", "behind", "beyond", "his",
  "her", "its", "our", "your", "are", "was", "were", "been", "being", "have",
  "has", "had", "does", "did", "doing", "will", "would", "shall", "should",
  "can", "could", "may", "might", "must", "not", "but", "out", "off", "all",
  "any", "both", "each", "few", "more", "most", "other", "some", "such", "own",
  "same", "than", "too", "very", "just", "only", "also", "now", "then", "here",
  "there", "how", "why", "one", "two", "three", "four", "five", "first", "new",
  "old", "young", "man", "men", "woman", "women", "boy", "girl", "people",
  "person", "life", "lives", "world", "time", "year", "years", "day", "days",
  "way", "back", "make", "makes", "made", "take", "takes", "taken", "find",
  "finds", "found", "get", "gets", "got", "become", "becomes", "became",
  "begin", "begins", "began", "come", "comes", "came", "goes", "going", "gone",
  "see", "sees", "seen", "know", "knows", "known", "want", "wants", "need",
  "needs", "try", "tries", "tried", "turn", "turns", "turned", "keep", "keeps",
  "live", "living", "story", "stories", "film", "movie", "series", "show",
  "season", "episode", "follow", "follows", "set", "based", "named", "called",
  "soon", "however", "meanwhile", "together", "himself", "herself", "themselves",
]);

function stemToken(word) {
  const w = word;
  if (w.length <= 4) return w;
  if (w.endsWith("ies") && w.length > 5) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length > 6) return w.slice(0, -3);
  if (w.endsWith("tion") && w.length > 6) return w.slice(0, -4);
  if (w.endsWith("ment") && w.length > 6) return w.slice(0, -4);
  if (w.endsWith("ness") && w.length > 6) return w.slice(0, -4);
  if (w.endsWith("ous") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ive") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ful") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 5) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 5) return w.slice(0, -2);
  if (w.endsWith("ly") && w.length > 5) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && w.length > 4) return w.slice(0, -1);
  return w;
}

export function tokenizeItemText(item) {
  if (!item) return [];
  const parts = [];
  if (item.overview) parts.push(item.overview);
  if (Array.isArray(item.keywords)) {
    for (const kw of item.keywords) {
      if (kw?.name) parts.push(kw.name, kw.name);
    }
  }
  const raw = parts.join(" ").toLowerCase();
  if (!raw) return [];
  const matches = raw.match(/[a-z]{3,}/g);
  if (!matches) return [];

  const out = [];
  for (const tok of matches) {
    if (STOPWORDS.has(tok)) continue;
    const stemmed = stemToken(tok);
    if (stemmed.length >= 3 && !STOPWORDS.has(stemmed)) out.push(stemmed);
  }
  return out;
}

function toTfIdfVector(tokens, idfMap) {
  if (!tokens || tokens.length === 0) return null;
  const tf = new Map();
  for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
  const vec = new Map();
  let sq = 0;
  for (const [term, count] of tf.entries()) {
    const idf = idfMap.get(term);
    if (!idf) continue;
    const w = (1 + Math.log(count)) * idf;
    vec.set(term, w);
    sq += w * w;
  }
  const norm = Math.sqrt(sq);
  if (norm < 1e-8) return null;
  for (const [term, w] of vec.entries()) vec.set(term, w / norm);
  return vec;
}

function cosineMaps(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [term, w] of small.entries()) {
    const bw = large.get(term);
    if (bw) dot += w * bw;
  }
  return dot;
}

function normalizeMap(vec) {
  let sq = 0;
  for (const w of vec.values()) sq += w * w;
  const norm = Math.sqrt(sq);
  if (norm < 1e-8) return null;
  const out = new Map();
  for (const [k, w] of vec.entries()) out.set(k, w / norm);
  return out;
}

export function buildSynopsisModel(
  positiveSeeds = [],
  droppedSeeds = [],
  candidateItems = []
) {
  const df = new Map();
  let totalDocs = 0;

  const posDocs = [];
  for (const s of positiveSeeds) {
    const tokens = tokenizeItemText(s.tmdb || s);
    if (tokens.length === 0) continue;
    totalDocs++;
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
    posDocs.push({ weight: Math.max(0.2, s.seedWeight || 0.5), tokens });
  }

  const dropDocs = [];
  for (const d of droppedSeeds) {
    const tokens = tokenizeItemText(d.tmdb || d);
    if (tokens.length === 0) continue;
    totalDocs++;
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
    dropDocs.push({ weight: Math.max(0.2, d.recency || 0.5), tokens });
  }

  const candTokenMap = new Map();
  for (const item of candidateItems) {
    if (!item || !item.tmdbId) continue;
    const tokens = tokenizeItemText(item);
    if (tokens.length === 0) continue;
    totalDocs++;
    for (const t of new Set(tokens)) df.set(t, (df.get(t) || 0) + 1);
    candTokenMap.set(item.tmdbId, tokens);
  }

  if (totalDocs < 2) {
    return {
      scoreItem: () => ({ posSim: 0, negSim: 0 }),
      pairwiseSim: () => 0,
    };
  }

  const idfMap = new Map();
  for (const [term, count] of df.entries()) {
    if (totalDocs >= 8 && count / totalDocs > 0.65) continue;
    idfMap.set(term, Math.log((totalDocs + 1) / (count + 1)) + 1);
  }

  const posCentroidRaw = new Map();
  const posSeedVecs = [];
  for (const doc of posDocs) {
    const vec = toTfIdfVector(doc.tokens, idfMap);
    if (!vec) continue;
    posSeedVecs.push({ vec, weight: doc.weight });
    for (const [term, w] of vec.entries()) {
      posCentroidRaw.set(term, (posCentroidRaw.get(term) || 0) + w * doc.weight);
    }
  }
  const posCentroid = normalizeMap(posCentroidRaw);

  const dropCentroidRaw = new Map();
  for (const doc of dropDocs) {
    const vec = toTfIdfVector(doc.tokens, idfMap);
    if (!vec) continue;
    for (const [term, w] of vec.entries()) {
      dropCentroidRaw.set(term, (dropCentroidRaw.get(term) || 0) + w * doc.weight);
    }
  }
  const dropCentroid = normalizeMap(dropCentroidRaw);

  const vecCache = new Map();
  const getItemVec = (item) => {
    if (!item) return null;
    if (item.tmdbId && vecCache.has(item.tmdbId)) return vecCache.get(item.tmdbId);
    const tokens = (item.tmdbId && candTokenMap.get(item.tmdbId)) || tokenizeItemText(item);
    const vec = toTfIdfVector(tokens, idfMap);
    if (item.tmdbId) vecCache.set(item.tmdbId, vec);
    return vec;
  };

  return {
    scoreItem(item) {
      const vec = getItemVec(item);
      if (!vec || !posCentroid) return { posSim: 0, negSim: 0 };
      const centroidSim = cosineMaps(vec, posCentroid);
      let bestSeedSim = 0;
      for (const s of posSeedVecs) {
        const sim = cosineMaps(vec, s.vec);
        if (sim > bestSeedSim) bestSeedSim = sim;
      }
      const posSim = Math.max(centroidSim, bestSeedSim * 0.85);
      const negSim = dropCentroid
        ? Math.max(0, cosineMaps(vec, dropCentroid) - posSim * 0.6)
        : 0;
      return {
        posSim: Number(posSim.toFixed(3)),
        negSim: Number(negSim.toFixed(3)),
      };
    },

    pairwiseSim(itemA, itemB) {
      return cosineMaps(getItemVec(itemA), getItemVec(itemB));
    },
  };
}
