import { GolfCartRouter, DEFAULT_OPTIONS, haversineMeters } from './router.js';
import { ERIE_GOLF_CART_RULES } from './rules.js';
import { ErieGeocoder } from './geocoder.js';

const ERIE_CENTER = [40.0415, -105.0485];
const ERIE_ZOOM = 13;
const STORAGE_OVERRIDES = 'erie_golf_cart_overrides_v1';
const STORAGE_DISCLAIMER = 'erie_golf_cart_disclaimer_ack_v1';

const state = {
  network: null,
  places: [],
  geocoder: null,
  manualFixes: null,
  roadFixes: { fixes: [] },
  router: null,
  activeTab: 'route', // 'route' | 'reach' | 'rules'
  startPoint: null, // { name, lat, lon }
  endPoint: null,
  reachPoint: null,
  pickMode: null, // 'start' | 'end' | 'reach' | null
  admin: {
    active: false,
    tool: 'connect', // 'connect' | 'road' | 'draw'
    dirty: false,
    listOpen: false,
    listFilter: 'all', // 'all' | 'trails' | 'roads'
    listQuery: '',
    editingKey: null, // 'trail:FIX-01' | 'road:ROAD-001' | null
    drawPoints: [], // [[lat, lon], ...]
    connectFirst: null, // { lat, lon, label }
    lastQuickFixId: null,
  },
  options: { ...DEFAULT_OPTIONS, overrides: loadOverrides() },
  lastRoute: null,
  lastReach: null,
  gpsWatchId: null,
  gpsMarker: null,
  gpsCircle: null,
};

// Leaflet references
let map;
let canvasRenderer;
let basemaps = {};
let activeBasemap = 'light';
const layers = {
  boundary: null,
  trails: null,
  manualFixes: null,
  adminDraw: null,
  adminRoadHighlight: null,
  allowed: null,
  exempt: null,
  prohibited: null,
  crossings: null,
  reachable: null,
  route: null,
  markers: null,
};
const edgePolyMap = new Map(); // edgeId -> L.Polyline

function loadOverrides() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_OVERRIDES) || '{}');
  } catch {
    return {};
  }
}

function saveOverrides() {
  try {
    localStorage.setItem(STORAGE_OVERRIDES, JSON.stringify(state.options.overrides));
  } catch {
    // ignore storage quota errors
  }
  updateOverrideFooter();
}

function updateOverrideFooter() {
  const count = Object.keys(state.options.overrides).length;
  const sumEl = document.getElementById('override-summary');
  const resetBtn = document.getElementById('btn-reset-overrides');
  if (count > 0) {
    sumEl.textContent = `${count} local street override${count === 1 ? '' : 's'} active`;
    resetBtn.classList.remove('hidden');
  } else {
    sumEl.textContent = 'Data: Town of Erie GIS + OpenStreetMap';
    resetBtn.classList.add('hidden');
  }
}

let toastTimer = null;
function showToast(msg, ms = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function formatDist(meters) {
  const miles = meters / 1609.344;
  if (miles < 0.1) {
    return `${Math.round(meters * 3.28084)} ft`;
  }
  return `${miles.toFixed(2)} mi`;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function initMap() {
  map = L.map('map', {
    center: ERIE_CENTER,
    zoom: ERIE_ZOOM,
    zoomControl: false,
    preferCanvas: true,
  });

  L.control.zoom({ position: 'bottomright' }).addTo(map);

  // Dedicated panes so active routes & reachability ALWAYS render above base road/trail layers
  map.createPane('reachablePane');
  map.getPane('reachablePane').style.zIndex = '430';
  map.createPane('routePane');
  map.getPane('routePane').style.zIndex = '460';

  canvasRenderer = L.canvas({ padding: 0.5, tolerance: 8 });

  basemaps = {
    light: L.layerGroup([
      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
        { attribution: 'Tiles &copy; Esri', maxZoom: 19, maxNativeZoom: 16 }
      ),
      L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
        { attribution: '', maxZoom: 19, maxNativeZoom: 16, pane: 'overlayPane', opacity: 0.75 }
      ),
    ]),
    streets: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
    }),
    satellite: L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        attribution: 'Tiles &copy; Esri',
        maxZoom: 19,
      }
    ),
  };

  basemaps.light.addTo(map);

  layers.boundary = L.layerGroup().addTo(map);
  layers.trails = L.layerGroup(); // off by default to reduce clutter; toggleable
  layers.manualFixes = L.layerGroup(); // separate toggleable overlay for audited manual trail fixes
  layers.adminRoadHighlight = L.layerGroup().addTo(map);
  layers.prohibited = L.layerGroup().addTo(map);
  layers.allowed = L.layerGroup().addTo(map);
  layers.exempt = L.layerGroup().addTo(map);
  layers.crossings = L.layerGroup().addTo(map);
  layers.reachable = L.layerGroup().addTo(map);
  layers.route = L.layerGroup().addTo(map);
  layers.markers = L.layerGroup().addTo(map);
  layers.adminDraw = L.layerGroup().addTo(map);

  map.on('click', (ev) => {
    if (state.admin.active && state.admin.tool === 'connect') {
      handleQuickConnectClick(ev.latlng.lat, ev.latlng.lng);
      return;
    }
    if (state.admin.active && state.admin.tool === 'draw') {
      addDrawPoint(ev.latlng.lat, ev.latlng.lng);
      return;
    }
    if (state.pickMode) {
      handleMapPick(ev.latlng.lat, ev.latlng.lng);
    }
  });

  map.on('mousemove', (ev) => {
    if (state.admin.active && state.admin.tool === 'connect' && state.admin.connectFirst) {
      renderQuickConnectPreview([ev.latlng.lat, ev.latlng.lng]);
    }
  });
}

function edgeStyle(edge, dimmed = false) {
  const st = state.router.getEffectiveStatus(edge, state.options);
  const opacityScale = dimmed ? 0.2 : 1.0;

  if (st === 'allowed' || st === 'exempt') {
    return { color: '#059669', weight: 2.8, opacity: 0.82 * opacityScale };
  }
  if (st === 'caution') {
    return { color: '#d97706', weight: 2.8, opacity: 0.85 * opacityScale, dashArray: '5,4' };
  }
  if (st === 'outside_25') {
    return { color: '#10b981', weight: 1.8, opacity: 0.35 * opacityScale };
  }
  if (st === 'prohibited') {
    if (edge.sh) {
      return { color: '#991b1b', weight: 4.2, opacity: 0.85 * opacityScale };
    }
    return {
      color: '#dc2626',
      weight: edge.hw === 'primary' || edge.hw === 'motorway' ? 3.8 : 2.8,
      opacity: (edge.ie ? 0.78 : 0.4) * opacityScale,
    };
  }
  return { color: '#94a3b8', weight: 1.5, opacity: 0.25 * opacityScale };
}

function renderRoadNetwork() {
  layers.allowed.clearLayers();
  layers.exempt.clearLayers();
  layers.prohibited.clearLayers();
  edgePolyMap.clear();

  for (const edge of state.network.edges) {
    const st = state.router.getEffectiveStatus(edge, state.options);
    if (st === 'private' || st === 'trail' || st === 'manual_fix_disabled') continue;

    const poly = L.polyline(edge.c, {
      ...edgeStyle(edge, false),
      renderer: canvasRenderer,
      interactive: true,
    });

    poly.on('click', (ev) => {
      if (state.admin.active && state.admin.tool === 'connect') {
        L.DomEvent.stopPropagation(ev);
        handleQuickConnectClick(ev.latlng.lat, ev.latlng.lng, edge.n);
        return;
      }
      if (state.admin.active && state.admin.tool === 'draw') {
        L.DomEvent.stopPropagation(ev);
        addDrawPoint(ev.latlng.lat, ev.latlng.lng);
        return;
      }
      if (state.pickMode) {
        L.DomEvent.stopPropagation(ev);
        handleMapPick(ev.latlng.lat, ev.latlng.lng, edge.n);
        return;
      }
      L.DomEvent.stopPropagation(ev);
      if (state.admin.active && state.admin.tool === 'road') {
        openAdminRoadEditor(edge, ev.latlng);
      } else {
        openRoadInspector(edge, ev.latlng);
      }
    });

    edgePolyMap.set(edge.id, poly);
    if (st === 'allowed' || st === 'exempt' || st === 'caution' || st === 'outside_25') {
      poly.addTo(layers.allowed);
    } else {
      poly.addTo(layers.prohibited);
    }
  }
}

function renderCrossings() {
  layers.crossings.clearLayers();
  for (const c of state.network.crossings) {
    const fill = c.signal ? '#10b981' : c.stop ? '#f59e0b' : '#f97316';
    const marker = L.circleMarker([c.lat, c.lon], {
      radius: c.signal ? 6 : 5,
      fillColor: fill,
      color: '#0f172a',
      weight: 1.8,
      fillOpacity: 0.92,
      renderer: canvasRenderer,
    });

    const ctl = c.signal ? 'Traffic Signal' : c.stop ? 'Stop-Controlled' : 'Uncontrolled Crossing';
    const shNote = c.stateHighway
      ? '<br/><strong style="color:#b91c1c">State Highway — cross directly at-grade only where permitted</strong>'
      : '';
    marker.bindPopup(
      `<div class="road-popup">
        <h4>${escapeHtml(c.localRoad)} × ${escapeHtml(c.crossedRoad)}</h4>
        <span class="badge ${c.signal ? 'badge-allowed' : 'badge-warn'}">${ctl}</span>
        <div class="popup-meta">
          Crosses <strong>${escapeHtml(c.crossedRoad)}</strong> (${c.maxSpeed} mph).<br/>
          Direct perpendicular crossing only — do not travel down ${escapeHtml(c.crossedRoad)}.${shNote}
        </div>
      </div>`
    );
    marker.addTo(layers.crossings);
  }
}

function renderBoundary(boundaryGeoJson) {
  layers.boundary.clearLayers();
  L.geoJSON(boundaryGeoJson, {
    style: {
      color: '#334155',
      weight: 2.2,
      dashArray: '8, 6',
      fillColor: '#0284c7',
      fillOpacity: 0.03,
    },
    interactive: false,
  }).addTo(layers.boundary);
}

function renderTrails(trailsGeoJson) {
  layers.trails.clearLayers();
  L.geoJSON(trailsGeoJson, {
    style: (feat) => ({
      color: '#7c3aed',
      weight: feat.properties?.type === 'SPINE' ? 2.8 : 1.8,
      dashArray: '4, 4',
      opacity: 0.78,
      renderer: canvasRenderer,
    }),
    onEachFeature: (feat, lyr) => {
      const tName = feat.properties?.name || 'Town of Erie Trail';
      lyr.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (state.admin.active && state.admin.tool === 'connect') {
          handleQuickConnectClick(ev.latlng.lat, ev.latlng.lng, tName);
          return;
        }
        if (state.admin.active && state.admin.tool === 'draw') {
          addDrawPoint(ev.latlng.lat, ev.latlng.lng);
          return;
        }
        openMapPopup(
          ev.latlng,
          `<div class="road-popup">
            <h4>${escapeHtml(tName)}</h4>
            <span class="badge badge-prohibited">Prohibited for Golf Carts</span>
            <div class="popup-meta">Town of Erie sidewalks, paths, and multi-use trails are strictly closed to golf cars under Municipal Code § 6-11-14.</div>
          </div>`
        );
      });
    },
  }).addTo(layers.trails);
}

function isManualFixEnabled(props) {
  const eid = props?.edgeId;
  if (eid !== undefined && state.options.overrides[eid]) {
    return state.options.overrides[eid] === 'trail';
  }
  return Boolean(props?.enabled);
}

