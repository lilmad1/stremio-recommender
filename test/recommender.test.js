import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";

import { encodeConfig, decodeConfig } from "../src/addon/config.js";
import { buildManifest } from "../src/addon/manifest.js";
import { createAppHandler } from "../src/addon/router.js";
import {
  analyzeStremioLibrary,
  fetchStremioLikes,
  selectBalancedSeeds,
} from "../src/signals/stremio.js";
import {
  fetchLetterboxdRss,
  mergeLetterboxdIntoHistory,
  normalizeLetterboxdUsername,
  parseLetterboxdRssXml,
} from "../src/signals/letterboxd.js";
import { buildTasteProfile } from "../src/engine/profile.js";
import { computeRecommendationsForType } from "../src/engine/pipeline.js";
import { CATALOG_IDS, isUnreleased, scoreCandidates } from "../src/engine/scoring.js";
import { deepRerankAndDiversify } from "../src/engine/diversity.js";
import {
  extractFranchisePrefixes,
  isAnilistFranchiseBlocked,
  isCollectionSequelOrWatched,
  isObviousSequelOrRecap,
  normalizeTitle,
} from "../src/engine/franchise.js";
import {
  getLatentMovieSimilarity,
  loadLgbmRanker,
  loadMlModel,
  predictLgbmMargin,
  recommendFromMlModel,
} from "../src/providers/spec_rdlae.js";
import { getImdbRating, loadImdbRatingsDb } from "../src/providers/imdb_ratings.js";
import {
  lookupAnimeByImdbOrTmdb,
  lookupCanonicalByAnilistId,
} from "../src/providers/anime_map.js";
import { fetchAnilistBatch } from "../src/providers/anilist.js";
import { fetchTraktRelated } from "../src/providers/trakt.js";
import { buildSemanticPlotModel } from "../src/providers/neural_embed.js";
import { createTmdbClient, tmdbFetch } from "../src/providers/tmdb.js";
import { buildSynopsisModel } from "../src/utils/text_sim.js";
import {
  anilistCache,
  catalogCache,
  letterboxdCache,
  libraryCache,
  likesCache,
  likesKeyCache,
  tmdbCache,
  traktCache,
} from "../src/utils/cache.js";

test("encodeConfig / decodeConfig supports scrypt AES-256-GCM (enc2.), legacy enc., and plain fallback", () => {
  const sample = {
    authKey: "stremio-secret-auth-key-123",
    tmdbKey: "tmdb-key-abc",
    minRating: 7.2,
    includeAnime: false,
    hideUnreleased: true,
    diversifyResults: false,
  };

  const secret = "super-strong-test-secret";
  const encToken = encodeConfig(sample, secret);
  assert.ok(encToken.startsWith("enc2."));
  assert.ok(!encToken.includes("stremio-secret-auth-key-123"));

  const decodedEnc = decodeConfig(encToken, secret);
  assert.equal(decodedEnc.authKey, sample.authKey);
  assert.equal(decodedEnc.minRating, 7.2);
  assert.equal(decodedEnc.includeAnime, false);
  assert.equal(decodedEnc.hideUnreleased, true);
  assert.equal(decodedEnc.diversifyResults, false);

  assert.equal(decodeConfig(encToken, "wrong-secret"), null);

  // Legacy enc. (SHA-256 derived key) remains 100% decryptable so existing installs never break
  const legacyKey = crypto.createHash("sha256").update(secret).digest();
  const legacyIv = crypto.randomBytes(12);
  const legacyCipher = crypto.createCipheriv("aes-256-gcm", legacyKey, legacyIv);
  const legacyCt = Buffer.concat([
    legacyCipher.update(JSON.stringify(sample), "utf8"),
    legacyCipher.final(),
  ]);
  const legacyToken =
    "enc." + Buffer.concat([legacyIv, legacyCipher.getAuthTag(), legacyCt]).toString("base64url");
  const decodedLegacy = decodeConfig(legacyToken, secret);
  assert.equal(decodedLegacy.authKey, sample.authKey);

  const plainToken = encodeConfig(sample, "");
  assert.ok(plainToken.startsWith("cfg."));
  // When APP_SECRET is configured, plaintext cfg. tokens must be rejected
  assert.equal(decodeConfig(plainToken, secret), null);
  const decodedPlain = decodeConfig(plainToken, "");
  assert.equal(decodedPlain.authKey, sample.authKey);
});

test("analyzeStremioLibrary ranks recent completed watches and captures dropped titles as negative signals", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  const items = [
    {
      _id: "tt1375666",
      type: "movie",
      name: "Inception",
      removed: false,
      temp: false,
      state: {
        lastWatched: "2026-12-16T20:00:00Z",
        timesWatched: 2,
        duration: 8880000,
        timeOffset: 8800000,
      },
    },
    {
      _id: "tt0133093",
      type: "movie",
      name: "The Matrix",
      removed: false,
      temp: false,
      state: {
        lastWatched: "2025-01-01T20:00:00Z",
        timesWatched: 1,
        duration: 8160000,
        timeOffset: 8160000,
      },
    },
    {
      _id: "tt9999999",
      type: "movie",
      name: "Abandoned Horror",
      removed: true,
      temp: true,
      state: {
        lastWatched: "2026-12-17T20:00:00Z",
        timesWatched: 0,
        duration: 7200000,
        timeOffset: 400000, // ~6.6 min (~5.5%) watched, then dropped
      },
    },
    {
      _id: "tmdb:157336",
      type: "movie",
      name: "Interstellar via TMDB Addon",
      removed: true,
      temp: true,
      state: {
        lastWatched: "2026-12-17T18:00:00Z",
        video_id: "tmdb:157336",
        timesWatched: 0,
        duration: 0, // External player watch (duration unknown)
        timeOffset: 0,
      },
    },
    {
      _id: "tt0903747",
      type: "series",
      name: "Breaking Bad",
      removed: false,
      temp: false,
      state: {
        lastWatched: "2026-12-15T20:00:00Z",
        overallTimeWatched: 10 * 3600 * 1000,
        timesWatched: 1,
      },
    },
  ];

  const analyzed = analyzeStremioLibrary(items, now);

  assert.equal(analyzed.seedsByType.movie[0].imdbId, "tt1375666");
  // TMDB-addon external player movie should be captured as a positive seed (NOT dropped)
  assert.ok(analyzed.seedsByType.movie.find((s) => s.tmdbId === 157336));
  assert.ok(analyzed.excludedTmdbIds.has(157336));

  // Dropped title should NOT be in positive seeds, but SHOULD be in droppedByType
  assert.equal(
    analyzed.seedsByType.movie.find((s) => s.imdbId === "tt9999999"),
    undefined
  );
  assert.equal(analyzed.droppedByType.movie.length, 1);
  assert.equal(analyzed.droppedByType.movie[0].imdbId, "tt9999999");
  assert.equal(analyzed.stats.droppedMoviesCount, 1);

  assert.ok(analyzed.excludedImdbIds.has("tt1375666"));
  assert.ok(analyzed.excludedImdbIds.has("tt9999999"));
  assert.ok(analyzed.excludedImdbIds.has("tt0903747"));
});

test("selectBalancedSeeds mixes 60% recent watches with 40% all-time highest-engagement favorites", () => {
  const seeds = [];
  // 8 recent single watches (high recency, engagement 1.0)
  for (let i = 1; i <= 8; i++) {
    seeds.push({
      imdbId: `tt000000${i}`,
      engagement: 1.0,
      recency: 0.95 - i * 0.02,
      seedWeight: Number((0.95 - i * 0.02).toFixed(3)),
      timesWatched: 1,
    });
  }
  // 2 older all-time favorites rewatched 4 times (low recency, high engagement 1.75)
  seeds.push({
    imdbId: "tt1111111",
    engagement: 1.75,
    recency: 0.32,
    seedWeight: 0.56,
    timesWatched: 4,
  });
  seeds.push({
    imdbId: "tt2222222",
    engagement: 1.5,
    recency: 0.3,
    seedWeight: 0.45,
    timesWatched: 3,
  });

  const picked = selectBalancedSeeds(seeds, 5);
  assert.equal(picked.length, 5);

  const recentBucket = picked.filter((s) => s.seedBucket === "recent");
  const allTimeBucket = picked.filter((s) => s.seedBucket === "all_time");
  assert.equal(recentBucket.length, 3); // 60% of 5
  assert.equal(allTimeBucket.length, 2); // 40% of 5
  assert.ok(allTimeBucket.some((s) => s.imdbId === "tt1111111"));
  assert.ok(allTimeBucket.some((s) => s.imdbId === "tt2222222"));
  // All-time favorite gets balanced weight floor
  const fav = allTimeBucket.find((s) => s.imdbId === "tt1111111");
  assert.ok(fav.seedWeight >= 1.1);
});

