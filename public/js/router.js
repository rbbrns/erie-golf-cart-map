/**
 * Turn-aware Erie, Colorado Golf-Cart Routing Engine
 * Enforces Town of Erie Municipal Code § 6-11-14 (Operation of Golf Cars):
 *  - Allowed: <= 25 mph town streets + Mountain View Blvd (explicit exception)
 *  - Prohibited: > 25 mph streets, state highways, sidewalks/trails
 *  - Crossings: Direct at-grade intersection & roundabout crossings (configurable policy)
 *  - Residence Access: Optional shortest route from/to a residence on a restricted street
 */

const DEG_TO_RAD = Math.PI / 180;

export function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * DEG_TO_RAD) * Math.cos(lat2 * DEG_TO_RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function bearingDeg(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * DEG_TO_RAD;
  const p2 = lat2 * DEG_TO_RAD;
  const dl = (lon2 - lon1) * DEG_TO_RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function signedTurnAngle(b1, b2) {
  let d = ((b2 - b1 + 540) % 360) - 180;
  return d;
}

function compassDir(deg) {
  const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  return dirs[Math.round(((deg % 360) / 45)) % 8];
}

class MinHeap {
  constructor() {
    this.items = [];
  }
  get size() {
    return this.items.length;
  }
  push(item) {
    this.items.push(item);
    this._bubbleUp(this.items.length - 1);
  }
  pop() {
    if (this.items.length === 0) return null;
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0) {
      this.items[0] = last;
      this._sinkDown(0);
    }
    return top;
  }
  _bubbleUp(i) {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.items[p].cost <= this.items[i].cost) break;
      [this.items[p], this.items[i]] = [this.items[i], this.items[p]];
      i = p;
    }
  }
  _sinkDown(i) {
    const n = this.items.length;
    while (true) {
      let smallest = i;
      const l = (i << 1) + 1;
      const r = l + 1;
      if (l < n && this.items[l].cost < this.items[smallest].cost) smallest = l;
      if (r < n && this.items[r].cost < this.items[smallest].cost) smallest = r;
      if (smallest === i) break;
      [this.items[smallest], this.items[i]] = [this.items[i], this.items[smallest]];
      i = smallest;
    }
  }
}

export const DEFAULT_OPTIONS = {
  crossingMode: 'all', // 'all' | 'signalized' | 'none'
  allowStateHighwayCrossings: true,
  includeCaution: true,
  residenceAccess: true,
  stayInErie: false,
  allowTrailsFt: 0, // Rule-bending: max total feet on Town paths/trails (0 = strictly legal)
  allowFastRoadMph: 35, // Rule-bending: max posted speed limit when allowFastRoadFt > 0
  allowFastRoadFt: 0, // Rule-bending: max total feet on >25 mph roads <= allowFastRoadMph (0 = strictly legal)
  overrides: {}, // { [edgeId]: 'allowed' | 'prohibited' }
};

const FT_TO_M = 0.3048;
const M_TO_FT = 3.28084;
const MOTORWAY_HW = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link']);

export class GolfCartRouter {
  constructor(networkData) {
    this.meta = networkData.meta;
    this.nodes = networkData.nodes; // [lat, lon, flags, prohSpeed]
    this.edges = networkData.edges;
    this.crossings = networkData.crossings || [];

    // Directed adjacency: adj[u] = [{ edge, to, forward, startBearing, endBearing }]
    this.adj = Array.from({ length: this.nodes.length }, () => []);
    this.prohRoadNamesAtNode = new Map();

    for (const e of this.edges) {
      const c = e.c;
      const bFwdStart = bearingDeg(c[0][0], c[0][1], c[1][0], c[1][1]);
      const bFwdEnd = bearingDeg(c[c.length - 2][0], c[c.length - 2][1], c[c.length - 1][0], c[c.length - 1][1]);
      const bRevStart = (bFwdEnd + 180) % 360;
      const bRevEnd = (bFwdStart + 180) % 360;

      if (e.ow >= 0) {
        this.adj[e.u].push({ edge: e, to: e.v, forward: true, startB: bFwdStart, endB: bFwdEnd });
      }
      if (e.ow <= 0) {
        this.adj[e.v].push({ edge: e, to: e.u, forward: false, startB: bRevStart, endB: bRevEnd });
      }

      if (e.s === 'prohibited' && !e.mc && !e.rb && e.n && e.n !== 'Unnamed Road') {
        for (const nid of [e.u, e.v]) {
          if (!this.prohRoadNamesAtNode.has(nid)) this.prohRoadNamesAtNode.set(nid, new Set());
          this.prohRoadNamesAtNode.get(nid).add(e.n);
        }
      }
    }
  }

