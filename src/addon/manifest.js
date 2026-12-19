import { CATALOG_IDS } from "../engine/scoring.js";
import { MOVIE_GENRES, SERIES_GENRES } from "../providers/tmdb.js";

const GENRES_BY_TYPE = {
  movie: Object.values(MOVIE_GENRES),
  series: Object.values(SERIES_GENRES),
};

const SKIP_EXTRA = [{ name: "skip", isRequired: false }];

function buildCatalogsForType(type, config, { topTitle, tasteRowName }) {
  const genreList = GENRES_BY_TYPE[type];
  const genreAndSkip = [
    { name: "genre", options: genreList, isRequired: false },
    { name: "skip", isRequired: false },
  ];

  const rows = [
    {
      type,
      id: CATALOG_IDS.FOR_YOU,
      name: "Recommended For You",
      extra: genreAndSkip,
    },
  ];

  if (config.includeTasteRow) {
    rows.push({
      type,
      id: CATALOG_IDS.TASTE_ROW,
      name: tasteRowName || "Your Top Genre Picks",
      extra: SKIP_EXTRA,
    });
  }
  if (config.includeHiddenGems) {
    rows.push({
      type,
      id: CATALOG_IDS.HIDDEN_GEMS,
      name: "Hidden Gems For You",
      extra: genreAndSkip,
    });
  }
  if (config.includeBecauseYouWatched) {
    rows.push({
      type,
      id: CATALOG_IDS.BECAUSE_YOU_WATCHED,
      name: topTitle ? `Because You Watched ${topTitle}` : "Because You Watched",
      extra: SKIP_EXTRA,
    });
  }
  if (config.includeAnimeRow) {
    rows.push({
      type,
      id: CATALOG_IDS.ANIME,
      name: type === "movie" ? "Anime Movies For You" : "Anime Series For You",
      extra: SKIP_EXTRA,
    });
  }

  return rows;
}

export function buildManifest(
  config,
  {
    configured = true,
    logoUrl = null,
    topMovieTitle = null,
    topSeriesTitle = null,
    movieTasteRowName = null,
    seriesTasteRowName = null,
  } = {}
) {
  const catalogs = [];
  const types = [];

  if (config.includeMovies) {
    types.push("movie");
    catalogs.push(
      ...buildCatalogsForType("movie", config, {
        topTitle: topMovieTitle,
        tasteRowName: movieTasteRowName,
      })
    );
  }
  if (config.includeSeries) {
    types.push("series");
    catalogs.push(
      ...buildCatalogsForType("series", config, {
        topTitle: topSeriesTitle,
        tasteRowName: seriesTasteRowName,
      })
    );
  }

  const manifest = {
    id: "community.stremio.recommender",
    version: "2.1.1",
    name: "TasteMatch Recommendations",
    description:
      "Movie, series, and anime recommendations powered by MovieLens 32M SpecRDLAE-MART, AniList, IMDb ratings, and TMDB.",
    resources: ["catalog"],
    types: types.length > 0 ? types : ["movie", "series"],
    catalogs,
    idPrefixes: ["tt"],
    behaviorHints: {
      configurable: true,
      configurationRequired: !configured,
    },
  };
  if (logoUrl) manifest.logo = logoUrl;
  return manifest;
}
