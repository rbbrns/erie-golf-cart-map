#!/usr/bin/env python3
"""
Build the processed Erie, CO golf-cart road network, intersection crossings,
prohibited Town trails, town boundary, and searchable Erie places from raw
Town of Erie GIS and OpenStreetMap datasets.
"""

import json
import math
import os
import re
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW_DIR = os.path.join(ROOT, "data", "raw")
OUT_DIR = os.path.join(ROOT, "public", "data")
os.makedirs(OUT_DIR, exist_ok=True)


def haversine_m(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def bearing_deg(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def angle_diff_deg(a, b):
    d = abs(a - b) % 360.0
    return min(d, 360.0 - d)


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


def point_in_polygon(lon, lat, rings):
    if not rings or not point_in_ring(lon, lat, rings[0]):
        return False
    for hole in rings[1:]:
        if point_in_ring(lon, lat, hole):
            return False
    return True


def build_boundary_checker(boundary_geojson):
    polys = []
    for feat in boundary_geojson.get("features", []):
        geom = feat.get("geometry", {})
        gtype = geom.get("type")
        coords = geom.get("coordinates", [])
        if gtype == "Polygon":
            polys.append(coords)
        elif gtype == "MultiPolygon":
            polys.extend(coords)

    # Precompute bounding boxes for fast reject
    poly_bboxes = []
    for poly in polys:
        xs = [pt[0] for pt in poly[0]]
        ys = [pt[1] for pt in poly[0]]
        poly_bboxes.append((min(xs), min(ys), max(xs), max(ys), poly))

    def is_inside(lat, lon):
        # Include a small ~60m buffer around municipal border lines (4-way sample)
        offsets = [(0.0, 0.0), (0.00055, 0.0), (-0.00055, 0.0), (0.0, 0.0007), (0.0, -0.0007)]
        for dlat, dlon in offsets:
            la, lo = lat + dlat, lon + dlon
            for minx, miny, maxx, maxy, poly in poly_bboxes:
                if minx <= lo <= maxx and miny <= la <= maxy:
                    if point_in_polygon(lo, la, poly):
                        return True
        return False

    return is_inside


def normalize_name(name):
    if not name:
        return ""
    s = name.lower().strip()
    repl = {
        " boulevard": " blvd",
        " parkway": " pkwy",
        " avenue": " ave",
        " street": " st",
        " drive": " dr",
        " road": " rd",
        " court": " ct",
        " circle": " cir",
        " place": " pl",
        " lane": " ln",
        " way": " way",
        " trail": " trl",
        " terrace": " ter",
        "east ": "e ",
        "west ": "w ",
        "north ": "n ",
        "south ": "s ",
    }
    for k, v in repl.items():
        s = s.replace(k, v)
    s = re.sub(r"\s+", " ", s)
    return s


def parse_maxspeed(val):
    if not val:
        return None
    m = re.search(r"(\d+)", str(val))
    if not m:
        return None
    mph = int(m.group(1))
    if 5 <= mph <= 85:
        return mph
    return None


def build_gis_street_index(gis_streets):
    """Spatial grid of Erie GIS street centerlines for functional-class lookup."""
    grid = defaultdict(list)
    cell = 0.002  # ~200m cells

    for feat in gis_streets.get("features", []):
        props = feat.get("properties", {})
        geom = feat.get("geometry", {})
        if not geom:
            continue
        fc = props.get("ERIEFUNCLASS") or "Local"
        raw_name = (props.get("street") or props.get("STREETNAME") or "").strip()
        norm_name = normalize_name(raw_name)
        lines = []
        if geom["type"] == "LineString":
            lines = [geom["coordinates"]]
        elif geom["type"] == "MultiLineString":
            lines = geom["coordinates"]

        for line in lines:
            if not line:
                continue
            mid = line[len(line) // 2]
            rec = (mid[1], mid[0], norm_name, raw_name, fc)
            # Register along endpoints and midpoint
            sample_pts = {tuple(line[0]), tuple(mid), tuple(line[-1])}
            for lon, lat in sample_pts:
                gx, gy = int(lat / cell), int(lon / cell)
                grid[(gx, gy)].append(rec)

    def lookup(lat, lon, osm_name):
        gx, gy = int(lat / cell), int(lon / cell)
        norm_osm = normalize_name(osm_name)
        best_fc = None
        best_score = 1e9
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for rlat, rlon, rnorm, rraw, fc in grid.get((gx + dx, gy + dy), ()):
                    dist = haversine_m(lat, lon, rlat, rlon)
                    if dist > 180:
                        continue
                    # Strongly prefer name match
                    score = dist
                    if norm_osm and rnorm and (norm_osm == rnorm or norm_osm in rnorm or rnorm in norm_osm):
                        score *= 0.25
                    if score < best_score:
                        best_score = score
                        best_fc = fc
        return best_fc

    return lookup


# Explicit Erie Town Code § 6-11-14 exceptions and verified corridor guardrails
EXEMPT_CORRIDORS = {"mountain view blvd"}

STATE_HIGHWAY_NAMES = (
    "state highway 7",
    "highway 7",
    "highway 52",
    "baseline rd",
    "us 287",
    "interstate 25",
    "dwight d. eisenhower",
    "i-25",
)

# High-speed arterials where isolated roundabout/school-zone OSM speed tags (<25 mph)
# must NOT turn a primary/secondary arterial segment into an allowed golf-cart corridor
ARTERIAL_GUARDRAILS = {
    "erie pkwy": 40,
    "vista pkwy": 30,
    "arapahoe rd": 40,
    "sheridan pkwy": 45,
    "state highway 7": 55,
    "e baseline rd": 45,
    "w baseline rd": 45,
    "colliers blvd": 35,
    "flatiron meadows blvd": 35,
    "kenosha rd": 40,
    "lowell blvd": 40,
}

# Known Old Town / neighborhood 25 mph collectors in Erie lacking OSM maxspeed tags
OLD_TOWN_25_COLLECTORS = {
    "cheesman st",
    "powers st",
    "power st",
    "austin ave",
    "bonnell ave",
    "briggs st",
    "s briggs st",
    "telleen ave",
    "meller st",
    "maxwell ave",
    "compass pkwy",
    "compass dr",
    "meadow blvd",
    "mason st",
    "palisade pkwy",
    "peach ave",
    "waterford st",
    "fairway pointe dr",
    "cabrini dr",
}


def classify_edge(tags, mid_lat, mid_lon, in_erie, fun_class):
    hw = tags.get("highway", "road")
    name = tags.get("name") or tags.get("ref") or ""
    norm = normalize_name(name)
    osm_speed = parse_maxspeed(tags.get("maxspeed"))
    access = tags.get("access", "")

    is_state_hwy = (
        hw in ("motorway", "motorway_link", "trunk", "trunk_link")
        or any(sh in norm for sh in STATE_HIGHWAY_NAMES)
        or (fun_class and "CDOT" in fun_class)
        or bool(re.search(r"\b(CO|SH|US|I)[ -]?(7|52|287|25)\b", tags.get("ref", ""), re.I))
    )

    # 1. Motorways / Interstate / Frontage roads -> always prohibited
    if hw in ("motorway", "motorway_link", "trunk", "trunk_link") or "frontage" in norm:
        return {
            "status": "prohibited",
            "speed": osm_speed or (75 if hw == "motorway" else 45),
            "speedSource": "osm_posted" if osm_speed else "highway_class",
            "isStateHighway": True,
            "reason": "Interstate / highway (prohibited)",
        }

    # 2. Private / no-access roads -> mark private (not routed through)
    if access in ("private", "no"):
        return {
            "status": "private",
            "speed": osm_speed or 25,
            "speedSource": "private",
            "isStateHighway": False,
            "reason": "Private road / restricted access",
        }

    # 3. Town of Erie § 6-11-14 explicit exception: Mountain View Boulevard
    if norm in EXEMPT_CORRIDORS and in_erie:
        return {
            "status": "exempt",
            "speed": osm_speed or 30,
            "speedSource": "erie_ordinance_6_11_14",
            "isStateHighway": False,
            "reason": "Explicitly allowed under Erie Municipal Code § 6-11-14",
        }

    # 4. Arterial roundabout guardrail (e.g., 15-20 mph roundabout node on Erie Pkwy or Vista Pkwy)
    is_rb = tags.get("junction") == "roundabout"
    if is_rb and hw in ("primary", "primary_link", "secondary", "secondary_link"):
        eff_speed = osm_speed if (osm_speed and osm_speed > 25) else 35
        return {
            "status": "prohibited",
            "speed": eff_speed,
            "speedSource": "arterial_roundabout",
            "isStateHighway": is_state_hwy,
            "reason": f"Arterial roundabout (cross directly between allowed streets only)",
        }

    for art_name, default_spd in ARTERIAL_GUARDRAILS.items():
        if art_name == norm and hw in ("primary", "primary_link", "secondary", "secondary_link"):
            eff_speed = osm_speed if (osm_speed and osm_speed > 25) else default_spd
            return {
                "status": "prohibited",
                "speed": eff_speed,
                "speedSource": "osm_posted" if (osm_speed and osm_speed > 25) else "arterial_corridor",
                "isStateHighway": is_state_hwy,
                "reason": f"Posted > 25 mph arterial ({eff_speed} mph)",
            }

    # 5. State highways (SH 7 / Baseline Rd / SH 52 / US 287) -> prohibited longitudinally
    if is_state_hwy:
        spd = osm_speed or 45
        return {
            "status": "prohibited",
            "speed": spd,
            "speedSource": "osm_posted" if osm_speed else "state_highway",
            "isStateHighway": True,
            "reason": f"State highway ({spd} mph) — direct at-grade crossing only where permitted",
        }

    # 6. Explicit OSM posted speed limit
    if osm_speed is not None:
        if osm_speed <= 25:
            return {
                "status": "allowed" if in_erie else "outside_25",
                "speed": osm_speed,
                "speedSource": "osm_posted",
                "isStateHighway": False,
                "reason": f"Posted {osm_speed} mph (≤ 25 mph)"
                + ("" if in_erie else " — outside Erie town limits"),
            }
        else:
            return {
                "status": "prohibited",
                "speed": osm_speed,
                "speedSource": "osm_posted",
                "isStateHighway": False,
                "reason": f"Posted {osm_speed} mph (> 25 mph)",
            }

    # 7. Unposted speed limit: infer from OSM highway + Erie GIS functional class
    if hw in ("residential", "living_street"):
        return {
            "status": "allowed" if in_erie else "outside_25",
            "speed": 25,
            "speedSource": "inferred_residential",
            "isStateHighway": False,
            "reason": "Residential street (25 mph default)"
            + ("" if in_erie else " — outside Erie town limits"),
        }

    if in_erie and fun_class == "Local":
        return {
            "status": "allowed",
            "speed": 25,
            "speedSource": "erie_gis_local",
            "isStateHighway": False,
            "reason": "Erie GIS Local street (25 mph)",
        }

    if in_erie and (fun_class == "Minor Collector" or norm in OLD_TOWN_25_COLLECTORS):
        return {
            "status": "allowed",
            "speed": 25,
            "speedSource": "erie_gis_collector",
            "isStateHighway": False,
            "reason": "Erie neighborhood / downtown collector (25 mph — verify posted signs)",
        }

    if hw in ("primary", "primary_link", "secondary", "secondary_link") or (
        fun_class and "Arterial" in fun_class
    ):
        est = 40 if "primary" in hw or (fun_class and "Principal" in fun_class) else 35
        return {
            "status": "prohibited",
            "speed": est,
            "speedSource": "erie_gis_arterial",
            "isStateHighway": is_state_hwy,
            "reason": f"Arterial / collector road (est. {est} mph > 25 mph)",
        }

    # Remaining unposted tertiary/unclassified (e.g., Major Collector outside Old Town or county road)
    if (
        "county rd" in norm
        or "jay rd" in norm
        or "119th" in norm
        or "111th" in norm
        or "115th" in norm
        or "109th" in norm
        or "monroe" in norm
        or "sunset" in norm
        or "glacier" in norm
        or "airport" in norm
        or (hw == "unclassified" and not fun_class)
    ):
        return {
            "status": "prohibited",
            "speed": 35,
            "speedSource": "inferred_collector",
            "isStateHighway": False,
            "reason": "County / major collector road (est. 35 mph > 25 mph)",
        }

    if in_erie and hw in ("tertiary", "unclassified", "road"):
        return {
            "status": "caution",
            "speed": 25,
            "speedSource": "unposted_collector",
            "isStateHighway": False,
            "reason": "Unposted connector road — verify 25 mph sign before driving",
        }

    return {
        "status": "prohibited",
        "speed": 35,
        "speedSource": "inferred_default",
        "isStateHighway": False,
        "reason": "Outside Erie or unposted collector (est. 35 mph)",
    }


def segments_intersect(a1, a2, b1, b2):
    """2D segment intersection check on (lat, lon) tuples."""
    def ccw(p, q, r):
        return (r[1] - p[1]) * (q[0] - p[0]) > (q[1] - p[1]) * (r[0] - p[0])
    return (ccw(a1, b1, b2) != ccw(a2, b1, b2)) and (ccw(a1, a2, b1) != ccw(a1, a2, b2))


def simplify_coords(coords, precision=5):
    return [[round(c[0], precision), round(c[1], precision)] for c in coords]


def build_network():
    print("Loading raw Erie GIS and OSM datasets...")
    osm_data = json.load(open(os.path.join(RAW_DIR, "erie_osm.json")))
    gis_streets = json.load(open(os.path.join(RAW_DIR, "erie_gis_streets.geojson")))
    gis_boundary = json.load(open(os.path.join(RAW_DIR, "erie_gis_boundary.geojson")))
    trails_all_path = os.path.join(RAW_DIR, "erie_gis_trails_all.geojson")
    trails_src = trails_all_path if os.path.exists(trails_all_path) else os.path.join(RAW_DIR, "erie_gis_trails.geojson")
    gis_trails = json.load(open(trails_src))
    manual_fixes_path = os.path.join(ROOT, "data", "manual_trail_fixes.geojson")
    manual_fixes_gj = (
        json.load(open(manual_fixes_path))
        if os.path.exists(manual_fixes_path)
        else {"type": "FeatureCollection", "features": []}
    )
    road_fixes_path = os.path.join(ROOT, "data", "manual_road_fixes.json")
    road_fixes_data = (
        json.load(open(road_fixes_path))
        if os.path.exists(road_fixes_path)
        else {"description": "", "fixes": []}
    )
    gis_parks = json.load(open(os.path.join(RAW_DIR, "erie_gis_parks.geojson")))
    gis_schools = json.load(open(os.path.join(RAW_DIR, "erie_gis_schools.geojson")))
    gis_subdivisions = json.load(open(os.path.join(RAW_DIR, "erie_gis_subdivisions.geojson")))

    in_erie_fn = build_boundary_checker(gis_boundary)
    gis_lookup_fn = build_gis_street_index(gis_streets)

    # Index OSM nodes and traffic controls
    osm_nodes = {}
    signal_pts = []
    stop_pts = []
    ways = []

    for el in osm_data.get("elements", []):
        if el["type"] == "node":
            osm_nodes[el["id"]] = (el["lat"], el["lon"])
            tags = el.get("tags", {})
            hw = tags.get("highway")
            if hw == "traffic_signals":
                signal_pts.append((el["lat"], el["lon"]))
            elif hw == "stop":
                stop_pts.append((el["lat"], el["lon"]))
        elif el["type"] == "way" and "highway" in el.get("tags", {}):
            ways.append(el)

    print(f"OSM ways: {len(ways)}, signals: {len(signal_pts)}, stops: {len(stop_pts)}")

    # Count node usage across ways so we split every way at every intersection
    node_use = defaultdict(int)
    for w in ways:
        nds = w.get("nodes", [])
        if len(nds) < 2:
            continue
        node_use[nds[0]] += 2
        node_use[nds[-1]] += 2
        for nid in nds[1:-1]:
            node_use[nid] += 1

    # Build graph nodes & split edges
    graph_nodes = {}  # osm_nid -> compact int id
    node_list = []  # [[lat, lon, flags], ...]
    edges = []

    def get_node_id(osm_nid):
        if osm_nid not in graph_nodes:
            lat, lon = osm_nodes[osm_nid]
            idx = len(node_list)
            graph_nodes[osm_nid] = idx
            node_list.append([round(lat, 6), round(lon, 6)])
        return graph_nodes[osm_nid]

    # Spatial index for signals & stops
    sig_grid = defaultdict(list)
    stop_grid = defaultdict(list)
    gcell = 0.001
    for lat, lon in signal_pts:
        sig_grid[(int(lat / gcell), int(lon / gcell))].append((lat, lon))
    for lat, lon in stop_pts:
        stop_grid[(int(lat / gcell), int(lon / gcell))].append((lat, lon))

    def near_control(lat, lon, grid, radius_m):
        gx, gy = int(lat / gcell), int(lon / gcell)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for clat, clon in grid.get((gx + dx, gy + dy), ()):
                    if haversine_m(lat, lon, clat, clon) <= radius_m:
                        return True
        return False

    for w in ways:
        nds = [nid for nid in w.get("nodes", []) if nid in osm_nodes]
        if len(nds) < 2:
            continue
        tags = w.get("tags", {})
        name = tags.get("name") or tags.get("ref") or "Unnamed Road"
        hw = tags.get("highway", "road")
        oneway_tag = tags.get("oneway", "")
        oneway = 1 if oneway_tag in ("yes", "true", "1") else (-1 if oneway_tag == "-1" else 0)
        if tags.get("junction") == "roundabout":
            oneway = 1

        # Split way at interior intersection nodes (node_use > 1)
        seg_start = 0
        for i in range(1, len(nds)):
            if i == len(nds) - 1 or node_use[nds[i]] > 1:
                seg_nds = nds[seg_start : i + 1]
                u = get_node_id(seg_nds[0])
                v = get_node_id(seg_nds[-1])
                if u != v:
                    pts = [osm_nodes[nid] for nid in seg_nds]
                    length_m = 0.0
                    for k in range(len(pts) - 1):
                        length_m += haversine_m(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1])
                    mid = pts[len(pts) // 2]
                    in_erie = (
                        in_erie_fn(mid[0], mid[1])
                        or in_erie_fn(pts[0][0], pts[0][1])
                        or in_erie_fn(pts[-1][0], pts[-1][1])
                    )
                    fun_class = gis_lookup_fn(mid[0], mid[1], name) if in_erie else None
                    cls = classify_edge(tags, mid[0], mid[1], in_erie, fun_class)

                    edges.append(
                        {
                            "id": len(edges),
                            "u": u,
                            "v": v,
                            "name": name,
                            "norm": normalize_name(name),
                            "hw": hw,
                            "oneway": oneway,
                            "len": round(length_m, 1),
                            "inErie": in_erie,
                            "funClass": fun_class,
                            "status": cls["status"],
                            "speed": cls["speed"],
                            "speedSource": cls["speedSource"],
                            "isStateHighway": cls["isStateHighway"],
                            "reason": cls["reason"],
                            "isMedianCrossing": False,
                            "isRoundabout": tags.get("junction") == "roundabout",
                            "coords": [[round(p[0], 5), round(p[1], 5)] for p in pts],
                        }
                    )
                seg_start = i

    # Build node adjacency to repair roundabout topology, detect intersections,
    # and detect dual-carriageway median crossings.
    adj = defaultdict(list)
    for e in edges:
        adj[e["u"]].append(e)
        adj[e["v"]].append(e)

    # --- Roundabout Audit & Auto-Repair ---
    # 1. Promote roundabout rings whose incident non-roundabout legs are ALL allowed/exempt
    #    (e.g., East County Line Rd x Austin Ave x Pinnacle Blvd 25 mph roundabout!),
    #    and demote rings whose legs are all prohibited.
    # 2. Repair broken OSM divided-road one-way pairs at roundabouts where BOTH approaches
    #    between the roundabout and the same outer merge node point OUT (or both IN).
    rb_adj = defaultdict(list)
    for e in edges:
        if e["isRoundabout"]:
            rb_adj[e["u"]].append(e)
            rb_adj[e["v"]].append(e)

    rb_seen = set()
    rb_repaired_rings = 0
    rb_repaired_oneways = 0
    for e in edges:
        if not e["isRoundabout"] or e["id"] in rb_seen:
            continue
        comp_nodes = {e["u"], e["v"]}
        comp_edges = []
        q = [e["u"], e["v"]]
        while q:
            cur = q.pop()
            for re_edge in rb_adj[cur]:
                if re_edge["id"] not in rb_seen:
                    rb_seen.add(re_edge["id"])
                    comp_edges.append(re_edge)
                    for nb in (re_edge["u"], re_edge["v"]):
                        if nb not in comp_nodes:
                            comp_nodes.add(nb)
                            q.append(nb)

        # Gather non-roundabout legs touching this roundabout
        legs = []
        for nid in comp_nodes:
            for inc in adj[nid]:
                if inc["isRoundabout"]:
                    continue
                other = inc["v"] if inc["u"] == nid else inc["u"]
                if inc["oneway"] == 0:
                    d_lbl = "BOTH"
                elif (inc["u"] == nid and inc["oneway"] == 1) or (inc["v"] == nid and inc["oneway"] == -1):
                    d_lbl = "OUT"
                else:
                    d_lbl = "IN"
                legs.append((inc, nid, other, d_lbl))

        if legs:
            leg_statuses = {leg[0]["status"] for leg in legs}
            if leg_statuses <= {"allowed", "exempt"}:
                for re_edge in comp_edges:
                    if re_edge["status"] != "allowed":
                        re_edge["status"] = "allowed"
                        re_edge["speed"] = 25
                        re_edge["speedSource"] = "roundabout_25_legs"
                        re_edge["reason"] = "25 mph roundabout (all connecting streets are ≤ 25 mph)"
                        rb_repaired_rings += 1
            elif leg_statuses == {"prohibited"}:
                for re_edge in comp_edges:
                    if re_edge["status"] != "prohibited":
                        re_edge["status"] = "prohibited"
                        re_edge["speed"] = max(leg[0]["speed"] for leg in legs)
                        re_edge["reason"] = "Arterial roundabout (> 25 mph connecting roads)"

        # Detect broken divided-road one-way pairs sharing the same outer merge node
        by_outer = defaultdict(list)
        for inc, rb_nid, other_nid, d_lbl in legs:
            if d_lbl in ("IN", "OUT"):
                by_outer[(other_nid, inc["norm"])].append((inc, rb_nid, d_lbl))

        clat = sum(node_list[n][0] for n in comp_nodes) / len(comp_nodes)
        clon = sum(node_list[n][1] for n in comp_nodes) / len(comp_nodes)

        for (other_nid, _nm), pair in by_outer.items():
            if len(pair) == 2 and pair[0][2] == pair[1][2]:
                # Both one-way legs point the same way (OSM mapping error).
                # For right-hand traffic approaching from `other_nid` toward center (clat, clon),
                # the right-hand branch (larger clockwise cross product) enters IN, left branch exits OUT.
                olat, olon = node_list[other_nid]
                vx, vy = clon - olon, clat - olat  # vector from outer node toward roundabout center
                scored = []
                for inc, rb_nid, d_lbl in pair:
                    rlat, rlon = node_list[rb_nid]
                    # Midpoint of leg relative to outer->center axis
                    mid = inc["coords"][len(inc["coords"]) // 2]
                    rx, ry = mid[1] - olon, mid[0] - olat
                    # 2D cross product (v x r): negative = to the RIGHT of approaching direction (US entry lane)
                    cross = vx * ry - vy * rx
                    scored.append((cross, inc, rb_nid, d_lbl))
                scored.sort(key=lambda x: x[0])
                # scored[0] is right-hand (should be IN), scored[1] is left-hand (should be OUT)
                want_in_edge, want_in_rb = scored[0][1], scored[0][2]
                want_out_edge, want_out_rb = scored[1][1], scored[1][2]
                # Flip whichever edge contradicts desired direction
                target = want_in_edge if pair[0][2] == "OUT" else want_out_edge
                target["u"], target["v"] = target["v"], target["u"]
                target["coords"] = list(reversed(target["coords"]))
                rb_repaired_oneways += 1

    if rb_repaired_rings or rb_repaired_oneways:
        print(f"Roundabout auto-repair: {rb_repaired_rings} ring segments promoted to 25 mph, {rb_repaired_oneways} broken one-way approach fixed")
        # Rebuild adj after any u/v swap
        adj = defaultdict(list)
        for e in edges:
            adj[e["u"]].append(e)
            adj[e["v"]].append(e)

    # Apply saved Admin Manual Road Fixes (`data/manual_road_fixes.json`)
    applied_road_fixes = 0
    for rf in road_fixes_data.get("fixes", []):
        rlat, rlon = rf.get("midLat"), rf.get("midLon")
        if rlat is None or rlon is None:
            continue
        rf_norm = normalize_name(rf.get("name") or "")
        best_e = None
        best_score = 45.0
        for e in edges:
            mid = e["coords"][len(e["coords"]) // 2]
            if abs(mid[0] - rlat) > 0.001 or abs(mid[1] - rlon) > 0.0012:
                continue
            d = haversine_m(rlat, rlon, mid[0], mid[1])
            score = d * (0.4 if (rf_norm and e["norm"] == rf_norm) else 1.0)
            if score < best_score:
                best_score = score
                best_e = e
        if best_e is not None:
            if rf.get("status"):
                best_e["status"] = rf["status"]
            if rf.get("speed") is not None:
                best_e["speed"] = int(rf["speed"])
            if rf.get("oneway") is not None:
                best_e["oneway"] = int(rf["oneway"])
            best_e["speedSource"] = "manual_road_fix"
            best_e["reason"] = rf.get("note") or f"Manual Admin road fix ({rf.get('id', 'ROAD')})"
            best_e["roadFixId"] = rf.get("id")
            applied_road_fixes += 1
    if applied_road_fixes:
        print(f"Applied {applied_road_fixes} saved Admin manual road fixes")

    def edge_bearing_from(e, nid):
        pts = e["coords"]
        if e["u"] == nid:
            return bearing_deg(pts[0][0], pts[0][1], pts[1][0], pts[1][1])
        else:
            return bearing_deg(pts[-1][0], pts[-1][1], pts[-2][0], pts[-2][1])

    ALLOWED_SET = {"allowed", "exempt", "caution", "outside_25"}

    # Detect dual-carriageway median crossing connectors:
    # A short (<= 55m) prohibited/unclassified edge between two nodes that BOTH touch
    # prohibited roadways, where both endpoints also touch allowed streets (or lead across
    # the median perpendicularly to the arterial).
    median_count = 0
    for e in edges:
        if e["status"] != "prohibited" or e["len"] > 55.0:
            continue
        if e["hw"] in ("motorway", "motorway_link", "trunk", "trunk_link"):
            continue
        u, v = e["u"], e["v"]
        u_edges = [x for x in adj[u] if x["id"] != e["id"]]
        v_edges = [x for x in adj[v] if x["id"] != e["id"]]
        u_has_allowed = any(x["status"] in ALLOWED_SET for x in u_edges)
        v_has_allowed = any(x["status"] in ALLOWED_SET for x in v_edges)
        u_proh = [x for x in u_edges if x["status"] == "prohibited"]
        v_proh = [x for x in v_edges if x["status"] == "prohibited"]
        if not (u_has_allowed and v_has_allowed and u_proh and v_proh):
            continue

        # Check geometry: is this edge roughly perpendicular to the prohibited arterial at u & v?
        b_uv = edge_bearing_from(e, u)
        u_art_angles = [angle_diff_deg(b_uv, edge_bearing_from(x, u)) for x in u_proh]
        # Perpendicular means angle between 45 and 135 degrees relative to arterial
        perp_u = any(45 <= a <= 135 for a in u_art_angles)
        # Also check name differs from the arterial being crossed
        u_art_names = {x["norm"] for x in u_proh if x["norm"]}
        name_differs = bool(e["norm"]) and e["norm"] not in u_art_names
        if perp_u or name_differs:
            e["isMedianCrossing"] = True
            e["crossingSpeed"] = max([e["speed"]] + [x["speed"] for x in u_proh + v_proh])
            e["crossingStateHighway"] = e["isStateHighway"] or any(
                x["isStateHighway"] for x in u_proh + v_proh
            )
            median_count += 1

    print(f"Detected {median_count} dual-carriageway median crossing connectors")

    # Classify every intersection node
    crossings = []
    node_meta = []  # parallel to node_list: {sig, stop, proh, prohSpeed, stateHwy, crossing}
    for nid, (lat, lon) in enumerate(node_list):
        inc = adj.get(nid, [])
        has_sig = near_control(lat, lon, sig_grid, 38.0)
        has_stop = near_control(lat, lon, stop_grid, 22.0)
        allowed_inc = [x for x in inc if x["status"] in ALLOWED_SET]
        proh_inc = [x for x in inc if x["status"] == "prohibited" and not x["isMedianCrossing"]]
        median_inc = [x for x in inc if x["isMedianCrossing"]]

        touches_proh = len(proh_inc) > 0
        max_proh_speed = max((x["speed"] for x in proh_inc), default=0)
        touches_sh = any(x["isStateHighway"] for x in proh_inc)

        # Is this a true at-grade crossing node? (Allowed street meets >25 mph road AND
        # either another allowed street continues across, or a median crossing continues across)
        is_crossing = False
        if allowed_inc and touches_proh and (len(allowed_inc) >= 2 or len(median_inc) >= 1):
            # Check that at least one pair of allowed/median legs actually crosses the prohibited road
            proh_bearings = [edge_bearing_from(x, nid) for x in proh_inc]
            leg_bearings = [edge_bearing_from(x, nid) for x in allowed_inc + median_inc]
            for i in range(len(leg_bearings)):
                for j in range(i + 1, len(leg_bearings)):
                    if angle_diff_deg(leg_bearings[i], leg_bearings[j]) >= 110:
                        is_crossing = True
                        break
                if is_crossing:
                    break

        meta = {
            "sig": has_sig,
            "stop": has_stop,
            "proh": touches_proh,
            "prohSpeed": max_proh_speed,
            "sh": touches_sh,
            "cross": is_crossing,
        }
        node_meta.append(meta)

        if is_crossing and in_erie_fn(lat, lon):
            # Gather street names at this crossing
            proh_names = sorted({x["name"] for x in proh_inc if x["name"] != "Unnamed Road"})
            all_names = sorted({x["name"] for x in allowed_inc if x["name"] != "Unnamed Road"})
            crossings.append(
                {
                    "nid": nid,
                    "lat": lat,
                    "lon": lon,
                    "signal": has_sig,
                    "stop": has_stop,
                    "stateHighway": touches_sh,
                    "maxSpeed": max_proh_speed,
                    "crossedRoad": " / ".join(proh_names[:2]) or "Arterial Road",
                    "localRoad": " / ".join(all_names[:2]) or "Local Street",
                }
            )

    # Deduplicate crossing markers that are within 40m of each other (e.g., two sides of a dual carriageway)
    dedup_crossings = []
    for c in sorted(crossings, key=lambda x: (not x["signal"], -x["maxSpeed"])):
        if any(haversine_m(c["lat"], c["lon"], d["lat"], d["lon"]) < 42.0 for d in dedup_crossings):
            continue
        dedup_crossings.append(c)

    print(f"Identified {len(dedup_crossings)} Erie arterial/highway intersection crossings")

    # Add Town of Erie multi-use trails (SPINE + LOCAL) as `status: "trail"` edges
    # with a non-user-visible heuristic stitcher connecting:
    #   (a) trails to any nearby point along legal roads (including mid-block / cul-de-sacs) within ~115 ft (35m)
    #   (b) disconnected trail ends/segments to nearby trails within ~115 ft (35m)
    # without crossing prohibited arterials/highways.
    HEURISTIC_MAX_M = 35.0  # ~115 ft

    # Spatial index of prohibited road segments so heuristic bridges never leap across arterials
    proh_grid = defaultdict(list)
    pcell = 0.001
    for e in edges:
        if e["status"] == "prohibited" and not e["isMedianCrossing"]:
            pts = e["coords"]
            for k in range(len(pts) - 1):
                p1, p2 = pts[k], pts[k + 1]
                gx1, gy1 = int(min(p1[0], p2[0]) / pcell), int(min(p1[1], p2[1]) / pcell)
                gx2, gy2 = int(max(p1[0], p2[0]) / pcell), int(max(p1[1], p2[1]) / pcell)
                for gx in range(gx1, gx2 + 1):
                    for gy in range(gy1, gy2 + 1):
                        proh_grid[(gx, gy)].append((p1, p2))

    def crosses_prohibited_road(p1, p2):
        gx1, gy1 = int(min(p1[0], p2[0]) / pcell), int(min(p1[1], p2[1]) / pcell)
        gx2, gy2 = int(max(p1[0], p2[0]) / pcell), int(max(p1[1], p2[1]) / pcell)
        for gx in range(gx1, gx2 + 1):
            for gy in range(gy1, gy2 + 1):
                for q1, q2 in proh_grid.get((gx, gy), ()):
                    if segments_intersect(p1, p2, q1, q2):
                        return True
        return False

    # Dense sample of legal road vertices (endpoints + interior vertices) so trails can stitch mid-block
    road_sample_grid = defaultdict(list)
    rcell = 0.0005  # ~50m
    legal_road_nodes = set()
    road_edge_by_id = {}

    for e in edges:
        if e["status"] in ALLOWED_SET:
            legal_road_nodes.add(e["u"])
            legal_road_nodes.add(e["v"])
            road_edge_by_id[e["id"]] = e
            pts = e["coords"]
            for idx_pt, pt in enumerate(pts):
                if idx_pt == 0:
                    rec = (e["id"], 0, e["u"], pt[0], pt[1])
                elif idx_pt == len(pts) - 1:
                    rec = (e["id"], idx_pt, e["v"], pt[0], pt[1])
                else:
                    rec = (e["id"], idx_pt, None, pt[0], pt[1])
                road_sample_grid[(int(pt[0] / rcell), int(pt[1] / rcell))].append(rec)
                # Also add midpoint on long straight road segments (>30m)
                if idx_pt < len(pts) - 1:
                    nxt = pts[idx_pt + 1]
                    seg_len = haversine_m(pt[0], pt[1], nxt[0], nxt[1])
                    if seg_len > 30.0:
                        steps = int(seg_len // 22.0)
                        for st_i in range(1, steps + 1):
                            frac = st_i / (steps + 1)
                            mlat = pt[0] + (nxt[0] - pt[0]) * frac
                            mlon = pt[1] + (nxt[1] - pt[1]) * frac
                            road_sample_grid[(int(mlat / rcell), int(mlon / rcell))].append(
                                (e["id"], idx_pt + frac, None, mlat, mlon)
                            )

    def nearest_road_target(lat, lon, max_m=HEURISTIC_MAX_M):
        gx, gy = int(lat / rcell), int(lon / rcell)
        best = None
        best_d = max_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for rec in road_sample_grid.get((gx + dx, gy + dy), ()):
                    eid, frac_idx, existing_nid, rlat, rlon = rec
                    d = haversine_m(lat, lon, rlat, rlon)
                    # Slight preference for existing intersection nodes when nearly tied
                    eff_d = d - (3.0 if existing_nid is not None else 0.0)
                    if eff_d < best_d:
                        if d > 6.0 and crosses_prohibited_road((lat, lon), (rlat, rlon)):
                            continue
                        best_d = eff_d
                        best = (eid, frac_idx, existing_nid, rlat, rlon, d)
        return best

    # Track split points to insert cleanly into legal road edges
    road_splits = defaultdict(list)  # road_eid -> [(frac_idx, nid, lat, lon)]

    def materialize_road_node(target):
        eid, frac_idx, existing_nid, rlat, rlon, _d = target
        if existing_nid is not None:
            return existing_nid
        # Reuse an already-created split node on this edge within 8m
        for _fi, snid, slat, slon in road_splits[eid]:
            if haversine_m(rlat, rlon, slat, slon) <= 8.0:
                return snid
        snid = len(node_list)
        node_list.append([round(rlat, 6), round(rlon, 6)])
        node_meta.append({"sig": False, "stop": False, "proh": False, "prohSpeed": 0, "sh": False, "cross": False})
        legal_road_nodes.add(snid)
        road_splits[eid].append((frac_idx, snid, rlat, rlon))
        return snid

    trail_node_grid = defaultdict(list)
    tcell = 0.0002  # ~20m
    trail_nodes = set()

    def get_or_create_trail_node(lat, lon):
        # Snap directly to an existing legal road intersection/point within 12m
        rt = nearest_road_target(lat, lon, 12.0)
        if rt is not None:
            rnid = materialize_road_node(rt)
            trail_nodes.add(rnid)
            return rnid
        # Snap to an existing trail node within 8m so adjacent GIS trail pieces connect
        gx, gy = int(lat / tcell), int(lon / tcell)
        best_tn, best_td = None, 8.0
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for tn, tlat, tlon in trail_node_grid.get((gx + dx, gy + dy), ()):
                    d = haversine_m(lat, lon, tlat, tlon)
                    if d < best_td:
                        best_td = d
                        best_tn = tn
        if best_tn is not None:
            return best_tn
        idx = len(node_list)
        node_list.append([round(lat, 6), round(lon, 6)])
        node_meta.append({"sig": False, "stop": False, "proh": False, "prohSpeed": 0, "sh": False, "cross": False})
        trail_node_grid[(gx, gy)].append((idx, lat, lon))
        trail_nodes.add(idx)
        return idx

    trail_edge_count = 0
    trail_road_links = 0
    trail_trail_links = 0
    trail_adj = defaultdict(set)

    for feat in gis_trails.get("features", []):
        props = feat.get("properties", {})
        ttype = props.get("TRAIL_TYPE_ER") or ""
        if ttype not in ("SPINE", "LOCAL"):
            continue
        geom = feat.get("geometry")
        if not geom:
            continue
        lines = []
        if geom["type"] == "LineString":
            lines = [geom["coordinates"]]
        elif geom["type"] == "MultiLineString":
            lines = geom["coordinates"]

        raw_tname = props.get("NAME")
        tname = raw_tname if (raw_tname and raw_tname.lower() != "unnamed") else f"Erie {ttype.title()} Trail"

        for raw_line in lines:
            if len(raw_line) < 2:
                continue
            pts = [(c[1], c[0]) for c in raw_line]  # (lat, lon)
            # Split trails where an interior vertex passes near a legal road (<24m)
            split_indices = [0]
            last_split_pt = pts[0]
            for i in range(1, len(pts) - 1):
                if haversine_m(last_split_pt[0], last_split_pt[1], pts[i][0], pts[i][1]) < 25.0:
                    continue
                rt = nearest_road_target(pts[i][0], pts[i][1], 24.0)
                if rt is not None:
                    split_indices.append(i)
                    last_split_pt = pts[i]
            split_indices.append(len(pts) - 1)

            for s_idx in range(len(split_indices) - 1):
                a, b = split_indices[s_idx], split_indices[s_idx + 1]
                seg = pts[a : b + 1]
                if len(seg) < 2:
                    continue
                u = get_or_create_trail_node(seg[0][0], seg[0][1])
                v = get_or_create_trail_node(seg[-1][0], seg[-1][1])
                if u == v:
                    continue
                length_m = 0.0
                for k in range(len(seg) - 1):
                    length_m += haversine_m(seg[k][0], seg[k][1], seg[k + 1][0], seg[k + 1][1])
                if length_m < 2.0:
                    continue
                simp = [seg[0]]
                for p in seg[1:-1]:
                    if haversine_m(simp[-1][0], simp[-1][1], p[0], p[1]) >= 8.0:
                        simp.append(p)
                simp.append(seg[-1])

                edges.append(
                    {
                        "id": len(edges),
                        "u": u,
                        "v": v,
                        "name": tname,
                        "norm": normalize_name(tname),
                        "hw": "trail",
                        "oneway": 0,
                        "len": round(length_m, 1),
                        "inErie": True,
                        "funClass": f"Trail ({ttype.title()})",
                        "status": "trail",
                        "speed": 0,
                        "speedSource": "erie_gis_trail",
                        "isStateHighway": False,
                        "reason": "Town of Erie multi-use trail (prohibited under § 6-11-14)",
                        "isMedianCrossing": False,
                        "isRoundabout": False,
                        "isHeuristic": False,
                        "coords": [[round(p[0], 5), round(p[1], 5)] for p in simp],
                    }
                )
                trail_adj[u].add(v)
                trail_adj[v].add(u)
                trail_edge_count += 1

    # Heuristic Pass 1: Connect trail nodes within HEURISTIC_MAX_M (~115 ft) of ANY legal road segment
    linked_trail_to_road = set()
    for tn in list(trail_nodes):
        if tn in legal_road_nodes or tn in linked_trail_to_road:
            continue
        tlat, tlon = node_list[tn]
        rt = nearest_road_target(tlat, tlon, HEURISTIC_MAX_M)
        if rt is not None:
            rnid = materialize_road_node(rt)
            if rnid != tn:
                linked_trail_to_road.add(tn)
                rlat, rlon = node_list[rnid]
                dist_m = haversine_m(tlat, tlon, rlat, rlon)
                edges.append(
                    {
                        "id": len(edges),
                        "u": tn,
                        "v": rnid,
                        "name": "Path Connector",
                        "norm": "path connector",
                        "hw": "trail",
                        "oneway": 0,
                        "len": round(max(dist_m, 1.0), 1),
                        "inErie": True,
                        "funClass": "Heuristic Connector",
                        "status": "trail",
                        "speed": 0,
                        "speedSource": "heuristic_connector",
                        "isStateHighway": False,
                        "reason": "Non-visible trail-to-road proximity connector",
                        "isMedianCrossing": False,
                        "isRoundabout": False,
                        "isHeuristic": True,
                        "coords": [[round(tlat, 5), round(tlon, 5)], [round(rlat, 5), round(rlon, 5)]],
                    }
                )
                trail_adj[tn].add(rnid)
                trail_adj[rnid].add(tn)
                trail_road_links += 1

    # Materialize any mid-segment road splits cleanly so routed streets seamlessly meet stitched trails
    if road_splits:
        new_edges = []
        split_count = 0
        for e in edges:
            splits = road_splits.get(e["id"])
            if not splits:
                new_edges.append(e)
                continue
            # Sort split points along the edge polyline
            splits.sort(key=lambda x: x[0])
            pts = e["coords"]
            # Build ordered sub-polylines between split vertices
            chain_nodes = [e["u"]] + [s[1] for s in splits] + [e["v"]]
            chain_pos = [0.0] + [s[0] for s in splits] + [float(len(pts) - 1)]
            chain_pts = [pts[0]] + [[round(s[2], 5), round(s[3], 5)] for s in splits] + [pts[-1]]

            for k in range(len(chain_nodes) - 1):
                su, sv = chain_nodes[k], chain_nodes[k + 1]
                if su == sv:
                    continue
                p_start = chain_pos[k]
                p_end = chain_pos[k + 1]
                sub_coords = [chain_pts[k]]
                for idx_pt in range(int(math.floor(p_start)) + 1, int(math.ceil(p_end))):
                    if 0 <= idx_pt < len(pts):
                        sub_coords.append(pts[idx_pt])
                sub_coords.append(chain_pts[k + 1])
                sub_len = 0.0
                for m in range(len(sub_coords) - 1):
                    sub_len += haversine_m(sub_coords[m][0], sub_coords[m][1], sub_coords[m + 1][0], sub_coords[m + 1][1])
                sub_e = dict(e)
                sub_e["u"] = su
                sub_e["v"] = sv
                sub_e["len"] = round(max(sub_len, 1.0), 1)
                sub_e["coords"] = sub_coords
                new_edges.append(sub_e)
            split_count += 1
        # Re-assign sequential edge IDs
        for idx_e, e in enumerate(new_edges):
            e["id"] = idx_e
        edges = new_edges
        print(f"Split {split_count} legal road segments mid-block to connect nearby trails")

    # Heuristic Pass 2: Connect nearby trail nodes / dead ends within HEURISTIC_MAX_M (~115 ft)
    # when not already connected within <= 3 hops in the trail graph and not crossing a prohibited arterial
    all_t_grid = defaultdict(list)
    tt_cell = 0.0004  # ~40m
    for tn in trail_nodes:
        lat, lon = node_list[tn]
        all_t_grid[(int(lat / tt_cell), int(lon / tt_cell))].append((tn, lat, lon))

    def within_k_hops(start_n, target_n, k=3):
        seen_h = {start_n}
        frontier = [start_n]
        for _ in range(k):
            nxt = []
            for cur in frontier:
                for nb in trail_adj.get(cur, ()):
                    if nb == target_n:
                        return True
                    if nb not in seen_h:
                        seen_h.add(nb)
                        nxt.append(nb)
            frontier = nxt
            if not frontier:
                break
        return False

    # Prioritize dead-end trail tips (degree == 1) first, then junctions
    ordered_tnodes = sorted(trail_nodes, key=lambda n: len(trail_adj.get(n, ())))
    for tn in ordered_tnodes:
        lat, lon = node_list[tn]
        gx, gy = int(lat / tt_cell), int(lon / tt_cell)
        best_nb, best_d = None, HEURISTIC_MAX_M
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for nb, nlat, nlon in all_t_grid.get((gx + dx, gy + dy), ()):
                    if nb == tn:
                        continue
                    d = haversine_m(lat, lon, nlat, nlon)
                    if d < best_d:
                        if within_k_hops(tn, nb, 3):
                            continue
                        if d > 8.0 and crosses_prohibited_road((lat, lon), (nlat, nlon)):
                            continue
                        best_d = d
                        best_nb = (nb, nlat, nlon, d)
        if best_nb is not None:
            nb, nlat, nlon, d = best_nb
            edges.append(
                {
                    "id": len(edges),
                    "u": tn,
                    "v": nb,
                    "name": "Path Connector",
                    "norm": "path connector",
                    "hw": "trail",
                    "oneway": 0,
                    "len": round(max(d, 1.0), 1),
                    "inErie": True,
                    "funClass": "Heuristic Connector",
                    "status": "trail",
                    "speed": 0,
                    "speedSource": "heuristic_connector",
                    "isStateHighway": False,
                    "reason": "Non-visible trail-to-trail proximity connector",
                    "isMedianCrossing": False,
                    "isRoundabout": False,
                    "isHeuristic": True,
                    "coords": [[round(lat, 5), round(lon, 5)], [round(nlat, 5), round(nlon, 5)]],
                }
            )
            trail_adj[tn].add(nb)
            trail_adj[nb].add(tn)
            trail_trail_links += 1

    print(
        f"Integrated {trail_edge_count} Erie multi-use trail edges "
        f"(+{trail_road_links} road-trail & +{trail_trail_links} trail-trail heuristic connectors within {int(HEURISTIC_MAX_M * 3.28084)} ft)"
    )

    # Integrate Manual Trail Fixes overlay (`data/manual_trail_fixes.geojson`) into the routing graph
    # Every fix is included as an edge (status="trail" if enabled, or "manual_fix_disabled" if needs review)
    # so users can toggle individual fixes live in the browser UI or edit `data/manual_trail_fixes.geojson`.
    mf_enabled_count = 0
    mf_review_count = 0

    def nearest_any_trail_or_road_node(lat, lon, max_m=45.0):
        # First check existing trail nodes
        gx, gy = int(lat / tt_cell), int(lon / tt_cell)
        best_n, best_d = None, max_m
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for nb, nlat, nlon in all_t_grid.get((gx + dx, gy + dy), ()):
                    d = haversine_m(lat, lon, nlat, nlon)
                    if d < best_d:
                        best_d = d
                        best_n = nb
        if best_n is not None:
            return best_n
        # Fallback: nearest legal road node
        rt = nearest_road_target(lat, lon, max_m)
        if rt is not None:
            return materialize_road_node(rt)
        idx = len(node_list)
        node_list.append([round(lat, 6), round(lon, 6)])
        node_meta.append({"sig": False, "stop": False, "proh": False, "prohSpeed": 0, "sh": False, "cross": False})
        return idx

    for feat in manual_fixes_gj.get("features", []):
        props = feat.get("properties", {})
        geom = feat.get("geometry", {})
        if geom.get("type") != "LineString":
            continue
        raw_coords = geom.get("coordinates", [])
        if len(raw_coords) < 2:
            continue
        pts = [(c[1], c[0]) for c in raw_coords]
        end_dist = haversine_m(pts[0][0], pts[0][1], pts[-1][0], pts[-1][1])
        snap_r = min(18.0, max(6.0, end_dist * 0.35))
        u = nearest_any_trail_or_road_node(pts[0][0], pts[0][1], snap_r)
        v = nearest_any_trail_or_road_node(pts[-1][0], pts[-1][1], snap_r)
        if u == v:
            continue
        # Ensure endpoints match connected graph nodes cleanly
        full_pts = [(node_list[u][0], node_list[u][1])] + pts[1:-1] + [(node_list[v][0], node_list[v][1])]
        length_m = sum(
            haversine_m(full_pts[k][0], full_pts[k][1], full_pts[k + 1][0], full_pts[k + 1][1])
            for k in range(len(full_pts) - 1)
        )
        enabled = bool(props.get("enabled", True))
        fix_id = props.get("id") or f"FIX-{len(edges)}"
        fix_edge_id = len(edges)
        props["edgeId"] = fix_edge_id  # link GeoJSON overlay feature to routing graph edge for live toggling
        edges.append(
            {
                "id": fix_edge_id,
                "u": u,
                "v": v,
                "name": props.get("name") or f"Manual Trail Fix {fix_id}",
                "norm": normalize_name(props.get("name") or fix_id),
                "hw": "trail",
                "oneway": 0,
                "len": round(max(length_m, 2.0), 1),
                "inErie": True,
                "funClass": "Manual Trail Fix",
                "status": "trail" if enabled else "manual_fix_disabled",
                "speed": 0,
                "speedSource": "manual_trail_fix",
                "isStateHighway": False,
                "reason": props.get("evidence") or "Manual trail fix overlay connection",
                "isMedianCrossing": False,
                "isRoundabout": False,
                "isHeuristic": False,
                "isManualFix": True,
                "fixId": fix_id,
                "coords": [[round(p[0], 5), round(p[1], 5)] for p in full_pts],
            }
        )
        if enabled:
            mf_enabled_count += 1
        else:
            mf_review_count += 1

    print(f"Integrated Manual Trail Fixes overlay: {mf_enabled_count} active, {mf_review_count} flagged for satellite review")

    # Summary stats
    from collections import Counter
    st_counts = Counter((e["status"], e["inErie"]) for e in edges)
    print("Edge classification breakdown:", dict(st_counts))

    # Compact network output for browser (fast load + crisp rendering)
    compact_edges = []
    for e in edges:
        compact_edges.append(
            {
                "id": e["id"],
                "u": e["u"],
                "v": e["v"],
                "n": e["name"],
                "hw": e["hw"],
                "ow": e["oneway"],
                "l": e["len"],
                "ie": 1 if e["inErie"] else 0,
                "fc": e["funClass"] or "",
                "s": e["status"],
                "sp": e["speed"],
                "src": e["speedSource"],
                "sh": 1 if e["isStateHighway"] else 0,
                "mc": 1 if e["isMedianCrossing"] else 0,
                "rb": 1 if e["isRoundabout"] else 0,
                "hc": 1 if e.get("isHeuristic") else 0,
                "mf": 1 if e.get("isManualFix") else 0,
                "rf": e.get("roadFixId") or "",
                "r": e["reason"],
                "c": e["coords"],
            }
        )

    compact_nodes = [
        [
            node_list[i][0],
            node_list[i][1],
            (1 if node_meta[i]["sig"] else 0)
            | (2 if node_meta[i]["stop"] else 0)
            | (4 if node_meta[i]["proh"] else 0)
            | (8 if node_meta[i]["sh"] else 0)
            | (16 if node_meta[i]["cross"] else 0),
            node_meta[i]["prohSpeed"],
        ]
        for i in range(len(node_list))
    ]

    network_out = {
        "meta": {
            "city": "Erie, Colorado",
            "ordinance": "Town of Erie Municipal Code § 6-11-14 (Operation of Golf Cars)",
            "edgeCount": len(compact_edges),
            "nodeCount": len(compact_nodes),
            "crossingCount": len(dedup_crossings),
        },
        "nodes": compact_nodes,
        "edges": compact_edges,
        "crossings": dedup_crossings,
    }
    net_path = os.path.join(OUT_DIR, "erie_network.json")
    with open(net_path, "w") as f:
        json.dump(network_out, f, separators=(",", ":"))
    print(f"Saved {net_path} ({os.path.getsize(net_path) / 1024:.1f} KB)")

    # 2. Save simplified Town Boundary GeoJSON
    boundary_feats = []
    for feat in gis_boundary.get("features", []):
        geom = feat.get("geometry", {})
        if geom.get("type") == "Polygon":
            geom = {"type": "Polygon", "coordinates": [simplify_coords(r, 5) for r in geom["coordinates"]]}
        elif geom.get("type") == "MultiPolygon":
            geom = {
                "type": "MultiPolygon",
                "coordinates": [[simplify_coords(r, 5) for r in p] for p in geom["coordinates"]],
            }
        boundary_feats.append({"type": "Feature", "properties": {"name": "Town of Erie"}, "geometry": geom})
    bnd_path = os.path.join(OUT_DIR, "erie_boundary.json")
    with open(bnd_path, "w") as f:
        json.dump({"type": "FeatureCollection", "features": boundary_feats}, f, separators=(",", ":"))
    print(f"Saved {bnd_path} ({os.path.getsize(bnd_path) / 1024:.1f} KB)")

    # 3. Save prohibited Town of Erie multi-use trails (SPINE + LOCAL + PRIMITIVE + SINGLETRACK)
    trail_feats = []
    for feat in gis_trails.get("features", []):
        props = feat.get("properties", {})
        ttype = props.get("TRAIL_TYPE_ER") or ""
        if ttype not in ("SPINE", "LOCAL", "PRIMITIVE", "SINGLETRACK"):
            continue
        geom = feat.get("geometry")
        if not geom:
            continue
        if geom["type"] == "LineString":
            coords = simplify_coords(geom["coordinates"], 5)
            if len(coords) < 2:
                continue
            sgeom = {"type": "LineString", "coordinates": coords}
        elif geom["type"] == "MultiLineString":
            lines = [simplify_coords(ln, 5) for ln in geom["coordinates"] if len(ln) >= 2]
            if not lines:
                continue
            sgeom = {"type": "MultiLineString", "coordinates": lines}
        else:
            continue
        tname = props.get("NAME")
        if not tname or tname.lower() == "unnamed":
            tname = f"Erie {ttype.title()} Trail"
        trail_feats.append(
            {
                "type": "Feature",
                "properties": {"name": tname, "type": ttype},
                "geometry": sgeom,
            }
        )
    trails_path = os.path.join(OUT_DIR, "erie_trails.json")
    with open(trails_path, "w") as f:
        json.dump({"type": "FeatureCollection", "features": trail_feats}, f, separators=(",", ":"))
    print(f"Saved {trails_path} ({len(trail_feats)} trails, {os.path.getsize(trails_path) / 1024:.1f} KB)")

    # 3b. Save separate Manual Trail Fixes GeoJSON overlay for the map UI
    mf_out_path = os.path.join(OUT_DIR, "manual_trail_fixes.json")
    with open(mf_out_path, "w") as f:
        json.dump(manual_fixes_gj, f, separators=(",", ":"))
    print(
        f"Saved {mf_out_path} ({len(manual_fixes_gj.get('features', []))} fixes, "
        f"{os.path.getsize(mf_out_path) / 1024:.1f} KB)"
    )

    rf_out_path = os.path.join(OUT_DIR, "manual_road_fixes.json")
    with open(rf_out_path, "w") as f:
        json.dump(road_fixes_data, f, separators=(",", ":"))
    print(f"Saved {rf_out_path} ({len(road_fixes_data.get('fixes', []))} manual road fixes)")

    # 4. Build searchable Erie places (curated landmarks + parks + schools + subdivisions + streets)
    places = [
        {"name": "Downtown Erie (Briggs Street)", "cat": "Landmark", "lat": 40.0503, "lon": -105.0499},
        {"name": "Erie Community Center", "cat": "Civic", "lat": 40.0392, "lon": -105.05073},
        {"name": "Erie Community Library", "cat": "Civic", "lat": 40.0393, "lon": -105.0513},
        {"name": "Erie Community Park", "cat": "Park", "lat": 40.04111, "lon": -105.04998},
        {"name": "Erie Town Hall", "cat": "Civic", "lat": 40.0506, "lon": -105.0497},
        {"name": "Colorado National Golf Club", "cat": "Golf", "lat": 40.0085, "lon": -105.0252},
        {"name": "Coal Creek Park", "cat": "Park", "lat": 40.0502, "lon": -105.0450},
        {"name": "Erie Commons (King Soopers)", "cat": "Shopping", "lat": 40.0365, "lon": -105.0537},
        {"name": "Nine Mile Corner (King Soopers / Lowe's)", "cat": "Shopping", "lat": 40.0155, "lon": -105.0865},
        {"name": "Arapahoe Marketplace (Safeway)", "cat": "Shopping", "lat": 40.0167, "lon": -105.0755},
        {"name": "Vista Ridge Community Center", "cat": "Civic", "lat": 40.0079, "lon": -105.0338},
        {"name": "Thomas Reservoir", "cat": "Park", "lat": 40.0368, "lon": -105.0685},
        {"name": "Erie Municipal Airport", "cat": "Landmark", "lat": 40.0102, "lon": -105.0480},
        {"name": "Erie Elementary", "cat": "School", "lat": 40.0503, "lon": -105.0556},
    ]
    seen_places = {p["name"].lower() for p in places}

    def geom_centroid(geom):
        pts = []
        def collect(c):
            if not c:
                return
            if isinstance(c[0], (int, float)):
                pts.append((c[1], c[0]))
            else:
                for sub in c:
                    collect(sub)
        collect(geom.get("coordinates", []))
        if not pts:
            return None
        return (round(sum(p[0] for p in pts) / len(pts), 5), round(sum(p[1] for p in pts) / len(pts), 5))

    K12_SCHOOL_TYPES = {"ELEMENTARY", "MIDDLE SCHOOL", "HIGH SCHOOL", "K-8", "PK-8"}
    for feat in gis_schools.get("features", []):
        props = feat.get("properties", {})
        raw_nm = (props.get("Name") or "").strip()
        if not raw_nm:
            continue
        # Clean up ALL-CAPS GIS names and known GIS typo
        nm = raw_nm.title() if raw_nm.isupper() else raw_nm
        nm = nm.replace("Pk-8", "PK-8").replace("K-8", "K-8").replace("Prepatory", "Preparatory").replace("Llc", "LLC")
        if nm.lower() in seen_places or "lafayette elementary" in nm.lower():
            continue
        c = geom_centroid(feat.get("geometry", {}))
        if c:
            stype = (props.get("Type") or "").strip().upper()
            cat = "School" if stype in K12_SCHOOL_TYPES else "Preschool"
            places.append({"name": nm, "cat": cat, "lat": c[0], "lon": c[1]})
            seen_places.add(nm.lower())

    for feat in gis_parks.get("features", []):
        nm = (feat.get("properties", {}).get("NAME") or "").strip()
        if not nm or "filing" in nm.lower() or nm.lower() == "erie community park l" or nm.lower() in seen_places:
            continue
        c = geom_centroid(feat.get("geometry", {}))
        if c:
            places.append({"name": nm, "cat": "Park", "lat": c[0], "lon": c[1]})
            seen_places.add(nm.lower())

    sub_pts = defaultdict(list)
    for feat in gis_subdivisions.get("features", []):
        nm = (feat.get("properties", {}).get("SUBDIVISIO") or "").strip()
        if not nm:
            continue
        c = geom_centroid(feat.get("geometry", {}))
        if c:
            sub_pts[nm.title()].append(c)
    for nm, pts in sorted(sub_pts.items()):
        if nm.lower() in seen_places or "minor" in nm.lower() or "landfill" in nm.lower():
            continue
        lat = round(sum(p[0] for p in pts) / len(pts), 5)
        lon = round(sum(p[1] for p in pts) / len(pts), 5)
        places.append({"name": nm, "cat": "Neighborhood", "lat": lat, "lon": lon})
        seen_places.add(nm.lower())

    # Add unique named Erie streets for instant search
    street_pts = defaultdict(list)
    for e in edges:
        if e["inErie"] and e["name"] != "Unnamed Road":
            mid = e["coords"][len(e["coords"]) // 2]
            street_pts[e["name"]].append(mid)
    for nm, pts in sorted(street_pts.items()):
        if nm.lower() in seen_places:
            continue
        lat = round(sum(p[0] for p in pts) / len(pts), 5)
        lon = round(sum(p[1] for p in pts) / len(pts), 5)
        places.append({"name": nm, "cat": "Street", "lat": lat, "lon": lon})

    places_path = os.path.join(OUT_DIR, "erie_places.json")
    with open(places_path, "w") as f:
        json.dump(places, f, separators=(",", ":"))
    print(f"Saved {places_path} ({len(places)} searchable Erie places)")

    # 5. Export compact Erie GIS street address ranges for offline house-number geocoding
    # Each entry: [displayStreet, normStreet, fromNum, toNum, startLat, startLon, endLat, endLon]
    addr_ranges = []
    for feat in gis_streets.get("features", []):
        p = feat.get("properties", {})
        raw_st = (p.get("street") or "").strip()
        if not raw_st:
            continue
        geom = feat.get("geometry") or {}
        gtype = geom.get("type")
        coords = geom.get("coordinates") or []
        if gtype == "MultiLineString" and coords:
            coords = coords[0]
        if len(coords) < 2:
            continue
        fl, tl = p.get("fromleft") or 0, p.get("toleft") or 0
        fr, tr = p.get("fromright") or 0, p.get("toright") or 0
        from_vals = [int(x) for x in (fl, fr) if isinstance(x, (int, float)) and x > 0]
        to_vals = [int(x) for x in (tl, tr) if isinstance(x, (int, float)) and x > 0]
        if not from_vals and not to_vals:
            continue
        from_num = min(from_vals) if from_vals else min(to_vals)
        to_num = max(to_vals) if to_vals else max(from_vals)
        display_st = re.sub(r"\s+", " ", raw_st).title()
        # Preserve highway/directional casing nicely
        display_st = re.sub(r"\b(Wcr|Cr|Sh|Us)\b", lambda m: m.group(1).upper(), display_st)
        norm_st = normalize_name(raw_st)
        p0, p1 = coords[0], coords[-1]
        addr_ranges.append(
            [
                display_st,
                norm_st,
                from_num,
                to_num,
                round(p0[1], 5),
                round(p0[0], 5),
                round(p1[1], 5),
                round(p1[0], 5),
            ]
        )
    addr_path = os.path.join(OUT_DIR, "erie_address_ranges.json")
    with open(addr_path, "w") as f:
        json.dump(addr_ranges, f, separators=(",", ":"))
    print(f"Saved {addr_path} ({len(addr_ranges)} Erie address blocks, {os.path.getsize(addr_path) / 1024:.1f} KB)")


if __name__ == "__main__":
    build_network()
