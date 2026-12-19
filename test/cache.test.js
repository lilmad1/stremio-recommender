import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { TTLCache, isDistributedCacheEnabled } from "../src/utils/cache.js";
import { createAppHandler } from "../src/addon/router.js";

test("TTLCache L2 Upstash Redis supports write-through, cold-start hydration, and graceful fail-open", async () => {
  const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.UPSTASH_REDIS_REST_URL = "https://mock-upstash.example.com";
  process.env.UPSTASH_REDIS_REST_TOKEN = "mock-token";

  try {
    assert.equal(isDistributedCacheEnabled(), true);

    const remoteStore = new Map();
    const calls = [];
    const mockUpstashFetch = async (url, opts) => {
      assert.equal(url, "https://mock-upstash.example.com");
      assert.equal(opts.headers.Authorization, "Bearer mock-token");
      const cmd = JSON.parse(opts.body);
      calls.push(cmd);

      if (cmd[0] === "SET") {
        remoteStore.set(cmd[1], cmd[2]);
        return new Response(JSON.stringify({ result: "OK" }), { status: 200 });
      }
      if (cmd[0] === "GET") {
        const val = remoteStore.get(cmd[1]) ?? null;
        return new Response(JSON.stringify({ result: val }), { status: 200 });
      }
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    };

    // 1. Write-through populates both L1 and L2 Redis with EX TTL
    const cacheA = new TTLCache({
      namespace: "test",
      useDistributed: true,
      defaultTtlMs: 60_000,
    });
    await cacheA.setAsync("movie:1", { title: "Arrival" }, 60_000, {
      fetchImpl: mockUpstashFetch,
    });
    assert.equal(calls[0][0], "SET");
    assert.equal(calls[0][1], "tastematch:test:movie:1");
    assert.equal(calls[0][3], "EX");
    assert.equal(calls[0][4], 60);

    // 2. Simulate cold start with a brand-new empty L1 instance -> hydrates from L2
    const cacheB = new TTLCache({
      namespace: "test",
      useDistributed: true,
      defaultTtlMs: 60_000,
    });
    const hydrated = await cacheB.getAsync("movie:1", {
      fetchImpl: mockUpstashFetch,
    });
    assert.deepEqual(hydrated, { title: "Arrival" });

    // Second read hits L1 without calling Redis again
    const callCountBeforeL1 = calls.length;
    const fromL1 = await cacheB.getAsync("movie:1", {
      fetchImpl: mockUpstashFetch,
    });
    assert.deepEqual(fromL1, { title: "Arrival" });
    assert.equal(calls.length, callCountBeforeL1);

    // 3. Fail-open when Redis throws a network error
    const failingFetch = async () => {
      throw new Error("Redis connection refused");
    };
    const cacheC = new TTLCache({
      namespace: "test",
      useDistributed: true,
    });
    let computed = 0;
    const value = await cacheC.getOrSet(
      "fallback-key",
      async () => {
        computed++;
        return { ok: true };
      },
      60_000,
      { fetchImpl: failingFetch }
    );
    assert.deepEqual(value, { ok: true });
    assert.equal(computed, 1);
  } finally {
    if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
    if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
  }
});

test("/health reports distributedCacheEnabled accurately", async () => {
  const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;

  const server = http.createServer(createAppHandler());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const res1 = await fetch(`http://127.0.0.1:${port}/health`);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.distributedCacheEnabled, false);
    assert.equal(body1.mlModelLoaded, true);
    assert.ok(body1.mlModelMovies >= 16000);
    assert.equal(body1.mlHasEase, true);
    assert.equal(body1.mlHasLgbm, true);
    assert.ok(body1.imdbRatingsCount >= 150000);
    assert.ok(body1.animeMapCount >= 5000);
    assert.ok(/SpecRDLAE|RDLAE|EDLAE|EASE\^R/.test(String(body1.mlArchitecture || "")));

    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "secret";
    const res2 = await fetch(`http://127.0.0.1:${port}/health`);
    const body2 = await res2.json();
    assert.equal(body2.distributedCacheEnabled, true);

    // Vercel rewrite format (?__path=/health) works identically
    const res3 = await fetch(
      `http://127.0.0.1:${port}/api/index.js?__path=/health`
    );
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
    if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
  }
});

test("TTLCache.getOrSet deduplicates concurrent in-flight requests", async () => {
  const cache = new TTLCache({ namespace: "dedup-test" });
  let calls = 0;

  const slowLoader = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 25));
    return { answer: 42 };
  };

  const [a, b, c] = await Promise.all([
    cache.getOrSet("same-key", slowLoader),
    cache.getOrSet("same-key", slowLoader),
    cache.getOrSet("same-key", slowLoader),
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(a, { answer: 42 });
  assert.deepEqual(b, { answer: 42 });
  assert.deepEqual(c, { answer: 42 });
});
