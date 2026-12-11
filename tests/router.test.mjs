import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GolfCartRouter, haversineMeters } from '../public/js/router.js';
import { ErieGeocoder } from '../public/js/geocoder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const netPath = path.join(__dirname, '..', 'public', 'data', 'erie_network.json');
const placesPath = path.join(__dirname, '..', 'public', 'data', 'erie_places.json');
const addrPath = path.join(__dirname, '..', 'public', 'data', 'erie_address_ranges.json');

const network = JSON.parse(fs.readFileSync(netPath, 'utf-8'));
const places = JSON.parse(fs.readFileSync(placesPath, 'utf-8'));
const addrRanges = JSON.parse(fs.readFileSync(addrPath, 'utf-8'));
const router = new GolfCartRouter(network);
const geocoder = new ErieGeocoder(places, addrRanges);

test('Network data integrity: Erie roads, Mountain View exception, crossings', () => {
  assert.ok(network.edges.length > 3500, 'Should have > 3500 road segments');
  assert.ok(network.crossings.length >= 40, 'Should detect >= 40 Erie crossings');
  const mvEdges = network.edges.filter((e) => e.s === 'exempt');
  assert.ok(mvEdges.length >= 20, 'Mountain View Blvd should be marked exempt');
  assert.ok(
    mvEdges.every((e) => e.n.toLowerCase().includes('mountain view')),
    'All exempt edges should be Mountain View Blvd'
  );
});

test('Route 1: Downtown Erie (Briggs St) to Erie Community Library stays strictly on legal roads', () => {
  const res = router.findRoute(40.0503, -105.0499, 40.0393, -105.0513, {
    crossingMode: 'all',
  });
  assert.equal(res.ok, true, res.error || 'Should find route');
  assert.ok(res.totalMiles > 0.5 && res.totalMiles < 2.0, `Unexpected distance: ${res.totalMiles} mi`);
  for (const seg of res.segments) {
    assert.notEqual(seg.status, 'prohibited', `Route illegally drove on prohibited segment: ${seg.name}`);
  }
});

test('Route 2: Erie Commons to Downtown Erie crosses Erie Parkway legally at a signalized intersection', () => {
  // South of Erie Pkwy (Erie Commons / Austin Ave area) -> North of Erie Pkwy (Briggs St)
  const res = router.findRoute(40.0325, -105.0525, 40.0503, -105.0499, {
    crossingMode: 'signalized',
  });
  assert.equal(res.ok, true, res.error || 'Should cross Erie Pkwy at a signalized intersection');
  assert.ok(res.crossings.length >= 1, 'Should record at least one crossing across Erie Pkwy');
  assert.ok(
    res.crossings.every((c) => c.signal || c.roundabout),
    'Signalized-only mode must only use signalized or roundabout crossings'
  );
  // Never longitudinally on Erie Pkwy
  const droveEriePkwy = res.segments.some(
    (s) => s.name === 'Erie Parkway' && s.status !== 'crossing' && s.lengthM > 50
  );
  assert.equal(droveEriePkwy, false, 'Must NEVER drive longitudinally along Erie Parkway');
});

test('Route 3: Strict no-crossing mode prevents crossing Erie Parkway', () => {
  const res = router.findRoute(40.0325, -105.0525, 40.0503, -105.0499, {
    crossingMode: 'none',
    residenceAccess: false,
  });
  assert.equal(res.ok, false, 'Strict no-crossing mode should not cross Erie Parkway');
});

test('Route 4: Vista Ridge Community Center to East Vista Ridge uses Mountain View Blvd (§ 6-11-14 exception)', () => {
  const res = router.findRoute(40.0079, -105.0338, 40.0045, -105.0165, {
    crossingMode: 'all',
  });
  assert.equal(res.ok, true, res.error || 'Should route across Vista Ridge via Mountain View Blvd');
  assert.equal(res.summary.usesMountainView, true, 'Should use Mountain View Blvd exempt corridor');
  assert.ok(res.totalMiles < 2.0, `Expected < 2 mi across Vista Ridge, got ${res.totalMiles}`);
});

test('Reachability explorer from Downtown Erie returns connected miles, unreachable pockets, and landmark status', () => {
  const reach = router.computeReachable(40.0503, -105.0499, { crossingMode: 'all' }, places);
  assert.equal(reach.ok, true);
  assert.ok(reach.totalMiles > 10, `Expected > 10 reachable miles from Downtown Erie, got ${reach.totalMiles}`);
  assert.ok(reach.unreachableMiles > 10, `Expected > 10 unreachable miles in cut-off Erie pockets, got ${reach.unreachableMiles}`);
  const lib = reach.landmarks.find((l) => l.name === 'Erie Community Library');
  assert.ok(lib && lib.reachable, 'Erie Community Library should be reachable from Downtown Erie');
  assert.ok(!places.some((p) => p.name.includes('Center & Library')), 'Old combined entry should be removed');
});

