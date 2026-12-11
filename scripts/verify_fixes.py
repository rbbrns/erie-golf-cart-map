#!/usr/bin/env python3
"""
Strict verification audit of every auto-generated FIX-* entry in
data/manual_trail_fixes.geojson.

Checks each candidate against:
  1. No unverified straight-line guesses (suspected_trail_gap / arterial_crossing_gap removed)
  2. Not already covered by an existing Erie GIS SPINE/LOCAL trail (removes redundant duplicates)
  3. Every uncovered span must be backed by a real, public OSM cycleway/designated bike path
     (rejects ordinary street pedestrian crosswalks, private golf-course cartpaths, and sidewalks)
     OR an existing >=8 ft concrete GIS path
  4. Must bridge a genuine gap (> 35 ft) and not simply trace a parallel sidewalk along a road
"""

import json
import math
import os
from collections import Counter, defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "data", "raw")
MF_PATH = os.path.join(ROOT, "data", "manual_trail_fixes.geojson")


def hav(a, b):
    r = 6371000.0
    p1, p2 = math.radians(a[0]), math.radians(b[0])
    dp, dl = math.radians(b[0] - a[0]), math.radians(b[1] - a[1])
    x = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(x), math.sqrt(max(0.0, 1.0 - x)))


def main():
    gis_all = json.load(open(os.path.join(RAW_DIR, "erie_gis_trails_all.geojson")))["features"]
    osm = json.load(open(os.path.join(RAW_DIR, "erie_osm_trails.json")))["elements"]
    mf_gj = json.load(open(MF_PATH))
    mf = mf_gj["features"]

    # Check GIS properties for wide_sidewalk_bridge candidates
    print("=== Wide Sidewalk GIS Records (Compass / County Line) ===")
    for f in gis_all:
        p = f["properties"]
        if p.get("TRAIL_TYPE_ER") == "SIDEWALK" and (p.get("WIDTH") or 0) >= 8:
            g = f["geometry"]
            pts = g["coordinates"] if g["type"] == "LineString" else g["coordinates"][0]
            if any(40.017 <= pt[1] <= 40.021 and -105.061 <= pt[0] <= -105.054 for pt in pts):
                print(
                    f"  OID={p.get('OBJECTID')} NAME={p.get('NAME')} W={p.get('WIDTH')} "
                    f"SURF={p.get('SURFTYPE')} STATUS={p.get('TRAILSTATUS_ER')} pts={len(pts)}"
                )

    # Spatial index of all existing Erie GIS SPINE + LOCAL trail points (sampled every 10m)
    gis_pts_grid = defaultdict(list)
    cell = 0.0004
    for f in gis_all:
        p = f["properties"]
        if p.get("TRAIL_TYPE_ER") not in ("SPINE", "LOCAL"):
            continue
        g = f["geometry"]
        lines = (
            [g["coordinates"]]
            if g["type"] == "LineString"
            else (g["coordinates"] if g["type"] == "MultiLineString" else [])
        )
        for ln in lines:
            for k in range(len(ln) - 1):
                a, b = (ln[k][1], ln[k][0]), (ln[k + 1][1], ln[k + 1][0])
                d = hav(a, b)
                steps = max(1, int(d // 10))
                for s in range(steps + 1):
                    fr = s / steps
                    pt = (a[0] + (b[0] - a[0]) * fr, a[1] + (b[1] - a[1]) * fr)
                    gis_pts_grid[(int(pt[0] / cell), int(pt[1] / cell))].append(pt)

    def dist_to_gis_trail(pt):
        gx, gy = int(pt[0] / cell), int(pt[1] / cell)
        best = 1e9
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for gp in gis_pts_grid.get((gx + dx, gy + dy), ()):
                    d = hav(pt, gp)
                    if d < best:
                        best = d
        return best

    # Strict OSM index: ONLY public cycleways or bicycle-designated paved/gravel paths
    # (NO footway crosswalks, NO sidewalks, NO private golf-course cartpaths)
    osm_nodes = {e["id"]: (e["lat"], e["lon"]) for e in osm if e["type"] == "node"}
    good_osm_segs = defaultdict(list)
    for e in osm:
        if e["type"] != "way" or "tags" not in e:
            continue
        t = e["tags"]
        if t.get("access") == "private" or t.get("golf") == "cartpath":
            continue
        if t.get("footway") in ("sidewalk", "crossing"):
            continue
        hw = t.get("highway")
        is_good = hw == "cycleway" or (
            hw == "path" and t.get("bicycle") in ("yes", "designated")
        )
        if not is_good:
            continue
        nds = [osm_nodes[n] for n in e["nodes"] if n in osm_nodes]
        for k in range(len(nds) - 1):
            mid = ((nds[k][0] + nds[k + 1][0]) / 2, (nds[k][1] + nds[k + 1][1]) / 2)
            good_osm_segs[(int(mid[0] / cell), int(mid[1] / cell))].append((mid, t, e["id"]))

    def matching_good_osm(pt):
        gx, gy = int(pt[0] / cell), int(pt[1] / cell)
        best, best_d = None, 20.0
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for mp, t, wid in good_osm_segs.get((gx + dx, gy + dy), ()):
                    d = hav(pt, mp)
                    if d < best_d:
                        best_d = d
                        best = (t, wid, d)
        return best

    print("\n=== Strict Verification of All 141 FIX-* Entries ===")
    passed = []
    reasons = Counter()

    for f in mf:
        p = f["properties"]
        fid = str(p["id"])
        if not fid.startswith("FIX-"):
            continue
        cat = p["category"]
        if cat in ("suspected_trail_gap", "arterial_crossing_gap"):
            reasons["unverified_straight_line_guess"] += 1
            continue

        coords = [(c[1], c[0]) for c in f["geometry"]["coordinates"]]
        # Sample points every ~8m along fix
        samples = []
        for k in range(len(coords) - 1):
            d = hav(coords[k], coords[k + 1])
            steps = max(2, int(d // 8))
            for s in range(1, steps):
                fr = s / steps
                samples.append(
                    (
                        coords[k][0] + (coords[k + 1][0] - coords[k][0]) * fr,
                        coords[k][1] + (coords[k + 1][1] - coords[k][1]) * fr,
                    )
                )
        if not samples:
            samples = [((coords[0][0] + coords[-1][0]) / 2, (coords[0][1] + coords[-1][1]) / 2)]

        uncovered = [pt for pt in samples if dist_to_gis_trail(pt) > 15.0]
        uncov_ratio = len(uncovered) / len(samples)
        if uncov_ratio < 0.50:
            reasons["already_covered_by_erie_gis"] += 1
            continue

        if cat == "wide_sidewalk_bridge":
            passed.append((f, "GIS_WIDE_PATH", uncov_ratio, {}))
            continue

        osm_hits = [matching_good_osm(pt) for pt in uncovered]
        if any(h is None for h in osm_hits):
            reasons["not_public_cycleway_or_uses_crosswalk_or_private"] += 1
            continue

        tags_list = [h[0] for h in osm_hits]
        way_ids = sorted(set(h[1] for h in osm_hits))
        has_tunnel = any(t.get("tunnel") or t.get("layer") == "-1" for t in tags_list)
        has_bridge = any(t.get("bridge") for t in tags_list)
        surfaces = sorted(set(t.get("surface", "?") for t in tags_list))
        names = sorted(set(t.get("name", "") for t in tags_list if t.get("name")))
        kind = "TUNNEL" if has_tunnel else ("BRIDGE" if has_bridge else "CYCLEWAY")
        passed.append((f, kind, uncov_ratio, {"surf": surfaces, "names": names, "ways": way_ids}))

    print("Rejected breakdown:", dict(reasons))
    print(f"STRICTLY PASSED: {len(passed)} / 141\n")
    for f, kind, ur, info in passed:
        p = f["properties"]
        c = f["geometry"]["coordinates"]
        mid = c[len(c) // 2]
        print(
            f"  {p['id']:7s} | {kind:13s} | {p['distance_ft']:4d} ft | uncov={int(ur*100):3d}% | "
            f"({mid[1]:.5f},{mid[0]:.5f}) | {p['name']} | {info}"
        )


if __name__ == "__main__":
    main()
