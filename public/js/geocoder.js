/**
 * Offline Erie, Colorado Street Address & Place Geocoder
 * Interpolates house numbers along official Town of Erie GIS street address ranges
 * (`erie_address_ranges.json`) and searches Erie places, schools, parks, neighborhoods, and streets.
 */

const SUFFIX_MAP = [
  [/\bboulevard\b/g, 'blvd'],
  [/\bparkway\b/g, 'pkwy'],
  [/\bavenue\b/g, 'ave'],
  [/\bstreet\b/g, 'st'],
  [/\bdrive\b/g, 'dr'],
  [/\broad\b/g, 'rd'],
  [/\bcourt\b/g, 'ct'],
  [/\bcircle\b/g, 'cir'],
  [/\bplace\b/g, 'pl'],
  [/\blane\b/g, 'ln'],
  [/\btrail\b/g, 'trl'],
  [/\bterrace\b/g, 'ter'],
  [/\beast\b/g, 'e'],
  [/\bwest\b/g, 'w'],
  [/\bnorth\b/g, 'n'],
  [/\bsouth\b/g, 's'],
];

export function normalizeQuery(raw) {
  let s = String(raw || '')
    .toLowerCase()
    .replace(/,/g, ' ')
    .replace(/\./g, ' ')
    .replace(/\b(erie|colorado|co|usa|us)\b/g, ' ')
    .replace(/\b80516\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [re, rep] of SUFFIX_MAP) {
    s = s.replace(re, rep);
  }
  return s.replace(/\s+/g, ' ').trim();
}

function stripDirectionalsAndSuffix(norm) {
  return norm
    .replace(/^(n|s|e|w)\s+/, '')
    .replace(/\s+(st|dr|ave|rd|blvd|pkwy|ct|cir|pl|ln|way|trl|ter)$/, '')
    .trim();
}

export class ErieGeocoder {
  constructor(places, addressRanges) {
    this.places = (places || []).map((p) => ({
      ...p,
      _norm: normalizeQuery(p.name),
      _rawLower: p.name.toLowerCase(),
    }));
    // addressRanges entries: [displaySt, normSt, fromNum, toNum, lat0, lon0, lat1, lon1]
    this.ranges = (addressRanges || []).map((r) => ({
      display: r[0],
      norm: r[1],
      core: stripDirectionalsAndSuffix(r[1]),
      from: r[2],
      to: r[3],
      lo: Math.min(r[2], r[3]),
      hi: Math.max(r[2], r[3]),
      lat0: r[4],
      lon0: r[5],
      lat1: r[6],
      lon1: r[7],
    }));
  }

  /**
   * Interpolate a house number along a matched GIS street block.
   */
  _interpolate(block, houseNum) {
    let frac = 0.5;
    if (block.from !== block.to) {
      frac = (houseNum - block.from) / (block.to - block.from);
      frac = Math.max(0.05, Math.min(0.95, frac));
    }
    return {
      lat: Number((block.lat0 + (block.lat1 - block.lat0) * frac).toFixed(5)),
      lon: Number((block.lon0 + (block.lon1 - block.lon0) * frac).toFixed(5)),
    };
  }