test('Local override lets a user prohibit a specific street segment', () => {
  const base = router.findRoute(40.0503, -105.0499, 40.0457, -105.0468);
  assert.equal(base.ok, true);
  const midEdge = base.segments[Math.floor(base.segments.length / 2)].edgeId;
  const rerouted = router.findRoute(40.0503, -105.0499, 40.0457, -105.0468, {
    overrides: { [midEdge]: 'prohibited' },
  });
  assert.equal(rerouted.ok, true);
  assert.equal(
    rerouted.segments.some((s) => s.edgeId === midEdge),
    false,
    'Overridden edge must be avoided'
  );
});

test('County Line Rd x Austin Ave roundabout routes cleanly in all directions (including strict no-crossing mode)', () => {
  const pts = [
    [40.03462, -105.05540], // North County Line (Epic Dr / County Line intersection)
    [40.0312, -105.0555],   // South County Line
    [40.0329, -105.0585],   // West Austin Ave
    [40.0329, -105.0525],   // East Austin Ave
  ];
  for (let i = 0; i < pts.length; i++) {
    for (let j = 0; j < pts.length; j++) {
      if (i === j) continue;
      const res = router.findRoute(pts[i][0], pts[i][1], pts[j][0], pts[j][1], {
        crossingMode: 'none',
      });
      assert.equal(res.ok, true, `Roundabout route ${i}->${j} failed: ${res.error}`);
      assert.ok(res.totalMiles < 0.6, `Roundabout route ${i}->${j} unexpectedly long: ${res.totalMiles} mi`);
    }
  }
});

test('Rule-bending: allowing short multi-use path stretches expands reachable Erie streets', () => {
  const strictReach = router.computeReachable(40.0503, -105.0499, { crossingMode: 'all' }, places);
  const trailReach = router.computeReachable(
    40.0503,
    -105.0499,
    { crossingMode: 'all', allowTrailsFt: 1500 },
    places
  );
  assert.equal(strictReach.ok, true);
  assert.equal(trailReach.ok, true);
  assert.ok(
    trailReach.totalMiles > strictReach.totalMiles,
    `Expected trail allowance to unlock more Erie miles (${trailReach.totalMiles} vs ${strictReach.totalMiles})`
  );
});

test('Address geocoder resolves Erie street addresses with house numbers and city/ZIP', () => {
  const r1 = geocoder.search('400 Powers St');
  assert.ok(r1.length > 0 && r1[0].cat === 'Address', 'Should resolve 400 Powers St as an Address');
  assert.ok(
    haversineMeters(r1[0].lat, r1[0].lon, 40.0393, -105.0513) < 250,
    `400 Powers St landed too far from Erie Community Library: ${r1[0].lat}, ${r1[0].lon}`
  );

  const r2 = geocoder.search('645 Holbrook Street, Erie, CO 80516');
  assert.ok(r2.length > 0 && r2[0].name.toLowerCase().includes('holbrook'), 'Should strip city/state/ZIP and match Holbrook');

  const r3 = geocoder.search('2700 Vista Pkwy');
  assert.ok(r3.length > 0 && r3[0].cat === 'Address', 'Should match abbreviated Pkwy');

  const r4 = geocoder.search('400 pow');
  assert.ok(r4.length > 0 && r4[0].name.toLowerCase().includes('powers'), 'Should autocomplete partial street address');
});

test('Rule-bending: allowing short <=35 mph road stretches unlocks routes across >25 mph gaps', () => {
  // Old Town Erie to Colliers Hill (normally blocked by >25 mph roads)
  const strictReach = router.computeReachable(40.0503, -105.0499, { crossingMode: 'all' }, places);
  const fastReach = router.computeReachable(
    40.0503,
    -105.0499,
    { crossingMode: 'all', allowFastRoadMph: 35, allowFastRoadFt: 2000 },
    places
  );
  assert.ok(
    fastReach.totalMiles > strictReach.totalMiles,
    `Expected <=35 mph road allowance to unlock more Erie miles (${fastReach.totalMiles} vs ${strictReach.totalMiles})`
  );

  // Verify route using fast road budget strictly respects the footage cap
  const colliers = places.find((p) => p.name === 'Colliers Hill');
  if (colliers) {
    const r = router.findRoute(40.0503, -105.0499, colliers.lat, colliers.lon, {
      crossingMode: 'all',
      allowFastRoadMph: 40,
      allowFastRoadFt: 2500,
    });
    if (r.ok && r.summary.usesBentFastRoad) {
      assert.ok(r.summary.bentFastRoadFeet <= 2550, `Exceeded fast road cap: ${r.summary.bentFastRoadFeet} ft`);
      assert.ok(r.summary.bentMaxSpeed <= 40, `Exceeded fast road mph cap: ${r.summary.bentMaxSpeed} mph`);
    }
  }
});