test("analyzeStremioLibrary weights Stremio Loved > Liked > Watched and includes non-library Loved titles", async () => {
  likesCache.clear();
  likesKeyCache.clear();

  // Test fetchStremioLikes against mocked official likes.stremio.com endpoints
  const mockLikesFetch = async (url) => {
    const u = String(url);
    if (u.includes("getAddonKey") && u.includes("addon=loved")) {
      return new Response(JSON.stringify({ key: "loved-addon-key" }), { status: 200 });
    }
    if (u.includes("getAddonKey") && u.includes("addon=liked")) {
      return new Response(JSON.stringify({ key: "liked-addon-key" }), { status: 200 });
    }
    if (u.includes("stremio-loved-movie.json")) {
      return new Response(
        JSON.stringify({
          metas: [
            { id: "tt0133093", name: "The Matrix" }, // older watched movie -> boosted to #1!
            { id: "tt0110912", name: "Pulp Fiction" }, // NOT in libraryItem -> synthesized seed!
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("stremio-liked-movie.json")) {
      return new Response(
        JSON.stringify({
          metas: [{ id: "tt1375666", name: "Inception" }],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ metas: [] }), { status: 200 });
  };

  const likesData = await fetchStremioLikes("test-auth-likes", {
    fetchImpl: mockLikesFetch,
  });
  assert.equal(likesData.loved.movie.length, 2);
  assert.equal(likesData.liked.movie.length, 1);

  const now = Date.parse("2026-12-19T00:00:00Z");
  const library = [
    {
      _id: "tt1375666", // Liked + watched
      type: "movie",
      name: "Inception",
      state: { lastWatched: "2026-12-18T10:00:00Z", timesWatched: 1, duration: 8880000, timeOffset: 8880000 },
    },
    {
      _id: "tt0133093", // Loved + older watch
      type: "movie",
      name: "The Matrix",
      state: { lastWatched: "2025-01-01T10:00:00Z", timesWatched: 1, duration: 8160000, timeOffset: 8160000 },
    },
    {
      _id: "tt0468569", // Plain watched (no reaction)
      type: "movie",
      name: "The Dark Knight",
      state: { lastWatched: "2026-12-18T10:00:00Z", timesWatched: 1, duration: 9000000, timeOffset: 9000000 },
    },
  ];

  const analyzed = analyzeStremioLibrary(library, now, likesData);
  const byId = new Map(analyzed.seedsByType.movie.map((s) => [s.imdbId, s]));

  // Loved movie (Pulp Fiction, never played in Stremio) is synthesized AND excluded from future recs
  assert.ok(byId.has("tt0110912"));
  assert.equal(byId.get("tt0110912").status, "loved");
  assert.ok(analyzed.excludedImdbIds.has("tt0110912"));

  // Loved > Liked > Plain Watched
  assert.ok(byId.get("tt0133093").seedWeight > byId.get("tt1375666").seedWeight);
  assert.ok(byId.get("tt1375666").seedWeight > byId.get("tt0468569").seedWeight);
  assert.equal(analyzed.stats.lovedCount, 2);
  assert.equal(analyzed.stats.likedCount, 1);

  // Fail-open when likes.stremio.com is unreachable
  const emptyFallback = await fetchStremioLikes("offline-user", {
    fetchImpl: async () => {
      throw new Error("Network down");
    },
  });
  assert.deepEqual(emptyFallback.loved.movie, []);
});

test("buildTasteProfile extracts keywords/creators and safeguards loved genres from dropped-title penalties", () => {
  const positiveSeeds = [
    {
      seedWeight: 1.2,
      tmdb: {
        genreIds: [878, 53], // Sci-Fi, Thriller
        keywords: [
          { id: 10, name: "time loop" },
          { id: 11, name: "dystopia" },
        ],
        directors: [{ id: 500, name: "Denis Villeneuve" }],
        topCast: [{ id: 600, name: "Amy Adams" }],
        year: 2016,
        voteAverage: 8.2,
      },
    },
  ];

  const droppedSeeds = [
    {
      recency: 0.9,
      tmdb: {
        // Shares Sci-Fi (878) which user LOVES, plus Horror (27) which user doesn't
        genreIds: [878, 27],
        keywords: [{ id: 99, name: "slasher" }],
      },
    },
  ];

  const profile = buildTasteProfile(positiveSeeds, "movie", droppedSeeds);

  assert.deepEqual(profile.topCreators, ["Denis Villeneuve"]);
  assert.ok(profile.topThemes.includes("time loop"));
  // Horror (27) should be negatively weighted, while Sci-Fi (878) should remain safe
  assert.ok((profile.negativeGenreWeights.get(27) || 0) > 0.5);
  assert.ok((profile.negativeGenreWeights.get(878) || 0) < 0.25);
  assert.ok((profile.negativeKeywordWeights.get(99) || 0) > 0.5);
});

test("scoreCandidates filters unreleased titles and penalizes titles similar to dropped items", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  assert.equal(isUnreleased({ releaseDate: "2027-05-01", voteCount: 0 }, now), true);
  assert.equal(isUnreleased({ releaseDate: "2024-05-01", voteCount: 50 }, now), false);

  const tasteProfile = buildTasteProfile(
    [
      {
        seedWeight: 1.2,
        tmdb: { genreIds: [878, 53], year: 2016, voteAverage: 8.2 },
      },
    ],
    "movie"
  );

  const candidates = new Map([
    [
      101,
      {
        item: {
          tmdbId: 101,
          title: "Released Good Match",
          genreIds: [878, 53],
          voteAverage: 7.9,
          voteCount: 3000,
          popularity: 45,
          posterPath: "/a.jpg",
          releaseDate: "2018-04-10",
          year: 2018,
          originalLanguage: "en",
        },
        rawSignal: 1.4,
        seedTitles: new Set(["Inception"]),
      },
    ],
    [
      102,
      {
        item: {
          tmdbId: 102,
          title: "Future Unreleased Sci-Fi",
          genreIds: [878, 53],
          voteAverage: 9.0,
          voteCount: 500,
          popularity: 90,
          posterPath: "/future.jpg",
          releaseDate: "2027-08-15",
          year: 2027,
          originalLanguage: "en",
        },
        rawSignal: 2.5,
        seedTitles: new Set(["Inception"]),
      },
    ],
    [
      103,
      {
        item: {
          tmdbId: 103,
          title: "Similar To Dropped Movie",
          genreIds: [878, 53],
          voteAverage: 7.9,
          voteCount: 3000,
          popularity: 45,
          posterPath: "/drop.jpg",
          releaseDate: "2019-01-10",
          year: 2019,
          originalLanguage: "en",
        },
        rawSignal: 1.4,
        seedTitles: new Set(["Inception"]),
      },
    ],
    [
      104,
      {
        item: {
          tmdbId: 104,
          title: "Obscure 4-Vote Student Film",
          genreIds: [878, 53],
          voteAverage: 9.5,
          voteCount: 4, // Must be filtered out by minimum vote-count floor!
          popularity: 2,
          posterPath: "/obscure.jpg",
          releaseDate: "2020-05-01",
          year: 2020,
          originalLanguage: "en",
        },
        rawSignal: 5.0,
        seedTitles: new Set(["Inception"]),
      },
    ],
  ]);

  const ranked = scoreCandidates(candidates, tasteProfile, {
    mode: CATALOG_IDS.FOR_YOU,
    stremioType: "movie",
    minRating: 6.0,
    hideUnreleased: true,
    droppedSimilarTmdbIds: new Set([103]),
    nowMs: now,
  });

  // Unreleased movie 102 and obscure 4-vote movie 104 must both be hidden
  assert.equal(ranked.length, 2);
  assert.equal(ranked.find((r) => r.item.tmdbId === 102), undefined);
  assert.equal(ranked.find((r) => r.item.tmdbId === 104), undefined);

  // Item 101 beats item 103 (which had identical base signal but matched droppedSimilarTmdbIds)
  assert.equal(ranked[0].item.tmdbId, 101);
  assert.ok(ranked[0].score > ranked[1].score * 1.8);
});

test("deepRerankAndDiversify boosts creators/themes, hides sequels/recaps by default, and diversifies genres via MMR", () => {
  const profile = buildTasteProfile(
    [
      {
        seedWeight: 1.5,
        tmdb: {
          title: "Demon Slayer: Kimetsu no Yaiba Infinity Castle",
          collectionId: 900,
          genreIds: [878, 53],
          keywords: [{ id: 10, name: "time loop" }],
          directors: [{ id: 500, name: "Denis Villeneuve" }],
          topCast: [],
        },
      },
    ],
    "movie"
  );

  const enriched = [
    {
      score: 1.0,
      seedTitles: ["Inception"],
      reasons: [],
      details: {
        tmdbId: 1,
        imdbId: "tt0000001",
        title: "Original Action Adventure",
        genreIds: [28, 12],
        collectionId: 777,
        directors: [],
        topCast: [],
        keywords: [],
      },
    },
    {
      score: 0.98,
      seedTitles: ["Inception"],
      reasons: [],
      details: {
        tmdbId: 2,
        imdbId: "tt0000002",
        title: "Original Action Adventure Part 2",
        genreIds: [28, 12],
        collectionId: 777, // Same unseen franchise + Part 2 — hidden when hideSequels=true
        directors: [],
        topCast: [],
        keywords: [{ id: 55, name: "sequel" }],
      },
    },
    {
      score: 3.5,
      seedTitles: ["Demon Slayer"],
      reasons: [],
      details: {
        tmdbId: 5,
        imdbId: "tt0000005",
        title: "Demon Slayer: Mugen Train",
        genreIds: [16, 28],
        collectionId: 900, // Same franchise as watched seed — hidden when hideSequels=true
        directors: [],
        topCast: [],
        keywords: [],
      },
    },
    {
      score: 0.92,
      seedTitles: ["Inception"],
      reasons: [],
      details: {
        tmdbId: 3,
        imdbId: "tt0000003",
        title: "Villeneuve Time Loop Film",
        genreIds: [878, 18],
        collectionId: null,
        directors: [{ id: 500, name: "Denis Villeneuve" }],
        topCast: [],
        keywords: [{ id: 10, name: "time loop" }],
      },
    },
    {
      score: 0.96,
      seedTitles: ["Inception"],
      reasons: [],
      details: {
        tmdbId: 4,
        imdbId: "tt0000004",
        title: "Another Sci-Fi Drama Clone",
        genreIds: [878, 18],
        collectionId: null,
        directors: [],
        topCast: [],
        keywords: [],
      },
    },
  ];

  // Default hideSequels=true hides Part 2 (#2) and Demon Slayer sibling (#5)
  const out = deepRerankAndDiversify(enriched, profile, {
    diversifyResults: true,
    hideSequels: true,
    genreFilterActive: false,
    limit: 10,
  });

  assert.equal(out.length, 3);
  assert.equal(out.find((e) => e.details.tmdbId === 2), undefined);
  assert.equal(out.find((e) => e.details.tmdbId === 5), undefined);

  // Villeneuve Time Loop Film jumped to #1 due to creator + theme boost
  assert.equal(out[0].details.tmdbId, 3);
  assert.deepEqual(out[0].matchedCreators, ["Denis Villeneuve"]);
  assert.deepEqual(out[0].matchedThemes, ["time loop"]);

  // MMR picks different-genre #1 (Action/Adventure) before identical-genre #4 (Sci-Fi/Drama)
  assert.equal(out[1].details.tmdbId, 1);

  // With hideSequels=false, sequels are preserved
  const withSequels = deepRerankAndDiversify(enriched, profile, {
    diversifyResults: true,
    hideSequels: false,
    genreFilterActive: false,
    limit: 10,
  });
  assert.equal(withSequels.length, 5);
});

test("franchise prefix and sequel filters avoid false positives on standalone movies", () => {
  // Generic stopwords like "City of God" / "House of Gucci" must NOT collide with other "City of..." / "House of..." films
  assert.deepEqual(extractFranchisePrefixes("City of God"), []);
  assert.deepEqual(extractFranchisePrefixes("House of Flying Daggers"), []);
  assert.deepEqual(extractFranchisePrefixes("Life of Pi"), []);

  // Real franchises ARE still caught
  assert.ok(extractFranchisePrefixes("Demon Slayer: Kimetsu no Yaiba").includes("demon slayer"));
  assert.ok(extractFranchisePrefixes("Godzilla Minus One").includes("godzilla minus"));
  assert.ok(extractFranchisePrefixes("Inuyasha the Movie 2").includes("inuyasha"));

  // Standalone numbered movies must NOT be flagged as sequels
  assert.equal(isObviousSequelOrRecap({ title: "District 9", keywords: [] }), false);
  assert.equal(isObviousSequelOrRecap({ title: "Big Hero 6", keywords: [] }), false);
  assert.equal(isObviousSequelOrRecap({ title: "Super 8", keywords: [] }), false);

  // Actual sequels & recaps ARE flagged
  assert.equal(isObviousSequelOrRecap({ title: "The Legend of Hei 2", keywords: [] }), true);
  assert.equal(isObviousSequelOrRecap({ title: "Kizumonogatari Part 2: Nekketsu", keywords: [] }), true);
  assert.equal(isObviousSequelOrRecap({ title: "Fate/stay night: Heaven's Feel II", keywords: [] }), true);
  assert.equal(isObviousSequelOrRecap({ title: "Attack on Titan: Crimson Bow and Arrow", keywords: [{ name: "recap" }] }), true);
});

test("isCollectionSequelOrWatched uses TMDB collection parts to keep Part 1 and hide sequels or watched franchises", () => {
  const now = Date.parse("2026-12-19T00:00:00Z");
  const johnWickCollection = {
    id: 404609,
    name: "John Wick Collection",
    parts: [
      { tmdbId: 245891, title: "John Wick", releaseDate: "2014-10-22" },
      { tmdbId: 324552, title: "John Wick: Chapter 2", releaseDate: "2017-02-08" },
      { tmdbId: 458156, title: "John Wick: Chapter 3 - Parabellum", releaseDate: "2019-05-15" },
    ],
  };

  // Unwatched franchise: Part 1 is KEPT, Part 2 is HIDDEN via TMDB database
  assert.equal(
    isCollectionSequelOrWatched(
      { tmdbId: 245891, collectionId: 404609 },
      johnWickCollection,
      { nowMs: now }
    ),
    false
  );
  assert.equal(
    isCollectionSequelOrWatched(
      { tmdbId: 324552, collectionId: 404609 },
      johnWickCollection,
      { nowMs: now }
    ),
    true
  );

  // If user watched ANY entry in the franchise anywhere in their Stremio library (even old ones),
  // Part 1 or prequels are also hidden
  const watchedTitles = new Set([normalizeTitle("John Wick: Chapter 3 - Parabellum")]);
  assert.equal(
    isCollectionSequelOrWatched(
      { tmdbId: 245891, collectionId: 404609 },
      johnWickCollection,
      { watchedNormalizedTitles: watchedTitles, nowMs: now }
    ),
    true
  );
});

test("HTTP end-to-end: multi-user manifest, /discover expansion, creator reasons, preview API, and CORS", async () => {
  catalogCache.clear();
  libraryCache.clear();
  tmdbCache.clear();

  const mockFetch = async (url, opts) => {
    const u = String(url);

    if (u.includes("api.strem.io/api/datastoreGet")) {
      const body = JSON.parse(opts.body);
      assert.deepEqual(body.ids, []);
      assert.equal(body.all, true);
      if (body.authKey === "alice-auth-key") {
        return new Response(
          JSON.stringify({
            result: [
              {
                _id: "tt1375666",
                type: "movie",
                name: "Inception",
                removed: false,
                temp: false,
                state: {
                  lastWatched: "2026-12-17T10:00:00Z",
                  timesWatched: 1,
                  duration: 8880000,
                  timeOffset: 8880000,
                },
              },
              {
                _id: "tt0816692",
                type: "movie",
                name: "Interstellar",
                removed: false,
                temp: false,
                state: {
                  lastWatched: "2026-10-01T10:00:00Z",
                  timesWatched: 1,
                  duration: 10000000,
                  timeOffset: 10000000,
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }

    if (u.includes("/find/tt1375666")) {
      return new Response(
        JSON.stringify({
          movie_results: [
            {
              id: 27205,
              title: "Inception",
              genre_ids: [878, 28, 53],
              vote_average: 8.4,
              vote_count: 35000,
              poster_path: "/inception.jpg",
              release_date: "2010-07-16",
            },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/find/tt0816692")) {
      return new Response(
        JSON.stringify({
          movie_results: [
            {
              id: 157336,
              title: "Interstellar",
              genre_ids: [878, 18, 12],
              vote_average: 8.4,
              vote_count: 34000,
              poster_path: "/interstellar.jpg",
              release_date: "2014-11-07",
            },
          ],
        }),
        { status: 200 }
      );
    }

    // Enriched seed details for Inception & Interstellar
    if (u.includes("/movie/27205?") || u.includes("/movie/157336?")) {
      const isInc = u.includes("/movie/27205");
      return new Response(
        JSON.stringify({
          id: isInc ? 27205 : 157336,
          imdb_id: isInc ? "tt1375666" : "tt0816692",
          title: isInc ? "Inception" : "Interstellar",
          genres: [{ id: 878, name: "Science Fiction" }],
          vote_average: 8.4,
          vote_count: 35000,
          poster_path: "/seed.jpg",
          release_date: isInc ? "2010-07-16" : "2014-11-07",
          original_language: "en",
          production_companies: [{ id: 9996, name: "Syncopy" }],
          keywords: {
            keywords: [
              { id: 4565, name: "time travel" },
              { id: 99999, name: "aftercreditsstinger" },
            ],
          },
          credits: {
            crew: [
              { id: 525, name: "Christopher Nolan", job: "Director" },
              { id: 527, name: "Jonathan Nolan", job: "Screenplay" },
            ],
            cast: [],
          },
        }),
        { status: 200 }
      );
    }

    if (u.includes("/recommendations")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 157336, // Already watched — excluded
              title: "Interstellar",
              genre_ids: [878, 18],
              vote_average: 8.4,
              vote_count: 34000,
              poster_path: "/interstellar.jpg",
              release_date: "2014-11-07",
            },
            {
              id: 329865, // Arrival — unwatched
              title: "Arrival",
              overview: "A linguist works with the military to communicate with aliens.",
              genre_ids: [878, 18],
              vote_average: 7.6,
              vote_count: 17000,
              popularity: 42,
              poster_path: "/arrival.jpg",
              backdrop_path: "/arrival-bg.jpg",
              release_date: "2016-11-11",
              original_language: "en",
            },
          ],
        }),
        { status: 200 }
      );
    }

    // TMDB /discover returns a Nolan film not in /recommendations!
    if (u.includes("/discover/movie")) {
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 1124,
              title: "The Prestige",
              overview: "Two stage magicians engage in competitive one-upmanship.",
              genre_ids: [18, 9648, 878],
              vote_average: 8.2,
              vote_count: 16000,
              popularity: 55,
              poster_path: "/prestige.jpg",
              release_date: "2006-10-19",
              original_language: "en",
            },
          ],
        }),
        { status: 200 }
      );
    }

    if (u.includes("/movie/329865")) {
      return new Response(
        JSON.stringify({
          id: 329865,
          imdb_id: "tt2543164",
          title: "Arrival",
          overview: "A linguist works with the military to communicate with aliens.",
          genres: [
            { id: 878, name: "Science Fiction" },
            { id: 18, name: "Drama" },
          ],
          vote_average: 7.6,
          vote_count: 17000,
          poster_path: "/arrival.jpg",
          backdrop_path: "/arrival-bg.jpg",
          release_date: "2016-11-11",
          runtime: 116,
          keywords: { keywords: [{ id: 4565, name: "time travel" }] },
          credits: { crew: [], cast: [] },
          external_ids: { imdb_id: "tt2543164" },
        }),
        { status: 200 }
      );
    }

    if (u.includes("/movie/1124")) {
      return new Response(
        JSON.stringify({
          id: 1124,
          imdb_id: "tt0482571",
          title: "The Prestige",
          overview: "Two stage magicians engage in competitive one-upmanship.",
          genres: [
            { id: 18, name: "Drama" },
            { id: 9648, name: "Mystery" },
          ],
          vote_average: 8.2,
          vote_count: 16000,
          poster_path: "/prestige.jpg",
          release_date: "2006-10-19",
          runtime: 130,
          keywords: { keywords: [] },
          production_companies: [{ id: 9996, name: "Syncopy" }],
          credits: {
            crew: [
              { id: 525, name: "Christopher Nolan", job: "Director" },
              { id: 527, name: "Jonathan Nolan", job: "Screenplay" },
            ],
            cast: [],
          },
          external_ids: { imdb_id: "tt0482571" },
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };

  const server = http.createServer(createAppHandler({ fetchImpl: mockFetch }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const encRes = await fetch(`${base}/api/config/encode`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({
        authKey: "alice-auth-key",
        tmdbKey: "fake-tmdb-key",
        includeMovies: true,
        includeSeries: false,
      }),
    });
    const encData = await encRes.json();

    // Fetch manifest — Because You Watched row must include Alice's actual #1 movie name + logo URL!
    const manRes = await fetch(`${base}/${encData.token}/manifest.json`);
    assert.equal(manRes.status, 200);
    const manifest = await manRes.json();
    assert.equal(manifest.logo, `${base}/logo.png`);

    const logoRes = await fetch(`${base}/logo.png`);
    assert.equal(logoRes.status, 200);
    assert.equal(logoRes.headers.get("content-type"), "image/png");
    assert.equal(logoRes.headers.get("access-control-allow-origin"), "*");
    const logoBuf = Buffer.from(await logoRes.arrayBuffer());
    assert.equal(logoBuf.subarray(0, 4).toString("hex"), "89504e47");
    const becauseCat = manifest.catalogs.find(
      (c) => c.type === "movie" && c.id === "rec-because"
    );
    assert.equal(becauseCat.name, "Because You Watched Inception");

    const tasteCat = manifest.catalogs.find(
      (c) => c.type === "movie" && c.id === "rec-taste-row"
    );
    assert.ok(tasteCat, "Dynamic micro-genre taste row should be in manifest");
    assert.ok(tasteCat.name.includes("Sci-Fi"), "Micro-genre row should reflect Alice's Sci-Fi taste");

    // Fetch micro-genre taste row catalog
    const tasteRes = await fetch(
      `${base}/${encData.token}/catalog/movie/rec-taste-row.json`
    );
    assert.equal(tasteRes.status, 200);
    const tasteData = await tasteRes.json();
    assert.ok(Array.isArray(tasteData.metas));

    // Fetch catalog — should include Arrival AND The Prestige (discovered via Nolan!)
    const catRes = await fetch(
      `${base}/${encData.token}/catalog/movie/rec-for-you.json`
    );
    assert.equal(catRes.status, 200);
    assert.equal(catRes.headers.get("access-control-allow-origin"), "*");
    assert.ok(String(catRes.headers.get("cache-control") || "").includes("no-store"));
    const cat = await catRes.json();
    assert.equal(cat.cacheMaxAge, 0);

    const ids = cat.metas.map((m) => m.id);
    assert.ok(ids.includes("tt2543164"), "Arrival should be recommended");
    assert.ok(ids.includes("tt0482571"), "The Prestige discovered via director should appear");
    assert.ok(!ids.includes("tt0816692"), "Watched Interstellar must be excluded");

    const prestige = cat.metas.find((m) => m.id === "tt0482571");
    assert.ok(prestige.description.includes("Directed by Christopher Nolan"));

    const arrival = cat.metas.find((m) => m.id === "tt2543164");
    assert.ok(arrival.description.includes("Themes: time travel"));

    // Preview API surfaces topCreators & topThemes
    const prevRes = await fetch(`${base}/api/preview`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({
        authKey: "alice-auth-key",
        tmdbKey: "fake-tmdb-key",
        includeMovies: true,
        includeSeries: false,
      }),
    });
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json();
    assert.ok(preview.topCreators.includes("Christopher Nolan"));
    assert.ok(preview.topStudios.includes("Syncopy"));
    assert.ok(preview.topThemes.includes("time travel"));
    assert.ok(!preview.topThemes.includes("aftercreditsstinger"));
    assert.ok(preview.calculation.mlSummary);
    assert.equal(preview.calculation.mlSummary.modelLoaded, true);
    assert.equal(preview.calculation.mlSummary.matchedCount, 2);
    assert.ok(Array.isArray(preview.calculation.movieSeeds));
    assert.ok(preview.calculation.movieSeeds.length > 0);
    assert.ok(preview.calculation.movieTaste.genres.length > 0);
    assert.ok(preview.calculation.movieBreakdown.length > 0);
    assert.ok(preview.calculation.movieBreakdown[0].breakdown.rawSignal > 0);
    assert.ok(preview.calculation.movieBreakdown[0].deepBreakdown.deepScore > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("recommendFromMlModel splits multi-taste libraries into spherical clusters, penalizes dropped movies, and respects exclusions", () => {
  // Synthetic 4-dim unit-ish Int8 model:
  // Cluster A (Sci-Fi): [120, 10, 0, 0]
  // Cluster B (Anime):  [0, 10, 120, 0]
  // Dropped (Horror):   [0, 0, 0, 120]
  const rawVecs = [
    [120, 10, 0, 0], // 0: watched Sci-Fi 1
    [118, 15, 0, 0], // 1: watched Sci-Fi 2
    [122, 5, 0, 0], // 2: watched Sci-Fi 3
    [119, 12, 0, 0], // 3: watched Sci-Fi 4
    [0, 10, 120, 0], // 4: watched Anime 1
    [0, 15, 118, 0], // 5: watched Anime 2
    [0, 5, 122, 0], // 6: watched Anime 3
    [0, 12, 119, 0], // 7: watched Anime 4
    [120, 8, 0, 0], // 8: UNSEEN Sci-Fi candidate (should rank high!)
    [0, 8, 120, 0], // 9: UNSEEN Anime candidate (should rank high!)
    [0, 0, 0, 120], // 10: dropped Horror seed
    [25, 0, 0, 115], // 11: UNSEEN Horror-leaning candidate (should be pushed down!)
    [120, 8, 0, 0], // 12: EXCLUDED Sci-Fi candidate
  ];
  const dims = 4;
  const count = rawVecs.length;
  const vectors = new Int8Array(count * dims);
  const norms = new Float32Array(count);
  const tmdbIds = [];
  const imdbIds = [];
  const counts = [];
  const means = [];
  const tmdbToIdx = new Map();
  const imdbToIdx = new Map();

  for (let i = 0; i < count; i++) {
    let sq = 0;
    for (let d = 0; d < dims; d++) {
      vectors[i * dims + d] = rawVecs[i][d];
      sq += rawVecs[i][d] * rawVecs[i][d];
    }
    norms[i] = Math.sqrt(sq);
    const tid = 1000 + i;
    const iid = `tt000${1000 + i}`;
    tmdbIds.push(tid);
    imdbIds.push(iid);
    counts.push(i === 8 ? 5000 : 800);
    means.push(4.1);
    tmdbToIdx.set(tid, i);
    imdbToIdx.set(iid, i);
  }

  const miniModel = {
    dims,
    count,
    dataset: "SyntheticTest",
    tmdbIds,
    imdbIds,
    counts,
    means,
    vectors,
    norms,
    tmdbToIdx,
    imdbToIdx,
  };

  const positiveSeeds = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
    imdbId: imdbIds[i],
    name: i < 4 ? `SciFi ${i}` : `Anime ${i}`,
    seedWeight: 1.0,
  }));
  const droppedSeeds = [{ imdbId: imdbIds[10], name: "Dropped Horror", recency: 1.0 }];

  const res = recommendFromMlModel(positiveSeeds, droppedSeeds, {
    excludedImdbIds: new Set([imdbIds[12]]),
    model: miniModel,
  });

  assert.equal(res.modelLoaded, true);
  assert.equal(res.matchedCount, 8);
  assert.equal(res.clusters.length, 2);

  const ids = res.candidates.map((c) => c.tmdbId);
  assert.ok(ids.includes(1008), "Unseen Sci-Fi match must be discovered");
  assert.ok(ids.includes(1009), "Unseen Anime match must be discovered");
  assert.ok(!ids.includes(1012), "Excluded IMDb candidate must be hidden");
  assert.ok(!ids.includes(1011), "Horror movie aligned with dropped centroid must be suppressed");

  // Hidden gems mode filters out mega-popular item 1008 (mlCount=5000) while keeping 1009 (mlCount=800)
  const gemsRes = recommendFromMlModel(positiveSeeds, droppedSeeds, {
    excludedImdbIds: new Set([imdbIds[12]]),
    mode: CATALOG_IDS.HIDDEN_GEMS,
    model: miniModel,
  });
  const gemIds = gemsRes.candidates.map((c) => c.tmdbId);
  assert.ok(!gemIds.includes(1008));
  assert.ok(gemIds.includes(1009));
});

test("bundled SpecRDLAE-MART v4 model (RDLAE top-56 + Spectral-96 + compiled LightGBM LambdaMART) loads and scores cleanly", () => {
  const model = loadMlModel();
  const ranker = loadLgbmRanker();
  assert.ok(model, "Bundled model/movielens_svd.{bin,json} must load");
  assert.ok(ranker, "Bundled compiled model/lgbm_ranker.json must load");
  assert.equal(model.dims, 96);
  assert.equal(model.hasEase, true, "Bundled RDLAE top-56 sparse graph must load");
  assert.equal(model.hasLgbm, true, "Compiled LightGBM LambdaMART forest must load");
  assert.ok(model.count >= 16000, `Expected >= 16000 movies, got ${model.count}`);
  assert.ok(ranker.numTrees >= 20);

  // Latent similarity check: Inception (27205) closer to The Prestige (1124) than Spirited Away (129)
  const simPrestige = getLatentMovieSimilarity(27205, 1124, model);
  const simSpirited = getLatentMovieSimilarity(27205, 129, model);
  assert.ok(simPrestige > 0.6, `Expected Inception-Prestige latent sim > 0.6, got ${simPrestige}`);
  assert.ok(simPrestige > simSpirited + 0.25);

  const seeds = [
    { imdbId: "tt0317248", name: "City of God", seedWeight: 1.4, lastWatchedMs: 1700000100000 },
    { imdbId: "tt0364569", name: "Oldboy", seedWeight: 1.1, lastWatchedMs: 1700000200000 },
    { imdbId: "tt6751668", name: "Parasite", seedWeight: 1.3, lastWatchedMs: 1700000300000 },
    { imdbId: "tt0245429", name: "Spirited Away", seedWeight: 1.5, lastWatchedMs: 1700000400000 },
    { imdbId: "tt2013293", name: "The Wind Rises", seedWeight: 1.2, lastWatchedMs: 1700000500000 },
    { imdbId: "tt0347149", name: "Howl's Moving Castle", seedWeight: 1.2, lastWatchedMs: 1700000600000 },
    { imdbId: "tt1375666", name: "Inception", seedWeight: 1.4, lastWatchedMs: 1700000700000 },
    { imdbId: "tt0816692", name: "Interstellar", seedWeight: 1.1, lastWatchedMs: 1700000800000 },
  ];
  const watchedImdb = new Set(seeds.map((s) => s.imdbId));
  const out = recommendFromMlModel(seeds, [], { excludedImdbIds: watchedImdb, topK: 20 });

  assert.equal(out.modelLoaded, true);
  assert.equal(out.hasEase, true);
  assert.equal(out.hasLgbm, true);
  assert.equal(out.matchedCount, 8);
  assert.ok(out.clusters.length >= 2);
  assert.ok(out.candidates.length >= 15);
  assert.ok(out.candidates[0].lgbmMargin !== null, "Top pick must have LightGBM LambdaMART score");
  assert.ok(out.candidates[0].easeNorm > 0.2);
  for (const c of out.candidates) {
    assert.ok(!watchedImdb.has(c.imdbId), `Watched movie ${c.imdbId} must not be recommended`);
  }
});

test("Layer 2 signals: writers, studios/networks, languages, boilerplate keyword stripping, and cross-media transfer", async () => {
  tmdbCache.clear();
  const tmdb = createTmdbClient("fake-key", async () =>
    new Response(
      JSON.stringify({
        id: 555,
        imdb_id: "tt0555555",
        name: "Ghibli Test Series",
        genres: [{ id: 16, name: "Animation" }],
        vote_average: 8.5,
        vote_count: 1000,
        original_language: "ja",
        networks: [{ id: 88, name: "HBO" }],
        production_companies: [
          { id: 174, name: "Warner Bros. Pictures" }, // mega-distributor -> filtered out!
          { id: 10342, name: "Studio Ghibli" },
        ],
        keywords: {
          results: [
            { id: 1, name: "based on manga" }, // boilerplate -> stripped
            { id: 2, name: "sequel" }, // boilerplate -> stripped, sets isSequelOrRecapKeyword
            { id: 3, name: "coming of age" }, // genuine theme -> kept
          ],
        },
        credits: {
          crew: [
            { id: 701, name: "Hayao Miyazaki", job: "Director" },
            { id: 702, name: "Charlie Kaufman", job: "Screenplay" },
          ],
          cast: [],
        },
      }),
      { status: 200 }
    )
  );

  const enriched = await tmdb.getDetailsWithExternalIds(555, "series");
  assert.equal(enriched.isSequelOrRecapKeyword, true);
  assert.deepEqual(enriched.keywords, [{ id: 3, name: "coming of age" }]);
  assert.deepEqual(enriched.writers, [{ id: 702, name: "Charlie Kaufman" }]);
  assert.deepEqual(
    enriched.studios.map((s) => s.name),
    ["HBO", "Studio Ghibli"]
  );
  assert.equal(isObviousSequelOrRecap(enriched, { hasCollectionData: true }), true);

  // Cross-media transfer from series -> movie taste profile (25% weight for themes, studios, languages)
  const movieProfile = buildTasteProfile(
    [
      {
        seedWeight: 1.0,
        tmdb: {
          genreIds: [18],
          originalLanguage: "en",
          keywords: [{ id: 10, name: "heist" }],
          directors: [],
          writers: [{ id: 702, name: "Charlie Kaufman" }],
          studios: [{ id: 41077, name: "A24" }],
          topCast: [],
        },
      },
    ],
    "movie",
    [],
    [
      {
        seedWeight: 1.2,
        tmdb: {
          originalLanguage: "ja",
          keywords: [{ id: 3, name: "coming of age" }],
          studios: [{ id: 10342, name: "Studio Ghibli" }],
        },
      },
    ]
  );

  assert.ok(movieProfile.studioWeights.has(41077), "Direct movie studio must be weighted");
  assert.ok(movieProfile.studioWeights.has(10342), "Cross-media series studio must transfer");
  assert.ok(movieProfile.keywordWeights.has(3), "Cross-media series theme must transfer");
  assert.ok(movieProfile.languageWeights.has("ja"), "Cross-media language must transfer");
  assert.ok(movieProfile.writerWeights.has(702), "Writer affinity must be tracked");

  // Language multiplier: watched language ("ja") beats unwatched non-English ("fr")
  const langCands = new Map([
    [
      201,
      {
        item: {
          tmdbId: 201,
          title: "Japanese Film",
          genreIds: [18],
          voteAverage: 7.8,
          voteCount: 2000,
          popularity: 30,
          posterPath: "/jp.jpg",
          releaseDate: "2020-01-01",
          year: 2020,
          originalLanguage: "ja",
        },
        rawSignal: 1.0,
        seedTitles: new Set(["Seed"]),
      },
    ],
    [
      202,
      {
        item: {
          tmdbId: 202,
          title: "Unwatched Language Film",
          genreIds: [18],
          voteAverage: 7.8,
          voteCount: 2000,
          popularity: 30,
          posterPath: "/fr.jpg",
          releaseDate: "2020-01-01",
          year: 2020,
          originalLanguage: "fr",
        },
        rawSignal: 1.0,
        seedTitles: new Set(["Seed"]),
      },
    ],
  ]);

  const langScored = scoreCandidates(langCands, movieProfile, {
    stremioType: "movie",
    nowMs: Date.parse("2026-12-19T00:00:00Z"),
  });
  assert.equal(langScored[0].item.tmdbId, 201);
  assert.ok(langScored[0].breakdown.langMultiplier > 1.0);
  assert.equal(langScored[1].breakdown.langMultiplier, 0.78);

  // Writer + Studio bonuses apply in deepRerankAndDiversify
  const reranked = deepRerankAndDiversify(
    [
      {
        score: 1.0,
        seedTitles: ["Seed"],
        reasons: [],
        details: {
          tmdbId: 301,
          imdbId: "tt0000301",
          title: "Plain Drama",
          genreIds: [18],
          directors: [],
          writers: [],
          studios: [],
          topCast: [],
          keywords: [],
        },
      },
      {
        score: 0.9,
        seedTitles: ["Seed"],
        reasons: [],
        details: {
          tmdbId: 302,
          imdbId: "tt0000302",
          title: "A24 Kaufman Film",
          genreIds: [18],
          directors: [],
          writers: [{ id: 702, name: "Charlie Kaufman" }],
          studios: [{ id: 41077, name: "A24" }],
          topCast: [],
          keywords: [],
        },
      },
    ],
    movieProfile,
    { diversifyResults: false, hideSequels: false, limit: 5 }
  );
  assert.equal(reranked[0].details.tmdbId, 302);
  assert.ok(reranked[0].deepBreakdown.writerBonus > 0);
  assert.ok(reranked[0].deepBreakdown.studioBonus > 0);
  assert.deepEqual(reranked[0].matchedStudios, ["A24"]);
});

test("v2 accuracy signals: plot synopsis TF-IDF, TV binge depth, reciprocal 2-hop boost, and cluster-balanced MMR", () => {
  // 1. TV series season:episode binge depth works even on external players (overallTimeWatched === 0)
  const now = Date.parse("2026-12-19T00:00:00Z");
  const tvLib = [
    {
      _id: "tt0903747",
      type: "series",
      name: "Breaking Bad",
      removed: true,
      temp: true,
      state: {
        lastWatched: "2026-12-18T10:00:00Z",
        video_id: "tt0903747:5:14", // Season 5 Ep 14 via external player!
        overallTimeWatched: 0,
        timesWatched: 0,
      },
    },
    {
      _id: "tt8888888",
      type: "series",
      name: "Dropped Pilot",
      removed: true,
      temp: true,
      state: {
        lastWatched: "2026-12-18T10:00:00Z",
        video_id: "tt8888888:1:1",
        overallTimeWatched: 6 * 60 * 1000, // 6 min watched then abandoned
        timesWatched: 0,
      },
    },
  ];
  const analyzedTv = analyzeStremioLibrary(tvLib, now);
  const bb = analyzedTv.seedsByType.series.find((s) => s.imdbId === "tt0903747");
  assert.ok(bb, "Multi-season external-player series must be captured as watched seed");
  assert.equal(bb.status, "watched");
  assert.ok(bb.engagement >= 1.35, `Expected strong binge engagement >= 1.35, got ${bb.engagement}`);
  assert.equal(analyzedTv.droppedByType.series.length, 1);
  assert.equal(analyzedTv.droppedByType.series[0].imdbId, "tt8888888");

  // 2. Plot synopsis TF-IDF semantic similarity
  const seeds = [
    {
      seedWeight: 1.5,
      tmdb: {
        overview:
          "Corporate employees undergo surgical memory severance separating workplace conspiracy memories from personal identity.",
        keywords: [{ id: 1, name: "memory loss" }, { id: 2, name: "dystopian corporation" }],
      },
    },
  ];
  const dropped = [
    {
      recency: 1.0,
      tmdb: {
        overview: "A suburban baker enters a cheerful holiday cupcake wedding competition.",
        keywords: [{ id: 9, name: "baking" }],
      },
    },
  ];
  const matchCand = {
    tmdbId: 901,
    title: "Memory Conspiracy",
    overview:
      "A programmer uncovers a sinister corporate memory manipulation conspiracy eroding his personal identity.",
    genreIds: [878, 53],
    voteAverage: 8.0,
    voteCount: 1500,
    popularity: 40,
    posterPath: "/m.jpg",
    releaseDate: "2024-05-01",
    year: 2024,
    originalLanguage: "en",
  };
  const mismatchCand = {
    tmdbId: 902,
    title: "Holiday Bakery",
    overview: "A cheerful baker competes in a suburban cupcake wedding festival.",
    genreIds: [878, 53],
    voteAverage: 8.0,
    voteCount: 1500,
    popularity: 40,
    posterPath: "/b.jpg",
    releaseDate: "2024-05-01",
    year: 2024,
    originalLanguage: "en",
  };

  const synModel = buildSynopsisModel(seeds, dropped, [matchCand, mismatchCand]);
  const sMatch = synModel.scoreItem(matchCand);
  const sMismatch = synModel.scoreItem(mismatchCand);
  assert.ok(sMatch.posSim > 0.25, `Expected strong synopsis similarity > 0.25, got ${sMatch.posSim}`);
  assert.ok(sMismatch.negSim > 0.2, `Expected dropped synopsis penalty > 0.2, got ${sMismatch.negSim}`);

  // 3. ScoreCandidates applies both synopsisMultiplier & 2-hop reciprocalBoost
  const profile = buildTasteProfile(
    [{ seedWeight: 1.5, tmdb: { genreIds: [878, 53], originalLanguage: "en" } }],
    "movie"
  );
  const cands = new Map([
    [
      901,
      {
        item: matchCand,
        rawSignal: 1.0,
        reciprocalHits: 1,
        seedTitles: new Set(["Severance"]),
      },
    ],
    [
      902,
      {
        item: mismatchCand,
        rawSignal: 1.0,
        reciprocalHits: 0,
        seedTitles: new Set(["Severance"]),
      },
    ],
  ]);
  const ranked = scoreCandidates(cands, profile, {
    stremioType: "movie",
    synopsisModel: synModel,
    nowMs: now,
  });
  assert.equal(ranked[0].item.tmdbId, 901);
  assert.ok(ranked[0].breakdown.synopsisMultiplier > 1.08);
  assert.equal(ranked[0].breakdown.reciprocalBoost, 1.14);
  assert.ok(ranked[1].breakdown.synopsisMultiplier < 1.0);

  // 4. Cluster-balanced MMR stops one ML cluster from dominating 3 consecutive slots
  const clusterItems = [
    { score: 1.0, clusterIdx: 0, seedTitles: [], reasons: [], details: { tmdbId: 500001, imdbId: "tt5000001", title: "C0-A", genreIds: [18], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.99, clusterIdx: 0, seedTitles: [], reasons: [], details: { tmdbId: 500002, imdbId: "tt5000002", title: "C0-B", genreIds: [28], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.98, clusterIdx: 0, seedTitles: [], reasons: [], details: { tmdbId: 500003, imdbId: "tt5000003", title: "C0-C", genreIds: [35], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.96, clusterIdx: 1, seedTitles: [], reasons: [], details: { tmdbId: 500004, imdbId: "tt5000004", title: "C1-A", genreIds: [16], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
  ];
  const balanced = deepRerankAndDiversify(clusterItems, profile, {
    stremioType: "movie",
    diversifyResults: true,
    hideSequels: false,
    limit: 4,
  });
  // After C0-A and C0-B fill the first two slots, C1-A is promoted to #3 before C0-C!
  assert.equal(balanced[2].details.tmdbId, 500004);
});

test("security hardening: CSP/Referrer headers, same-origin /api/*, Host sanitization, and zero TMDB key leakage", async () => {
  // 1. tmdbFetch network error must never expose api_key in error string
  await assert.rejects(
    () =>
      tmdbFetch(
        "/movie/1",
        "SUPER_SECRET_TMDB_V3_KEY_999",
        {},
        async (url) => {
          throw new Error(`Fetch failed for ${url}`);
        },
        { retries: 0 }
      ),
    (err) => {
      assert.ok(!String(err.message).includes("SUPER_SECRET_TMDB_V3_KEY_999"));
      return true;
    }
  );

  const server = http.createServer(createAppHandler());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 2. /configure sends Referrer-Policy, X-Frame-Options, nosniff, COOP, CORP, HSTS (on HTTPS), strict CSP with zero Google Fonts
    const htmlRes = await fetch(`${base}/configure`, {
      headers: { "x-forwarded-proto": "https" },
    });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
    assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(htmlRes.headers.get("cross-origin-opener-policy"), "same-origin-allow-popups");
    assert.equal(htmlRes.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.ok(String(htmlRes.headers.get("strict-transport-security") || "").includes("max-age="));
    const csp = String(htmlRes.headers.get("content-security-policy") || "");
    assert.ok(csp.includes("frame-ancestors 'none'"));
    assert.ok(!csp.includes("fonts.googleapis.com"), "CSP must not allow external Google Fonts");
    assert.ok(!csp.includes("fonts.gstatic.com"), "CSP must not allow external Google Fonts");
    const htmlBody = await htmlRes.text();
    assert.ok(!htmlBody.includes("fonts.googleapis.com"), "HTML must not embed Google Fonts");
    assert.ok(htmlBody.includes("history.replaceState"), "UI must strip /{token}/configure from address bar");
    assert.ok(htmlBody.includes('type="password" class="mono" id="manualAuthKey"'), "Manual AuthKey must use type=password");

    // 3. /api/config/encode and /api/preview block cross-origin, cross-site Sec-Fetch-Site, AND missing-Origin requests
    const evilEncode = await fetch(`${base}/api/config/encode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ authKey: "abc", tmdbKey: "xyz" }),
    });
    assert.equal(evilEncode.status, 403);
    assert.equal(evilEncode.headers.get("access-control-allow-origin"), null);
    assert.equal(evilEncode.headers.get("cross-origin-resource-policy"), "same-origin");

    const noOriginEncode = await fetch(`${base}/api/config/encode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authKey: "abc", tmdbKey: "xyz" }),
    });
    assert.equal(noOriginEncode.status, 403, "Missing Origin/Referer on POST /api/* must be rejected");

    const crossSitePreview = await fetch(`${base}/api/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: base,
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ authKey: "abc", tmdbKey: "xyz" }),
    });
    assert.equal(crossSitePreview.status, 403);

    const evilPreview = await fetch(`${base}/api/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ authKey: "abc", tmdbKey: "xyz" }),
    });
    assert.equal(evilPreview.status, 403);
    assert.equal(evilPreview.headers.get("access-control-allow-origin"), null);

    // 4. Forged x-forwarded-proto / x-forwarded-host cannot inject javascript: URLs
    const forgedRes = await fetch(`${base}/api/config/encode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://localhost:7000",
        "x-forwarded-proto": "javascript",
        "x-forwarded-host": "evil.com/path?x=1",
      },
      body: JSON.stringify({ authKey: "abc", tmdbKey: "xyz" }),
    });
    assert.equal(forgedRes.status, 200);
    const forged = await forgedRes.json();
    assert.ok(forged.manifestUrl.startsWith("https://localhost:7000/"));
    assert.ok(!forged.manifestUrl.includes("javascript:"));
    assert.ok(!forged.manifestUrl.includes("evil.com"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Letterboxd RSS integration: strict username validation, XML parsing, 5-star boost, <=2-star negative override, and fail-open", async () => {
  // 1. Strict SSRF-safe username normalization
  assert.equal(normalizeLetterboxdUsername("Alice_Film"), "alice_film");
  assert.equal(normalizeLetterboxdUsername("@Alice_Film"), "alice_film");
  assert.equal(normalizeLetterboxdUsername("https://letterboxd.com/Alice_Film/films/"), "alice_film");
  assert.equal(normalizeLetterboxdUsername("https://evil.com/alice"), "");
  assert.equal(normalizeLetterboxdUsername("../admin"), "");
  assert.equal(normalizeLetterboxdUsername("user?foo=bar"), "");

  // 2. Parse official Letterboxd RSS XML with native <tmdb:movieId> & <letterboxd:memberRating>
  const sampleXml = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0" xmlns:letterboxd="https://letterboxd.com" xmlns:tmdb="https://themoviedb.org">
    <channel>
      <item>
        <title>Parasite, 2019 - ★★★★★</title>
        <letterboxd:filmTitle>Parasite</letterboxd:filmTitle>
        <letterboxd:filmYear>2019</letterboxd:filmYear>
        <letterboxd:watchedDate>2026-12-18</letterboxd:watchedDate>
        <letterboxd:memberRating>5.0</letterboxd:memberRating>
        <letterboxd:memberLike>Yes</letterboxd:memberLike>
        <letterboxd:rewatch>Yes</letterboxd:rewatch>
        <tmdb:movieId>496243</tmdb:movieId>
      </item>
      <item>
        <title>Terrible Action Movie, 2024 - ★½</title>
        <letterboxd:filmTitle>Terrible Action Movie</letterboxd:filmTitle>
        <letterboxd:filmYear>2024</letterboxd:filmYear>
        <letterboxd:watchedDate>2026-12-17</letterboxd:watchedDate>
        <letterboxd:memberRating>1.5</letterboxd:memberRating>
        <letterboxd:memberLike>No</letterboxd:memberLike>
        <tmdb:movieId>777777</tmdb:movieId>
      </item>
      <item>
        <title>A User List Entry Without Movie ID</title>
      </item>
    </channel>
  </rss>`;

  const parsed = parseLetterboxdRssXml(sampleXml);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].tmdbId, 496243);
  assert.equal(parsed[0].rating, 5.0);
  assert.equal(parsed[0].liked, true);
  assert.equal(parsed[0].rewatch, true);
  assert.equal(parsed[1].tmdbId, 777777);
  assert.equal(parsed[1].rating, 1.5);

  // 3. Merge into Stremio history:
  //    - 5-star Parasite (never played on Stremio) becomes top positive seed + excluded
  //    - 1.5-star Terrible Action Movie (watched in Stremio!) gets demoted to dropped/negative!
  const now = Date.parse("2026-12-19T00:00:00Z");
  const stremioAnalyzed = analyzeStremioLibrary(
    [
      {
        _id: "tt7777777",
        type: "movie",
        name: "Terrible Action Movie",
        state: {
          lastWatched: "2026-12-17T10:00:00Z",
          timesWatched: 1,
          duration: 7200000,
          timeOffset: 7200000,
        },
      },
    ],
    now
  );
  assert.equal(stremioAnalyzed.seedsByType.movie.length, 1);

  const merged = mergeLetterboxdIntoHistory(stremioAnalyzed, parsed, now);
  assert.ok(merged.excludedTmdbIds.has(496243));
  assert.ok(merged.excludedTmdbIds.has(777777));
  assert.equal(merged.seedsByType.movie[0].tmdbId, 496243);
  assert.ok(merged.seedsByType.movie[0].seedWeight > 2.2);
  assert.equal(
    merged.seedsByType.movie.find((s) => s.name === "Terrible Action Movie"),
    undefined,
    "Low-rated 1.5-star Letterboxd film must be removed from positive seeds"
  );
  assert.ok(
    merged.droppedByType.movie.some((d) => d.tmdbId === 777777),
    "Low-rated 1.5-star Letterboxd film must enter negative signals"
  );
  assert.equal(merged.stats.letterboxdCount, 2);
  assert.equal(merged.stats.letterboxdDislikedCount, 1);

  // 4. Fail-open when Letterboxd returns 404 or network fails
  const empty404 = await fetchLetterboxdRss("nonexistent_user_xyz", {
    fetchImpl: async () => new Response("Not Found", { status: 404 }),
  });
  assert.deepEqual(empty404, []);
});

test("v4 providers: official IMDb binary lookup, offline Fribb anime map, AniList GraphQL relations, optional Trakt & proportional MMR", async () => {
  // 1. Official IMDb binary search lookup (0 API calls)
  const imdbDb = loadImdbRatingsDb();
  assert.ok(imdbDb && imdbDb.count >= 150000);
  const incImdb = getImdbRating("tt1375666");
  assert.ok(incImdb && incImdb.rating >= 8.5 && incImdb.votes >= 2000000);
  const bbImdb = getImdbRating("tt0903747");
  assert.ok(bbImdb && bbImdb.rating >= 9.0 && bbImdb.votes >= 2000000);
  assert.equal(getImdbRating("tt999999999"), null);

  // 2. Offline Fribb/anime-lists IMDb <-> AniList <-> TMDB mapping
  const aot = lookupAnimeByImdbOrTmdb("tt2560140", null, "series");
  assert.ok(aot && aot.primaryAnilistId === 16498, `Expected AoT S1 AniList 16498, got ${JSON.stringify(aot)}`);
  assert.ok(aot.allAnilistIds.length >= 3, "AoT should map multiple seasons under tt2560140");
  const reverse = lookupCanonicalByAnilistId(16498);
  assert.equal(reverse.imdbId, "tt2560140");
  assert.equal(reverse.type, "series");

  // 3. AniList batched GraphQL recommendations + exact SUMMARY/SEQUEL franchise blocking
  anilistCache.clear();
  const alMap = await fetchAnilistBatch([16498], {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: {
            m0: {
              id: 16498,
              format: "TV",
              averageScore: 85,
              popularity: 700000,
              relations: {
                edges: [
                  { relationType: "SUMMARY", node: { id: 20691, type: "ANIME", format: "MOVIE" } },
                  { relationType: "SEQUEL", node: { id: 20958, type: "ANIME", format: "TV" } },
                ],
              },
              recommendations: {
                nodes: [
                  {
                    rating: 180,
                    mediaRecommendation: {
                      id: 101348,
                      format: "TV",
                      averageScore: 87,
                      popularity: 350000,
                      title: { english: "Vinland Saga", romaji: "Vinland Saga" },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 }
      ),
  });
  const aotData = alMap.get(16498);
  assert.ok(aotData);
  assert.equal(aotData.recommendations[0].anilistId, 101348);
  assert.equal(aotData.recommendations[0].votes, 180);
  const blocked = new Set(aotData.relatedFranchiseIds.map((r) => r.anilistId));
  assert.equal(
    isAnilistFranchiseBlocked({ anilistId: 20691, title: "AoT Recap Movie" }, "movie", blocked),
    true
  );

  // 4. Optional Trakt /related client & Neural BGE fallback
  traktCache.clear();
  const traktRes = await fetchTraktRelated("tt0903747", "series", {
    clientId: "test-trakt-id",
    fetchImpl: async () =>
      new Response(
        JSON.stringify([{ title: "Better Call Saul", year: 2015, ids: { imdb: "tt3032476", tmdb: 60059 } }]),
        { status: 200 }
      ),
  });
  assert.equal(traktRes.length, 1);
  assert.equal(traktRes[0].tmdbId, 60059);

  const semFallback = await buildSemanticPlotModel([], [], [], "movie");
  assert.equal(semFallback.mode, "tfidf");

  // 5. Optional Dedicated Anime Row in manifest (off by default, on when includeAnimeRow=true)
  const defaultMan = buildManifest({ includeMovies: true, includeSeries: true, includeAnimeRow: false });
  assert.equal(defaultMan.catalogs.some((c) => c.id === CATALOG_IDS.ANIME), false);
  const animeMan = buildManifest({ includeMovies: true, includeSeries: true, includeAnimeRow: true });
  assert.equal(animeMan.catalogs.filter((c) => c.id === CATALOG_IDS.ANIME).length, 2);

  // 6. Proportional anime/live-action domain balancing in MMR (30% anime user shouldn't get 4 consecutive anime!)
  const mixedProfile = {
    animeRatio: 0.25,
    genreWeights: new Map(),
    directorWeights: new Map(),
    writerWeights: new Map(),
    studioWeights: new Map(),
    castWeights: new Map(),
    keywordWeights: new Map(),
    negativeKeywordWeights: new Map(),
    watchedCollectionIds: new Set(),
    watchedFranchisePrefixes: new Set(),
  };
  const mixedPool = [
    { score: 1.0, isAnime: true, seedTitles: [], reasons: [], details: { tmdbId: 600001, imdbId: "tt6000001", title: "Anime 1", genreIds: [16], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.99, isAnime: true, seedTitles: [], reasons: [], details: { tmdbId: 600002, imdbId: "tt6000002", title: "Anime 2", genreIds: [28], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.98, isAnime: true, seedTitles: [], reasons: [], details: { tmdbId: 600003, imdbId: "tt6000003", title: "Anime 3", genreIds: [14], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.94, isAnime: false, seedTitles: [], reasons: [], details: { tmdbId: 600004, imdbId: "tt6000004", title: "Live Action 1", genreIds: [878], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
    { score: 0.93, isAnime: false, seedTitles: [], reasons: [], details: { tmdbId: 600005, imdbId: "tt6000005", title: "Live Action 2", genreIds: [80], directors: [], writers: [], studios: [], topCast: [], keywords: [] } },
  ];
  const balancedMixed = deepRerankAndDiversify(mixedPool, mixedProfile, {
    stremioType: "movie",
    mode: CATALOG_IDS.FOR_YOU,
    diversifyResults: true,
    hideSequels: false,
    limit: 5,
  });
  // Live-action picks get pulled up into top 4 instead of 3 straight anime crowding out live-action
  const top4LiveCount = balancedMixed.slice(0, 4).filter((x) => !x.isAnime).length;
  assert.ok(top4LiveCount >= 2, `Expected >=2 live-action picks in top 4 for 25% anime user, got ${top4LiveCount}`);
});

test("bug-fix regressions: AniList partial 404, no negative error caching, high minRating ML cap, and cold-start filters", async () => {
  // 1. AniList HTTP 404 with partial data still recovers valid anime in the batch
  anilistCache.clear();
  const partialMap = await fetchAnilistBatch([16498, 99999999], {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: {
            m0: {
              id: 16498,
              format: "TV",
              averageScore: 85,
              popularity: 700000,
              relations: { edges: [] },
              recommendations: {
                nodes: [
                  {
                    rating: 120,
                    mediaRecommendation: {
                      id: 101348,
                      format: "TV",
                      averageScore: 87,
                      popularity: 350000,
                      title: { english: "Vinland Saga" },
                    },
                  },
                ],
              },
            },
            m1: null,
          },
          errors: [{ message: "Not Found", status: 404 }],
        }),
        { status: 404 }
      ),
  });
  assert.ok(partialMap.has(16498), "Valid AniList entry must survive HTTP 404 partial batch error");
  assert.equal(partialMap.has(99999999), false);

  // 2. Transient 500s on Stremio Likes, Trakt, and Letterboxd must NOT poison cache
  likesKeyCache.clear();
  likesCache.clear();
  let likesCalls = 0;
  const firstLikes = await fetchStremioLikes("transient-user-key", {
    fetchImpl: async () => {
      likesCalls++;
      return new Response("Server Error", { status: 500 });
    },
  });
  assert.deepEqual(firstLikes.loved.movie, []);
  const secondLikes = await fetchStremioLikes("transient-user-key", {
    fetchImpl: async (url) => {
      likesCalls++;
      if (String(url).includes("/getAddonKey")) {
        return new Response(JSON.stringify({ key: "recovered-key" }), { status: 200 });
      }
      if (String(url).includes("stremio-loved-movie")) {
        return new Response(JSON.stringify({ metas: [{ id: "tt1375666", name: "Inception" }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ metas: [] }), { status: 200 });
    },
  });
  assert.equal(secondLikes.loved.movie.length, 1, "Likes must recover immediately after transient 500");
  assert.ok(likesCalls > 2);

  traktCache.clear();
  const trakt500 = await fetchTraktRelated("tt1375666", "movie", {
    clientId: "test-key",
    fetchImpl: async () => new Response("Rate limited", { status: 429 }),
  });
  assert.deepEqual(trakt500, []);
  const traktRecovered = await fetchTraktRelated("tt1375666", "movie", {
    clientId: "test-key",
    fetchImpl: async () =>
      new Response(JSON.stringify([{ title: "Interstellar", year: 2014, ids: { imdb: "tt0816692", tmdb: 157336 } }]), {
        status: 200,
      }),
  });
  assert.equal(traktRecovered.length, 1, "Trakt must not cache 429 error for 12h");

  letterboxdCache.clear();
  const lb500 = await fetchLetterboxdRss("transient_lb_user", {
    fetchImpl: async () => new Response("Error", { status: 503 }),
  });
  assert.deepEqual(lb500, []);
  const lbOk = await fetchLetterboxdRss("transient_lb_user", {
    fetchImpl: async () =>
      new Response(
        `<rss><channel><item><letterboxd:filmTitle>Arrival</letterboxd:filmTitle><tmdb:movieId>329865</tmdb:movieId></item></channel></rss>`,
        { status: 200 }
      ),
  });
  assert.equal(lbOk.length, 1, "Letterboxd must not cache 503 error");

  // 3. High minRating=9.0 must not starve SpecRDLAE-MART MovieLens retrieval
  const highRatOut = recommendFromMlModel(
    [{ tmdbId: 27205, name: "Inception", seedWeight: 1.5, lastWatchedMs: Date.now() }],
    [],
    { minRating: 9.0, topK: 10 }
  );
  assert.ok(highRatOut.candidates.length >= 5, `Expected >=5 ML candidates even at minRating=9.0, got ${highRatOut.candidates.length}`);

  // 4. Cold-start fallback respects includeAnime=false and minRating
  catalogCache.clear();
  libraryCache.clear();
  tmdbCache.clear();
  const cold = await computeRecommendationsForType(
    {
      authKey: "brand-new-empty-user",
      tmdbKey: "fake-key",
      includeAnime: false,
      hideUnreleased: true,
      minRating: 7.5,
      seedCount: 10,
    },
    "movie",
    {
      bypassCache: true,
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("datastoreGet")) return new Response(JSON.stringify({ result: [] }), { status: 200 });
        if (u.includes("/trending/movie/week")) {
          return new Response(
            JSON.stringify({
              results: [
                { id: 1, title: "Anime Hit", genre_ids: [16], original_language: "ja", vote_average: 8.5, vote_count: 500, poster_path: "/a.jpg", release_date: "2024-01-01" },
                { id: 2, title: "Low Rated", genre_ids: [28], original_language: "en", vote_average: 5.5, vote_count: 500, poster_path: "/b.jpg", release_date: "2024-01-01" },
                { id: 3, title: "Great Drama", genre_ids: [18], original_language: "en", vote_average: 8.1, vote_count: 500, poster_path: "/c.jpg", release_date: "2024-01-01" },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
    }
  );
  assert.deepEqual(
    cold.scored.map((s) => s.item.tmdbId),
    [3],
    "Cold-start fallback must exclude anime when includeAnime=false and filter by minRating"
  );
});
