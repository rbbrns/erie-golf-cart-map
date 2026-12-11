#!/usr/bin/env python3
"""
Local HTTP server + localhost-only Admin API for the Erie, CO Golf Cart Navigation Map.
Supports saving road fixes (data/manual_road_fixes.json), drawing/editing/deleting
manual trail fixes (data/manual_trail_fixes.geojson), and rebuilding the routing graph.
"""

import functools
import http.server
import json
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8080))
PUBLIC_DIR = os.path.join(ROOT, "public")
DATA_DIR = os.path.join(ROOT, "data")
ROAD_FIXES_PATH = os.path.join(DATA_DIR, "manual_road_fixes.json")
TRAIL_FIXES_PATH = os.path.join(DATA_DIR, "manual_trail_fixes.geojson")
PUBLIC_ROAD_FIXES_PATH = os.path.join(PUBLIC_DIR, "data", "manual_road_fixes.json")
PUBLIC_TRAIL_FIXES_PATH = os.path.join(PUBLIC_DIR, "data", "manual_trail_fixes.json")


def read_json_file(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def write_json_file(path, data, indent=2):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=indent)


def next_fix_id(features, prefix="FIX"):
    max_num = 0
    for feat in features:
        fid = str(feat.get("properties", {}).get("id", ""))
        if fid.startswith(prefix + "-"):
            tail = fid[len(prefix) + 1 :]
            if tail.isdigit():
                max_num = max(max_num, int(tail))
    return f"{prefix}-{max_num + 1:02d}"


class ErieMapHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def _send_json(self, payload, status=200):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        if self.path == "/api/admin/state":
            road_data = read_json_file(ROAD_FIXES_PATH, {"description": "", "fixes": []})
            trail_data = read_json_file(TRAIL_FIXES_PATH, {"type": "FeatureCollection", "features": []})
            return self._send_json({"ok": True, "roadFixes": road_data, "trailFixes": trail_data})
        return super().do_GET()

    def do_POST(self):
        try:
            payload = self._read_body_json()
        except Exception as exc:
            return self._send_json({"ok": False, "error": f"Invalid JSON: {exc}"}, status=400)

        if self.path == "/api/admin/road-fix":
            return self._handle_road_fix(payload)
        if self.path == "/api/admin/trail-fix":
            return self._handle_trail_fix(payload)
        if self.path == "/api/admin/rebuild":
            return self._handle_rebuild()
        return self._send_json({"ok": False, "error": "Unknown API endpoint"}, status=404)

    def _handle_road_fix(self, payload):
        action = payload.get("action", "upsert")
        data = read_json_file(
            ROAD_FIXES_PATH,
            {
                "description": "Manual road overrides for Erie Golf Cart Navigation Map.",
                "fixes": [],
            },
        )
        fixes = data.setdefault("fixes", [])

        if action == "delete":
            fix_id = payload.get("id")
            fixes[:] = [f for f in fixes if f.get("id") != fix_id]
        else:
            fix = payload.get("fix") or {}
            fix_id = fix.get("id")
            if not fix_id:
                existing_nums = [
                    int(str(f.get("id", "")).split("-")[1])
                    for f in fixes
                    if str(f.get("id", "")).startswith("ROAD-") and str(f.get("id", "")).split("-")[1].isdigit()
                ]
                fix_id = f"ROAD-{(max(existing_nums) if existing_nums else 0) + 1:03d}"
                fix["id"] = fix_id
            replaced = False
            for i, existing in enumerate(fixes):
                if existing.get("id") == fix_id:
                    fixes[i] = fix
                    replaced = True
                    break
            if not replaced:
                fixes.append(fix)

        write_json_file(ROAD_FIXES_PATH, data, indent=2)
        write_json_file(PUBLIC_ROAD_FIXES_PATH, data, indent=None)
        return self._send_json({"ok": True, "roadFixes": data})

    def _handle_trail_fix(self, payload):
        action = payload.get("action", "add")
        gj = read_json_file(
            TRAIL_FIXES_PATH,
            {
                "type": "FeatureCollection",
                "name": "Erie Manual Trail Fixes Overlay",
                "features": [],
            },
        )
        features = gj.setdefault("features", [])

        if action == "add":
            coords = payload.get("coordinates") or []
            if len(coords) < 2:
                return self._send_json({"ok": False, "error": "Trail needs at least 2 points"}, status=400)
            fid = next_fix_id(features, "MANUAL")
            feat = {
                "type": "Feature",
                "properties": {
                    "id": fid,
                    "name": (payload.get("name") or f"Custom Trail Link {fid}").strip(),
                    "category": payload.get("category") or "manual_trail_connection",
                    "confidence": "high",
                    "enabled": bool(payload.get("enabled", True)),
                    "distance_ft": int(payload.get("distance_ft") or 0),
                    "neighborhood": payload.get("neighborhood") or "Erie",
                    "near_roads": payload.get("near_roads") or "Custom",
                    "arterials_crossed": [],
                    "evidence": (payload.get("notes") or "Added via Admin Mode").strip(),
                    "notes": (payload.get("notes") or "").strip(),
                },
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[round(float(c[0]), 5), round(float(c[1]), 5)] for c in coords],
                },
            }
            features.append(feat)
            write_json_file(TRAIL_FIXES_PATH, gj, indent=2)
            write_json_file(PUBLIC_TRAIL_FIXES_PATH, gj, indent=None)
            return self._send_json({"ok": True, "feature": feat, "trailFixes": gj})

        fid = payload.get("id")
        if not fid:
            return self._send_json({"ok": False, "error": "Missing fix id"}, status=400)

        if action == "delete":
            features[:] = [f for f in features if f.get("properties", {}).get("id") != fid]
        elif action == "update":
            for f in features:
                if f.get("properties", {}).get("id") == fid:
                    p = f["properties"]
                    if "enabled" in payload:
                        p["enabled"] = bool(payload["enabled"])
                    if "name" in payload and str(payload["name"]).strip():
                        p["name"] = str(payload["name"]).strip()
                    if "category" in payload and str(payload["category"]).strip():
                        p["category"] = str(payload["category"]).strip()
                    if "notes" in payload:
                        p["notes"] = str(payload["notes"]).strip()
                        if p["notes"]:
                            p["evidence"] = p["notes"]
                    break
        else:
            return self._send_json({"ok": False, "error": f"Unknown action: {action}"}, status=400)

        write_json_file(TRAIL_FIXES_PATH, gj, indent=2)
        write_json_file(PUBLIC_TRAIL_FIXES_PATH, gj, indent=None)
        return self._send_json({"ok": True, "trailFixes": gj})

    def _handle_rebuild(self):
        script = os.path.join(ROOT, "scripts", "build_network.py")
        proc = subprocess.run(
            [sys.executable, script],
            cwd=ROOT,
            capture_output=True,
            text=True,
            timeout=60,
        )
        if proc.returncode != 0:
            return self._send_json(
                {"ok": False, "error": proc.stderr or proc.stdout or "Rebuild failed"},
                status=500,
            )
        return self._send_json({"ok": True, "output": proc.stdout[-1200:]})


if __name__ == "__main__":
    handler = functools.partial(ErieMapHandler, directory=PUBLIC_DIR)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    print(f"Erie Golf Cart Navigation Map + Admin API running at http://127.0.0.1:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
