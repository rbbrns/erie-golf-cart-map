#!/usr/bin/env python3
"""
Audit Erie, Colorado trail connectivity across complete Town of Erie GIS Layer 23
(SPINE, LOCAL, and wide >=8 ft concrete paths) and OpenStreetMap cycleways/paths/
bridges/tunnels to identify suspected missing real-world trail connections.

Outputs:
  - data/manual_trail_fixes.geojson  (curated, human-editable overlay of fixes)
  - docs/trail_audit_report.md       (human-readable audit report)
"""

import json
import math
import os
from collections import defaultdict, deque

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "data", "raw")
DATA_DIR = os.path.join(ROOT, "data")
DOCS_DIR = os.path.join(ROOT, "docs")
os.makedirs(DOCS_DIR, exist_ok=True)


def haversine_m(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), MathSqrt(1 - a))


def MathSqrt(x):
    return math.sqrt(max(0.0, x))


def bearing_deg(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def angle_diff_deg(a, b):
    d = abs(a - b) % 360.0
    return min(d, 360.0 - d)


def segments_intersect(a1, a2, b1, b2):
    def ccw(p, q, r):
        return (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0])
    return (ccw(a1, b1, b2) != ccw(a2, b1, b2)) and (ccw(a1, a2, b1) != ccw(a1, a2, b2))


def point_in_ring(lon, lat, ring):
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > lat) != (yj > lat)) and (
            lon < (xj - xi) * (lat - yi) / ((yj - yi) or 1e-12) + xi
        ):
            inside = not inside
        j = i
    return inside


def point_in_poly(lon, lat, rings):
    if not rings or not point_in_ring(lon, lat, rings[0]):
        return False
    for hole in rings[1:]:
        if point_in_ring(lon, lat, hole):
            return False
    return True


def build_boundary_fn(gj):
    polys = []
    for f in gj.get("features", []):
        g = f.get("geometry", {})
        if g.get("type") == "Polygon":
            polys.append(g["coordinates"])
        elif g.get("type") == "MultiPolygon":
            polys.extend(g["coordinates"])
    boxes = []
    for p in polys:
        xs = [c[0] for c in p[0]]
        ys = [c[1] for c in p[0]]
        boxes.append((min(xs), min(ys), max(xs), max(ys), p))

    def inside(lat, lon):
        for minx, miny, maxx, maxy, p in boxes:
            if minx <= lon <= maxx and miny <= lat <= maxy:
                if point_in_poly(lon, lat, p):
                    return True
        return False

    return inside


def build_subdivision_lookup(gj):
    subs = []
    for f in gj.get("features", []):
        nm = (f.get("properties", {}).get("SUBDIVISIO") or "").strip().title()
        if not nm:
            continue
        g = f.get("geometry", {})
        polys = [g["coordinates"]] if g.get("type") == "Polygon" else (g["coordinates"] if g.get("type") == "MultiPolygon" else [])
        for p in polys:
            if not p or not p[0]:
                continue
            xs = [c[0] for c in p[0]]
            ys = [c[1] for c in p[0]]
            subs.append((min(xs), min(ys), max(xs), max(ys), p, nm))

    def lookup(lat, lon):
        for minx, miny, maxx, maxy, p, nm in subs:
            if minx <= lon <= maxx and miny <= lat <= maxy:
                if point_in_poly(lon, lat, p):
                    return nm
        return "Erie"

    return lookup


