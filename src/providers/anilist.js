import { anilistCache } from "../utils/cache.js";
import { createTimeoutSignal } from "../utils/concurrency.js";

const ANILIST_GRAPHQL_URL = "https://graphql.anilist.co";

const FRANCHISE_RELATION_TYPES = new Set([
  "SEQUEL",
  "PREQUEL",
  "SUMMARY",
  "PARENT",
  "SIDE_STORY",
  "ALTERNATIVE",
  "SPIN_OFF",
]);

/**
 * Batches up to 6 AniList media IDs into ONE single free public GraphQL request
 * (no API key required!) to retrieve:
 *   - Community-voted anime recommendations (sorted by rating votes)
 *   - Exact anime franchise relations (SEQUEL, PREQUEL, SUMMARY, PARENT, SIDE_STORY)
 * Fails open gracefully on network/rate-limit errors so Stremio catalogs never break.
 */
export async function fetchAnilistBatch(
  anilistIds = [],
  { fetchImpl = fetch, timeoutMs = 4500 } = {}
) {
  const uniqueIds = [
    ...new Set(
      (anilistIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isInteger(id) && id > 0)
    ),
  ].slice(0, 6);

  const out = new Map();
  if (uniqueIds.length === 0) return out;

  const missing = [];
  for (const id of uniqueIds) {
    const cached = await anilistCache.getAsync(`media:v1:${id}`, { fetchImpl });
    if (cached !== undefined) {
      out.set(id, cached);
    } else {
      missing.push(id);
    }
  }

  if (missing.length === 0) return out;

  // Build aliased GraphQL query for all missing IDs in ONE HTTP call
  const fields = missing
    .map(
      (id, idx) => `
      m${idx}: Media(id: ${id}, type: ANIME) {
        id
        format
        averageScore
        popularity
        relations {
          edges {
            relationType
            node {
              id
              type
              format
            }
          }
        }
        recommendations(sort: RATING_DESC, perPage: 16) {
          nodes {
            rating
            mediaRecommendation {
              id
              format
              averageScore
              popularity
              title { english romaji }
            }
          }
        }
      }`
    )
    .join("\n");

  const query = `query { ${fields} }`;

  try {
    const res = await fetchImpl(ANILIST_GRAPHQL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ query }),
      signal: createTimeoutSignal(timeoutMs),
    });

    // AniList GraphQL returns HTTP 404 with valid partial json.data if 1 of 6 aliased IDs is missing
    if (!res.ok && res.status !== 404) return out;
    const json = await res.json().catch(() => null);
    const data = json?.data;
    if (!data || typeof data !== "object") return out;

    for (let idx = 0; idx < missing.length; idx++) {
      const id = missing[idx];
      const media = data[`m${idx}`];
      if (!media || !media.id) continue;

      const relatedFranchiseIds = [];
      for (const edge of media.relations?.edges || []) {
        if (
          edge?.node?.id &&
          edge.node.type === "ANIME" &&
          FRANCHISE_RELATION_TYPES.has(edge.relationType)
        ) {
          relatedFranchiseIds.push({
            anilistId: Number(edge.node.id),
            relationType: edge.relationType,
            format: edge.node.format || "",
          });
        }
      }

      const recommendations = [];
      for (const node of media.recommendations?.nodes || []) {
        const rec = node?.mediaRecommendation;
        if (!rec || !rec.id) continue;
        const votes = Number(node.rating || 0);
        if (votes <= 0) continue;
        recommendations.push({
          anilistId: Number(rec.id),
          votes,
          format: rec.format || "",
          averageScore: Number(rec.averageScore || 0),
          popularity: Number(rec.popularity || 0),
          title: rec.title?.english || rec.title?.romaji || "",
        });
      }

      const parsed = {
        id: Number(media.id),
        format: media.format || "",
        averageScore: Number(media.averageScore || 0),
        popularity: Number(media.popularity || 0),
        relatedFranchiseIds,
        recommendations,
      };

      out.set(id, parsed);
      await anilistCache.setAsync(`media:v1:${id}`, parsed, 24 * 60 * 60 * 1000, {
        fetchImpl,
      });
    }
  } catch {
    // Fail open cleanly
  }

  return out;
}