function renderManualFixes() {
  layers.manualFixes.clearLayers();
  const gj = state.manualFixes;
  const trailFeats = gj?.features || [];
  const roadFixList = state.roadFixes?.fixes || [];

  const total = trailFeats.length + roadFixList.length;
  const activeTrails = trailFeats.filter((f) => isManualFixEnabled(f.properties)).length;
  const activeCount = activeTrails + roadFixList.length;
  const countEl = document.getElementById('mf-count-label');
  if (countEl) countEl.textContent = `(${activeCount}/${total})`;

  // 1. Render Manual Road Fixes on the same toggleable Manual Fixes overlay
  for (const rf of roadFixList) {
    const matchedEdge =
      state.network?.edges.find((e) => e.rf === rf.id) ||
      state.network?.edges.find((e) => {
        if (e.s === 'trail') return false;
        const m = e.c[Math.floor(e.c.length / 2)];
        return haversineMeters(m[0], m[1], rf.midLat, rf.midLon) < 25;
      });
    if (!matchedEdge) continue;

    const coords = matchedEdge.c;
    L.polyline(coords, {
      color: '#ffffff',
      weight: 9,
      opacity: 0.85,
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.manualFixes);

    const roadLine = L.polyline(coords, {
      color: '#f59e0b',
      weight: 5,
      dashArray: '8, 4',
      opacity: 0.95,
      renderer: canvasRenderer,
      interactive: true,
    });

    const openRoadFixOverlayPopup = (latlng) => {
      if (state.admin.active && state.admin.tool === 'connect') {
        handleQuickConnectClick(latlng.lat, latlng.lng, rf.name);
        return;
      }
      if (state.admin.active && state.admin.tool === 'draw') {
        addDrawPoint(latlng.lat, latlng.lng);
        return;
      }
      if (state.admin.active) {
        openAdminRoadEditor(matchedEdge, latlng);
        return;
      }
      const dirLabel = Number(rf.oneway) === 0 ? 'Two-Way' : Number(rf.oneway) === 1 ? 'One-Way' : 'One-Way (Rev)';
      const stLabel =
        rf.status === 'allowed' ? 'Allowed' : rf.status === 'exempt' ? 'Exempt (§ 6-11-14)' : 'Prohibited';
      const stCls = rf.status === 'prohibited' ? 'badge-prohibited' : 'badge-allowed';
      const wrap = document.createElement('div');
      wrap.className = 'road-popup';
      wrap.innerHTML = `
        <h4>${escapeHtml(rf.id)} · ${escapeHtml(rf.name)}</h4>
        <div class="badge-row" style="margin-bottom:6px">
          <span class="badge badge-warn">Manual Road Fix</span>
          <span class="badge ${stCls}">${rf.speed} mph · ${stLabel}</span>
        </div>
        <div class="popup-meta">
          <strong>Direction:</strong> ${dirLabel}<br/>
          ${escapeHtml(rf.note || 'Manual community road speed/status correction.')}<br/>
          <span style="font-size:11px;color:#64748b">Source file: <code>data/manual_road_fixes.json</code></span>
        </div>
      `;
      openMapPopup(latlng, wrap);
    };

    roadLine.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      openRoadFixOverlayPopup(ev.latlng);
    });
    roadLine.addTo(layers.manualFixes);

    const mid = coords[Math.floor(coords.length / 2)];
    const rDot = L.circleMarker(mid, {
      radius: 5,
      fillColor: '#f59e0b',
      color: '#ffffff',
      weight: 2,
      fillOpacity: 0.98,
      renderer: canvasRenderer,
    });
    rDot.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      openRoadFixOverlayPopup(ev.latlng);
    });
    rDot.addTo(layers.manualFixes);
  }

  // 2. Render Manual Trail Fixes
  if (!trailFeats.length) return;

  const catLabels = {
    osm_underpass_bridge: 'Underpass / Bridge / Crossing (OSM)',
    wide_sidewalk_bridge: 'Wide ≥8 ft Concrete Path (Erie GIS)',
    osm_missing_segment: 'Missing GIS Link (Confirmed in OSM)',
    arterial_crossing_gap: 'Suspected Arterial Trail Crossing',
    suspected_trail_gap: 'Suspected Mid-Trail Gap (Verify Satellite)',
    manual_trail_connection: 'Manual Trail Connection',
  };

  for (const feat of trailFeats) {
    const p = feat.properties || {};
    const coords = (feat.geometry?.coordinates || []).map((c) => [c[1], c[0]]);
    if (coords.length < 2) continue;
    const enabled = isManualFixEnabled(p);
    const color = enabled ? '#0891b2' : '#db2777';

    // Halo + dashed fix line
    L.polyline(coords, {
      color: '#ffffff',
      weight: 6.5,
      opacity: 0.85,
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.manualFixes);

    const line = L.polyline(coords, {
      color,
      weight: 3.6,
      dashArray: enabled ? '7, 4' : '4, 5',
      opacity: 0.95,
      renderer: canvasRenderer,
      interactive: true,
    });

    const openFixPopup = (latlng) => {
      const curEnabled = isManualFixEnabled(p);
      const wrap = document.createElement('div');
      wrap.className = 'road-popup';

      if (state.admin.active) {
        wrap.innerHTML = `
          <h4>⚙ Edit ${escapeHtml(p.id || 'FIX')}</h4>
          <div class="badge-row" style="margin-bottom:4px">
            <span class="badge ${curEnabled ? 'badge-exempt' : 'badge-warn'}">${
              curEnabled ? 'Active in Trail Routing' : 'Disabled / Needs Review'
            }</span>
            <span class="badge badge-allowed">${p.distance_ft || '?'} ft</span>
          </div>
          <div class="admin-popup-form">
            <label class="admin-field">Name
              <input type="text" data-f="name" value="${escapeHtml(p.name || '')}" />
            </label>
            <label class="admin-field">Notes / Evidence
              <input type="text" data-f="notes" value="${escapeHtml(p.notes || p.evidence || '')}" />
            </label>
            <label class="checkbox-row">
              <input type="checkbox" data-f="enabled" ${curEnabled ? 'checked' : ''} />
              <span>Enabled in trail routing</span>
            </label>
            <div class="popup-actions">
              <button class="popup-btn popup-btn-primary" data-act="save-mf">Save to File</button>
              <button class="popup-btn popup-btn-danger" data-act="del-mf">Delete Fix</button>
            </div>
          </div>
        `;
        wrap.addEventListener('click', async (ev) => {
          const saveBtn = ev.target.closest('button[data-act="save-mf"]');
          const delBtn = ev.target.closest('button[data-act="del-mf"]');
          if (!saveBtn && !delBtn) return;
          if (saveBtn) {
            const nextName = wrap.querySelector('[data-f="name"]').value.trim();
            const nextNotes = wrap.querySelector('[data-f="notes"]').value.trim();
            const nextEnabled = wrap.querySelector('[data-f="enabled"]').checked;
            map.closePopup();
            await adminUpdateTrailFix(p.id, { name: nextName, notes: nextNotes, enabled: nextEnabled }, p.edgeId);
          } else if (delBtn) {
            map.closePopup();
            await adminDeleteTrailFix(p.id, p.edgeId);
          }
        });
        openMapPopup(latlng, wrap);
        return;
      }

      wrap.innerHTML = `
        <h4>${escapeHtml(p.id || 'FIX')} · ${escapeHtml(p.name || 'Manual Trail Fix')}</h4>
        <div class="badge-row" style="margin-bottom:6px">
          <span class="badge ${curEnabled ? 'badge-exempt' : 'badge-warn'}">${
            curEnabled ? 'Active in Trail Routing' : 'Needs Satellite Review (Off)'
          }</span>
          <span class="badge ${p.confidence === 'verified' || p.confidence === 'high' ? 'badge-allowed' : 'badge-warn'}">${
            p.confidence === 'verified'
              ? 'Satellite Verified'
              : p.confidence === 'high'
              ? 'High Confidence'
              : 'Medium Confidence'
          }</span>
        </div>
        <div class="popup-meta">
          <strong>Category:</strong> ${escapeHtml(catLabels[p.category] || p.category)}<br/>
          <strong>Gap length:</strong> ${p.distance_ft || '?'} ft · <strong>Area:</strong> ${escapeHtml(p.neighborhood || 'Erie')}<br/>
          ${escapeHtml(p.evidence || '')}<br/>
          <span style="font-size:11px;color:#64748b">Source file: <code>data/manual_trail_fixes.geojson</code></span>
        </div>
        ${
          p.edgeId !== undefined
            ? `<div class="popup-actions">
                <button class="popup-btn popup-btn-full" data-act="toggle-mf">
                  ${curEnabled ? 'Disable This Fix Locally' : 'Enable This Fix in Trail Routing'}
                </button>
              </div>`
            : ''
        }
      `;
      wrap.addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-act="toggle-mf"]');
        if (!btn) return;
        map.closePopup();
        const nextEnabled = !curEnabled;
        const defaultStatus = p.enabled ? 'trail' : 'manual_fix_disabled';
        const nextStatus = nextEnabled ? 'trail' : 'manual_fix_disabled';
        if (nextStatus === defaultStatus) {
          delete state.options.overrides[p.edgeId];
        } else {
          state.options.overrides[p.edgeId] = nextStatus;
        }
        saveOverrides();
        renderManualFixes();
        refreshActiveMode();
        showToast(`${p.id} ${nextEnabled ? 'enabled' : 'disabled'} for trail routing`);
      });
      openMapPopup(latlng, wrap);
    };

    line.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      if (state.admin.active && state.admin.tool === 'connect') {
        handleQuickConnectClick(ev.latlng.lat, ev.latlng.lng, p.name || p.id || 'Trail Fix');
        return;
      }
      if (state.admin.active && state.admin.tool === 'draw') {
        addDrawPoint(ev.latlng.lat, ev.latlng.lng);
        return;
      }
      openFixPopup(ev.latlng);
    });
    line.addTo(layers.manualFixes);

    // Subtle midpoint dot so short 35ft fixes are easy to spot and click at town zoom
    const mid = coords[Math.floor(coords.length / 2)];
    const dot = L.circleMarker(mid, {
      radius: enabled ? 4.2 : 5,
      fillColor: color,
      color: '#ffffff',
      weight: 1.6,
      fillOpacity: 0.95,
      renderer: canvasRenderer,
    });
    dot.on('click', (ev) => {
      L.DomEvent.stopPropagation(ev);
      if (state.admin.active && state.admin.tool === 'connect') {
        handleQuickConnectClick(ev.latlng.lat, ev.latlng.lng, p.name || p.id || 'Trail Fix');
        return;
      }
      if (state.admin.active && state.admin.tool === 'draw') {
        addDrawPoint(ev.latlng.lat, ev.latlng.lng);
        return;
      }
      openFixPopup(ev.latlng);
    });
    dot.addTo(layers.manualFixes);
  }
}

function openMapPopup(latlng, content) {
  const padLeft = window.innerWidth > 780 ? 405 : 24;
  return L.popup({
    autoPanPaddingTopLeft: [padLeft, 110],
    autoPanPaddingBottomRight: [240, 64],
  })
    .setLatLng(latlng)
    .setContent(content)
    .openOn(map);
}