  getEffectiveStatus(edge, opts) {
    const ov = opts.overrides && opts.overrides[edge.id];
    if (ov) return ov;
    return edge.s;
  }

  isEdgeLegallyDrivable(edge, opts) {
    const st = this.getEffectiveStatus(edge, opts);
    if (st === 'allowed' || st === 'exempt') return true;
    if (st === 'caution') return !!opts.includeCaution;
    if (st === 'outside_25') return !opts.stayInErie;
    return false;
  }

  isEdgeCrossingConnector(edge, opts) {
    const st = this.getEffectiveStatus(edge, opts);
    if (st !== 'prohibited') return false;
    return edge.mc === 1 || edge.rb === 1;
  }

  nodeHasSignal(nid) {
    return (this.nodes[nid][2] & 1) !== 0;
  }
  nodeHasStop(nid) {
    return (this.nodes[nid][2] & 2) !== 0;
  }
  nodeTouchesProhibited(nid) {
    return (this.nodes[nid][2] & 4) !== 0;
  }
  nodeTouchesStateHighway(nid) {
    return (this.nodes[nid][2] & 8) !== 0;
  }
  nodeIsCrossing(nid) {
    return (this.nodes[nid][2] & 16) !== 0;
  }
  nodeProhibitedSpeed(nid) {
    return this.nodes[nid][3] || 0;
  }

  /**
   * Snap a lat/lon click to the nearest graph node, preferring legal streets
   * within 90m unless the click is strictly on a restricted street.
   */
  snapPoint(lat, lon, opts = DEFAULT_OPTIONS) {
    let bestLegal = null;
    let bestLegalDist = Infinity;
    let bestAny = null;
    let bestAnyDist = Infinity;

    for (let i = 0; i < this.nodes.length; i++) {
      const [nlat, nlon] = this.nodes[i];
      if (Math.abs(nlat - lat) > 0.015 || Math.abs(nlon - lon) > 0.02) continue;
      const d = haversineMeters(lat, lon, nlat, nlon);
      if (d < bestAnyDist) {
        const hasRoad = this.adj[i].some(
          (a) => a.edge.s !== 'trail' && a.edge.s !== 'private' && a.edge.s !== 'manual_fix_disabled'
        );
        if (hasRoad) {
          bestAnyDist = d;
          bestAny = i;
        }
      }
      if (d < bestLegalDist) {
        const hasLegal = this.adj[i].some((a) => this.isEdgeLegallyDrivable(a.edge, opts));
        if (hasLegal) {
          bestLegalDist = d;
          bestLegal = i;
        }
      }
    }

    if (bestLegal !== null && (bestLegalDist <= 95 || !opts.residenceAccess)) {
      return { nodeId: bestLegal, distM: bestLegalDist, onRestricted: false };
    }
    if (bestAny !== null && bestAnyDist <= 400) {
      const hasLegal = this.adj[bestAny].some((a) => this.isEdgeLegallyDrivable(a.edge, opts));
      return { nodeId: bestAny, distM: bestAnyDist, onRestricted: !hasLegal };
    }
    if (bestLegal !== null && bestLegalDist <= 800) {
      return { nodeId: bestLegal, distM: bestLegalDist, onRestricted: false };
    }
    return null;
  }

  /**
   * Check whether passing through node `nid` from a legal edge to another legal edge
   * requires crossing a prohibited >25 mph roadway, and whether `opts` permits it.
   */
  evaluateNodeCrossing(nid, opts) {
    if (!this.nodeTouchesProhibited(nid) || !this.nodeIsCrossing(nid)) {
      return { isCrossing: false, allowed: true, penalty: 0, warning: null };
    }
    const isSignal = this.nodeHasSignal(nid);
    const isStop = this.nodeHasStop(nid);
    const isStateHwy = this.nodeTouchesStateHighway(nid);
    const spd = this.nodeProhibitedSpeed(nid) || 35;

    if (opts.crossingMode === 'none') {
      return { isCrossing: true, allowed: false, penalty: Infinity, warning: null };
    }
    if (isStateHwy && !opts.allowStateHighwayCrossings) {
      return { isCrossing: true, allowed: false, penalty: Infinity, warning: null };
    }
    if (opts.crossingMode === 'signalized' && !isSignal) {
      return { isCrossing: true, allowed: false, penalty: Infinity, warning: null };
    }

    const roadNames = this.prohRoadNamesAtNode.get(nid);
    const roadLabel = roadNames ? [...roadNames].slice(0, 2).join(' / ') : `>${25} mph road`;

    let penalty = 60; // prefer staying on quiet side streets when equivalent
    let severity = 'info';
    let ctlText = 'Traffic Signal';
    if (isSignal) {
      penalty = 55;
      severity = isStateHwy ? 'warn' : 'safe';
      ctlText = 'Traffic Signal';
    } else if (isStop) {
      penalty = 140;
      severity = 'warn';
      ctlText = 'Stop-Controlled';
    } else {
      penalty = 240;
      severity = 'caution';
      ctlText = 'Uncontrolled Crossing';
    }
    if (isStateHwy) penalty += 150;

    return {
      isCrossing: true,
      allowed: true,
      penalty,
      warning: {
        nid,
        lat: this.nodes[nid][0],
        lon: this.nodes[nid][1],
        road: roadLabel,
        speed: spd,
        signal: isSignal,
        stop: isStop,
        stateHighway: isStateHwy,
        severity,
        label: `Cross ${roadLabel} (${spd} mph · ${ctlText}${isStateHwy ? ' · State Hwy' : ''})`,
      },
    };
  }

