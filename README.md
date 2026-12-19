# stremio-recommender

A Stremio catalog addon that recommends movies, series, and anime based on your Stremio watch history. Runs on Node.js 18+ with no npm packages, no database, and no paid APIs.

[![Configure & Install](https://img.shields.io/badge/Stremio-Configure_%26_Install-7b5cff?style=for-the-badge)](https://stremio-recommender-snowy.vercel.app/configure)

## Install

1. Click **Configure & Install** above or open [stremio-recommender-snowy.vercel.app/configure](https://stremio-recommender-snowy.vercel.app/configure).
2. Click **Sign in with Stremio & Install** (or **Install in Stremio Web**). Official `link.stremio.com` opens so you can approve on Stremio's own site without entering a password here. Optional toggles, Letterboxd RSS, a custom TMDB key, and manual AuthKey entry live under **Advanced**.
3. Once you click **Link**, the page sends you straight to Stremio to finish installing. After installing on PC, phone, or Stremio Web, Stremio syncs the addon to your other devices.

Your watch history stays tied to your own Stremio account and never mixes with anyone else's.

## What it adds to Stremio

- `Recommended For You` for movies and series (supports Discover genre filters and pagination)
- `<Top Genres> For You` (named from your top genres, like `Sci-Fi & Thriller For You`)
- `Hidden Gems For You` (higher-rated picks with lower mainstream popularity)
- `Because You Watched <Title>` (named after your most recent or most watched movie and series)
- `Anime Movies For You` and `Anime Series For You` (optional, off by default under **Advanced**; otherwise anime mixes into your main rows in proportion to how much anime you watch)

Every item resolves to an IMDb ID (`tt...`), so clicking a poster works normally with Cinemeta and your stream addons. Secondary rows avoid repeating your top `Recommended For You` slots, and titles already in your library or watch history stay hidden.

## How recommendations work

### Movie ML engine (`SpecRDLAE-MART`)

For movies, the addon runs a two-stage model trained on 32 million ratings, 2 million community tags (GroupLens MovieLens 32M), and official IMDb ratings across 17,489 movies (~5.14 MB packed in `model/`):

1. Stage 1A builds a relaxed-diagonal denoising item-item graph (`RDLAE`, Moon et al., SIGIR 2023, `p=0.25`, `xi=0.25`, top-56 neighbors). At runtime it tracks full-library matches, recent-8 drift, last-3 session streak, 2-hop `RDLAE^2` graph diffusion, multi-seed hit count, and repulsion from dropped or low-rated titles.
2. Stage 1B builds 96-dimension spectral low-pass embeddings fused with 10,591 cleaned community tags (inspired by `GF-CF` and `BSPM`) and splits your watch history into up to 4 taste clusters using spherical k-means.
3. Stage 2 feeds 21 runtime features into a 96-tree LightGBM `LambdaMART` ranker (`model/lgbm_ranker.json`, 60 KB) trained directly on `NDCG@20` and evaluated in pure JavaScript in under half a millisecond.

Strict chronological hold-out benchmark on 1,500 untouched test users (predicting each user's latest 20% watches rated 4.0+ with zero future leakage):

| Model | Recall@20 | NDCG@20 |
| --- | --- | --- |
| `EASE^R` (Steck, WWW 2019) | 0.1666 | 0.1358 |
| `EDLAE` (Steck, NeurIPS 2020) | 0.1683 | 0.1376 |
| `RDLAE` (Moon et al., SIGIR 2023) | 0.1684 | 0.1376 |
| `GF-CF / BSPM` Spectral-96 + Tags | 0.1369 | 0.1114 |
| Linear Hybrid (Stage-1 RDLAE + Spectral + 2-hop) | 0.1700 | 0.1409 |
| `SpecRDLAE-MART` (this repo) | **0.2114** | **0.1759** |

That is a +29.5% NDCG@20 gain over `EASE^R` and +27.8% over both `EDLAE` and `RDLAE` on the same test split.

### Multi-expert retrieval, anime, and calibration

1. Watch seeds blend about 60% recent watches (45-day half-life) and 40% all-time highest-engagement favorites. Series progress checks both watch time and Stremio's `season:episode` marker so external-player binges count. Titles marked **Love** or **Like** on `likes.stremio.com` get extra weight even if you never streamed them inside Stremio.
2. Entering a public Letterboxd username reads Letterboxd's RSS feed (`letterboxd.com/<username>/rss/`) with native TMDB IDs and star ratings. Films rated 4 to 5 stars or hearted boost your profile, films rated 2 stars or lower act as negative signals, and logged films are hidden.
3. Titles you start and drop early (under ~22% for movies or ~20 minutes on episode 1 for series) act as soft negative signals without penalizing genres you clearly enjoy elsewhere.
4. Anime seeds resolve offline to AniList IDs using a bundled `Fribb/anime-lists` table (8,303 entries in `model/anime_id_map.json`). The addon queries AniList GraphQL in one batched request for community recommendations and exact franchise relations (`SEQUEL`, `PREQUEL`, `SUMMARY`, `PARENT`, `SIDE_STORY`, `ALTERNATIVE`, `SPIN_OFF`) so recap films and later seasons stay blocked. Noisy TMDB `/similar` calls are skipped for anime seeds.
5. For TV series and post-2023 releases, the addon pulls TMDB `/recommendations`, runs a 2-hop walk with reciprocal verification, and expands via `/discover` on your top themes, directors, creative studios (filtering out generic mega-distributors), and TV networks. Optional free Trakt `/related` hooks in automatically if `TRAKT_CLIENT_ID` is set.
6. Quality scores blend bundled official IMDb Bayesian ratings (198,837 titles in `model/imdb_ratings.bin`, 65% weight) with TMDB Bayesian ratings (35% weight) to curb small-sample rating inflation. Plot similarity runs with local TF-IDF by default, or upgrades automatically to free Cloudflare Workers AI `@cf/baai/bge-small-en-v1.5` embeddings if Cloudflare env vars are configured.
7. Same-franchise sequels and recaps are hidden using TMDB's `/collection` database and AniList's relation graph (toggleable). Unreleased titles stay hidden, and final ordering runs MMR diversification with ML cluster balance and proportional anime/live-action spacing. You can inspect every cluster and score multiplier inside **Preview Picks** on `/configure`.

## Privacy

- No password form exists on the site or backend. Sign-in uses Stremio's `link.stremio.com` device-linking flow (the same flow Stremio TV uses), and `/configure` loads no external fonts, cookies, or analytics scripts.
- Your session key is sent only to Stremio's own servers (`api.strem.io` for watch history and `likes.stremio.com` for Loved/Liked titles). Metadata providers (TMDB, AniList, Trakt, Cloudflare AI) only ever receive public movie, series, or anime IDs.
- No database is used. Watch history and credentials are never stored permanently on the server.
- Each user's session key is encrypted with AES-256-GCM using a `scrypt`-derived key (`enc2.`) inside their manifest URL when `APP_SECRET` is set, and opening `/{token}/configure` strips the token from the browser address bar on load.
- Personal libraries, likes, and generated catalogs stay in process RAM only and are never written to external Redis. If Upstash Redis is configured, it caches only public metadata (TMDB, AniList, Trakt, and plot embeddings).
- `/api/*` endpoints require same-origin `Origin`/`Sec-Fetch-Site` headers and per-IP rate limiting. `/configure` sets strict CSP, HSTS (over HTTPS), COOP, CORP, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`.
- Treat your personal generated manifest URL like a private key and never share it in screenshots or public chats. Because Stremio's addon protocol places that encrypted token in request URLs (which hosting platforms log by default), self-hosting your own copy is the best option if you want zero reliance on a shared host.
- You can revoke access anytime by uninstalling the addon and signing out of Stremio sessions (or changing your Stremio password).

## Self-hosting

Needs Node.js 18+ with no `npm install` step.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Flilmad1%2Fstremio-recommender&env=TMDB_API_KEY,APP_SECRET&envDescription=Free%20TMDB%20API%20key%20and%20a%20random%20APP_SECRET%20to%20encrypt%20user%20manifest%20URLs.&envLink=https%3A%2F%2Fwww.themoviedb.org%2Fsettings%2Fapi)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/lilmad1/stremio-recommender)

```bash
cp .env.example .env
npm start
# http://localhost:7000/configure
```

Run tests:

```bash
npm test
```

### Rebuilding offline maps and ML models

All model artifacts are committed under `model/` (~7.1 MB total), so Python is not needed to run or deploy the addon. To rebuild everything from scratch with `uv`:

```bash
# 1. Build official IMDb ratings table (198k titles) + Fribb anime ID map (8.3k entries)
uv run --with certifi python scripts/build_offline_maps.py

# 2. Benchmark papers and train SpecRDLAE-MART (RDLAE + Spectral-96 + LightGBM LambdaMART)
uv run --with numpy --with scipy --with pandas --with lightgbm --with certifi python scripts/train_spec_rdlae_mart.py
```

### Environment variables

| Variable | Required | Notes |
| --- | --- | --- |
| `TMDB_API_KEY` | Recommended | Free TMDB v3 API key or v4 read token from [themoviedb.org/settings/api](https://www.themoviedb.org/settings/api). Lets visitors skip entering a key. |
| `APP_SECRET` | Recommended | Random string used to encrypt each user's Stremio `authKey` inside their manifest URL with AES-256-GCM. |
| `TRAKT_CLIENT_ID` | Optional | Free Trakt OAuth app Client ID (no user login needed). Adds Trakt `/related` collaborative signals for TV series and recent movies. |
| `CLOUDFLARE_ACCOUNT_ID` | Optional | Free Cloudflare account ID for Workers AI `@cf/baai/bge-small-en-v1.5` neural plot embeddings (10,000 neurons/day free). Falls back to TF-IDF if omitted. |
| `CLOUDFLARE_API_TOKEN` | Optional | Cloudflare API token with Workers AI Read permission. |
| `UPSTASH_REDIS_REST_URL` | Optional | Upstash Redis REST URL for shared public metadata caching across serverless cold starts (also reads Vercel's `KV_REST_API_URL`). |
| `UPSTASH_REDIS_REST_TOKEN` | Optional | Upstash Redis REST token (or `KV_REST_API_TOKEN`). Falls back to in-memory caching if omitted. |
| `PORT` | Optional | Server port for local runs, Docker, or Render. Defaults to `7000`. |
| `STREMIO_AUTH_KEY` | Optional | Single-user shortcut so `/manifest.json` works without a config token in the URL. |

### Docker

```bash
docker build -t stremio-recommender .
docker run -d \
  -p 7000:7000 \
  -e TMDB_API_KEY="your_tmdb_key" \
  -e APP_SECRET="your_random_secret" \
  --name stremio-recommender \
  stremio-recommender
```

## Data & License

Code is licensed under MIT.

Movie collaborative-filtering models in `model/` were trained on the GroupLens MovieLens 32M dataset for non-commercial open-source use (not endorsed by or affiliated with GroupLens Research or the University of Minnesota):

> F. Maxwell Harper and Joseph A. Konstan. 2015. The MovieLens Datasets: History and Context. *ACM Transactions on Interactive Intelligent Systems (TiiS)* 5, 4: 19:1-19:19.

Rating calibration uses official non-commercial IMDb datasets (`datasets.imdbws.com`). Information courtesy of IMDb (https://www.imdb.com). Used with permission.

This product uses the TMDB API but is not endorsed or certified by TMDB. Anime recommendations and franchise relations come from the public AniList GraphQL API, and offline anime ID mapping comes from [Fribb/anime-lists](https://github.com/Fribb/anime-lists) (MIT).