function openRoadInspector(edge, latlng) {
  const st = state.router.getEffectiveStatus(edge, state.options);
  const isOverridden = Boolean(state.options.overrides[edge.id]);

  let badgeClass = 'badge-prohibited';
  let badgeLabel = `Prohibited (${edge.sp} mph)`;
  if (st === 'exempt') {
    badgeClass = 'badge-exempt';
    badgeLabel = `Allowed · § 6-11-14 Exception (${edge.sp} mph)`;
  } else if (st === 'allowed') {
    badgeClass = 'badge-allowed';
    badgeLabel = `Allowed (≤ ${edge.sp} mph)`;
  } else if (st === 'caution') {
    badgeClass = 'badge-warn';
    badgeLabel = `Unposted Connector (Verify Sign)`;
  } else if (st === 'outside_25') {
    badgeClass = 'badge-warn';
    badgeLabel = `≤ ${edge.sp} mph (Outside Erie Limits)`;
  }

  const sourceLabels = {
    osm_posted: 'OpenStreetMap posted speed sign',
    erie_ordinance_6_11_14: 'Town of Erie Municipal Code § 6-11-14',
    inferred_residential: 'Residential street default (25 mph)',
    erie_gis_local: 'Town of Erie GIS Local Street',
    erie_gis_collector: 'Town of Erie GIS Collector',
    erie_gis_arterial: 'Town of Erie GIS Arterial',
    arterial_corridor: 'Major arterial corridor',
    arterial_roundabout: 'Arterial roundabout crossing',
    state_highway: 'CDOT State Highway',
  };

  const container = document.createElement('div');
  container.className = 'road-popup';
  container.innerHTML = `
    <h4>${escapeHtml(edge.n)}</h4>
    <span class="badge ${badgeClass}">${badgeLabel}</span>
    ${isOverridden ? '<span class="badge badge-warn" style="margin-left:4px">Local Override</span>' : ''}
    <div class="popup-meta">
      ${escapeHtml(edge.r)}<br/>
      ${edge.fc ? `<strong>Erie GIS Class:</strong> ${escapeHtml(edge.fc)}<br/>` : ''}
      <strong>Source:</strong> ${escapeHtml(sourceLabels[edge.src] || edge.src)}
    </div>
    <div class="popup-actions">
      <button class="popup-btn" data-act="start">Start Here</button>
      <button class="popup-btn" data-act="end">Go Here</button>
      <button class="popup-btn popup-btn-full" data-act="reach">Show Reachable Area From Here</button>
      <button class="popup-btn popup-btn-full" data-act="toggle-override">
        ${st === 'prohibited' ? 'Mark as 25 mph Allowed (Local Override)' : 'Mark as >25 mph Prohibited (Local Override)'}
      </button>
    </div>
  `;

  container.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    map.closePopup();
    if (act === 'start') {
      switchTab('route');
      setStartPoint({ name: edge.n, lat: latlng.lat, lon: latlng.lng });
    } else if (act === 'end') {
      switchTab('route');
      setEndPoint({ name: edge.n, lat: latlng.lat, lon: latlng.lng });
    } else if (act === 'reach') {
      switchTab('reach');
      setReachPoint({ name: edge.n, lat: latlng.lat, lon: latlng.lng });
    } else if (act === 'toggle-override') {
      const next = st === 'prohibited' ? 'allowed' : 'prohibited';
      if (next === edge.s) {
        delete state.options.overrides[edge.id];
      } else {
        state.options.overrides[edge.id] = next;
      }
      saveOverrides();
      renderRoadNetwork();
      refreshActiveMode();
      showToast(`Updated ${edge.n} to ${next === 'allowed' ? 'Allowed (≤25 mph)' : 'Prohibited (>25 mph)'}`);
    }
  });

  openMapPopup(latlng, container);
}

// --- Point Selection & Routing ---

function setPickMode(mode) {
  state.pickMode = state.pickMode === mode ? null : mode;
  document.querySelectorAll('.icon-btn').forEach((b) => b.classList.remove('picking'));
  map.getContainer().style.cursor = state.pickMode ? 'crosshair' : '';
  if (state.pickMode) {
    const id = mode === 'start' ? 'btn-pick-start' : mode === 'end' ? 'btn-pick-end' : 'btn-pick-reach';
    document.getElementById(id)?.classList.add('picking');
    showToast(`Click anywhere on the Erie map to set ${mode === 'reach' ? 'Home / Start' : mode}`);
  }
}