  /**
   * Search for addresses, raw lat/lon coordinates, and Erie places/streets.
   */
  search(query, limit = 12) {
    const trimmed = String(query || '').trim();
    if (!trimmed) {
      return this.places.slice(0, Math.min(10, limit));
    }

    // 1. Direct lat, lon coordinates (e.g. "40.0503, -105.0499")
    const coordMatch = trimmed.match(/^(-?\d{2}\.\d+)\s*[, ]\s*(-?\d{2,3}\.\d+)$/);
    if (coordMatch) {
      const lat = Number(coordMatch[1]);
      const lon = Number(coordMatch[2]);
      if (lat >= 39.8 && lat <= 40.3 && lon >= -105.3 && lon <= -104.7) {
        return [{ name: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, cat: 'Coords', lat, lon }];
      }
    }

    const results = [];
    const seen = new Set();

    // 2. Street address query starting with a house number (e.g. "400 Powers St", "645 Holbrook")
    const addrMatch = trimmed.match(/^(\d{1,6})\s+(.+)$/);
    if (addrMatch) {
      const houseNum = parseInt(addrMatch[1], 10);
      const streetPart = normalizeQuery(addrMatch[2]);
      const streetCore = stripDirectionalsAndSuffix(streetPart);

      if (streetPart.length >= 2) {
        // Group candidate blocks by normalized street name, picking the best matching block per street
        const bestByStreet = new Map();

        for (const blk of this.ranges) {
          let nameScore = 0;
          if (blk.norm === streetPart) nameScore = 100;
          else if (blk.core === streetCore && streetCore.length >= 2) nameScore = 92;
          else if (blk.norm.startsWith(streetPart)) nameScore = 82;
          else if (blk.core.startsWith(streetCore) && streetCore.length >= 2) nameScore = 76;
          else if (blk.norm.includes(streetPart)) nameScore = 62;
          else if (streetCore.length >= 3 && blk.core.includes(streetCore)) nameScore = 54;
          else continue;

          // Score how well houseNum fits this block's address range
          let numPenalty = 0;
          let inRange = false;
          if (houseNum >= blk.lo && houseNum <= blk.hi) {
            inRange = true;
            numPenalty = 0;
          } else {
            const diff = houseNum < blk.lo ? blk.lo - houseNum : houseNum - blk.hi;
            numPenalty = 10 + Math.min(40, diff / 40);
          }

          const totalScore = nameScore - numPenalty + (inRange ? 15 : 0);
          const prev = bestByStreet.get(blk.norm);
          if (!prev || totalScore > prev.score) {
            bestByStreet.set(blk.norm, { blk, score: totalScore, inRange });
          }
        }

        const ranked = [...bestByStreet.values()].sort((a, b) => b.score - a.score).slice(0, 6);
        for (const item of ranked) {
          const pt = this._interpolate(item.blk, houseNum);
          const label = `${houseNum} ${item.blk.display}`;
          if (!seen.has(label.toLowerCase())) {
            seen.add(label.toLowerCase());
            results.push({
              name: label,
              cat: item.inRange ? 'Address' : 'Approx Addr',
              lat: pt.lat,
              lon: pt.lon,
            });
          }
        }
      }
    }

    // 3. Place / School / Park / Neighborhood / Street name search (normalized + raw)
    const normQ = normalizeQuery(trimmed);
    const rawL = trimmed.toLowerCase();
    // If query had a leading house number, also match the street portion in places as fallback
    const fallbackStreet = addrMatch ? normalizeQuery(addrMatch[2]) : '';

    const scoredPlaces = [];
    for (const p of this.places) {
      let score = 0;
      if (p._rawLower === rawL || (normQ && p._norm === normQ)) score = 100;
      else if (p._rawLower.startsWith(rawL) || (normQ && p._norm.startsWith(normQ))) score = 85;
      else if (p._rawLower.includes(rawL) || (normQ && normQ.length >= 2 && p._norm.includes(normQ))) score = 70;
      else if (fallbackStreet && fallbackStreet.length >= 3 && p._norm.includes(fallbackStreet)) score = 45;
      else continue;

      // Boost key landmarks & schools above bare street names
      if (['Landmark', 'Civic', 'School', 'Golf', 'Shopping'].includes(p.cat)) score += 6;
      else if (p.cat === 'Park' || p.cat === 'Neighborhood') score += 3;

      scoredPlaces.push({ p, score });
    }

    scoredPlaces.sort((a, b) => b.score - a.score);
    for (const { p } of scoredPlaces) {
      if (results.length >= limit) break;
      if (seen.has(p.name.toLowerCase())) continue;
      seen.add(p.name.toLowerCase());
      results.push({ name: p.name, cat: p.cat, lat: p.lat, lon: p.lon });
    }

    return results.slice(0, limit);
  }
}
