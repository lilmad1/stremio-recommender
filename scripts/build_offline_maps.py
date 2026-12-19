#!/usr/bin/env python3
"""
Builds two compact, zero-cost offline lookup artifacts for TasteMatch v4:

  1. model/imdb_ratings.bin (~1.3 MB):
     Downloaded from official IMDb non-commercial datasets
     (https://datasets.imdbws.com/title.ratings.tsv.gz). Keeps all titles with
     >= 400 IMDb votes, sorted by numeric IMDb ID for O(log N) binary search
     (<0.001ms lookup, 0 runtime API calls).

  2. model/anime_id_map.json (~450 KB):
     Downloaded from MIT-licensed Fribb/anime-lists
     (https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json).
     Maps AniList ID <-> IMDb ID <-> TMDB ID + media type (movie/series)
     for zero-search-call AniList integration and accurate anime detection.

Usage:
  uv run --with certifi python scripts/build_offline_maps.py
"""

import gzip
import json
import os
import ssl
import struct
import time
import urllib.request
from pathlib import Path

import certifi

IMDB_RATINGS_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz"
ANIME_LIST_URL = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json"
MIN_IMDB_VOTES = 400

REPO_ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = REPO_ROOT / "model"


def fetch_bytes(url):
    ctx = ssl.create_default_context(cafile=certifi.where())
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "TasteMatch-Builder/4.0 (+https://github.com/lilmad1/stremio-recommender)"},
    )
    with urllib.request.urlopen(req, context=ctx, timeout=60) as resp:
        return resp.read()


def build_imdb_ratings_bin():
    print(f"Downloading official IMDb ratings from {IMDB_RATINGS_URL}...", flush=True)
    t0 = time.time()
    gz_bytes = fetch_bytes(IMDB_RATINGS_URL)
    print(f"Downloaded {len(gz_bytes) / 1e6:.2f} MB in {time.time() - t0:.1f}s", flush=True)

    rows = []
    raw_text = gzip.decompress(gz_bytes).decode("utf-8", errors="replace")
    lines = raw_text.splitlines()
    for line in lines[1:]:
        parts = line.split("\t")
        if len(parts) < 3:
            continue
        tconst, avg_s, votes_s = parts[0], parts[1], parts[2]
        if not tconst.startswith("tt"):
            continue
        try:
            votes = int(votes_s)
            if votes < MIN_IMDB_VOTES:
                continue
            imdb_num = int(tconst[2:])
            if imdb_num <= 0 or imdb_num > 0xFFFFFFFF:
                continue
            rating10 = max(1, min(100, int(round(float(avg_s) * 10.0))))
            rows.append((imdb_num, min(votes, 0xFFFFFFFF), rating10))
        except ValueError:
            continue

    rows.sort(key=lambda r: r[0])
    count = len(rows)

    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    out_path = MODEL_DIR / "imdb_ratings.bin"
    with open(out_path, "wb") as f:
        f.write(struct.pack("<4sII", b"IMDB", 1, count))
        f.write(struct.pack(f"<{count}I", *(r[0] for r in rows)))
        f.write(struct.pack(f"<{count}I", *(r[1] for r in rows)))
        f.write(bytes(r[2] for r in rows))

    kb = out_path.stat().st_size / 1024.0
    print(f"Exported {count:,} IMDb titles (>= {MIN_IMDB_VOTES} votes) -> {out_path.name} ({kb:.1f} KB)", flush=True)

    # Sanity check a few famous IMDb IDs
    sample = {r[0]: (r[2] / 10.0, r[1]) for r in rows if r[0] in (1375666, 245429, 903747, 2560140, 317248)}
    for num, (rat, v) in sorted(sample.items()):
        print(f"  tt{num:07d}: {rat:.1f} ({v:,} votes)", flush=True)


def build_anime_id_map():
    print(f"\nDownloading Fribb/anime-lists map from {ANIME_LIST_URL}...", flush=True)
    t0 = time.time()
    raw_bytes = fetch_bytes(ANIME_LIST_URL)
    data = json.loads(raw_bytes.decode("utf-8"))
    print(f"Downloaded {len(data):,} raw anime records in {time.time() - t0:.1f}s", flush=True)

    anilist_ids = []
    imdb_ids = []
    tmdb_ids = []
    media_types = []  # 0 = series, 1 = movie
    is_season_one = []  # 1 = primary/season 1, 0 = sequel season
    seen_al = set()

    for rec in data:
        al_id = rec.get("anilist_id")
        if not isinstance(al_id, int) or al_id <= 0 or al_id in seen_al:
            continue

        imdb_raw = rec.get("imdb_id")
        if isinstance(imdb_raw, list):
            imdb_raw = imdb_raw[0] if imdb_raw else ""
        imdb_id = ""
        if isinstance(imdb_raw, str):
            s = imdb_raw.strip().lower()
            if s.startswith("tt") and s[2:].isdigit():
                imdb_id = s

        tmdb_raw = rec.get("themoviedb_id")
        tmdb_id = 0
        tmdb_kind = None
        if isinstance(tmdb_raw, dict):
            if isinstance(tmdb_raw.get("movie"), int) and tmdb_raw["movie"] > 0:
                tmdb_id = tmdb_raw["movie"]
                tmdb_kind = "movie"
            elif isinstance(tmdb_raw.get("tv"), int) and tmdb_raw["tv"] > 0:
                tmdb_id = tmdb_raw["tv"]
                tmdb_kind = "series"
        elif isinstance(tmdb_raw, int) and tmdb_raw > 0:
            tmdb_id = tmdb_raw
        elif isinstance(tmdb_raw, str) and tmdb_raw.isdigit():
            tmdb_id = int(tmdb_raw)

        if not imdb_id and not tmdb_id:
            continue

        rec_type = str(rec.get("type") or "").upper()
        is_movie = 1 if (tmdb_kind == "movie" or (tmdb_kind is None and rec_type == "MOVIE")) else 0

        season_info = rec.get("season")
        s1 = 1
        if isinstance(season_info, dict):
            tmdb_s = season_info.get("tmdb") or season_info.get("tvdb")
            if isinstance(tmdb_s, int) and tmdb_s > 1:
                s1 = 0

        seen_al.add(al_id)
        anilist_ids.append(al_id)
        imdb_ids.append(imdb_id)
        tmdb_ids.append(tmdb_id)
        media_types.append(is_movie)
        is_season_one.append(s1)

    payload = {
        "version": 1,
        "source": "Fribb/anime-lists (MIT)",
        "count": len(anilist_ids),
        "a": anilist_ids,
        "i": imdb_ids,
        "t": tmdb_ids,
        "m": media_types,
        "s": is_season_one,
    }

    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    out_path = MODEL_DIR / "anime_id_map.json"
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, separators=(",", ":"))

    kb = out_path.stat().st_size / 1024.0
    print(f"Exported {len(anilist_ids):,} mapped anime entries -> {out_path.name} ({kb:.1f} KB)", flush=True)


if __name__ == "__main__":
    build_imdb_ratings_bin()
    build_anime_id_map()
