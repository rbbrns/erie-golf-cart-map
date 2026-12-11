#!/usr/bin/env python3
"""
Fetch ALL non-sidewalk trails + wide (>=8 ft) concrete multi-use sidewalks from
Town of Erie GIS Layer 23 (no 6,000-record truncation) AND OpenStreetMap
cycleway/path/footway trails in Erie, CO for trail connectivity auditing.
"""

import json
import os
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "data", "raw")
os.makedirs(RAW_DIR, exist_ok=True)

HEADERS = {"User-Agent": "ErieGolfCartMap/1.0 (trail-audit)"}
LAYER_23 = "https://eags.erieco.gov/arcgis/rest/services/OpenData/FeatureServer/23"
BBOX = (39.995, -105.098, 40.095, -104.975)


def http_get_json(url, timeout=60):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_post_json(url, data_dict, timeout=90):
    body = urllib.parse.urlencode(data_dict).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=HEADERS, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_all_erie_trails():
    print("1. Fetching ALL non-sidewalk trails + wide (>=8 ft) multi-use paths from Erie GIS Layer 23...")
    where = "TRAIL_TYPE_ER <> 'SIDEWALK' OR TRAIL_TYPE_ER IS NULL OR WIDTH >= 8"
    features = []
    offset = 0
    batch = 1500
    while True:
        params = urllib.parse.urlencode(
            {
                "where": where,
                "outFields": "*",
                "outSR": "4326",
                "f": "geojson",
                "resultOffset": offset,
                "resultRecordCount": batch,
            }
        )
        chunk = http_get_json(f"{LAYER_23}/query?{params}", timeout=60)
        feats = chunk.get("features", [])
        features.extend(feats)
        print(f"   Downloaded {len(features)} trail features (batch {len(feats)})...")
        if len(feats) < batch:
            break
        offset += batch

    out_path = os.path.join(RAW_DIR, "erie_gis_trails_all.geojson")
    with open(out_path, "w") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f)
    print(f"   -> Saved {len(features)} complete Erie GIS trail features to {out_path}")


def fetch_osm_trails():
    print("2. Fetching OpenStreetMap cycleways, paths, and named trails in Erie, CO...")
    s, w, n, e = BBOX
    query = f"""[out:json][timeout:60];
(
  way["highway"~"^(cycleway|path|bridleway)$"]({s},{w},{n},{e});
  way["highway"="footway"]["footway"!~"^(sidewalk|crossing)$"]({s},{w},{n},{e});
  way["highway"="footway"]["bridge"]({s},{w},{n},{e});
  way["highway"="footway"]["tunnel"]({s},{w},{n},{e});
  way["highway"="footway"]["crossing"]({s},{w},{n},{e});
);
out body;
>;
out skel qt;"""

    endpoints = [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
        "https://lz4.overpass-api.de/api/interpreter",
    ]
    for ep in endpoints:
        try:
            print(f"   Querying {ep} ...")
            data = http_post_json(ep, {"data": query}, timeout=75)
            out_path = os.path.join(RAW_DIR, "erie_osm_trails.json")
            with open(out_path, "w") as f:
                json.dump(data, f)
            print(f"   -> Saved {len(data.get('elements', []))} OSM trail elements to {out_path}")
            return
        except Exception as exc:
            print(f"   Failed {ep}: {exc}")
    print("   Warning: OSM trail fetch failed; audit will proceed using complete Erie GIS trails.")


if __name__ == "__main__":
    fetch_all_erie_trails()
    fetch_osm_trails()
    print("Done!")