function handleMapPick(lat, lon, streetName) {
  const label = streetName || `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
  const mode = state.pickMode;
  setPickMode(null);
  if (mode === 'start') setStartPoint({ name: label, lat, lon });
  else if (mode === 'end') setEndPoint({ name: label, lat, lon });
  else if (mode === 'reach') setReachPoint({ name: label, lat, lon });
}

function setStartPoint(pt) {
  state.startPoint = pt;
  document.getElementById('start-input').value = pt ? pt.name : '';
  renderEndpointMarkers();
  if (state.startPoint && state.endPoint) computeAndRenderRoute();
}

function setEndPoint(pt) {
  state.endPoint = pt;
  document.getElementById('end-input').value = pt ? pt.name : '';
  renderEndpointMarkers();
  if (state.startPoint && state.endPoint) computeAndRenderRoute();
}

function setReachPoint(pt) {
  state.reachPoint = pt;
  document.getElementById('reach-input').value = pt ? pt.name : '';
  if (pt) computeAndRenderReach();
}

function makePinIcon(letter, bg) {
  return L.divIcon({
    className: '',
    html: `<div style="width:28px;height:28px;border-radius:50%;background:${bg};color:#fff;font-weight:800;font-size:13px;display:grid;place-items:center;border:2.5px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,.35)">${letter}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

function renderEndpointMarkers() {
  layers.markers.clearLayers();
  if (state.startPoint) {
    L.marker([state.startPoint.lat, state.startPoint.lon], {
      icon: makePinIcon('A', '#059669'),
    })
      .bindTooltip(`Start: ${state.startPoint.name}`)
      .addTo(layers.markers);
  }
  if (state.endPoint) {
    L.marker([state.endPoint.lat, state.endPoint.lon], {
      icon: makePinIcon('B', '#2563eb'),
    })
      .bindTooltip(`Destination: ${state.endPoint.name}`)
      .addTo(layers.markers);
  }
}

function computeAndRenderRoute() {
  layers.route.clearLayers();
  const out = document.getElementById('route-output');
  if (!state.startPoint || !state.endPoint) {
    out.innerHTML =
      '<div class="empty-state">Select both a Start and Destination to plan a legal Erie golf-cart route.</div>';
    return;
  }

  const res = state.router.findRoute(
    state.startPoint.lat,
    state.startPoint.lon,
    state.endPoint.lat,
    state.endPoint.lon,
    state.options
  );
  state.lastRoute = res;

  if (!res.ok) {
    out.innerHTML = `<div class="error-card"><strong>No legal route found:</strong> ${escapeHtml(res.error)}</div>`;
    return;
  }

  // Draw crisp white halo + colored route segments strictly above all road layers
  L.polyline(res.coords, { color: '#ffffff', weight: 10, opacity: 0.95, pane: 'routePane' }).addTo(layers.route);

  for (const seg of res.segments) {
    let color = '#2563eb';
    let dashArray = null;
    if (seg.status === 'exempt') color = '#0284c7';
    else if (seg.status === 'residence_access') {
      color = '#d97706';
      dashArray = '6, 6';
    } else if (seg.status === 'bend_trail') {
      color = '#7c3aed';
      dashArray = '8, 6';
    } else if (seg.status === 'bend_fast_road') {
      color = '#ea580c';
      dashArray = '8, 5';
    } else if (seg.status === 'crossing') {
      color = '#f59e0b';
    }
    L.polyline(seg.coords, { color, weight: 5.5, opacity: 0.96, dashArray, pane: 'routePane' }).addTo(layers.route);
  }

  // Highlight route crossings
  for (const c of res.crossings) {
    L.circleMarker([c.lat, c.lon], {
      radius: 8,
      fillColor: c.signal ? '#10b981' : '#f59e0b',
      color: '#ffffff',
      weight: 2.5,
      fillOpacity: 1,
      pane: 'routePane',
    })
      .bindPopup(`<div class="road-popup"><h4>Intersection Crossing</h4><div class="popup-meta">${escapeHtml(c.label)}</div></div>`)
      .addTo(layers.route);
  }

  const bounds = L.latLngBounds(res.coords);
  const padLeft = window.innerWidth > 780 ? 405 : 28;
  map.fitBounds(bounds, {
    paddingTopLeft: [padLeft, 48],
    paddingBottomRight: [48, 48],
    maxZoom: 16,
  });

  // Build Route Summary + Turn-by-Turn UI
  const badges = [];
  if (res.summary.bendsRules) {
    badges.push(`<span class="badge badge-prohibited">⚠️ Bends § 6-11-14 Rules</span>`);
    if (res.summary.usesBentTrail) {
      badges.push(`<span class="badge badge-warn">Path: ${res.summary.bentTrailFeet} ft</span>`);
    }
    if (res.summary.usesBentFastRoad) {
      badges.push(
        `<span class="badge badge-warn">${res.summary.bentMaxSpeed} mph road: ${res.summary.bentFastRoadFeet} ft</span>`
      );
    }
  } else {
    badges.push(`<span class="badge badge-allowed">≤ 25 mph Legal</span>`);
  }
  if (res.summary.usesMountainView) {
    badges.push(`<span class="badge badge-exempt">Uses Mountain View Blvd</span>`);
  }
  if (res.summary.crossingCount > 0) {
    badges.push(
      `<span class="badge ${res.summary.uncontrolledCrossings > 0 ? 'badge-warn' : 'badge-allowed'}">${
        res.summary.crossingCount
      } Arterial Crossing${res.summary.crossingCount === 1 ? '' : 's'}</span>`
    );
  }
  if (res.summary.usesResidenceAccess) {
    badges.push(`<span class="badge badge-warn">§ 6-11-14 Home Access Leg</span>`);
  }
  if (res.summary.stateHighwayCrossings > 0) {
    badges.push(`<span class="badge badge-prohibited">State Hwy Crossing</span>`);
  }

  const iconMap = {
    start: '▶',
    straight: '↑',
    left: '↰',
    right: '↱',
    uturn: '↶',
    signal: '🚦',
    roundabout: '↻',
    trail: '🥾',
    warn: '⚠️',
  };

  const stepsHtml = res.directions
    .map((step, i) => {
      const isBent = step.status === 'bend_trail' || step.status === 'bend_fast_road';
      const cls =
        step.type === 'crossing'
          ? step.severity === 'safe'
            ? 'dir-step is-crossing-safe'
            : 'dir-step is-crossing'
          : isBent
          ? 'dir-step is-bent'
          : 'dir-step';
      const toneCls = step.badgeTone ? `badge-${step.badgeTone}` : 'badge-exempt';
      const badgeHtml = step.badge ? `<span class="badge ${toneCls}">${escapeHtml(step.badge)}</span>` : '';
      return `
        <div class="${cls}" data-step-idx="${i}">
          <div class="dir-icon">${iconMap[step.icon] || '•'}</div>
          <div class="dir-body">
            <div class="dir-text">${escapeHtml(step.text)}</div>
            <div class="dir-meta">
              ${step.type === 'drive' ? `<span>${formatDist(step.distanceM)}</span>` : '<span>Direct perpendicular crossing</span>'}
              ${badgeHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  out.innerHTML = `
    <div class="route-summary-card">
      <div class="route-metrics">
        <span class="metric-main">${res.estMinutes} min</span>
        <span class="metric-sub">${res.totalMiles} mi · ~16 mph cart pace</span>
      </div>
      <div class="badge-row">${badges.join('')}</div>
    </div>
    <div class="directions-list">${stepsHtml}</div>
  `;

  out.querySelectorAll('.dir-step').forEach((el) => {
    el.addEventListener('click', () => {
      const step = res.directions[Number(el.dataset.stepIdx)];
      if (step && step.lat && step.lon) {
        map.setView([step.lat, step.lon], 17, { animate: true });
      }
    });
  });
}

// --- Reachability Explorer ---

function computeAndRenderReach() {
  layers.reachable.clearLayers();
  layers.route.clearLayers();
  layers.markers.clearLayers();
  const out = document.getElementById('reach-output');
  if (!state.reachPoint) return;

  const res = state.router.computeReachable(
    state.reachPoint.lat,
    state.reachPoint.lon,
    state.options,
    state.places
  );
  state.lastReach = res;

  if (!res.ok) {
    out.innerHTML = `<div class="error-card">${escapeHtml(res.error)}</div>`;
    return;
  }

  // Dim base layers so both Reachable (emerald) and Unreachable (coral/rose) pop clearly
  for (const [eid, poly] of edgePolyMap.entries()) {
    const edge = state.network.edges[eid];
    if (edge.s === 'prohibited' && edge.ie) {
      poly.setStyle({ color: '#991b1b', weight: edge.hw === 'primary' ? 3.5 : 2.5, opacity: 0.52 });
    } else {
      poly.setStyle(edgeStyle(edge, true));
    }
  }

  // Emphasize UNREACHABLE Erie ≤25 mph pockets first (soft rose halo + crisp dashed rose lines)
  const unreachPts = [];
  for (const eid of res.unreachableEdgeIds) {
    const edge = state.network.edges[eid];
    unreachPts.push(edge.c[0]);
    L.polyline(edge.c, {
      color: '#fda4af',
      weight: 6.5,
      opacity: 0.32,
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.reachable);
    L.polyline(edge.c, {
      color: '#e11d48',
      weight: 3.0,
      opacity: 0.88,
      dashArray: '6, 5',
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.reachable);
  }

  // Paint rule-bending connector bridges (trails / short >25 mph stretches) used to unlock pockets
  if (res.bentConnectorIds && res.bentConnectorIds.size > 0) {
    for (const eid of res.bentConnectorIds) {
      const edge = state.network.edges[eid];
      if (edge.hc === 1) continue; // Keep heuristic connectors non-user-visible
      L.polyline(edge.c, {
        color: edge.s === 'trail' ? '#7c3aed' : '#ea580c',
        weight: 3.6,
        opacity: 0.9,
        dashArray: '6, 5',
        renderer: canvasRenderer,
        interactive: false,
      }).addTo(layers.reachable);
    }
  }

  // Paint glowing REACHABLE roads on top
  const pts = [];
  for (const eid of res.edgeIds) {
    const edge = state.network.edges[eid];
    pts.push(edge.c[0]);
    L.polyline(edge.c, {
      color: '#ffffff',
      weight: 6.5,
      opacity: 0.65,
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.reachable);
    L.polyline(edge.c, {
      color: '#059669',
      weight: 4.0,
      opacity: 0.96,
      renderer: canvasRenderer,
      interactive: false,
    }).addTo(layers.reachable);
  }

  L.marker([state.reachPoint.lat, state.reachPoint.lon], {
    icon: makePinIcon('H', '#0f766e'),
  })
    .bindTooltip(`Home / Start: ${state.reachPoint.name}`)
    .addTo(layers.reachable);

  const allFitPts = pts.concat(unreachPts);
  if (allFitPts.length > 0) {
    const padLeft = window.innerWidth > 780 ? 405 : 28;
    map.fitBounds(L.latLngBounds(allFitPts), {
      paddingTopLeft: [padLeft, 48],
      paddingBottomRight: [48, 48],
      maxZoom: 14,
    });
  }

  const reachableCount = res.landmarks.filter((l) => l.reachable).length;
  const rowsHtml = res.landmarks
    .sort((a, b) => Number(b.reachable) - Number(a.reachable))
    .map(
      (l, idx) => `
      <div class="landmark-row ${l.reachable ? '' : 'is-blocked'}">
        <div>
          <strong>${escapeHtml(l.name)}</strong>
          <div style="font-size:11px;color:#64748b">${
            l.reachable
              ? res.usesRuleBending
                ? 'Reachable (with rule-bending)'
                : 'Legally reachable'
              : 'Cut off by >25 mph corridor'
          }</div>
        </div>
        ${
          l.reachable
            ? `<button class="landmark-route-btn" data-lm-idx="${idx}">Route →</button>`
            : '<span class="badge badge-prohibited">Unreachable</span>'
        }
      </div>
    `
    )
    .join('');

  out.innerHTML = `
    <div class="route-summary-card">
      <div class="route-metrics">
        <span class="metric-main">${res.totalMiles} mi reachable</span>
        <span class="metric-sub">${res.unreachableMiles} mi cut off</span>
      </div>
      <div class="badge-row">
        <span class="badge badge-allowed">${reachableCount}/${res.landmarks.length} destinations reachable</span>
        <span class="badge badge-exempt">Policy: ${escapeHtml(state.options.crossingMode)}</span>
        ${res.usesRuleBending ? '<span class="badge badge-prohibited">⚠️ Rule-Bending Active</span>' : ''}
      </div>
      <div class="reach-legend">
        <span class="reach-legend-item"><span class="swatch swatch-allowed"></span>Reachable</span>
        <span class="reach-legend-item"><span class="swatch-unreachable"></span>Unreachable ≤25 mph pockets</span>
        ${res.usesRuleBending ? '<span class="reach-legend-item"><span class="swatch swatch-trail"></span>Shortcut bridge</span>' : ''}
      </div>
    </div>
    <div class="landmark-list">${rowsHtml}</div>
  `;

  out.querySelectorAll('.landmark-route-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const lm = res.landmarks[Number(btn.dataset.lmIdx)];
      state.startPoint = { ...state.reachPoint };
      state.endPoint = { name: lm.name, lat: lm.lat, lon: lm.lon };
      document.getElementById('start-input').value = state.startPoint.name;
      document.getElementById('end-input').value = state.endPoint.name;
      switchTab('route');
    });
  });
}

function restoreBaseRoadStyles() {
  for (const [eid, poly] of edgePolyMap.entries()) {
    poly.setStyle(edgeStyle(state.network.edges[eid], false));
  }
}

function clearReachOverlay(clearInput = true) {
  layers.reachable.clearLayers();
  restoreBaseRoadStyles();
  if (clearInput) {
    state.reachPoint = null;
    state.lastReach = null;
    document.getElementById('reach-input').value = '';
    document.getElementById('reach-output').innerHTML =
      '<div class="empty-state">Enter an address or pick a starting point to illuminate reachable streets and cut-off Erie neighborhoods.</div>';
  }
}

function refreshActiveMode() {
  if (!state.network) return;
  if (state.activeTab === 'route') {
    layers.reachable.clearLayers();
    restoreBaseRoadStyles();
    renderEndpointMarkers();
    if (state.startPoint && state.endPoint) {
      computeAndRenderRoute();
    } else {
      layers.route.clearLayers();
    }
  } else if (state.activeTab === 'reach') {
    layers.route.clearLayers();
    layers.markers.clearLayers();
    if (state.reachPoint) {
      computeAndRenderReach();
    } else {
      layers.reachable.clearLayers();
      restoreBaseRoadStyles();
    }
  } else {
    // Rules tab: show clean default Erie legality map
    layers.route.clearLayers();
    layers.markers.clearLayers();
    layers.reachable.clearLayers();
    restoreBaseRoadStyles();
  }
}

// --- Autocomplete Search ---

function wireAutocomplete(inputId, listId, onSelect) {
  const input = document.getElementById(inputId);
  const list = document.getElementById(listId);
  let currentMatches = [];
  let activeIdx = -1;

  function pickMatch(picked) {
    if (!picked) return;
    input.value = picked.name;
    list.classList.add('hidden');
    activeIdx = -1;
    onSelect({ name: picked.name, lat: picked.lat, lon: picked.lon });
  }

  function highlightItem() {
    list.querySelectorAll('.autocomplete-item').forEach((el, i) => {
      el.classList.toggle('is-highlighted', i === activeIdx);
    });
  }

  function renderMatches(q) {
    currentMatches = state.geocoder ? state.geocoder.search(q, 12) : [];
    activeIdx = currentMatches.length > 0 ? 0 : -1;

    if (currentMatches.length === 0) {
      if (q.trim().length > 0) {
        list.innerHTML =
          '<div class="autocomplete-empty">No matching Erie address or place found. Try a street name or click the map.</div>';
        list.classList.remove('hidden');
      } else {
        list.classList.add('hidden');
      }
      return;
    }

    list.innerHTML = currentMatches
      .map(
        (p, idx) => `
      <div class="autocomplete-item ${idx === activeIdx ? 'is-highlighted' : ''}" data-idx="${idx}">
        <span>${escapeHtml(p.name)}</span>
        <span class="ac-cat">${escapeHtml(p.cat)}</span>
      </div>`
      )
      .join('');
    list.classList.remove('hidden');

    list.querySelectorAll('.autocomplete-item').forEach((el) => {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickMatch(currentMatches[Number(el.dataset.idx)]);
      });
    });
  }

  input.addEventListener('focus', () => renderMatches(input.value));
  input.addEventListener('input', () => renderMatches(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      if (currentMatches.length === 0) renderMatches(input.value);
      if (currentMatches.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentMatches.length;
        highlightItem();
      }
    } else if (e.key === 'ArrowUp') {
      if (currentMatches.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentMatches.length) % currentMatches.length;
        highlightItem();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (currentMatches.length === 0) renderMatches(input.value);
      if (currentMatches.length > 0) {
        pickMatch(currentMatches[activeIdx >= 0 ? activeIdx : 0]);
      } else {
        showToast('No matching Erie address found — try a street name or click the map.');
      }
    } else if (e.key === 'Escape') {
      list.classList.add('hidden');
    }
  });
  input.addEventListener('blur', () => setTimeout(() => list.classList.add('hidden'), 150));
}

// --- Rules Tab ---

function renderRulesTab() {
  const roadCards = ERIE_GOLF_CART_RULES.roadRules
    .map((r) => {
      const bCls =
        r.status === 'allowed'
          ? 'badge-allowed'
          : r.status === 'exempt'
          ? 'badge-exempt'
          : r.status === 'warn'
          ? 'badge-warn'
          : 'badge-prohibited';
      const statusLabel =
        r.status === 'allowed'
          ? 'Allowed'
          : r.status === 'exempt'
          ? 'Exception'
          : r.status === 'warn'
          ? 'Caution'
          : 'Prohibited';
      return `
        <div class="rule-card">
          <h3><span class="badge ${bCls}">${statusLabel}</span> ${escapeHtml(r.title)}</h3>
          <p>${escapeHtml(r.detail)}</p>
        </div>`;
    })
    .join('');

  const reqItems = ERIE_GOLF_CART_RULES.driverRequirements
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const equipmentItems = ERIE_GOLF_CART_RULES.mandatoryEquipment
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');

  const container = document.getElementById('rules-content');
  container.innerHTML = `
    <div class="section-label">Roadway Rules (${escapeHtml(ERIE_GOLF_CART_RULES.codeSection)})</div>
    ${roadCards}
    <div class="rule-card">
      <h3>Driver &amp; Vehicle Requirements</h3>
      <ul class="rule-list">${reqItems}</ul>
    </div>
    <div class="rule-card">
      <h3>Mandatory Safety Equipment</h3>
      <ul class="rule-list">${equipmentItems}</ul>
    </div>
    <div class="disclaimer-box">
      <strong>Verify Posted Signs:</strong> Street speed limits and construction zones can change. Always obey posted speed signs and Erie Police guidance.<br/>
      Official sources:
      <a href="${ERIE_GOLF_CART_RULES.officialUrl}" target="_blank" rel="noopener">Town of Erie Other Vehicles</a> ·
      <a href="${ERIE_GOLF_CART_RULES.municodeUrl}" target="_blank" rel="noopener">Municipal Code § 6-11-14</a><br/>
      Erie Police non-emergency: <strong>${ERIE_GOLF_CART_RULES.nonEmergencyPhone}</strong>
    </div>
  `;
}

// --- Live GPS Mode ---

function nearestEdgeToPoint(lat, lon) {
  let best = null;
  let bestDist = Infinity;
  for (const e of state.network.edges) {
    const mid = e.c[Math.floor(e.c.length / 2)];
    if (Math.abs(mid[0] - lat) > 0.005 || Math.abs(mid[1] - lon) > 0.006) continue;
    for (const p of e.c) {
      const d = haversineMeters(lat, lon, p[0], p[1]);
      if (d < bestDist) {
        bestDist = d;
        best = e;
      }
    }
  }
  return bestDist < 120 ? best : null;
}

function toggleGpsFollow() {
  if (state.gpsWatchId !== null) {
    stopGpsFollow();
    return;
  }
  if (!navigator.geolocation) {
    showToast('Geolocation is not supported by this browser.');
    return;
  }
  document.getElementById('btn-gps-follow').classList.add('active');
  document.getElementById('gps-banner').classList.remove('hidden');

  state.gpsWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      const { latitude: lat, longitude: lon, accuracy } = pos.coords;
      if (!state.gpsMarker) {
        state.gpsCircle = L.circle([lat, lon], {
          radius: Math.min(accuracy || 20, 80),
          color: '#0284c7',
          fillColor: '#38bdf8',
          fillOpacity: 0.2,
          weight: 1,
        }).addTo(map);
        state.gpsMarker = L.circleMarker([lat, lon], {
          radius: 8,
          fillColor: '#0284c7',
          color: '#ffffff',
          weight: 3,
          fillOpacity: 1,
        }).addTo(map);
      } else {
        state.gpsMarker.setLatLng([lat, lon]);
        state.gpsCircle.setLatLng([lat, lon]).setRadius(Math.min(accuracy || 20, 80));
      }
      map.panTo([lat, lon], { animate: true });

      const near = nearestEdgeToPoint(lat, lon);
      const stEl = document.getElementById('gps-street');
      const statusEl = document.getElementById('gps-status');
      if (near) {
        const eff = state.router.getEffectiveStatus(near, state.options);
        stEl.textContent = `${near.n} (${near.sp} mph)`;
        if (eff === 'allowed' || eff === 'exempt') {
          statusEl.textContent =
            eff === 'exempt' ? 'ALLOWED — Mountain View Blvd (§ 6-11-14)' : 'ALLOWED — ≤ 25 mph Town Street';
          statusEl.style.color = '#6ee7b7';
        } else {
          statusEl.textContent = 'PROHIBITED ROAD (>25 mph) — Cross at intersection only';
          statusEl.style.color = '#fca5a5';
        }
      } else {
        stEl.textContent = 'Outside mapped Erie streets';
        statusEl.textContent = `${lat.toFixed(4)}, ${lon.toFixed(4)}`;
        statusEl.style.color = '#cbd5e1';
      }
    },
    (err) => {
      showToast(`GPS error: ${err.message}`);
      stopGpsFollow();
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
  );
}

function stopGpsFollow() {
  if (state.gpsWatchId !== null) {
    navigator.geolocation.clearWatch(state.gpsWatchId);
    state.gpsWatchId = null;
  }
  if (state.gpsMarker) {
    map.removeLayer(state.gpsMarker);
    map.removeLayer(state.gpsCircle);
    state.gpsMarker = null;
    state.gpsCircle = null;
  }
  document.getElementById('btn-gps-follow').classList.remove('active');
  document.getElementById('gps-banner').classList.add('hidden');
}

// --- UI Wiring ---

function switchTab(tabName) {
  state.activeTab = tabName;
  if (state.pickMode) setPickMode(null);

  document.querySelectorAll('.tab-btn').forEach((b) => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', String(active));
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });

  // Mount shared rule configuration into whichever planning tab is active
  const sharedRules = document.getElementById('shared-rule-config');
  if (tabName === 'route') {
    document.getElementById('route-rule-slot').appendChild(sharedRules);
  } else if (tabName === 'reach') {
    document.getElementById('reach-rule-slot').appendChild(sharedRules);
  }

  // Synchronize the map visualization with the active tab mode
  refreshActiveMode();
}

function wireControls() {
  // Tabs
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });

  // Mobile sidebar toggle
  document.getElementById('mobile-toggle').addEventListener('click', () => {
    const sb = document.getElementById('sidebar');
    sb.classList.toggle('collapsed');
    document.getElementById('mobile-toggle-label').textContent = sb.classList.contains('collapsed')
      ? 'Menu & Route'
      : 'Hide Menu';
  });

  // Map pickers
  document.getElementById('btn-pick-start').addEventListener('click', () => setPickMode('start'));
  document.getElementById('btn-pick-end').addEventListener('click', () => setPickMode('end'));
  document.getElementById('btn-pick-reach').addEventListener('click', () => setPickMode('reach'));

  // Swap & Clear
  document.getElementById('btn-swap').addEventListener('click', () => {
    const tmp = state.startPoint;
    state.startPoint = state.endPoint;
    state.endPoint = tmp;
    document.getElementById('start-input').value = state.startPoint?.name || '';
    document.getElementById('end-input').value = state.endPoint?.name || '';
    renderEndpointMarkers();
    if (state.startPoint && state.endPoint) computeAndRenderRoute();
  });

  document.getElementById('btn-clear-route').addEventListener('click', () => {
    state.startPoint = null;
    state.endPoint = null;
    state.lastRoute = null;
    document.getElementById('start-input').value = '';
    document.getElementById('end-input').value = '';
    layers.route.clearLayers();
    layers.markers.clearLayers();
    document.getElementById('route-output').innerHTML =
      '<div class="empty-state">Enter an Erie address, search landmarks above, or click any two streets on the map to plan a golf cart trip.</div>';
  });

  document.getElementById('btn-gps-start').addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('Geolocation not available in this browser.');
      return;
    }
    showToast('Getting your location...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setStartPoint({
          name: 'My Current Location',
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
        });
      },
      (err) => showToast(`Could not get location: ${err.message}`),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  document.getElementById('btn-gps-reach').addEventListener('click', () => {
    if (!navigator.geolocation) {
      showToast('Geolocation not available in this browser.');
      return;
    }
    showToast('Getting your location...');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setReachPoint({
          name: 'My Current Location',
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
        });
      },
      (err) => showToast(`Could not get location: ${err.message}`),
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  // Crossing policy buttons
  document.querySelectorAll('#crossing-mode-group .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#crossing-mode-group .seg-btn').forEach((x) => x.classList.remove('active'));
      btn.classList.add('active');
      state.options.crossingMode = btn.dataset.mode;
      refreshActiveMode();
    });
  });

  document.getElementById('opt-residence').addEventListener('change', (e) => {
    state.options.residenceAccess = e.target.checked;
    refreshActiveMode();
  });

  document.getElementById('opt-state-hwy').addEventListener('change', (e) => {
    state.options.allowStateHighwayCrossings = e.target.checked;
    refreshActiveMode();
  });

  // Rule-Bending / What-If Controls
  const cbTrails = document.getElementById('opt-bend-trails');
  const rngTrails = document.getElementById('rng-bend-trails');
  const valTrails = document.getElementById('val-bend-trails');
  const cbFast = document.getElementById('opt-bend-fast');
  const selMph = document.getElementById('sel-bend-mph');
  const rngFast = document.getElementById('rng-bend-fast');
  const valFast = document.getElementById('val-bend-fast');
  const bendCard = document.getElementById('bend-details');
  const bendPill = document.getElementById('bend-status-pill');

  function syncRuleBending(recompute = true) {
    rngTrails.disabled = !cbTrails.checked;
    selMph.disabled = !cbFast.checked;
    rngFast.disabled = !cbFast.checked;

    valTrails.textContent = `${rngTrails.value} ft`;
    valFast.textContent = `${rngFast.value} ft`;

    state.options.allowTrailsFt = cbTrails.checked ? Number(rngTrails.value) : 0;
    state.options.allowFastRoadMph = Number(selMph.value);
    state.options.allowFastRoadFt = cbFast.checked ? Number(rngFast.value) : 0;

    const active = state.options.allowTrailsFt > 0 || state.options.allowFastRoadFt > 0;
    bendCard.classList.toggle('is-active', active);
    bendPill.textContent = active ? 'Active (Not Legal)' : 'Off (Legal Only)';

    if (recompute) {
      refreshActiveMode();
    }
  }

  cbTrails.addEventListener('change', () => syncRuleBending(true));
  rngTrails.addEventListener('input', () => syncRuleBending(true));
  cbFast.addEventListener('change', () => syncRuleBending(true));
  selMph.addEventListener('change', () => syncRuleBending(true));
  rngFast.addEventListener('input', () => syncRuleBending(true));
  syncRuleBending(false);

  document.getElementById('btn-clear-reach').addEventListener('click', () => clearReachOverlay(true));

  // Basemap switcher
  document.querySelectorAll('.bm-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.basemap;
      if (key === activeBasemap || !basemaps[key]) return;
      map.removeLayer(basemaps[activeBasemap]);
      basemaps[key].addTo(map);
      activeBasemap = key;
      document.querySelectorAll('.bm-btn').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  // Layer visibility toggles
  const layerMap = {
    'lyr-allowed': 'allowed',
    'lyr-prohibited': 'prohibited',
    'lyr-crossings': 'crossings',
    'lyr-trails': 'trails',
    'lyr-manual-fixes': 'manualFixes',
    'lyr-boundary': 'boundary',
  };
  for (const [elId, lyrKey] of Object.entries(layerMap)) {
    document.getElementById(elId).addEventListener('change', (e) => {
      if (e.target.checked) layers[lyrKey].addTo(map);
      else map.removeLayer(layers[lyrKey]);
    });
  }

  // GPS & Recenter
  document.getElementById('btn-gps-follow').addEventListener('click', toggleGpsFollow);
  document.getElementById('btn-gps-stop').addEventListener('click', stopGpsFollow);
  document.getElementById('btn-recenter').addEventListener('click', () => {
    map.setView(ERIE_CENTER, ERIE_ZOOM, { animate: true });
  });

  // Reset overrides
  document.getElementById('btn-reset-overrides').addEventListener('click', () => {
    state.options.overrides = {};
    saveOverrides();
    renderRoadNetwork();
    renderManualFixes();
    refreshActiveMode();
    showToast('Cleared all local overrides');
  });

  // Admin Mode wiring
  wireAdminMode();

  // Warning / Disclaimer Overlay Modal
  const modal = document.getElementById('disclaimer-modal');
  const openDisclaimer = () => modal.classList.remove('hidden');
  const closeDisclaimer = () => {
    modal.classList.add('hidden');
    try {
      localStorage.setItem(STORAGE_DISCLAIMER, '1');
    } catch {
      // ignore
    }
  };
  document.getElementById('btn-accept-disclaimer').addEventListener('click', closeDisclaimer);
  document.getElementById('btn-open-disclaimer').addEventListener('click', openDisclaimer);
  document.getElementById('disclaimer-pill').addEventListener('click', openDisclaimer);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeDisclaimer();
  });

  try {
    if (!localStorage.getItem(STORAGE_DISCLAIMER)) {
      openDisclaimer();
    }
  } catch {
    openDisclaimer();
  }
}

async function bootstrap() {
  initMap();
  wireControls();
  renderRulesTab();
  updateOverrideFooter();
  detectLocalAdminServer();
  await loadMapData();
}

async function detectLocalAdminServer() {
  const isLocal = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (!isLocal) return;
  try {
    const res = await fetch('/api/admin/state', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.ok) {
        document.getElementById('btn-admin-toggle')?.classList.remove('hidden');
      }
    }
  } catch {
    // Running in read-only static hosting mode — keep Admin button hidden
  }
}

async function loadMapData() {
  try {
    const bust = `?t=${Date.now()}`;
    const [netRes, bndRes, trlRes, mfRes, rfRes, plcRes, addrRes] = await Promise.all([
      fetch(`data/erie_network.json${bust}`),
      fetch(`data/erie_boundary.json${bust}`),
      fetch(`data/erie_trails.json${bust}`),
      fetch(`data/manual_trail_fixes.json${bust}`),
      fetch(`data/manual_road_fixes.json${bust}`).catch(() => ({ ok: false })),
      fetch(`data/erie_places.json${bust}`),
      fetch(`data/erie_address_ranges.json${bust}`),
    ]);

    state.network = await netRes.json();
    const boundary = await bndRes.json();
    const trails = await trlRes.json();
    state.manualFixes = await mfRes.json();
    state.roadFixes = rfRes.ok ? await rfRes.json() : { fixes: [] };
    state.places = await plcRes.json();
    const addressRanges = await addrRes.json();

    state.geocoder = new ErieGeocoder(state.places, addressRanges);
    state.router = new GolfCartRouter(state.network);

    renderBoundary(boundary);
    renderTrails(trails);
    renderManualFixes();
    renderRoadNetwork();
    renderCrossings();
    renderAdminRoadHighlights();
    updateAdminCounts();

    if (!window.__AUTOCOMPLETE_WIRED__) {
      wireAutocomplete('start-input', 'start-results', setStartPoint);
      wireAutocomplete('end-input', 'end-results', setEndPoint);
      wireAutocomplete('reach-input', 'reach-results', setReachPoint);
      window.__AUTOCOMPLETE_WIRED__ = true;
    }

    refreshActiveMode();

    // Expose tiny debug hook for automated browser testing
    window.__ERIE_MAP__ = { map, state, computeAndRenderRoute, computeAndRenderReach };
  } catch (err) {
    console.error('Failed to load Erie golf cart map data:', err);
    showToast('Failed to load Erie map data. Run via local server (python3 serve.py).', 5000);
  }
}

// --- Admin Mode (Fix Roads & Draw/Edit Trails) ---

function updateAdminCounts() {
  const el = document.getElementById('admin-counts');
  if (!el) return;
  const rCount = (state.roadFixes?.fixes || []).length;
  const tCount = (state.manualFixes?.features || []).length;
  el.textContent = `${rCount} road · ${tCount} trail`;
  const listBtn = document.getElementById('btn-admin-list');
  if (listBtn) listBtn.textContent = `📋 Fixes (${rCount + tCount})`;
  const rbBtn = document.getElementById('btn-admin-rebuild');
  if (rbBtn) rbBtn.classList.toggle('is-dirty', state.admin.dirty);
  if (state.admin.listOpen) renderAdminFixesList();
}

function renderAdminFixesList() {
  const container = document.getElementById('admin-fixes-list');
  if (!container) return;

  const filter = state.admin.listFilter;
  const q = state.admin.listQuery.trim().toLowerCase();
  const rows = [];

  if (filter === 'all' || filter === 'roads') {
    for (const rf of state.roadFixes?.fixes || []) {
      const hay = `${rf.id} ${rf.name} ${rf.status} ${rf.speed} ${rf.note || ''}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      rows.push({ kind: 'road', key: `road:${rf.id}`, data: rf });
    }
  }

  if (filter === 'all' || filter === 'trails') {
    for (const feat of state.manualFixes?.features || []) {
      const p = feat.properties || {};
      const hay = `${p.id} ${p.name} ${p.category} ${p.neighborhood || ''} ${p.notes || ''} ${p.evidence || ''}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      rows.push({ kind: 'trail', key: `trail:${p.id}`, data: feat });
    }
  }

  if (rows.length === 0) {
    container.innerHTML = '<div class="admin-fixes-empty">No matching manual fixes found.</div>';
    return;
  }

  container.innerHTML = rows
    .map((item) => {
      const isEditing = state.admin.editingKey === item.key;

      if (item.kind === 'road') {
        const rf = item.data;
        const dirLabel = Number(rf.oneway) === 0 ? '2-way' : Number(rf.oneway) === 1 ? '1-way' : '1-way rev';
        return `
          <div class="admin-fix-row" data-kind="road" data-id="${escapeHtml(rf.id)}">
            <div class="admin-fix-head">
              <div class="admin-fix-main">
                <span class="admin-fix-id is-road">${escapeHtml(rf.id)}</span>
                <span class="admin-fix-title" title="${escapeHtml(rf.name)}">${escapeHtml(rf.name)}</span>
                <span class="admin-fix-meta">${rf.speed} mph · ${escapeHtml(rf.status)} · ${dirLabel}</span>
              </div>
              <div class="admin-fix-actions">
                <button class="admin-icon-btn" data-act="locate" title="Zoom to road on map">⌖</button>
                <button class="admin-icon-btn" data-act="edit" title="Edit road fix">✎</button>
                <button class="admin-icon-btn danger" data-act="delete" title="Delete road fix">🗑</button>
              </div>
            </div>
            ${
              isEditing
                ? `<div class="admin-inline-edit">
                    <select data-f="status">
                      <option value="allowed" ${rf.status === 'allowed' ? 'selected' : ''}>Allowed (≤25 mph)</option>
                      <option value="prohibited" ${rf.status === 'prohibited' ? 'selected' : ''}>Prohibited (&gt;25 mph)</option>
                      <option value="exempt" ${rf.status === 'exempt' ? 'selected' : ''}>Exempt (§ 6-11-14)</option>
                    </select>
                    <select data-f="speed">
                      ${[15, 20, 25, 30, 35, 40, 45, 50, 55]
                        .map((s) => `<option value="${s}" ${Number(rf.speed) === s ? 'selected' : ''}>${s} mph</option>`)
                        .join('')}
                    </select>
                    <select data-f="oneway" class="admin-inline-full">
                      <option value="0" ${Number(rf.oneway) === 0 ? 'selected' : ''}>Two-Way</option>
                      <option value="1" ${Number(rf.oneway) === 1 ? 'selected' : ''}>One-Way (Forward)</option>
                      <option value="-1" ${Number(rf.oneway) === -1 ? 'selected' : ''}>One-Way (Reverse)</option>
                    </select>
                    <input type="text" data-f="note" class="admin-inline-full" value="${escapeHtml(rf.note || '')}" placeholder="Optional note..." />
                    <div class="admin-inline-btns">
                      <button class="admin-btn-sm" data-act="cancel-edit">Cancel</button>
                      <button class="admin-btn-sm admin-btn-save" data-act="save-edit">Save</button>
                    </div>
                  </div>`
                : ''
            }
          </div>`;
      }

      const feat = item.data;
      const p = feat.properties || {};
      const enabled = isManualFixEnabled(p);
      return `
        <div class="admin-fix-row ${enabled ? '' : 'is-disabled'}" data-kind="trail" data-id="${escapeHtml(p.id)}">
          <div class="admin-fix-head">
            <div class="admin-fix-main">
              <input type="checkbox" data-act="toggle" ${enabled ? 'checked' : ''} title="Enable/disable in trail routing" />
              <span class="admin-fix-id ${enabled ? '' : 'is-off'}">${escapeHtml(p.id)}</span>
              <span class="admin-fix-title" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
              <span class="admin-fix-meta">${p.distance_ft || '?'} ft</span>
            </div>
            <div class="admin-fix-actions">
              <button class="admin-icon-btn" data-act="locate" title="Zoom to trail fix on map">⌖</button>
              <button class="admin-icon-btn" data-act="edit" title="Edit trail fix">✎</button>
              <button class="admin-icon-btn danger" data-act="delete" title="Delete trail fix">🗑</button>
            </div>
          </div>
          ${
            isEditing
              ? `<div class="admin-inline-edit">
                  <input type="text" data-f="name" value="${escapeHtml(p.name || '')}" placeholder="Trail fix name" />
                  <select data-f="category">
                    <option value="manual_trail_connection" ${p.category === 'manual_trail_connection' ? 'selected' : ''}>Manual Trail Connection</option>
                    <option value="osm_underpass_bridge" ${p.category === 'osm_underpass_bridge' ? 'selected' : ''}>Underpass / Bridge / Crossing</option>
                    <option value="wide_sidewalk_bridge" ${p.category === 'wide_sidewalk_bridge' ? 'selected' : ''}>Wide Concrete Path Bridge</option>
                    <option value="arterial_crossing_gap" ${p.category === 'arterial_crossing_gap' ? 'selected' : ''}>Arterial Trail Crossing</option>
                  </select>
                  <input type="text" data-f="notes" class="admin-inline-full" value="${escapeHtml(p.notes || p.evidence || '')}" placeholder="Notes / verification details" />
                  <div class="admin-inline-btns">
                    <button class="admin-btn-sm" data-act="cancel-edit">Cancel</button>
                    <button class="admin-btn-sm admin-btn-save" data-act="save-edit">Save</button>
                  </div>
                </div>`
              : ''
          }
        </div>`;
    })
    .join('');

  container.querySelectorAll('.admin-fix-row').forEach((rowEl) => {
    const kind = rowEl.dataset.kind;
    const id = rowEl.dataset.id;

    rowEl.addEventListener('change', async (ev) => {
      if (ev.target.dataset.act === 'toggle' && kind === 'trail') {
        const feat = (state.manualFixes?.features || []).find((f) => f.properties?.id === id);
        if (feat) {
          await adminUpdateTrailFix(id, { enabled: ev.target.checked }, feat.properties?.edgeId);
        }
      }
    });

    rowEl.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;

      if (kind === 'trail') {
        const feat = (state.manualFixes?.features || []).find((f) => f.properties?.id === id);
        if (!feat) return;
        const p = feat.properties || {};

        if (act === 'locate') {
          const coords = (feat.geometry?.coordinates || []).map((c) => [c[1], c[0]]);
          if (coords.length >= 2) {
            const padLeft = window.innerWidth > 780 ? 405 : 28;
            const barH = (document.getElementById('admin-bar')?.offsetHeight || 140) + 32;
            map.fitBounds(L.latLngBounds(coords), {
              paddingTopLeft: [padLeft, Math.min(barH, window.innerHeight * 0.62)],
              paddingBottomRight: [240, 64],
              maxZoom: 18,
            });
          }
        } else if (act === 'edit') {
          state.admin.editingKey = state.admin.editingKey === `trail:${id}` ? null : `trail:${id}`;
          renderAdminFixesList();
        } else if (act === 'cancel-edit') {
          state.admin.editingKey = null;
          renderAdminFixesList();
        } else if (act === 'save-edit') {
          const name = rowEl.querySelector('[data-f="name"]').value.trim();
          const category = rowEl.querySelector('[data-f="category"]').value;
          const notes = rowEl.querySelector('[data-f="notes"]').value.trim();
          state.admin.editingKey = null;
          await adminUpdateTrailFix(id, { name, category, notes, enabled: isManualFixEnabled(p) }, p.edgeId);
        } else if (act === 'delete') {
          if (state.admin.editingKey === `trail:${id}`) state.admin.editingKey = null;
          await adminDeleteTrailFix(id, p.edgeId);
        }
      } else if (kind === 'road') {
        const rf = (state.roadFixes?.fixes || []).find((f) => f.id === id);
        if (!rf) return;

        if (act === 'locate') {
          const padLeft = window.innerWidth > 780 ? 405 : 28;
          const barH = (document.getElementById('admin-bar')?.offsetHeight || 140) + 32;
          const b = L.latLngBounds([
            [rf.midLat - 0.0003, rf.midLon - 0.0004],
            [rf.midLat + 0.0003, rf.midLon + 0.0004],
          ]);
          map.fitBounds(b, {
            paddingTopLeft: [padLeft, Math.min(barH, window.innerHeight * 0.62)],
            paddingBottomRight: [240, 64],
            maxZoom: 17,
          });
        } else if (act === 'edit') {
          state.admin.editingKey = state.admin.editingKey === `road:${id}` ? null : `road:${id}`;
          renderAdminFixesList();
        } else if (act === 'cancel-edit') {
          state.admin.editingKey = null;
          renderAdminFixesList();
        } else if (act === 'save-edit') {
          const updated = {
            ...rf,
            status: rowEl.querySelector('[data-f="status"]').value,
            speed: Number(rowEl.querySelector('[data-f="speed"]').value),
            oneway: Number(rowEl.querySelector('[data-f="oneway"]').value),
            note: rowEl.querySelector('[data-f="note"]').value.trim(),
          };
          state.admin.editingKey = null;
          try {
            const res = await fetch('/api/admin/road-fix', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'upsert', fix: updated }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || 'Failed to update road fix');
            state.roadFixes = data.roadFixes;
            const matchedEdge = state.network.edges.find((e) => e.rf === id) ||
              state.network.edges.find((e) => {
                const m = e.c[Math.floor(e.c.length / 2)];
                return haversineMeters(m[0], m[1], rf.midLat, rf.midLon) < 20;
              });
            if (matchedEdge) {
              matchedEdge.s = updated.status;
              matchedEdge.sp = updated.speed;
              matchedEdge.ow = updated.oneway;
              matchedEdge.r = updated.note || 'Manual Admin road fix';
              state.router = new GolfCartRouter(state.network);
            }
            state.admin.dirty = true;
            renderRoadNetwork();
            renderAdminRoadHighlights();
            updateAdminCounts();
            refreshActiveMode();
            showToast(`Updated road fix ${id} (${updated.speed} mph, ${updated.status})`);
          } catch (err) {
            showToast(`Update failed: ${err.message}`, 4000);
          }
        } else if (act === 'delete') {
          if (state.admin.editingKey === `road:${id}`) state.admin.editingKey = null;
          try {
            const res = await fetch('/api/admin/road-fix', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'delete', id }),
            });
            const data = await res.json();
            if (!data.ok) throw new Error(data.error || 'Failed to delete road fix');
            state.roadFixes = data.roadFixes;
            for (const e of state.network.edges) {
              if (e.rf === id) e.rf = '';
            }
            state.admin.dirty = true;
            renderAdminRoadHighlights();
            updateAdminCounts();
            showToast(`Removed road fix ${id} — click Rebuild Graph to restore original data`);
          } catch (err) {
            showToast(`Delete failed: ${err.message}`, 4000);
          }
        }
      }
    });
  });
}

function renderAdminRoadHighlights() {
  layers.adminRoadHighlight.clearLayers();
  renderManualFixes();
}

function findSavedRoadFixForEdge(edge) {
  const fixes = state.roadFixes?.fixes || [];
  if (edge.rf) {
    const byId = fixes.find((f) => f.id === edge.rf);
    if (byId) return byId;
  }
  const mid = edge.c[Math.floor(edge.c.length / 2)];
  return fixes.find((f) => haversineMeters(f.midLat, f.midLon, mid[0], mid[1]) < 20) || null;
}

function openAdminRoadEditor(edge, latlng) {
  const existing = findSavedRoadFixForEdge(edge);
  const curStatus = existing?.status || state.router.getEffectiveStatus(edge, state.options);
  const curSpeed = existing?.speed ?? edge.sp;
  const curOneway = existing?.oneway ?? edge.ow;
  const curNote = existing?.note || '';

  const wrap = document.createElement('div');
  wrap.className = 'road-popup';
  wrap.innerHTML = `
    <h4>⚙ Fix Road: ${escapeHtml(edge.n)}</h4>
    <div class="badge-row" style="margin-bottom:4px">
      <span class="badge ${existing ? 'badge-warn' : 'badge-exempt'}">${
        existing ? `Saved Fix (${escapeHtml(existing.id)})` : `Edge #${edge.id} · ${escapeHtml(edge.fc || edge.hw)}`
      }</span>
    </div>
    <div class="admin-popup-form">
      <div class="admin-field-row">
        <label class="admin-field">Status
          <select data-f="status">
            <option value="allowed" ${curStatus === 'allowed' ? 'selected' : ''}>Allowed (≤25 mph)</option>
            <option value="prohibited" ${curStatus === 'prohibited' ? 'selected' : ''}>Prohibited (&gt;25 mph)</option>
            <option value="exempt" ${curStatus === 'exempt' ? 'selected' : ''}>Exempt (§ 6-11-14)</option>
          </select>
        </label>
        <label class="admin-field">Speed Limit
          <select data-f="speed">
            ${[15, 20, 25, 30, 35, 40, 45, 50, 55]
              .map((s) => `<option value="${s}" ${Number(curSpeed) === s ? 'selected' : ''}>${s} mph</option>`)
              .join('')}
          </select>
        </label>
      </div>
      <label class="admin-field">Traffic Direction
        <select data-f="oneway">
          <option value="0" ${Number(curOneway) === 0 ? 'selected' : ''}>Two-Way</option>
          <option value="1" ${Number(curOneway) === 1 ? 'selected' : ''}>One-Way (Forward)</option>
          <option value="-1" ${Number(curOneway) === -1 ? 'selected' : ''}>One-Way (Reverse)</option>
        </select>
      </label>
      <label class="admin-field">Note (optional)
        <input type="text" data-f="note" value="${escapeHtml(curNote)}" placeholder="e.g. Posted 25 mph sign verified" />
      </label>
      <div class="popup-actions">
        <button class="popup-btn popup-btn-primary ${existing ? '' : 'popup-btn-full'}" data-act="save-road">Save Road Fix</button>
        ${existing ? '<button class="popup-btn popup-btn-danger" data-act="del-road">Remove Fix</button>' : ''}
      </div>
    </div>
  `;

  wrap.addEventListener('click', async (ev) => {
    const saveBtn = ev.target.closest('button[data-act="save-road"]');
    const delBtn = ev.target.closest('button[data-act="del-road"]');
    if (!saveBtn && !delBtn) return;

    if (saveBtn) {
      const status = wrap.querySelector('[data-f="status"]').value;
      const speed = Number(wrap.querySelector('[data-f="speed"]').value);
      const oneway = Number(wrap.querySelector('[data-f="oneway"]').value);
      const note = wrap.querySelector('[data-f="note"]').value.trim();
      const mid = edge.c[Math.floor(edge.c.length / 2)];
      map.closePopup();

      const fixObj = {
        id: existing?.id || '',
        name: edge.n,
        midLat: mid[0],
        midLon: mid[1],
        status,
        speed,
        oneway,
        note,
      };
      try {
        const res = await fetch('/api/admin/road-fix', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'upsert', fix: fixObj }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'Failed to save road fix');
        state.roadFixes = data.roadFixes;
        // Apply immediately to live in-memory edge + router
        edge.s = status;
        edge.sp = speed;
        edge.ow = oneway;
        edge.r = note || 'Manual Admin road fix';
        edge.rf = state.roadFixes.fixes[state.roadFixes.fixes.length - 1]?.id || existing?.id || 'ROAD';
        delete state.options.overrides[edge.id];
        state.router = new GolfCartRouter(state.network);
        state.admin.dirty = true;
        renderRoadNetwork();
        renderAdminRoadHighlights();
        updateAdminCounts();
        refreshActiveMode();
        showToast(`Saved road fix for ${edge.n} (${speed} mph, ${status})`);
      } catch (err) {
        showToast(`Could not save road fix: ${err.message}`, 4000);
      }
    } else if (delBtn && existing) {
      map.closePopup();
      try {
        const res = await fetch('/api/admin/road-fix', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'delete', id: existing.id }),
        });
        const data = await res.json();
        if (!data.ok) throw new Error(data.error || 'Failed to delete road fix');
        state.roadFixes = data.roadFixes;
        edge.rf = '';
        state.admin.dirty = true;
        renderAdminRoadHighlights();
        updateAdminCounts();
        showToast(`Removed road fix ${existing.id} — click Rebuild Graph to restore original data`);
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, 4000);
      }
    }
  });

  openMapPopup(latlng, wrap);
}

async function adminUpdateTrailFix(fixId, updates, edgeId) {
  try {
    const res = await fetch('/api/admin/trail-fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'update', id: fixId, ...updates }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Failed to update trail fix');
    state.manualFixes = data.trailFixes;
    if (edgeId !== undefined && state.network.edges[edgeId]) {
      state.network.edges[edgeId].s = updates.enabled ? 'trail' : 'manual_fix_disabled';
      delete state.options.overrides[edgeId];
    }
    state.admin.dirty = true;
    renderManualFixes();
    updateAdminCounts();
    refreshActiveMode();
    showToast(`Saved ${fixId} to manual_trail_fixes.geojson`);
  } catch (err) {
    showToast(`Update failed: ${err.message}`, 4000);
  }
}

async function adminDeleteTrailFix(fixId, edgeId) {
  try {
    const res = await fetch('/api/admin/trail-fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: fixId }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Failed to delete trail fix');
    state.manualFixes = data.trailFixes;
    if (edgeId !== undefined && state.network.edges[edgeId]) {
      state.network.edges[edgeId].s = 'manual_fix_disabled';
    }
    state.admin.dirty = true;
    renderManualFixes();
    updateAdminCounts();
    refreshActiveMode();
    showToast(`Deleted ${fixId} from manual_trail_fixes.geojson`);
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 4000);
  }
}

function drawPathFeet(pts) {
  let m = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    m += haversineMeters(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
  }
  return Math.round(m * 3.28084);
}

function renderAdminDrawPreview() {
  layers.adminDraw.clearLayers();
  const pts = state.admin.drawPoints;
  const ft = drawPathFeet(pts);
  document.getElementById('admin-draw-status').textContent = `Click map to place trail points (${pts.length} pts · ${ft} ft)`;
  document.getElementById('btn-draw-finish').disabled = pts.length < 2;

  if (pts.length >= 2) {
    L.polyline(pts, { color: '#ffffff', weight: 7, opacity: 0.9, interactive: false }).addTo(layers.adminDraw);
    L.polyline(pts, { color: '#06b6d4', weight: 4, dashArray: '6, 5', opacity: 1, interactive: false }).addTo(
      layers.adminDraw
    );
  }
  pts.forEach((pt, idx) => {
    L.circleMarker(pt, {
      radius: 5.5,
      fillColor: idx === 0 ? '#10b981' : '#06b6d4',
      color: '#ffffff',
      weight: 2,
      fillOpacity: 1,
      interactive: false,
    }).addTo(layers.adminDraw);
  });
}

function addDrawPoint(lat, lon) {
  state.admin.drawPoints.push([lat, lon]);
  renderAdminDrawPreview();
}

function projectOntoSegment(lat, lon, aLat, aLon, bLat, bLon) {
  const dx = bLon - aLon;
  const dy = bLat - aLat;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 1e-14) {
    t = ((lon - aLon) * dx + (lat - aLat) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
  }
  const pLat = aLat + dy * t;
  const pLon = aLon + dx * t;
  return { lat: pLat, lon: pLon, distM: haversineMeters(lat, lon, pLat, pLon) };
}

function snapToNearestRoadOrTrail(lat, lon, hintLabel) {
  let best = null;
  let bestDist = 32; // snap within ~105 ft to exact road/trail geometry

  for (const edge of state.network?.edges || []) {
    if (edge.s === 'private' || edge.s === 'manual_fix_disabled' || edge.hc === 1) continue;
    const c = edge.c;
    // Quick bbox reject
    const p0 = c[0];
    if (Math.abs(p0[0] - lat) > 0.008 || Math.abs(p0[1] - lon) > 0.01) continue;
    for (let i = 0; i < c.length - 1; i++) {
      const proj = projectOntoSegment(lat, lon, c[i][0], c[i][1], c[i + 1][0], c[i + 1][1]);
      if (proj.distM < bestDist) {
        bestDist = proj.distM;
        best = { lat: proj.lat, lon: proj.lon, label: edge.n || hintLabel || 'Road/Trail' };
      }
    }
  }

  if (best) return best;
  return { lat, lon, label: hintLabel || 'Map Point' };
}

function renderQuickConnectPreview(cursorPt = null) {
  layers.adminDraw.clearLayers();
  const p1 = state.admin.connectFirst;
  const statusEl = document.getElementById('admin-connect-status');
  const cancelBtn = document.getElementById('btn-connect-cancel');
  const undoBtn = document.getElementById('btn-connect-undo');

  cancelBtn.classList.toggle('hidden', !p1);
  undoBtn.classList.toggle('hidden', !state.admin.lastQuickFixId);

  if (!p1) {
    statusEl.textContent = 'Click first trail or road to connect';
    return;
  }

  L.circleMarker([p1.lat, p1.lon], {
    radius: 7,
    fillColor: '#10b981',
    color: '#ffffff',
    weight: 2.5,
    fillOpacity: 1,
    interactive: false,
  }).addTo(layers.adminDraw);

  if (cursorPt) {
    const ft = drawPathFeet([[p1.lat, p1.lon], cursorPt]);
    statusEl.textContent = `From ${p1.label} → click 2nd trail/road (${ft} ft)`;
    L.polyline([[p1.lat, p1.lon], cursorPt], {
      color: '#ffffff',
      weight: 6.5,
      opacity: 0.85,
      interactive: false,
    }).addTo(layers.adminDraw);
    L.polyline([[p1.lat, p1.lon], cursorPt], {
      color: '#06b6d4',
      weight: 3.5,
      dashArray: '6, 5',
      opacity: 0.95,
      interactive: false,
    }).addTo(layers.adminDraw);
  } else {
    statusEl.textContent = `Point 1: ${p1.label} — now click 2nd trail or road`;
  }
}

async function handleQuickConnectClick(lat, lon, hintLabel) {
  const snapped = snapToNearestRoadOrTrail(lat, lon, hintLabel);
  if (!state.admin.connectFirst) {
    state.admin.connectFirst = snapped;
    renderQuickConnectPreview();
    return;
  }

  const p1 = state.admin.connectFirst;
  const p2 = snapped;
  const distM = haversineMeters(p1.lat, p1.lon, p2.lat, p2.lon);
  if (distM < 2.5) {
    showToast('Click a different second trail or road to connect.');
    return;
  }

  const distance_ft = Math.max(5, Math.round(distM * 3.28084));
  const name =
    p1.label === p2.label
      ? `Connect: ${p1.label}`
      : `Connect: ${p1.label} ↔ ${p2.label}`;

  state.admin.connectFirst = null;
  layers.adminDraw.clearLayers();

  try {
    const res = await fetch('/api/admin/trail-fix', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'add',
        name,
        category: 'manual_trail_connection',
        notes: `Quick-connected ${p1.label} and ${p2.label} (${distance_ft} ft) in Admin Mode`,
        enabled: true,
        distance_ft,
        coordinates: [
          [p1.lon, p1.lat],
          [p2.lon, p2.lat],
        ],
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Failed to save connection');
    state.manualFixes = data.trailFixes;
    state.admin.lastQuickFixId = data.feature?.properties?.id || null;
    state.admin.dirty = true;
    renderManualFixes();
    updateAdminCounts();
    renderQuickConnectPreview();
    showToast(`Saved ${state.admin.lastQuickFixId}: ${name} (${distance_ft} ft) — click Rebuild Graph when ready`, 3500);
  } catch (err) {
    renderQuickConnectPreview();
    showToast(`Could not save connection: ${err.message}`, 4000);
  }
}

function resetDrawTool() {
  state.admin.drawPoints = [];
  state.admin.connectFirst = null;
  layers.adminDraw.clearLayers();
  document.getElementById('admin-trail-form').classList.add('hidden');
  document
    .getElementById('admin-connect-bar')
    .classList.toggle('hidden', !(state.admin.active && state.admin.tool === 'connect'));
  document
    .getElementById('admin-draw-bar')
    .classList.toggle('hidden', !(state.admin.active && state.admin.tool === 'draw'));
  if (state.admin.active && state.admin.tool === 'connect') {
    renderQuickConnectPreview();
  } else {
    renderAdminDrawPreview();
  }
}

function setAdminTool(tool) {
  state.admin.tool = tool;
  document.getElementById('btn-admin-connect').classList.toggle('active', tool === 'connect');
  document.getElementById('btn-admin-road').classList.toggle('active', tool === 'road');
  document.getElementById('btn-admin-draw').classList.toggle('active', tool === 'draw');
  map.getContainer().style.cursor =
    state.admin.active && (tool === 'draw' || tool === 'connect') ? 'crosshair' : '';
  resetDrawTool();
  if (state.admin.active) {
    const msgs = {
      connect: 'Quick Connect: click two trails or roads to connect them instantly',
      road: 'Fix Road: click any road or manual trail fix on the map to edit',
      draw: 'Draw Trail: click multiple points on the map to trace a curved path',
    };
    showToast(msgs[tool]);
  }
}

function toggleAdminMode(forceState) {
  const next = typeof forceState === 'boolean' ? forceState : !state.admin.active;
  state.admin.active = next;
  if (state.pickMode) setPickMode(null);

  document.getElementById('admin-bar').classList.toggle('hidden', !next);
  document.getElementById('btn-admin-toggle').classList.toggle('is-active', next);

  if (next) {
    // Automatically show Trails & Manual Trail Fixes overlays so everything is visible for editing
    const cbTrails = document.getElementById('lyr-trails');
    const cbMf = document.getElementById('lyr-manual-fixes');
    if (!cbTrails.checked) {
      cbTrails.checked = true;
      layers.trails.addTo(map);
    }
    if (!cbMf.checked) {
      cbMf.checked = true;
      layers.manualFixes.addTo(map);
    }
    setAdminTool('connect');
    renderAdminRoadHighlights();
    updateAdminCounts();
  } else {
    resetDrawTool();
    state.admin.listOpen = false;
    state.admin.editingKey = null;
    document.getElementById('admin-fixes-panel').classList.add('hidden');
    document.getElementById('btn-admin-list').classList.remove('active');
    map.getContainer().style.cursor = '';
    layers.adminRoadHighlight.clearLayers();
    map.closePopup();
  }
}

function wireAdminMode() {
  document.getElementById('btn-admin-toggle').addEventListener('click', () => toggleAdminMode());
  document.getElementById('btn-admin-exit').addEventListener('click', () => toggleAdminMode(false));
  document.getElementById('btn-admin-connect').addEventListener('click', () => setAdminTool('connect'));
  document.getElementById('btn-admin-road').addEventListener('click', () => setAdminTool('road'));
  document.getElementById('btn-admin-draw').addEventListener('click', () => setAdminTool('draw'));

  document.getElementById('btn-admin-list').addEventListener('click', () => {
    state.admin.listOpen = !state.admin.listOpen;
    document.getElementById('btn-admin-list').classList.toggle('active', state.admin.listOpen);
    document.getElementById('admin-fixes-panel').classList.toggle('hidden', !state.admin.listOpen);
    if (state.admin.listOpen) renderAdminFixesList();
  });

  document.querySelectorAll('#admin-fix-filters .admin-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#admin-fix-filters .admin-filter-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.admin.listFilter = btn.dataset.filter;
      renderAdminFixesList();
    });
  });

  document.getElementById('admin-fix-search').addEventListener('input', (e) => {
    state.admin.listQuery = e.target.value;
    renderAdminFixesList();
  });

  document.getElementById('btn-connect-cancel').addEventListener('click', () => {
    state.admin.connectFirst = null;
    renderQuickConnectPreview();
  });

  document.getElementById('btn-connect-undo').addEventListener('click', async () => {
    const id = state.admin.lastQuickFixId;
    if (!id) return;
    state.admin.lastQuickFixId = null;
    await adminDeleteTrailFix(id);
    renderQuickConnectPreview();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.admin.active && state.admin.tool === 'connect' && state.admin.connectFirst) {
      state.admin.connectFirst = null;
      renderQuickConnectPreview();
    }
  });

  document.getElementById('btn-draw-undo').addEventListener('click', () => {
    state.admin.drawPoints.pop();
    renderAdminDrawPreview();
  });

  document.getElementById('btn-draw-cancel').addEventListener('click', () => {
    setAdminTool('road');
  });

  document.getElementById('btn-draw-finish').addEventListener('click', () => {
    if (state.admin.drawPoints.length < 2) return;
    document.getElementById('admin-trail-form').classList.remove('hidden');
    document.getElementById('input-trail-name').focus();
  });

  document.getElementById('btn-trail-cancel-form').addEventListener('click', () => {
    document.getElementById('admin-trail-form').classList.add('hidden');
  });

  document.getElementById('btn-trail-submit').addEventListener('click', async () => {
    const pts = state.admin.drawPoints;
    if (pts.length < 2) return;
    const name = document.getElementById('input-trail-name').value.trim() || 'Custom Trail Connector';
    const category = document.getElementById('sel-trail-cat').value;
    const notes = document.getElementById('input-trail-notes').value.trim();
    const enabled = document.getElementById('cb-trail-enabled').checked;
    const distance_ft = drawPathFeet(pts);
    const coordinates = pts.map(([lat, lon]) => [lon, lat]);

    try {
      const res = await fetch('/api/admin/trail-fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'add', name, category, notes, enabled, distance_ft, coordinates }),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Failed to save trail fix');
      state.manualFixes = data.trailFixes;
      state.admin.dirty = true;
      document.getElementById('input-trail-name').value = '';
      document.getElementById('input-trail-notes').value = '';
      resetDrawTool();
      renderManualFixes();
      updateAdminCounts();
      showToast(`Saved ${data.feature.properties.id} (${distance_ft} ft) — click Rebuild Graph to route on it`, 3600);
    } catch (err) {
      showToast(`Could not save trail: ${err.message}`, 4000);
    }
  });

  document.getElementById('btn-admin-rebuild').addEventListener('click', async () => {
    const btn = document.getElementById('btn-admin-rebuild');
    btn.disabled = true;
    btn.textContent = '⏳ Rebuilding...';
    try {
      const res = await fetch('/api/admin/rebuild', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Rebuild failed');
      state.admin.dirty = false;
      await loadMapData();
      showToast('Rebuilt Erie road & trail routing graph with all saved fixes!', 3400);
    } catch (err) {
      showToast(`Rebuild failed: ${err.message}`, 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = '↻ Rebuild Graph';
      updateAdminCounts();
    }
  });

  document.getElementById('btn-admin-export').addEventListener('click', () => {
    const bundle = {
      exportedAt: new Date().toISOString(),
      roadFixes: state.roadFixes,
      trailFixes: state.manualFixes,
    };
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'erie-golf-cart-admin-fixes.json';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported road & trail fixes JSON');
  });
}

bootstrap();