  isEdgeFastRoadBendable(edge, opts) {
    if (!opts.allowFastRoadFt || opts.allowFastRoadFt <= 0) return false;
    if (MOTORWAY_HW.has(edge.hw)) return false;
    const st = this.getEffectiveStatus(edge, opts);
    if (st !== 'prohibited') return false;
    return edge.sp > 25 && edge.sp <= (opts.allowFastRoadMph || 35);
  }

  /**
   * Compute optimal golf-cart route between two lat/lon points.
   * Supports optional rule-bending budgets (trail feet and >25 mph road feet)
   * using Pareto-pruned resource-constrained Dijkstra.
   */
  findRoute(startLat, startLon, endLat, endLon, userOpts = {}) {
    const opts = { ...DEFAULT_OPTIONS, ...userOpts };
    const maxTrailM = Math.max(0, (Number(opts.allowTrailsFt) || 0) * FT_TO_M);
    const maxFastM = Math.max(0, (Number(opts.allowFastRoadFt) || 0) * FT_TO_M);
    const usesBudgets = maxTrailM > 0 || maxFastM > 0;

    const startSnap = this.snapPoint(startLat, startLon, opts);
    const endSnap = this.snapPoint(endLat, endLon, opts);
    if (!startSnap || !endSnap) {
      return { ok: false, error: 'Start or destination is too far from the Erie street network.' };
    }

    const startId = startSnap.nodeId;
    const endId = endSnap.nodeId;
    if (startId === endId) {
      return { ok: false, error: 'Start and destination are at the same intersection.' };
    }

    // If destination is on a restricted street and residenceAccess is enabled, precompute
    // the shortest access nodes within 550m of endId so the final leg can exit a legal street.
    const destAccessNodes = new Set();
    if (endSnap.onRestricted && opts.residenceAccess) {
      this._collectNearbyRestrictedNodes(endId, 550, destAccessNodes);
    }

    // State modes:
    // 0 = Normal driving (legal streets + optional bounded trail / fast-road bends)
    // 1 = Mid-crossing (dual-carriageway median connector or roundabout ring, budget <= 170m)
    // 2 = Start residence access (shortest restricted segment from a home on a >25 mph road, <= 600m)
    // 3 = End residence access (shortest restricted segment to a home on a >25 mph road)
    const initMode = startSnap.onRestricted && opts.residenceAccess ? 2 : 0;

    // Pareto label table keyed by nodeId * 4 + mode -> [{ cost, trailM, fastM, id }]
    const frontiers = new Map();
    const states = []; // index = labelId
    const heap = new MinHeap();
    const MAX_LABELS_PER_KEY = usesBudgets ? 5 : 1;

    const isDominated = (key, cost, trailM, fastM) => {
      const list = frontiers.get(key);
      if (!list) return false;
      for (let i = 0; i < list.length; i++) {
        const l = list[i];
        if (l.cost <= cost + 0.01 && l.trailM <= trailM + 0.5 && l.fastM <= fastM + 0.5) {
          return true;
        }
      }
      if (list.length >= MAX_LABELS_PER_KEY) {
        // Only admit if strictly better on cost or either resource than the worst stored label
        const worst = list[list.length - 1];
        if (cost >= worst.cost && trailM >= worst.trailM && fastM >= worst.fastM) return true;
      }
      return false;
    };

    const addLabel = (key, nid, mode, cost, subDist, trailM, fastM, parentId, step, crossingInfo, legKind) => {
      let list = frontiers.get(key);
      if (!list) {
        list = [];
        frontiers.set(key, list);
      }
      // Remove any existing labels dominated by this new one
      for (let i = list.length - 1; i >= 0; i--) {
        const l = list[i];
        if (cost <= l.cost + 0.01 && trailM <= l.trailM + 0.5 && fastM <= l.fastM + 0.5) {
          list.splice(i, 1);
        }
      }
      const id = states.length;
      const rec = {
        id,
        key,
        nid,
        mode,
        cost,
        subDist,
        trailM,
        fastM,
        parentId,
        step,
        crossingInfo,
        legKind,
      };
      states.push(rec);
      list.push({ cost, trailM, fastM, id });
      if (list.length > MAX_LABELS_PER_KEY) {
        list.sort((a, b) => a.cost - b.cost);
        list.length = MAX_LABELS_PER_KEY;
      }
      heap.push(rec);
      return id;
    };

    const startKey = startId * 4 + initMode;
    addLabel(startKey, startId, initMode, 0, 0, 0, 0, -1, null, null, null);

    let goalLabelId = -1;

    while (heap.size > 0) {
      const cur = heap.pop();
      // Check if cur was pruned after insertion
      const flist = frontiers.get(cur.key);
      if (!flist || !flist.some((l) => l.id === cur.id)) continue;

      if (cur.nid === endId && (cur.mode === 0 || cur.mode === 3)) {
        goalLabelId = cur.id;
        break;
      }

      const outgoing = this.adj[cur.nid];
      if (!outgoing) continue;

      let nodeCross = null;
      if (cur.mode === 0 && cur.nid !== startId && this.nodeTouchesProhibited(cur.nid) && this.nodeIsCrossing(cur.nid)) {
        nodeCross = this.evaluateNodeCrossing(cur.nid, opts);
      }

      for (const step of outgoing) {
        const e = step.edge;
        const st = this.getEffectiveStatus(e, opts);
        if (st === 'private') continue;

        const isTrail = st === 'trail';
        const isLegal = this.isEdgeLegallyDrivable(e, opts);
        const isConnector = this.isEdgeCrossingConnector(e, opts);
        const isProh = st === 'prohibited' && !isConnector;
        const isBendFast = !isConnector && this.isEdgeFastRoadBendable(e, opts);

        let nextMode = -1;
        let nextSubDist = 0;
        let nextTrailM = cur.trailM;
        let nextFastM = cur.fastM;
        let stepCost = e.l;
        let crossingInfo = null;
        let legKind = null; // null | 'residence_access' | 'bend_trail' | 'bend_fast_road'

        if (cur.mode === 0) {
          if (isLegal) {
            if (nodeCross && nodeCross.isCrossing) {
              if (!nodeCross.allowed) continue;
              stepCost += nodeCross.penalty;
              crossingInfo = nodeCross.warning;
            }
            nextMode = 0;
            if (st === 'caution') stepCost += 45;
            if (!e.ie) stepCost *= 1.35;
          } else if (isTrail && maxTrailM > 0 && cur.trailM + e.l <= maxTrailM) {
            nextMode = 0;
            nextTrailM = cur.trailM + e.l;
            stepCost = e.l * 2.4 + 45;
            legKind = 'bend_trail';
          } else if (isConnector) {
            if (opts.crossingMode === 'none' && !isBendFast) continue;
            if (opts.crossingMode !== 'none') {
              if (e.sh && !opts.allowStateHighwayCrossings) continue;
              const hasSig = this.nodeHasSignal(cur.nid) || this.nodeHasSignal(step.to);
              if (opts.crossingMode === 'signalized' && !hasSig && !e.rb) continue;
              if (e.l > 160) continue;
              nextMode = 1;
              nextSubDist = e.l;
              stepCost = e.l + (hasSig ? 65 : e.rb ? 85 : 220) + (e.sh ? 150 : 0);
              const roadNames = this.prohRoadNamesAtNode.get(cur.nid) || this.prohRoadNamesAtNode.get(step.to);
              const rLabel = roadNames ? [...roadNames].slice(0, 2).join(' / ') : e.n;
              crossingInfo = {
                nid: cur.nid,
                lat: this.nodes[cur.nid][0],
                lon: this.nodes[cur.nid][1],
                road: rLabel,
                speed: Math.max(e.sp, this.nodeProhibitedSpeed(cur.nid), this.nodeProhibitedSpeed(step.to)),
                signal: hasSig,
                stop: this.nodeHasStop(cur.nid),
                roundabout: e.rb === 1,
                stateHighway: e.sh === 1,
                severity: hasSig ? 'safe' : e.rb ? 'warn' : 'caution',
                label: e.rb
                  ? `Cross ${rLabel} via roundabout`
                  : `Cross ${rLabel} (${Math.max(e.sp, this.nodeProhibitedSpeed(cur.nid))} mph · ${hasSig ? 'Traffic Signal' : 'At-Grade Median'})`,
              };
            }
          } else if (isBendFast && cur.fastM + e.l <= maxFastM) {
            nextMode = 0;
            nextFastM = cur.fastM + e.l;
            stepCost = e.l * 2.8 + 65;
            legKind = 'bend_fast_road';
          } else if (isProh && opts.residenceAccess && destAccessNodes.has(step.to) && !e.sh) {
            nextMode = 3;
            nextSubDist = e.l;
            stepCost = e.l * 5.0 + 300;
            legKind = 'residence_access';
          }
        } else if (cur.mode === 1) {
          if (isLegal) {
            nextMode = 0;
            nextSubDist = 0;
            stepCost = e.l;
          } else if (isConnector && cur.subDist + e.l <= 170) {
            nextMode = 1;
            nextSubDist = cur.subDist + e.l;
            stepCost = e.l;
          } else if (isBendFast && cur.fastM + e.l <= maxFastM) {
            nextMode = 0;
            nextFastM = cur.fastM + e.l;
            stepCost = e.l * 2.8 + 65;
            legKind = 'bend_fast_road';
          }
        } else if (cur.mode === 2) {
          if (isLegal) {
            nextMode = 0;
            nextSubDist = 0;
            stepCost = e.l;
          } else if ((isProh || isConnector) && !e.sh && cur.subDist + e.l <= 600) {
            nextMode = 2;
            nextSubDist = cur.subDist + e.l;
            stepCost = e.l * 5.0;
            legKind = 'residence_access';
          }
        } else if (cur.mode === 3) {
          if ((isProh || isConnector) && !e.sh && destAccessNodes.has(step.to) && cur.subDist + e.l <= 600) {
            nextMode = 3;
            nextSubDist = cur.subDist + e.l;
            stepCost = e.l * 5.0;
            legKind = 'residence_access';
          }
        }

        if (nextMode < 0) continue;

        const nextKey = step.to * 4 + nextMode;
        const newCost = cur.cost + stepCost;
        if (!isDominated(nextKey, newCost, nextTrailM, nextFastM)) {
          addLabel(nextKey, step.to, nextMode, newCost, nextSubDist, nextTrailM, nextFastM, cur.id, step, crossingInfo, legKind);
        }
      }
    }

    if (goalLabelId < 0) {
      return {
        ok: false,
        error:
          opts.crossingMode === 'none'
            ? 'No route exists without crossing a >25 mph road. Try enabling intersection crossings or rule-bending options.'
            : opts.crossingMode === 'signalized'
            ? 'No route found using signalized crossings only. Try allowing all at-grade crossings.'
            : 'No route connects these two locations under your current rules — try enabling a short path or >25 mph road allowance in Rule-Bending Options.',
      };
    }

    const pathSteps = [];
    let curId = goalLabelId;
    while (curId > 0) {
      const rec = states[curId];
      if (!rec || !rec.step) break;
      pathSteps.push(rec);
      curId = rec.parentId;
    }
    pathSteps.reverse();

    return this._formatRouteResult(pathSteps, startSnap, endSnap, opts);
  }

