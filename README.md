# Erie, Colorado Golf Cart Navigation Map

Interactive golf-cart navigation map for the **Town of Erie, Colorado**, grounded in **Town of Erie Municipal Code § 6-11-14 (Operation of Golf Cars)**, official Town of Erie GIS layers, and OpenStreetMap road, speed-limit, traffic-signal, and trail data.

> **Disclaimer:** Unofficial navigation aid provided "as is" with no guarantee of accuracy, completeness, or legality. Use at your own risk and always obey posted speed limit signs, traffic laws, and Erie Police guidance. Review official rules at [erieco.gov/2009/Other-Vehicles](https://www.erieco.gov/2009/Other-Vehicles).

## Features

- **Color-Coded Erie Road Network:** Allowed streets (`≤ 25 mph` + Mountain View Blvd § 6-11-14 exception) in green, prohibited streets (`> 25 mph` / state highways) in red, 54 mapped arterial crossings, dashed Town of Erie boundary, and toggleable prohibited Town of Erie multi-use trails.
- **Turn-Aware Golf-Cart Routing:** Configurable intersection crossing policies (*All At-Grade*, *Signals Only*, *No Crossings*), § 6-11-14 *Shortest Home-Access* exception, and optional *Rule-Bending* sliders for "what-if" planning (paths up to X ft, roads ≤ X mph up to Y ft).
- **Reachable Zone Explorer:** Enter any Erie street address, park, school, or landmark (powered by an offline geocoder built from all 2,385 official Town of Erie GIS address-range blocks) to illuminate reachable streets alongside cut-off ≤25 mph neighborhood pockets and Erie landmarks/schools.
- **Audited Manual Trail Fixes Overlay:** Separate toggleable overlay ([data/manual_trail_fixes.geojson](data/manual_trail_fixes.geojson)) and audit report ([docs/trail_audit_report.md](docs/trail_audit_report.md)) documenting 141 missing/suspected trail links, underpasses, and bridges.
- **Local Admin Mode (Hidden on Hosted Read-Only Builds):** Running locally via `python3 serve.py` unlocks `⚙ Admin` mode in the footer to permanently fix road speeds/statuses/one-way directions ([data/manual_road_fixes.json](data/manual_road_fixes.json)), draw/edit/delete manual trail links, and rebuild the routing graph in one click. Static deployments (e.g., GitHub Pages) automatically run in **read-only mode**.
- **Live GPS Mode & Erie § 6-11-14 Reference:** Track live position on mobile/tablet with real-time street legality feedback.

## Local Development (With Admin Mode)

```bash
python3 serve.py
```

Open **http://127.0.0.1:8080** in your browser.

## Tests & Rebuilding Data

```bash
# Run automated routing, roundabout, rule-bending, and address geocoder tests
npm test

# Rebuild processed web datasets from raw GIS/OSM + manual road/trail fixes
npm run build-data

# Re-fetch raw Town of Erie GIS + OpenStreetMap datasets (requires internet)
python3 scripts/fetch_erie_data.py
python3 scripts/fetch_trails_complete.py
python3 scripts/audit_trails.py
```

## Hosting Read-Only Version on GitHub Pages

Pushing to `main` automatically runs tests and deploys the static `public/` directory to **GitHub Pages** via [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml). Admin editing controls are automatically hidden on non-localhost hosts.
