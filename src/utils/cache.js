/**
 * Two-tier cache with strict privacy separation:
 * - Public non-personal metadata caches (tmdbCache, anilistCache, traktCache, embedCache)
 *   can optionally use Upstash Redis / Vercel KV L2 REST caching across cold starts.
 * - Personal user caches (libraryCache, likesCache, likesKeyCache, letterboxdCache,
 *   catalogResponseCache, catalogCache) stay strictly L1 RAM-only so zero personal
 *   watch history or session data ever leaves the server process.
 */

export function getUpstashConfig() {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const token = (
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ""
  ).trim();
  return url && token ? { url, token } : null;
}

export function isDistributedCacheEnabled() {
  return Boolean(getUpstashConfig());
}

export async function upstashCommand(
  commandParts,
  { config = getUpstashConfig(), fetchImpl = fetch, timeoutMs = 1500 } = {}
) {
  if (!config) return null;
  try {
    const res = await fetchImpl(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commandParts),
      signal:
        typeof AbortSignal !== "undefined" && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs)
          : undefined,
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && "result" in data ? data.result : null;
  } catch {
    return null;
  }
}

export class TTLCache {
  constructor({
    maxEntries = 2000,
    defaultTtlMs = 30 * 60 * 1000,
    namespace = "",
    useDistributed = false,
  } = {}) {
    this.maxEntries = maxEntries;
    this.defaultTtlMs = defaultTtlMs;
    this.namespace = namespace;
    this.useDistributed = useDistributed;
    this.store = new Map();
    this.inflight = new Map();
  }

  _remoteKey(key) {
    return this.namespace ? `tastematch:${this.namespace}:${key}` : `tastematch:${key}`;
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }

  async getAsync(key, { fetchImpl = fetch } = {}) {
    const local = this.get(key);
    if (local !== undefined) return local;

    if (this.useDistributed && isDistributedCacheEnabled()) {
      const raw = await upstashCommand(["GET", this._remoteKey(key)], { fetchImpl });
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw);
          this.set(key, parsed, Math.min(this.defaultTtlMs, 5 * 60 * 1000));
          return parsed;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  async setAsync(key, value, ttlMs = this.defaultTtlMs, { fetchImpl = fetch } = {}) {
    this.set(key, value, ttlMs);
    if (this.useDistributed && isDistributedCacheEnabled()) {
      const ttlSec = Math.max(10, Math.round(ttlMs / 1000));
      try {
        await upstashCommand(
          ["SET", this._remoteKey(key), JSON.stringify(value), "EX", ttlSec],
          { fetchImpl }
        );
      } catch {
        // Fail open
      }
    }
    return value;
  }

  async getOrSet(key, fn, ttlMs = this.defaultTtlMs, { fetchImpl = fetch } = {}) {
    const cached = await this.getAsync(key, { fetchImpl });
    if (cached !== undefined) return cached;
    if (this.inflight.has(key)) return this.inflight.get(key);

    const promise = (async () => {
      try {
        const value = await fn();
        if (value !== undefined) {
          await this.setAsync(key, value, ttlMs, { fetchImpl });
        }
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  clear() {
    this.store.clear();
    this.inflight.clear();
  }
}

// Public non-personal caches (safe for optional Upstash L2 Redis sharing)
export const tmdbCache = new TTLCache({
  maxEntries: 5000,
  defaultTtlMs: 24 * 60 * 60 * 1000,
  namespace: "tmdb",
  useDistributed: true,
});

export const anilistCache = new TTLCache({
  maxEntries: 2000,
  defaultTtlMs: 24 * 60 * 60 * 1000,
  namespace: "anilist",
  useDistributed: true,
});

export const traktCache = new TTLCache({
  maxEntries: 2000,
  defaultTtlMs: 12 * 60 * 60 * 1000,
  namespace: "trakt",
  useDistributed: true,
});

export const embedCache = new TTLCache({
  maxEntries: 3000,
  defaultTtlMs: 7 * 24 * 60 * 60 * 1000,
  namespace: "embed",
  useDistributed: true,
});

// Strict L1 RAM-only caches (personal watch history, likes, RSS, personalized catalogs)
export const libraryCache = new TTLCache({
  maxEntries: 200,
  defaultTtlMs: 15 * 1000,
  namespace: "lib",
  useDistributed: false,
});

export const likesKeyCache = new TTLCache({
  maxEntries: 300,
  defaultTtlMs: 6 * 60 * 60 * 1000,
  namespace: "likes-key",
  useDistributed: false,
});

export const likesCache = new TTLCache({
  maxEntries: 200,
  defaultTtlMs: 20 * 1000,
  namespace: "likes",
  useDistributed: false,
});

export const letterboxdCache = new TTLCache({
  maxEntries: 200,
  defaultTtlMs: 2 * 60 * 1000,
  namespace: "letterboxd",
  useDistributed: false,
});

export const catalogResponseCache = new TTLCache({
  maxEntries: 600,
  defaultTtlMs: 15 * 60 * 1000,
  namespace: "metas",
  useDistributed: false,
});

export const catalogCache = new TTLCache({
  maxEntries: 400,
  defaultTtlMs: 15 * 60 * 1000,
  namespace: "pool",
  useDistributed: false,
});