  _collectNearbyRestrictedNodes(targetId, maxMeters, outSet) {
    const visited = new Map([[targetId, 0]]);
    const q = [{ nid: targetId, d: 0 }];
    outSet.add(targetId);
    while (q.length > 0) {
      const cur = q.shift();
      for (const a of this.adj[cur.nid] || []) {
        if (a.edge.sh) continue;
        const nd = cur.d + a.edge.l;
        if (nd <= maxMeters && nd < (visited.get(a.to) ?? Infinity)) {
          visited.set(a.to, nd);
          outSet.add(a.to);
          q.push({ nid: a.to, d: nd });
        }
      }
    }
  }

  _formatRouteResult(pathSteps, startSnap, endSnap, opts) {
    const coords = [];
    const segments = [];
    const crossings = [];
    const seenCrossNids = new Set();
    let totalMeters = 0;
    let exemptMeters = 0;
    let residenceMeters = 0;
    let cautionMeters = 0;
    let outsideMeters = 0;
    let bentTrailMeters = 0;
    let bentFastMeters = 0;
    let bentMaxSpeed = 0;

    for (const rec of pathSteps) {
      const e = rec.step.edge;
      const pts = rec.step.forward ? e.c : [...e.c].reverse();
      if (coords.length === 0) {
        coords.push(...pts);
      } else {
        coords.push(...pts.slice(1));
      }
      totalMeters += e.l;
      const st = this.getEffectiveStatus(e, opts);
      if (st === 'exempt') exemptMeters += e.l;
      if (st === 'caution') cautionMeters += e.l;
      if (!e.ie) outsideMeters += e.l;
      if (rec.legKind === 'residence_access') residenceMeters += e.l;
      if (rec.legKind === 'bend_trail') bentTrailMeters += e.l;
      if (rec.legKind === 'bend_fast_road') {
        bentFastMeters += e.l;
        bentMaxSpeed = Math.max(bentMaxSpeed, e.sp);
      }

      segments.push({
        edgeId: e.id,
        name: e.n,
        lengthM: e.l,
        status: rec.legKind || (rec.mode === 1 ? 'crossing' : st),
        speed: e.sp,
        isHeuristic: e.hc === 1,
        coords: pts,
        startB: rec.step.startB,
        endB: rec.step.endB,
        crossingInfo: rec.crossingInfo,
      });

      if (rec.crossingInfo && !seenCrossNids.has(rec.crossingInfo.nid)) {
        const dup = crossings.some(
          (prevC) =>
            prevC.road === rec.crossingInfo.road &&
            haversineMeters(prevC.lat, prevC.lon, rec.crossingInfo.lat, rec.crossingInfo.lon) < 65
        );
        seenCrossNids.add(rec.crossingInfo.nid);
        if (!dup) {
          crossings.push(rec.crossingInfo);
        }
      }
    }

    const directions = this._buildDirections(segments);
    const totalMiles = totalMeters / 1609.344;
    // Realistic golf cart speed ~15.5 mph average + 25s per arterial crossing
    const estMinutes = Math.max(1, Math.round((totalMiles / 15.5) * 60 + crossings.length * 0.45));

    return {
      ok: true,
      totalMeters: Math.round(totalMeters),
      totalMiles: Number(totalMiles.toFixed(2)),
      estMinutes,
      coords,
      segments,
      crossings,
      directions,
      summary: {
        usesMountainView: exemptMeters > 0,
        usesResidenceAccess: residenceMeters > 0,
        usesCautionRoads: cautionMeters > 0,
        leavesErie: outsideMeters > 0,
        usesBentTrail: bentTrailMeters > 0,
        bentTrailFeet: Math.round(bentTrailMeters * M_TO_FT),
        usesBentFastRoad: bentFastMeters > 0,
        bentFastRoadFeet: Math.round(bentFastMeters * M_TO_FT),
        bentMaxSpeed,
        bendsRules: bentTrailMeters > 0 || bentFastMeters > 0,
        crossingCount: crossings.length,
        signalizedCrossings: crossings.filter((c) => c.signal).length,
        uncontrolledCrossings: crossings.filter((c) => !c.signal && !c.roundabout).length,
        stateHighwayCrossings: crossings.filter((c) => c.stateHighway).length,
      },
    };
  }

