#!/usr/bin/env python3
"""
Fetch official Town of Erie GIS layers from eags.erieco.gov and OpenStreetMap
road speed limits, traffic signals, and stop signs for Erie, Colorado.
"""

import json
import os
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "data", "raw")
os.makedirs(RAW_DIR, exist_ok=True)

HEADERS = {"User-Agent": "ErieGolfCartMap/1.0 (local-nav-tool)"}
BASE_ERIE = "https://eags.erieco.gov/arcgis/rest/services/OpenData/FeatureServer"

# Tight bounding box around Erie, CO (US-287 to I-25, SH-7 to CR-12)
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


def download_arcgis_layer(layer_id, filename, where="1=1", max_records=20000):
    url = f"{BASE_ERIE}/{layer_id}"
    info = http_get_json(f"{url}?f=json", timeout=30)
    name = info.get("name", f"layer_{layer_id}")
    fields = [fld["name"] for fld in info.get("fields", [])]
    print(f"   Layer {layer_id} ({name}): fields = {fields}")

    features = []
    offset = 0
    batch = min(info.get("maxRecordCount", 1000) or 1000, 2000)
    while len(features) < max_records:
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
        chunk = http_get_json(f"{url}/query?{params}", timeout=60)
        feats = chunk.get("features", [])
        features.extend(feats)
        if len(feats) < batch:
            break
        offset += batch

    out_path = os.path.join(RAW_DIR, filename)
    with open(out_path, "w") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f)
    print(f"   -> Saved {len(features)} features to {out_path}")
    return features


def fetch_erie_gis():
    print("1. Downloading official Town of Erie GIS layers...")
    download_arcgis_layer(4, "erie_gis_streets.geojson")
    download_arcgis_layer(6, "erie_gis_boundary.geojson")
    download_arcgis_layer(1, "erie_gis_parks.geojson")
    download_arcgis_layer(5, "erie_gis_subdivisions.geojson")
    download_arcgis_layer(18, "erie_gis_schools.geojson")
    # Trails only (skip individual residential sidewalks if huge; check first)
    try:
        download_arcgis_layer(23, "erie_gis_trails.geojson", max_records=6000)
    except Exception as e:
        print(f"   Warning downloading trails layer 23: {e}")


def fetch_osm_overpass():
    print("2. Fetching OpenStreetMap roads, speed limits, and signals for Erie, CO...")
    s, w, n, e = BBOX
    # Fast, focused Overpass query for drivable roads + signals + stops
    query = f"""[out:json][timeout:60];
(
  way["highway"~"^(motorway|motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link|unclassified|residential|living_street|road)$"]({s},{w},{n},{e});
  node["highway"~"^(traffic_signals|stop)$"]({s},{w},{n},{e});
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
            elements = data.get("elements", [])
            print(f"   -> Received {len(elements)} OSM elements")
            out_path = os.path.join(RAW_DIR, "erie_osm.json")
            with open(out_path, "w") as f:
                json.dump(data, f)
            print(f"   -> Saved OSM data to {out_path}")
            return
        except Exception as exc:
            print(f"   Failed {ep}: {exc}")
    print("   Warning: OSM Overpass failed on all endpoints; proceeding with Erie GIS data.")


if __name__ == "__main__":
    fetch_erie_gis()
    fetch_osm_overpass()
    print("All fetches complete!")