def run_audit():
    print("Loading Erie GIS trails, OSM trails, Erie roads, boundary, and subdivisions...")
    gis_all = json.load(open(os.path.join(RAW_DIR, "erie_gis_trails_all.geojson")))["features"]
    osm_trails = json.load(open(os.path.join(RAW_DIR, "erie_osm_trails.json")))["elements"]
    net = json.load(open(os.path.join(ROOT, "public", "data", "erie_network.json")))
    boundary = json.load(open(os.path.join(RAW_DIR, "erie_gis_boundary.geojson")))
    subdivisions = json.load(open(os.path.join(RAW_DIR, "erie_gis_subdivisions.geojson")))

    in_erie = build_boundary_fn(boundary)
    sub_lookup = build_subdivision_lookup(subdivisions)

    # Index road segments for nearest-road naming and arterial crossing detection
    road_grid = defaultdict(list)
    proh_grid = defaultdict(list)
    rcell = 0.001
    for e in net["edges"]:
        if e["s"] == "trail":
            continue
        pts = e["c"]
        mid = pts[len(pts) // 2]
        if e["n"] and e["n"] != "Unnamed Road":
            road_grid[(int(mid[0] / rcell), int(mid[1] / rcell))].append((mid[0], mid[1], e["n"], e["s"], e["sp"]))
        if e["s"] == "prohibited" and not e["mc"]:
            for k in range(len(pts) - 1):
                p1, p2 = pts[k], pts[k + 1]
                gx1, gy1 = int(min(p1[0], p2[0]) / rcell), int(min(p1[1], p2[1]) / rcell)
                gx2, gy2 = int(max(p1[0], p2[0]) / rcell), int(max(p1[1], p2[1]) / rcell)
                for gx in range(gx1, gx2 + 1):
                    for gy in range(gy1, gy2 + 1):
                        proh_grid[(gx, gy)].append((p1, p2, e["n"], e["sp"]))

    def nearest_road_name(lat, lon):
        gx, gy = int(lat / rcell), int(lon / rcell)
        best_nm, best_d = "Erie Trail", 250.0
        for dx in (-2, -1, 0, 1, 2):
            for dy in (-2, -1, 0, 1, 2):
                for rlat, rlon, nm, _st, _sp in road_grid.get((gx + dx, gy + dy), ()):
                    d = haversine_m(lat, lon, rlat, rlon)
                    if d < best_d:
                        best_d = d
                        best_nm = nm
        return best_nm

    def crossed_arterials(p1, p2):
        gx1, gy1 = int(min(p1[0], p2[0]) / rcell), int(min(p1[1], p2[1]) / rcell)
        gx2, gy2 = int(max(p1[0], p2[0]) / rcell), int(max(p1[1], p2[1]) / rcell)
        hits = {}
        for gx in range(gx1, gx2 + 1):
            for gy in range(gy1, gy2 + 1):
                for q1, q2, nm, sp in proh_grid.get((gx, gy), ()):
                    if segments_intersect(p1, p2, q1, q2):
                        hits[nm] = max(hits.get(nm, 0), sp)
        return hits

    # 1. Build Erie GIS SPINE + LOCAL trail graph (merge vertices within 10m)
    nodes = []  # [(lat, lon)]
    node_grid = defaultdict(list)
    ncell = 0.00025

    def get_node(lat, lon, snap_m=10.0):
        gx, gy = int(lat / ncell), int(lon / ncell)
        best_i, best_d = None, snap_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for i, nlat, nlon in node_grid.get((gx + dx, gy + dy), ()):
                    d = haversine_m(lat, lon, nlat, nlon)
                    if d < best_d:
                        best_d = d
                        best_i = i
        if best_i is not None:
            return best_i
        idx = len(nodes)
        nodes.append((lat, lon))
        node_grid[(gx, gy)].append((idx, lat, lon))
        return idx

    trail_edges = []
    adj = defaultdict(list)

    for f in gis_all:
        props = f.get("properties", {})
        ttype = props.get("TRAIL_TYPE_ER") or ""
        if ttype not in ("SPINE", "LOCAL"):
            continue
        g = f.get("geometry")
        if not g:
            continue
        lines = [g["coordinates"]] if g["type"] == "LineString" else (g["coordinates"] if g["type"] == "MultiLineString" else [])
        raw_nm = props.get("NAME")
        tname = raw_nm if (raw_nm and raw_nm.lower() != "unnamed") else f"Erie {ttype.title()} Trail"

        for ln in lines:
            if len(ln) < 2:
                continue
            pts = [(c[1], c[0]) for c in ln]
            u = get_node(pts[0][0], pts[0][1])
            v = get_node(pts[-1][0], pts[-1][1])
            if u == v:
                continue
            length_m = sum(haversine_m(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]) for k in range(len(pts) - 1))
            if length_m < 2.0:
                continue
            # Outward bearing at u (pointing AWAY from segment, i.e., reverse of u->p1)
            b_u_in = bearing_deg(pts[0][0], pts[0][1], pts[1][0], pts[1][1])
            b_v_in = bearing_deg(pts[-1][0], pts[-1][1], pts[-2][0], pts[-2][1])
            eid = len(trail_edges)
            trail_edges.append(
                {
                    "id": eid,
                    "u": u,
                    "v": v,
                    "type": ttype,
                    "name": tname,
                    "len": length_m,
                    "pts": pts,
                    "b_u_out": (b_u_in + 180.0) % 360.0,
                    "b_v_out": (b_v_in + 180.0) % 360.0,
                }
            )
            adj[u].append((v, eid))
            adj[v].append((u, eid))

    # Connected components of Erie GIS SPINE+LOCAL trails
    comp_of = {}
    comp_len = defaultdict(float)
    comp_spine = defaultdict(bool)
    comp_id = 0
    for i in range(len(nodes)):
        if i in comp_of:
            continue
        q = deque([i])
        comp_of[i] = comp_id
        seen_e = set()
        while q:
            cur = q.popleft()
            for nb, eid in adj[cur]:
                if eid not in seen_e:
                    seen_e.add(eid)
                    comp_len[comp_id] += trail_edges[eid]["len"]
                    if trail_edges[eid]["type"] == "SPINE":
                        comp_spine[comp_id] = True
                if nb not in comp_of:
                    comp_of[nb] = comp_id
                    q.append(nb)
        comp_id += 1

    print(f"Erie GIS SPINE+LOCAL trail graph: {len(nodes)} nodes, {len(trail_edges)} edges, {comp_id} disconnected components")
    significant_comps = [c for c in range(comp_id) if comp_len[c] >= 120.0]
    print(f"Significant trail components (>=120m): {len(significant_comps)}")

    # Build node lookup for GIS trails (all vertices + endpoints)
    gis_v_grid = defaultdict(list)
    vcell = 0.0005
    for i, (lat, lon) in enumerate(nodes):
        gis_v_grid[(int(lat / vcell), int(lon / vcell))].append((i, lat, lon, comp_of[i]))

    def nearest_gis_comp(lat, lon, max_m=22.0):
        gx, gy = int(lat / vcell), int(lon / vcell)
        best = None
        best_d = max_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for nid, nlat, nlon, cid in gis_v_grid.get((gx + dx, gy + dy), ()):
                    d = haversine_m(lat, lon, nlat, nlon)
                    if d < best_d:
                        best_d = d
                        best = (nid, nlat, nlon, cid, d)
        return best

    candidates = []

    # --- DETECTOR 1: Wide Concrete Sidewalks (>=8 ft) in Erie GIS bridging different SPINE/LOCAL components ---
    wide_bridges = 0
    for f in gis_all:
        props = f.get("properties", {})
        if props.get("TRAIL_TYPE_ER") != "SIDEWALK":
            continue
        width = props.get("WIDTH") or 0
        if width < 8:
            continue
        g = f.get("geometry")
        if not g:
            continue
        lines = [g["coordinates"]] if g["type"] == "LineString" else (g["coordinates"] if g["type"] == "MultiLineString" else [])
        for ln in lines:
            if len(ln) < 2:
                continue
            pts = [(c[1], c[0]) for c in ln]
            length_m = sum(haversine_m(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]) for k in range(len(pts) - 1))
            if length_m < 8.0 or length_m > 260.0:
                continue
            c1 = nearest_gis_comp(pts[0][0], pts[0][1], 20.0)
            c2 = nearest_gis_comp(pts[-1][0], pts[-1][1], 20.0)
            if c1 and c2 and c1[3] != c2[3] and comp_len[c1[3]] >= 80 and comp_len[c2[3]] >= 80:
                mid = pts[len(pts) // 2]
                if not in_erie(mid[0], mid[1]):
                    continue
                arts = crossed_arterials(pts[0], pts[-1])
                rd = next(iter(arts.keys()), None) or nearest_road_name(mid[0], mid[1])
                sub = sub_lookup(mid[0], mid[1])
                candidates.append(
                    {
                        "category": "wide_sidewalk_bridge",
                        "confidence": "high",
                        "enabled": True,
                        "priority": 100 + (30 if (comp_spine[c1[3]] or comp_spine[c2[3]]) else 0) + (25 if arts else 0),
                        "coords": [[round(p[1], 5), round(p[0], 5)] for p in pts],
                        "mid": mid,
                        "dist_m": length_m,
                        "c1": c1[3],
                        "c2": c2[3],
                        "name": f"{sub}: Wide concrete path bridge near {rd}",
                        "near_roads": rd,
                        "neighborhood": sub,
                        "arterials": list(arts.keys()),
                        "evidence": f"Erie GIS lists a {width}-ft wide concrete sidewalk segment here connecting two SPINE/LOCAL trail networks.",
                    }
                )
                wide_bridges += 1
    print(f"Detector 1 (Wide >=8ft concrete path bridges in GIS): {wide_bridges} hits")

    # --- DETECTOR 2: OSM Trails / Underpasses / Bridges connecting different Erie GIS components ---
    osm_nodes = {e["id"]: (e["lat"], e["lon"]) for e in osm_trails if e["type"] == "node"}
    osm_ways = [e for e in osm_trails if e["type"] == "way" and "tags" in e]
    osm_adj = defaultdict(list)
    osm_edge_info = []
    for w in osm_ways:
        t = w["tags"]
        hw = t.get("highway")
        is_struct = bool(t.get("tunnel") or t.get("bridge") or t.get("crossing"))
        if hw not in ("cycleway", "path") and not is_struct:
            continue
        nds = [nid for nid in w.get("nodes", []) if nid in osm_nodes]
        if len(nds) < 2:
            continue
        for k in range(len(nds) - 1):
            a, b = nds[k], nds[k + 1]
            pa, pb = osm_nodes[a], osm_nodes[b]
            d = haversine_m(pa[0], pa[1], pb[0], pb[1])
            eid = len(osm_edge_info)
            osm_edge_info.append(
                {
                    "a": a,
                    "b": b,
                    "len": d,
                    "name": t.get("name") or "",
                    "tunnel": bool(t.get("tunnel")),
                    "bridge": bool(t.get("bridge")),
                    "crossing": bool(t.get("crossing")),
                    "hw": hw,
                }
            )
            osm_adj[a].append((b, eid))
            osm_adj[b].append((a, eid))

    # Map OSM nodes within 20m of an Erie GIS trail component
    osm_to_gis = {}
    for onid, (olat, olon) in osm_nodes.items():
        if onid not in osm_adj:
            continue
        hit = nearest_gis_comp(olat, olon, 20.0)
        if hit and comp_len[hit[3]] >= 80:
            osm_to_gis[onid] = hit  # (gis_nid, lat, lon, comp_id, d)

    # Shortest OSM path (<= 260m) between any two DIFFERENT Erie GIS trail components
    osm_pair_best = {}
    for start_onid, start_hit in osm_to_gis.items():
        start_c = start_hit[3]
        # Mini Dijkstra up to 260m in OSM trail graph
        dist = {start_onid: 0.0}
        prev = {}
        pq = [(0.0, start_onid)]
        import heapq

        while pq:
            d, cur = heapq.heappop(pq)
            if d > dist.get(cur, 1e9):
                continue
            if cur != start_onid and cur in osm_to_gis:
                end_hit = osm_to_gis[cur]
                end_c = end_hit[3]
                if end_c != start_c and d >= 10.0:
                    pair = (min(start_c, end_c), max(start_c, end_c))
                    if pair not in osm_pair_best or d < osm_pair_best[pair][0]:
                        # Reconstruct coords + metadata
                        path_nodes = []
                        path_edges = []
                        x = cur
                        while x != start_onid:
                            px, peid = prev[x]
                            path_nodes.append(osm_nodes[x])
                            path_edges.append(osm_edge_info[peid])
                            x = px
                        path_nodes.append(osm_nodes[start_onid])
                        path_nodes.reverse()
                        osm_pair_best[pair] = (d, path_nodes, path_edges, start_c, end_c)
                    continue
            for nb, eid in osm_adj[cur]:
                nd = d + osm_edge_info[eid]["len"]
                if nd <= 260.0 and nd < dist.get(nb, 1e9):
                    dist[nb] = nd
                    prev[nb] = (cur, eid)
                    heapq.heappush(pq, (nd, nb))

    osm_hits = 0
    for pair, (d, pts, pedges, c1, c2) in osm_pair_best.items():
        mid = pts[len(pts) // 2]
        if not in_erie(mid[0], mid[1]):
            continue
        has_tunnel = any(pe["tunnel"] for pe in pedges)
        has_bridge = any(pe["bridge"] for pe in pedges)
        has_cross = any(pe["crossing"] for pe in pedges)
        trail_names = [pe["name"] for pe in pedges if pe["name"]]
        arts = crossed_arterials(pts[0], pts[-1])
        # Also check every segment for arterial crossing
        for k in range(len(pts) - 1):
            arts.update(crossed_arterials(pts[k], pts[k + 1]))

        rd = next(iter(arts.keys()), None) or nearest_road_name(mid[0], mid[1])
        sub = sub_lookup(mid[0], mid[1])
        tlabel = trail_names[0] if trail_names else "Trail"

        if has_tunnel or has_bridge or arts:
            cat = "osm_underpass_bridge"
            kind_str = "underpass" if has_tunnel else ("bridge" if has_bridge else "arterial crossing")
            title = f"{tlabel} {kind_str} at {rd}" if tlabel != "Trail" else f"{sub}: Trail {kind_str} at {rd}"
            ev = f"OpenStreetMap maps a {kind_str} ({int(d * 3.28084)} ft) bridging two disconnected Erie GIS trail segments"
            if arts:
                ev += f" across {', '.join(arts.keys())}"
            ev += "."
            prio = 150 + (40 if has_tunnel else 0) + (30 if (comp_spine[c1] or comp_spine[c2]) else 0)
        else:
            cat = "osm_missing_segment"
            title = f"{tlabel} link near {rd} ({sub})" if tlabel != "Trail" else f"{sub}: OSM-verified path link near {rd}"
            ev = f"OpenStreetMap maps an active cycleway/path ({int(d * 3.28084)} ft) connecting two separate Erie GIS trail segments."
            prio = 115 + (25 if (comp_spine[c1] or comp_spine[c2]) else 0)

        candidates.append(
            {
                "category": cat,
                "confidence": "high",
                "enabled": True,
                "priority": prio,
                "coords": [[round(p[1], 5), round(p[0], 5)] for p in pts],
                "mid": mid,
                "dist_m": d,
                "c1": c1,
                "c2": c2,
                "name": title,
                "near_roads": rd,
                "neighborhood": sub,
                "arterials": list(arts.keys()),
                "evidence": ev,
            }
        )
        osm_hits += 1
    print(f"Detector 2 (OSM-confirmed missing GIS links/underpasses/bridges): {osm_hits} hits")

    # --- DETECTOR 3 & 4: Dead-End Trail Gap Analysis (Arterial Crossings & Aligned Gaps 12m..150m) ---
    dead_ends = []
    for nid in range(len(nodes)):
        inc = adj[nid]
        if len(inc) != 1:
            continue
        cid = comp_of[nid]
        if comp_len[cid] < 100.0:
            continue
        _nb, eid = inc[0]
        te = trail_edges[eid]
        out_b = te["b_u_out"] if te["u"] == nid else te["b_v_out"]
        dead_ends.append((nid, nodes[nid][0], nodes[nid][1], cid, out_b, te["type"], te["name"]))

    print(f"Significant Erie GIS trail dead-end tips to audit: {len(dead_ends)}")
    de_hits = 0
    for i in range(len(dead_ends)):
        n1, lat1, lon1, c1, b1, t1, nm1 = dead_ends[i]
        for j in range(i + 1, len(dead_ends)):
            n2, lat2, lon2, c2, b2, t2, nm2 = dead_ends[j]
            if c1 == c2:
                continue
            if abs(lat1 - lat2) > 0.002 or abs(lon1 - lon2) > 0.0025:
                continue
            d = haversine_m(lat1, lon1, lat2, lon2)
            if d < 12.0 or d > 150.0:
                continue
            mid = ((lat1 + lat2) / 2.0, (lon1 + lon2) / 2.0)
            if not in_erie(mid[0], mid[1]):
                continue

            b12 = bearing_deg(lat1, lon1, lat2, lon2)
            b21 = (b12 + 180.0) % 360.0
            a1 = angle_diff_deg(b1, b12)
            a2 = angle_diff_deg(b2, b21)
            arts = crossed_arterials((lat1, lon1), (lat2, lon2))

            # Skip interstate / motorway crossings unless confirmed by OSM tunnel/bridge above
            if any("Interstate" in a or "Eisenhower" in a or "I-25" in a for a in arts):
                continue

            if arts:
                # Arterial crossing gap: trail tips on opposite sides of an arterial road
                if d <= 55.0 or (a1 <= 55 and a2 <= 55):
                    rd = next(iter(arts.keys()))
                    sub = sub_lookup(mid[0], mid[1])
                    is_spine = t1 == "SPINE" or t2 == "SPINE"
                    conf = "high" if (is_spine and d <= 70.0) or (a1 <= 35 and a2 <= 35 and d <= 65.0) else "medium"
                    candidates.append(
                        {
                            "category": "arterial_crossing_gap",
                            "confidence": conf,
                            "enabled": conf == "high",
                            "priority": 110 + (30 if is_spine else 0) - d * 0.2,
                            "coords": [[round(lon1, 5), round(lat1, 5)], [round(lon2, 5), round(lat2, 5)]],
                            "mid": mid,
                            "dist_m": d,
                            "c1": c1,
                            "c2": c2,
                            "name": f"{sub}: Suspected trail crossing at {rd}",
                            "near_roads": rd,
                            "neighborhood": sub,
                            "arterials": list(arts.keys()),
                            "evidence": f"Two Erie GIS {t1}/{t2} trail dead-ends sit {int(d * 3.28084)} ft apart directly across {rd} (alignment {int(a1)}°/{int(a2)}°).",
                        }
                    )
                    de_hits += 1
            else:
                # Non-arterial gap > 35m (beyond automatic heuristic stitcher) where tips align well
                if d > 35.0 and a1 <= 42 and a2 <= 42 and d <= 135.0:
                    rd = nearest_road_name(mid[0], mid[1])
                    sub = sub_lookup(mid[0], mid[1])
                    is_spine = t1 == "SPINE" or t2 == "SPINE"
                    candidates.append(
                        {
                            "category": "suspected_trail_gap",
                            "confidence": "medium",
                            "enabled": False,
                            "priority": 75 + (25 if is_spine else 0) - d * 0.2,
                            "coords": [[round(lon1, 5), round(lat1, 5)], [round(lon2, 5), round(lat2, 5)]],
                            "mid": mid,
                            "dist_m": d,
                            "c1": c1,
                            "c2": c2,
                            "name": f"{sub}: Aligned trail gap near {rd}",
                            "near_roads": rd,
                            "neighborhood": sub,
                            "arterials": [],
                            "evidence": f"Two facing {t1}/{t2} trail dead-ends are {int(d * 3.28084)} ft apart (aligned within {int(max(a1, a2))}°) with no GIS connecting segment — verify on satellite view.",
                        }
                    )
                    de_hits += 1

    print(f"Detector 3 & 4 (Dead-end arterial crossings & aligned gaps): {de_hits} raw hits")

    # Deduplicate: keep highest-priority candidate per component pair and per 65m geographic cluster
    candidates.sort(key=lambda x: (-x["priority"], x["dist_m"]))
    final_fixes = []
    seen_pairs = set()

    for cand in candidates:
        pair = (min(cand["c1"], cand["c2"]), max(cand["c1"], cand["c2"]))
        if pair in seen_pairs:
            continue
        if any(haversine_m(cand["mid"][0], cand["mid"][1], f["mid"][0], f["mid"][1]) < 55.0 for f in final_fixes):
            continue
        seen_pairs.add(pair)
        final_fixes.append(cand)

    print(f"\nFinal deduplicated manual trail fixes / suspected gaps: {len(final_fixes)}")

    # Write curated GeoJSON overlay: data/manual_trail_fixes.geojson
    features = []
    for idx, fx in enumerate(final_fixes, 1):
        fid = f"FIX-{idx:02d}"
        fx["id"] = fid
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "id": fid,
                    "name": fx["name"],
                    "category": fx["category"],
                    "confidence": fx["confidence"],
                    "enabled": fx["enabled"],
                    "distance_ft": int(round(fx["dist_m"] * 3.28084)),
                    "neighborhood": fx["neighborhood"],
                    "near_roads": fx["near_roads"],
                    "arterials_crossed": fx["arterials"],
                    "evidence": fx["evidence"],
                    "notes": "",
                },
                "geometry": {
                    "type": "LineString",
                    "coordinates": fx["coords"],
                },
            }
        )

    out_geojson = os.path.join(DATA_DIR, "manual_trail_fixes.geojson")
    with open(out_geojson, "w") as f:
        json.dump(
            {
                "type": "FeatureCollection",
                "name": "Erie Manual Trail Fixes Overlay",
                "description": "Audited missing/suspected real-world trail connections in Erie, CO. Set properties.enabled to true/false to include/exclude in trail routing, or add new LineString features.",
                "features": features,
            },
            f,
            indent=2,
        )
    print(f"Saved {out_geojson}")

    # Write readable Markdown Audit Report: docs/trail_audit_report.md
    by_cat = defaultdict(list)
    for fx in final_fixes:
        by_cat[fx["category"]].append(fx)

    cat_titles = {
        "osm_underpass_bridge": "1. Trail Underpasses, Bridges & Arterial Crossings (Confirmed in OSM)",
        "wide_sidewalk_bridge": "2. Wide (≥8 ft) Concrete Path Bridges (Present in Erie GIS as Sidewalks)",
        "osm_missing_segment": "3. Missing GIS Trail Connectors (Confirmed in OpenStreetMap)",
        "arterial_crossing_gap": "4. Suspected Arterial Trail Crossings (Aligned GIS Dead-Ends)",
        "suspected_trail_gap": "5. Suspected Mid-Trail Gaps (Aligned GIS Dead-Ends — Verify on Satellite)",
    }

    lines_md = [
        "# Erie, Colorado Trail Connectivity Audit Report",
        "",
        "Automated audit comparing the complete **Town of Erie GIS Layer 23** (`SPINE`, `LOCAL`, and ≥8 ft concrete paths) against **OpenStreetMap** cycleways, paths, bridges, and tunnels.",
        "",
        "## Summary",
        f"- **Erie GIS SPINE + LOCAL trail segments analyzed:** {len(trail_edges)} segments across {comp_id} disconnected components ({len(significant_comps)} major components ≥120 m).",
        f"- **Total audited gaps / manual fix candidates:** {len(final_fixes)}",
        f"  - **Enabled by default (High confidence / OSM or GIS-wide-path confirmed):** {sum(1 for x in final_fixes if x['enabled'])}",
        f"  - **Flagged for visual review (`enabled: false` until verified on satellite):** {sum(1 for x in final_fixes if not x['enabled'])}",
        f"- **Editable overlay source:** `data/manual_trail_fixes.geojson`",
        "",
    ]

    for cat_key in [
        "osm_underpass_bridge",
        "wide_sidewalk_bridge",
        "osm_missing_segment",
        "arterial_crossing_gap",
        "suspected_trail_gap",
    ]:
        items = by_cat.get(cat_key, [])
        if not items:
            continue
        lines_md.append(f"## {cat_titles[cat_key]} ({len(items)})")
        lines_md.append("")
        lines_md.append("| ID | Location / Name | Gap | Confidence | Active | Coordinates | Evidence |")
        lines_md.append("|---|---|---:|---|---|---|")
        for fx in items:
            lat, lon = fx["mid"]
            act = "Yes" if fx["enabled"] else "Review"
            lines_md.append(
                f"| `{fx['id']}` | {fx['name']} | {int(round(fx['dist_m']*3.28084))} ft | {fx['confidence']} | {act} | `{lat:.5f}, {lon:.5f}` | {fx['evidence']} |"
            )
        lines_md.append("")

    report_path = os.path.join(DOCS_DIR, "trail_audit_report.md")
    with open(report_path, "w") as f:
        f.write("\n".join(lines_md))
    print(f"Saved {report_path}")

    # Print concise top findings to stdout
    for cat_key, title in cat_titles.items():
        items = by_cat.get(cat_key, [])
        if items:
            print(f"\n=== {title} ({len(items)}) ===")
            for fx in items[:12]:
                print(
                    f"  {fx['id']} | {fx['confidence']:6s} | {'ON ' if fx['enabled'] else 'REV'} | "
                    f"{int(round(fx['dist_m']*3.28084)):4d} ft | {fx['name']} ({fx['mid'][0]:.5f}, {fx['mid'][1]:.5f})"
                )


if __name__ == "__main__":
    run_audit()