  _buildDirections(segments) {
    if (segments.length === 0) return [];
    const steps = [];
    let cur = null;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];

      if (seg.crossingInfo) {
        const prevStep = steps[steps.length - 1];
        const dupCross =
          prevStep &&
          prevStep.type === 'crossing' &&
          prevStep.road === seg.crossingInfo.road &&
          haversineMeters(prevStep.lat, prevStep.lon, seg.crossingInfo.lat, seg.crossingInfo.lon) < 65;
        if (!dupCross) {
          if (cur) {
            steps.push(cur);
            cur = null;
          }
          steps.push({
            type: 'crossing',
            road: seg.crossingInfo.road,
            icon: seg.crossingInfo.signal ? 'signal' : seg.crossingInfo.roundabout ? 'roundabout' : 'warn',
            text: seg.crossingInfo.label,
            distanceM: seg.lengthM,
            lat: seg.crossingInfo.lat,
            lon: seg.crossingInfo.lon,
            severity: seg.crossingInfo.severity,
          });
        }
      }

      if (seg.status === 'crossing') continue;

      // Seamlessly fold non-user-visible heuristic trail connectors into adjacent trail steps
      if (seg.isHeuristic) {
        if (cur && cur.status === 'bend_trail') {
          cur.distanceM += seg.lengthM;
          cur.endB = seg.endB;
          continue;
        }
        const nextSeg = segments[i + 1];
        if (nextSeg && nextSeg.status === 'bend_trail' && !nextSeg.isHeuristic) {
          nextSeg.lengthM += seg.lengthM;
          continue;
        }
      }

      const label = seg.isHeuristic ? 'Erie Multi-Use Path' : seg.name || 'Unnamed Street';
      if (cur && cur.name === label && cur.status === seg.status) {
        cur.distanceM += seg.lengthM;
        cur.endB = seg.endB;
      } else {
        if (cur) steps.push(cur);
        let action = 'Continue on';
        let icon = 'straight';
        if (steps.length === 0) {
          action = `Head ${compassDir(seg.startB)} on`;
          icon = 'start';
        } else {
          const prevSeg = segments[i - 1];
          const turn = signedTurnAngle(prevSeg.endB, seg.startB);
          if (turn > 35 && turn < 145) {
            action = 'Turn right onto';
            icon = 'right';
          } else if (turn < -35 && turn > -145) {
            action = 'Turn left onto';
            icon = 'left';
          } else if (Math.abs(turn) >= 145) {
            action = 'Make a U-turn onto';
            icon = 'uturn';
          } else if (turn > 18) {
            action = 'Bear right onto';
            icon = 'right';
          } else if (turn < -18) {
            action = 'Bear left onto';
            icon = 'left';
          }
        }
        let badge = null;
        let badgeTone = 'exempt';
        if (seg.status === 'exempt') badge = '§ 6-11-14 Exception';
        else if (seg.status === 'residence_access') {
          badge = 'Shortest Home Access';
          badgeTone = 'warn';
        } else if (seg.status === 'caution') {
          badge = 'Verify 25 mph Sign';
          badgeTone = 'warn';
        } else if (seg.status === 'bend_trail') {
          badge = 'Trail Shortcut · Not Legal';
          badgeTone = 'prohibited';
        } else if (seg.status === 'bend_fast_road') {
          badge = `${seg.speed} mph Stretch · Not Legal`;
          badgeTone = 'prohibited';
        }

        cur = {
          type: 'drive',
          icon: seg.status === 'bend_trail' ? 'trail' : seg.status === 'bend_fast_road' ? 'warn' : icon,
          name: label,
          status: seg.status,
          badge,
          badgeTone,
          text: `${action} ${label}`,
          distanceM: seg.lengthM,
          endB: seg.endB,
          lat: seg.coords[0][0],
          lon: seg.coords[0][1],
        };
      }
    }
    if (cur) steps.push(cur);
    return steps;
  }

  /**
   * Reachability Flood-Fill: compute every street segment reachable from a given
   * starting point under the user's chosen crossing policy and any rule-bending budgets.
   */
  computeReachable(startLat, startLon, userOpts = {}, places = []) {
    const opts = { ...DEFAULT_OPTIONS, ...userOpts };
    const maxTrailM = Math.max(0, (Number(opts.allowTrailsFt) || 0) * FT_TO_M);
    const maxFastM = Math.max(0, (Number(opts.allowFastRoadFt) || 0) * FT_TO_M);
    const usesBudgets = maxTrailM > 0 || maxFastM > 0;

    const snap = this.snapPoint(startLat, startLon, opts);
    if (!snap) return { ok: false, error: 'Location is outside the Erie road network.' };

    const initMode = snap.onRestricted && opts.residenceAccess ? 2 : 0;
    const startKey = snap.nodeId * 4 + initMode;
    // Pareto frontier on (trailM, fastM) per (nid, mode)
    const frontiers = new Map([[startKey, [{ trailM: 0, fastM: 0, subDist: 0 }]]]);
    const queue = [{ key: startKey, nid: snap.nodeId, mode: initMode, subDist: 0, trailM: 0, fastM: 0 }];
    const reachableEdges = new Set();
    const bentConnectorEdges = new Set();
    const reachableNodes = new Set([snap.nodeId]);

    const tryAdmit = (key, subDist, trailM, fastM) => {
      let list = frontiers.get(key);
      if (!list) {
        frontiers.set(key, [{ subDist, trailM, fastM }]);
        return true;
      }
      for (let i = 0; i < list.length; i++) {
        const l = list[i];
        if (l.trailM <= trailM + 0.5 && l.fastM <= fastM + 0.5 && l.subDist <= subDist + 0.5) {
          return false;
        }
      }
      for (let i = list.length - 1; i >= 0; i--) {
        const l = list[i];
        if (trailM <= l.trailM + 0.5 && fastM <= l.fastM + 0.5 && subDist <= l.subDist + 0.5) {
          list.splice(i, 1);
        }
      }
      if (list.length >= (usesBudgets ? 4 : 1)) return false;
      list.push({ subDist, trailM, fastM });
      return true;
    };

    let idx = 0;
    while (idx < queue.length) {
      const cur = queue[idx++];
      const outgoing = this.adj[cur.nid] || [];
      const nodeCross =
        cur.mode === 0 && cur.nid !== snap.nodeId && this.nodeTouchesProhibited(cur.nid) && this.nodeIsCrossing(cur.nid)
          ? this.evaluateNodeCrossing(cur.nid, opts)
          : null;

      for (const step of outgoing) {
        const e = step.edge;
        const st = this.getEffectiveStatus(e, opts);
        if (st === 'private') continue;

        const isTrail = st === 'trail';
        const isLegal = this.isEdgeLegallyDrivable(e, opts);
        const isConnector = this.isEdgeCrossingConnector(e, opts);
        const isProh = st === 'prohibited' && !isConnector;
        const isBendFast = !isConnector && this.isEdgeFastRoadBendable(e, opts);

        let nextMode = -1;
        let nextSub = 0;
        let nextTrailM = cur.trailM;
        let nextFastM = cur.fastM;
        let isBentBridge = false;

        if (cur.mode === 0) {
          if (isLegal) {
            if (nodeCross && nodeCross.isCrossing && !nodeCross.allowed) continue;
            nextMode = 0;
          } else if (isTrail && maxTrailM > 0 && cur.trailM + e.l <= maxTrailM) {
            nextMode = 0;
            nextTrailM = cur.trailM + e.l;
            isBentBridge = true;
          } else if (isConnector) {
            if (opts.crossingMode === 'none') continue;
            if (e.sh && !opts.allowStateHighwayCrossings) continue;
            const hasSig = this.nodeHasSignal(cur.nid) || this.nodeHasSignal(step.to);
            if (opts.crossingMode === 'signalized' && !hasSig && !e.rb) continue;
            if (e.l > 160) continue;
            nextMode = 1;
            nextSub = e.l;
          } else if (isBendFast && cur.fastM + e.l <= maxFastM) {
            nextMode = 0;
            nextFastM = cur.fastM + e.l;
            isBentBridge = true;
          }
        } else if (cur.mode === 1) {
          if (isLegal) {
            nextMode = 0;
          } else if (isConnector && cur.subDist + e.l <= 170) {
            nextMode = 1;
            nextSub = cur.subDist + e.l;
          } else if (isBendFast && cur.fastM + e.l <= maxFastM) {
            nextMode = 0;
            nextFastM = cur.fastM + e.l;
            isBentBridge = true;
          }
        } else if (cur.mode === 2) {
          if (isLegal) {
            nextMode = 0;
          } else if ((isProh || isConnector) && !e.sh && cur.subDist + e.l <= 600) {
            nextMode = 2;
            nextSub = cur.subDist + e.l;
          }
        }

        if (nextMode < 0) continue;
        if (isLegal) {
          reachableEdges.add(e.id);
          reachableNodes.add(step.to);
        } else if (isBentBridge) {
          bentConnectorEdges.add(e.id);
        }

        const nextKey = step.to * 4 + nextMode;
        if (tryAdmit(nextKey, nextSub, nextTrailM, nextFastM)) {
          queue.push({
            key: nextKey,
            nid: step.to,
            mode: nextMode,
            subDist: nextSub,
            trailM: nextTrailM,
            fastM: nextFastM,
          });
        }
      }
    }

    let reachableMeters = 0;
    for (const eid of reachableEdges) {
      reachableMeters += this.edges[eid].l;
    }

    const unreachableEdges = new Set();
    let unreachableMeters = 0;
    for (const e of this.edges) {
      if (!e.ie) continue;
      const st = this.getEffectiveStatus(e, opts);
      if ((st === 'allowed' || st === 'exempt' || (st === 'caution' && opts.includeCaution)) && !reachableEdges.has(e.id)) {
        unreachableEdges.add(e.id);
        unreachableMeters += e.l;
      }
    }

    const landmarkStatus = places
      .filter((p) => ['Landmark', 'Civic', 'Golf', 'Shopping', 'School'].includes(p.cat))
      .map((p) => {
        const ps = this.snapPoint(p.lat, p.lon, { ...opts, residenceAccess: false });
        return {
          name: p.name,
          cat: p.cat,
          lat: p.lat,
          lon: p.lon,
          reachable: ps ? reachableNodes.has(ps.nodeId) : false,
        };
      });

    return {
      ok: true,
      startNode: snap.nodeId,
      edgeIds: reachableEdges,
      bentConnectorIds: bentConnectorEdges,
      unreachableEdgeIds: unreachableEdges,
      edgeCount: reachableEdges.size,
      unreachableEdgeCount: unreachableEdges.size,
      totalMiles: Number((reachableMeters / 1609.344).toFixed(1)),
      unreachableMiles: Number((unreachableMeters / 1609.344).toFixed(1)),
      usesRuleBending: usesBudgets,
      landmarks: landmarkStatus,
    };
  }
}
