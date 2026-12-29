import { COUNTRY_GEOM_BY_ID, UNIT_BLUEPRINTS, WORLD_CITIES, WORLD_COUNTRIES } from "../data/scenario-2024";
import {
  bearingRad,
  clamp,
  destinationGeo,
  fastTangentKm,
  haversineKm,
  pointInMultiPolygon,
  slerpGeo,
} from "./geo";
import { getGridLines } from "./grid-lines";
import { getStableStretch, type StableStretch } from "./stable-borders";
import { quoteTradeDeal } from "./trade";
import type {
  CeasefireTerms,
  ChokepointState,
  DiploStance,
  GameState,
  GeoPoint,
  NationId,
  NationState,
  StrategicCyberOpId,
  ResourceKey,
  UnitState,
} from "./types";

export const BORDER_CONFLICT_AOE_KM = 215;
export const BORDER_SKIRMISH_MAX_DEPTH_KM = 115;
export const HOSTILITIES_ESCALATION_MIN_DAYS = 12;

export function getSymmetricStance(state: GameState, a: NationId, b: NationId): DiploStance {
  if (a === b) return "ALLY";
  const na = state.nations[a];
  const nb = state.nations[b];
  const sAB = na?.relations[b]?.stance;
  const sBA = nb?.relations[a]?.stance;
  if (sAB === "DECLARED_WAR" || sBA === "DECLARED_WAR") return "DECLARED_WAR";
  if (sAB === "PROXY_HOSTILITY" || sBA === "PROXY_HOSTILITY") return "PROXY_HOSTILITY";
  if (sAB === "ALLY" || sBA === "ALLY") return "ALLY";
  if (sAB === "STRATEGIC_PARTNER" || sBA === "STRATEGIC_PARTNER") return "STRATEGIC_PARTNER";
  if (sAB === "SANCTIONED_EMBARGOED" || sBA === "SANCTIONED_EMBARGOED") return "SANCTIONED_EMBARGOED";
  if (sAB === "RIVAL_TARIFFED" || sBA === "RIVAL_TARIFFED") return "RIVAL_TARIFFED";
  return sAB ?? sBA ?? "NEUTRAL";
}

export function areAtFullWar(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return false;
  return (
    state.nations[a]?.relations[b]?.stance === "DECLARED_WAR" ||
    state.nations[b]?.relations[a]?.stance === "DECLARED_WAR"
  );
}

export function areInHostilities(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b || areAtFullWar(state, a, b)) return false;
  return (
    state.nations[a]?.relations[b]?.stance === "PROXY_HOSTILITY" ||
    state.nations[b]?.relations[a]?.stance === "PROXY_HOSTILITY"
  );
}

export function areHostileOrAtWar(state: GameState, a: NationId, b: NationId): boolean {
  return areAtFullWar(state, a, b) || areInHostilities(state, a, b);
}

export function areAlliedOrPartner(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return true;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (na?.puppetOf === b || nb?.puppetOf === a) return true;
  if (na?.puppetOf && na.puppetOf === nb?.puppetOf) return true;
  const st = getSymmetricStance(state, a, b);
  return st === "ALLY" || st === "STRATEGIC_PARTNER";
}

export function isFormalAlly(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return false;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (!na || !nb) return false;
  if (na.puppetOf === b || nb.puppetOf === a) return true;
  return na.relations[b]?.stance === "ALLY" || nb.relations[a]?.stance === "ALLY";
}

export function isNationInAnyConflict(state: GameState, nationId: NationId): boolean {
  const nat = state.nations[nationId];
  if (!nat?.alive) return false;
  for (const [peerId, edge] of Object.entries(nat.relations)) {
    if (
      peerId !== nationId &&
      (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") &&
      state.nations[peerId]?.alive
    ) {
      return true;
    }
  }
  for (const other of Object.values(state.nations)) {
    if (other.id === nationId || !other.alive) continue;
    const st = other.relations[nationId]?.stance;
    if (st === "DECLARED_WAR" || st === "PROXY_HOSTILITY") return true;
  }
  return false;
}

// ============================================================================
// 1. TOPOLOGICAL MUTUAL BORDER EXTRACTION & BORDER DISTRIBUTION SPLINES
// ============================================================================

const mutualBorderCache = new Map<string, GeoPoint[][]>();

function vertexKey(pt: readonly [number, number]): string {
  return `${pt[0].toFixed(4)},${pt[1].toFixed(4)}`;
}

function undirectedEdgeKey(a: readonly [number, number], b: readonly [number, number]): string {
  const ka = vertexKey(a);
  const kb = vertexKey(b);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

export function getMutualBorderChains(countryA: NationId, countryB: NationId): GeoPoint[][] {
  if (countryA === countryB) return [];
  const pairKey = countryA < countryB ? `${countryA}|${countryB}` : `${countryB}|${countryA}`;
  const cached = mutualBorderCache.get(pairKey);
  if (cached) return cached;

  const geomA = COUNTRY_GEOM_BY_ID[countryA];
  const geomB = COUNTRY_GEOM_BY_ID[countryB];
  if (!geomA || !geomB) {
    mutualBorderCache.set(pairKey, []);
    return [];
  }

  const edgesB = new Set<string>();
  for (const poly of geomB.polygons) {
    for (const ring of poly) {
      for (let i = 0; i < ring.length - 1; i++) {
        edgesB.add(undirectedEdgeKey(ring[i], ring[i + 1]));
      }
    }
  }

  const chains: GeoPoint[][] = [];
  for (const poly of geomA.polygons) {
    for (const ring of poly) {
      let current: GeoPoint[] = [];
      for (let i = 0; i < ring.length - 1; i++) {
        const p0 = ring[i];
        const p1 = ring[i + 1];
        if (edgesB.has(undirectedEdgeKey(p0, p1))) {
          if (current.length === 0) {
            current.push({ lon: p0[0], lat: p0[1] });
          }
          current.push({ lon: p1[0], lat: p1[1] });
        } else if (current.length >= 2) {
          chains.push(current);
          current = [];
        } else {
          current = [];
        }
      }
      if (current.length >= 2) {
        // Stitch wrap-around if ring started and ended inside the shared border
        if (
          chains.length > 0 &&
          Math.abs(chains[0][0].lon - current[current.length - 1].lon) < 1e-4 &&
          Math.abs(chains[0][0].lat - current[current.length - 1].lat) < 1e-4
        ) {
          chains[0] = [...current.slice(0, -1), ...chains[0]];
        } else {
          chains.push(current);
        }
      }
    }
  }

  mutualBorderCache.set(pairKey, chains);
  return chains;
}

function pointToSegmentClosestGeo(
  pt: GeoPoint,
  a: GeoPoint,
  b: GeoPoint,
): { distKm: number; closest: GeoPoint; t: number } {
  const cosLat = Math.max(0.2, Math.cos((pt.lat * Math.PI) / 180));
  const ax = (a.lon - pt.lon) * 111.32 * cosLat;
  const ay = (a.lat - pt.lat) * 110.57;
  const bx = (b.lon - pt.lon) * 111.32 * cosLat;
  const by = (b.lat - pt.lat) * 110.57;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq > 1e-6 ? clamp(-(ax * dx + ay * dy) / lenSq, 0, 1) : 0;
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return {
    distKm: Math.hypot(cx, cy),
    closest: { lon: a.lon + (b.lon - a.lon) * t, lat: a.lat + (b.lat - a.lat) * t },
    t,
  };
}

export function minDistanceToChainsKm(pt: GeoPoint, chains: readonly (readonly GeoPoint[])[]): number {
  let best = Infinity;
  for (let ci = 0; ci < chains.length; ci++) {
    const chain = chains[ci];
    for (let i = 0; i < chain.length - 1; i++) {
      const p0 = chain[i];
      if (fastTangentKm(pt.lon, pt.lat, p0.lon, p0.lat) > best + 260) continue;
      const d = pointToSegmentClosestGeo(pt, p0, chain[i + 1]).distKm;
      if (d < best) best = d;
    }
  }
  return best;
}

/** Same answer as comparing `minDistanceToChainsKm` with a limit, but skips far segments. Runs for every map cell. */
function isWithinKmOfChains(pt: GeoPoint, chains: readonly (readonly GeoPoint[])[], limitKm: number): boolean {
  const kmPerLon = 111.32 * Math.max(0.2, Math.cos((pt.lat * Math.PI) / 180));
  const north = pt.lat + limitKm / 110.57;
  const south = pt.lat - limitKm / 110.57;
  const east = pt.lon + limitKm / kmPerLon;
  const west = pt.lon - limitKm / kmPerLon;
  for (const chain of chains) {
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      const b = chain[i + 1];
      if (a.lat > north && b.lat > north) continue;
      if (a.lat < south && b.lat < south) continue;
      if (a.lon > east && b.lon > east) continue;
      if (a.lon < west && b.lon < west) continue;
      if (pointToSegmentClosestGeo(pt, a, b).distKm <= limitKm) return true;
    }
  }
  return false;
}

function resampleFullContiguousChain(
  chain: readonly GeoPoint[],
  sampleCount: number,
): GeoPoint[] {
  if (chain.length < 2) return [...chain];
  const cum: number[] = [0];
  let total = 0;
  for (let i = 1; i < chain.length; i++) {
    total += haversineKm(chain[i - 1], chain[i]);
    cum.push(total);
  }
  if (total < 8) return [chain[0], chain[chain.length - 1]];

  const isClosedLoop =
    total > 100 && haversineKm(chain[0], chain[chain.length - 1]) < 24;
  const endInsetKm = isClosedLoop
    ? 0
    : total > 80
      ? Math.min(18, total * 0.035)
      : 0;
  const winStart = endInsetKm;
  const winEnd = isClosedLoop
    ? total * (1 - 1 / Math.max(3, sampleCount))
    : Math.max(winStart + 1, total - endInsetKm);

  const out: GeoPoint[] = [];
  let sIdx = 0;
  const count = Math.max(2, sampleCount, Math.min(72, Math.ceil(total / 55)));
  for (let k = 0; k < count; k++) {
    const want = count === 1 ? total * 0.5 : winStart + (k / (count - 1)) * (winEnd - winStart);
    while (sIdx < cum.length - 2 && cum[sIdx + 1] < want) {
      sIdx += 1;
    }
    const span = Math.max(0.001, cum[sIdx + 1] - cum[sIdx]);
    const t = clamp((want - cum[sIdx]) / span, 0, 1);
    out.push(slerpGeo(chain[sIdx], chain[sIdx + 1], t));
  }
  return out;
}

/**
 * Stitches contiguous border polylines belonging to the same `(ownGroupId, neighborId)` pair
 * across tri-points between homeland, annexed countries, and shifted occupation frontlines,
 * while refusing to bridge across ocean straits or third-country buffer corridors.
 */
function stitchContiguousBorderPolylines(
  state: GameState,
  polylines: readonly (readonly GeoPoint[])[],
  matchesFriendlySide: (cid: NationId | null) => boolean,
  neighborId: NationId,
  maxJoinGapKm = 48,
): GeoPoint[][] {
  const chains: GeoPoint[][] = [];
  for (const poly of polylines) {
    if (poly.length >= 2) {
      chains.push([...poly]);
    }
  }
  if (chains.length <= 1) return chains;

  const canBridgeEndpoints = (a: GeoPoint, b: GeoPoint, distKm: number): boolean => {
    if (distKm <= 2.8) return true; // Exact shared polygon tri-point vertex
    for (const t of [0.25, 0.5, 0.75]) {
      const samplePt = slerpGeo(a, b, t);
      const sampleHost = resolveLandHostAtPoint(state, samplePt);
      if (!sampleHost) return false; // Never bridge across ocean straits!
      if (!matchesFriendlySide(sampleHost) && sampleHost !== neighborId) {
        return false; // Never bridge across a third country!
      }
    }
    return true;
  };

  while (chains.length > 1) {
    let bestI = -1;
    let bestJ = -1;
    let bestMode = 0; // 0: endI->startJ, 1: endI->endJ, 2: startI->startJ, 3: startI->endJ
    let bestGap = maxJoinGapKm;

    for (let i = 0; i < chains.length; i++) {
      const ci = chains[i];
      const startI = ci[0];
      const endI = ci[ci.length - 1];
      for (let j = i + 1; j < chains.length; j++) {
        const cj = chains[j];
        const startJ = cj[0];
        const endJ = cj[cj.length - 1];

        const d0 = haversineKm(endI, startJ);
        if (d0 <= bestGap && canBridgeEndpoints(endI, startJ, d0)) {
          bestGap = d0;
          bestI = i;
          bestJ = j;
          bestMode = 0;
        }
        const d1 = haversineKm(endI, endJ);
        if (d1 < bestGap && canBridgeEndpoints(endI, endJ, d1)) {
          bestGap = d1;
          bestI = i;
          bestJ = j;
          bestMode = 1;
        }
        const d2 = haversineKm(startI, startJ);
        if (d2 < bestGap && canBridgeEndpoints(startI, startJ, d2)) {
          bestGap = d2;
          bestI = i;
          bestJ = j;
          bestMode = 2;
        }
        const d3 = haversineKm(startI, endJ);
        if (d3 < bestGap && canBridgeEndpoints(startI, endJ, d3)) {
          bestGap = d3;
          bestI = i;
          bestJ = j;
          bestMode = 3;
        }
      }
    }

    if (bestI < 0 || bestJ < 0) break;

    let first = chains[bestI];
    let second = chains[bestJ];
    if (bestMode === 1) {
      second = [...second].reverse();
    } else if (bestMode === 2) {
      first = [...first].reverse();
    } else if (bestMode === 3) {
      const tmp = first;
      first = second;
      second = tmp;
    }

    const tail = bestGap < 1.5 ? second.slice(1) : second;
    chains[bestI] = [...first, ...tail];
    chains.splice(bestJ, 1);
  }

  return chains;
}

/** A fixed place, with everything about it that never changes already looked up. */
interface FixedSpot {
  readonly pt: GeoPoint;
  /** The country it lies in before anyone conquered anything, or `undefined` when that is not known yet */
  readonly countryId: NationId | null | undefined;
  readonly insideOf: readonly NationId[];
}

export interface BorderStretch {
  readonly start: GeoPoint;
  readonly end: GeoPoint;
  /** A spot on either side, `offsetKm` away from the border */
  readonly sides: readonly [FixedSpot, FixedSpot];
}

const borderStretchCache = new Map<string, BorderStretch[][]>();

/**
 * The pre-war border of two countries cut into stretches, with a spot on either side of each. Long stretches are cut to
 * about 20 km when `isFine`.
 */
export function getBorderStretches(
  countryA: NationId,
  countryB: NationId,
  offsetKm: number,
  isFine: boolean,
): readonly (readonly BorderStretch[])[] {
  const pairKey = countryA < countryB ? `${countryA}|${countryB}` : `${countryB}|${countryA}`;
  const key = `${pairKey}|${offsetKm}|${isFine}`;
  let cached = borderStretchCache.get(key);
  if (!cached) {
    cached = getMutualBorderChains(countryA, countryB).map((chain) => cutIntoStretches(chain, offsetKm, isFine));
    borderStretchCache.set(key, cached);
  }
  return cached;
}

function cutIntoStretches(chain: readonly GeoPoint[], offsetKm: number, isFine: boolean): BorderStretch[] {
  const out: BorderStretch[] = [];
  for (let i = 0; i < chain.length - 1; i++) {
    const segStart = chain[i];
    const segEnd = chain[i + 1];
    const segKm = haversineKm(segStart, segEnd);
    const count = isFine && segKm > 22 ? Math.min(16, Math.ceil(segKm / 20)) : 1;
    for (let s = 0; s < count; s++) {
      const start = s === 0 ? segStart : slerpGeo(segStart, segEnd, s / count);
      const end = s + 1 === count ? segEnd : slerpGeo(segStart, segEnd, (s + 1) / count);
      const mid: GeoPoint = { lon: 0.5 * (start.lon + end.lon), lat: 0.5 * (start.lat + end.lat) };
      const perp = (haversineKm(start, end) > 0.2 ? bearingRad(start, end) : 0) + Math.PI / 2;
      out.push({
        start,
        end,
        sides: [
          describeSpot(destinationGeo(mid, perp, offsetKm)),
          describeSpot(destinationGeo(mid, perp + Math.PI, offsetKm)),
        ],
      });
    }
  }
  return out;
}

function describeSpot(pt: GeoPoint): FixedSpot {
  const insideOf: NationId[] = [];
  for (const { id, bbox, polygons } of WORLD_COUNTRIES) {
    if (pt.lon < bbox[0] || pt.lon > bbox[2] || pt.lat < bbox[1] || pt.lat > bbox[3]) continue;
    if (pointInMultiPolygon(pt.lon, pt.lat, polygons)) insideOf.push(id);
  }
  return { pt, countryId: registeredCountryLookup?.(pt), insideOf };
}

/** North, south, east and west ends of a ring, or null when it crosses the date line. */
const ringBounds = new WeakMap<readonly GeoPoint[], readonly [number, number, number, number] | null>();

function isOutsideRingBounds(lon: number, lat: number, ring: readonly GeoPoint[]): boolean {
  let bounds = ringBounds.get(ring);
  if (bounds === undefined) {
    let north = -Infinity;
    let south = Infinity;
    let east = -Infinity;
    let west = Infinity;
    for (const p of ring) {
      if (p.lat > north) north = p.lat;
      if (p.lat < south) south = p.lat;
      if (p.lon > east) east = p.lon;
      if (p.lon < west) west = p.lon;
    }
    bounds = east - west > 180 ? null : [north, south, east, west];
    ringBounds.set(ring, bounds);
  }
  return bounds !== null && (lat > bounds[0] || lat < bounds[1] || lon > bounds[2] || lon < bounds[3]);
}

function isPointInGeoPolygonRing(lon: number, lat: number, ring: readonly GeoPoint[]): boolean {
  if (isOutsideRingBounds(lon, lat, ring)) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lon;
    const yi = ring[i].lat;
    const xj = ring[j].lon;
    const yj = ring[j].lat;
    if (Math.abs( xi - xj ) > 180) continue;
    const intersect =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Resolves the smooth contour-aware land controller at `pt`, checking `OccupationContourSnapshot.polygons`
 * first so smooth Marching-Squares frontlines and international borders meet at exact 0-gap junctions
 * with zero blocky raster staircase slivers along old borders!
 */
export function resolveContourAwareHostAtPoint(state: GameState, pt: GeoPoint, spot?: FixedSpot): NationId | null {
  const rawHost = resolveLandHostAtPoint(state, pt, spot?.countryId);
  if (!rawHost) return null;

  for (const grid of Object.values(state.occupationGrids)) {
    if (
      pt.lon < grid.minLon - 0.5 ||
      pt.lon > grid.maxLon + 0.5 ||
      pt.lat < grid.minLat - 0.5 ||
      pt.lat > grid.maxLat + 0.5 ||
      grid.cachedContours.length === 0
    ) {
      continue;
    }
    const geomHost = COUNTRY_GEOM_BY_ID[grid.countryId];
    const isInside = spot
      ? spot.insideOf.includes(grid.countryId)
      : geomHost && pointInMultiPolygon(pt.lon, pt.lat, geomHost.polygons);
    if (!isInside) continue;
    for (const snap of grid.cachedContours) {
      for (const ring of snap.polygons) {
        if (ring.length >= 3 && isPointInGeoPolygonRing(pt.lon, pt.lat, ring)) {
          return snap.occupierId;
        }
      }
    }
    if (state.nations[grid.countryId]?.alive !== false) {
      return grid.countryId;
    }
  }
  return rawHost;
}

/** `resolveContourAwareHostAtPoint` for both sides of a stretch of border. */
export function resolveBorderHosts(state: GameState, stretch: BorderStretch): [NationId | null, NationId | null] {
  const [left, right] = stretch.sides;
  return [
    resolveContourAwareHostAtPoint(state, left.pt, left),
    resolveContourAwareHostAtPoint(state, right.pt, right),
  ];
}

/**
 * Detects if `clickGeo` is within `maxSnapKm` of a LIVE effective border between `actorId`'s
 * unified controlled/occupied empire (homeland + annexed/occupied territories + puppets, or a
 * formal ally's territory) and a neighbor's territory, ignoring absorbed pre-war internal seams
 * and stretching seamlessly across the FULL contiguous length of `actorId`'s occupied/annexed
 * territories bordering that neighbor!
 */
export function findNearestBorderDistributionSpline(
  state: GameState,
  actorId: NationId,
  clickGeo: GeoPoint,
  unitCount: number,
  maxSnapKm = 68,
): { neighborId: NationId; spline: GeoPoint[] } | null {
  if (unitCount < 2) return null;

  const actorNat = state.nations[actorId];
  const isOwnOrPuppet = (cid: NationId | null): boolean =>
    Boolean(
      cid &&
        (cid === actorId ||
          state.nations[cid]?.puppetOf === actorId ||
          (state.nations[cid]?.alive === false && Boolean(actorNat?.occupations[cid]))),
    );
  const isFriendlyControlled = (cid: NationId | null): boolean =>
    Boolean(cid && (isOwnOrPuppet(cid) || isFormalAlly(state, actorId, cid)));

  // Normalize all homeland + annexed/occupied + puppet territories to canonical group `actorId`
  // so sub-chains NEVER fracture across internal annexed country boundaries!
  const classifyFriendlyGroup = (cid: NationId | null): NationId | null => {
    if (!cid) return null;
    if (isOwnOrPuppet(cid)) return actorId;
    if (isFormalAlly(state, actorId, cid)) return cid;
    return null;
  };

  const classifySegmentSides = (
    p0: GeoPoint,
    p1: GeoPoint,
  ): { ownGroup: NationId; otherId: NationId } | null => {
    const mid: GeoPoint = {
      lon: 0.5 * (p0.lon + p1.lon),
      lat: 0.5 * (p0.lat + p1.lat),
    };
    const perp = (haversineKm(p0, p1) > 0.2 ? bearingRad(p0, p1) : 0) + Math.PI / 2;
    const c1 = resolveContourAwareHostAtPoint(state, destinationGeo(mid, perp, 12));
    const c2 = resolveContourAwareHostAtPoint(state, destinationGeo(mid, perp + Math.PI, 12));
    if (!c1 || !c2 || c1 === c2) return null;

    const g1 = classifyFriendlyGroup(c1);
    const g2 = classifyFriendlyGroup(c2);

    // Both sides belong to `actorId`'s own empire (homeland <-> annexed or annexed A <-> annexed B):
    // internal historical seam -> NOT a live outer border!
    if (g1 === actorId && g2 === actorId) return null;
    if (g1 === actorId) return { ownGroup: actorId, otherId: c2 };
    if (g2 === actorId) return { ownGroup: actorId, otherId: c1 };
    if (g1 && !g2) return { ownGroup: g1, otherId: c2 };
    if (g2 && !g1) return { ownGroup: g2, otherId: c1 };
    return null;
  };

  const candidatePolys = new Set<NationId>();
  for (const nat of Object.values(state.nations)) {
    if (isFriendlyControlled(nat.id)) {
      candidatePolys.add(nat.id);
    }
  }
  for (const grid of Object.values(state.occupationGrids)) {
    if (grid.factions.some((fid) => isFriendlyControlled(fid))) {
      candidatePolys.add(grid.countryId);
    }
  }
  for (const city of Object.values(state.cities)) {
    if (isFriendlyControlled(city.controllerId)) {
      candidatePolys.add(city.countryId);
    }
  }

  interface LiveBorderSubChain {
    readonly ownGroup: NationId;
    readonly otherId: NationId;
    readonly pts: GeoPoint[];
  }

  const collectLiveSubChains = (
    nearClickOnly: boolean,
    filterOwnGroup?: NationId,
    filterOtherId?: NationId,
  ): LiveBorderSubChain[] => {
    const out: LiveBorderSubChain[] = [];

    // A) Shifted occupation / ceasefire / partial-annexation interior frontline contours
    for (const grid of Object.values(state.occupationGrids)) {
      for (const snap of grid.cachedContours) {
        const occGroup = classifyFriendlyGroup(snap.occupierId);
        const hostEffective =
          state.nations[grid.countryId]?.alive === false
            ? resolveLandHostAtPoint(state, {
                lon: 0.5 * (grid.minLon + grid.maxLon),
                lat: 0.5 * (grid.minLat + grid.maxLat),
              }) ?? grid.countryId
            : grid.countryId;
        const hostGroup = classifyFriendlyGroup(hostEffective);

        let fallbackOwn: NationId | null = null;
        let fallbackOther: NationId | null = null;
        if (occGroup === actorId && hostGroup !== actorId) {
          fallbackOwn = actorId;
          fallbackOther = hostEffective;
        } else if (hostGroup === actorId && occGroup !== actorId) {
          fallbackOwn = actorId;
          fallbackOther = snap.occupierId;
        } else if (occGroup && !hostGroup) {
          fallbackOwn = occGroup;
          fallbackOther = hostEffective;
        } else if (hostGroup && !occGroup) {
          fallbackOwn = hostGroup;
          fallbackOther = snap.occupierId;
        }
        if (!fallbackOwn || !fallbackOther || fallbackOwn === fallbackOther) continue;
        if (filterOwnGroup && fallbackOwn !== filterOwnGroup && filterOtherId) {
          // Still check segments in case third-party occupier adjoins along part of contour
        }

        const isInsideGridCountry = (pt: GeoPoint): boolean => {
          const geomHost = COUNTRY_GEOM_BY_ID[grid.countryId];
          if (!geomHost) return true;
          return pointInMultiPolygon(pt.lon, pt.lat, geomHost.polygons);
        };

        for (const rawFl of snap.frontlines) {
          if (rawFl.length < 2) continue;
          if (nearClickOnly) {
            let near = false;
            for (let k = 0; k < rawFl.length; k++) {
              if (
                fastTangentKm(clickGeo.lon, clickGeo.lat, rawFl[k].lon, rawFl[k].lat) <=
                maxSnapKm + 200
              ) {
                near = true;
                break;
              }
            }
            if (!near) continue;
          }

          // Clip Marching-Squares 1-cell ghost tails outside `grid.countryId` so frontline endpoints
          // land directly on `grid.countryId`'s border where surviving neighbor border chains meet!
          const clippedFls: GeoPoint[][] = [];
          let curClip: GeoPoint[] = [];
          for (let i = 0; i < rawFl.length; i++) {
            const pt = rawFl[i];
            const inside = isInsideGridCountry(pt);
            if (i > 0) {
              const prev = rawFl[i - 1];
              const prevInside = isInsideGridCountry(prev);
              if (inside !== prevInside) {
                // Binary refine border crossing to ~1.5 km accuracy
                let lo = 0;
                let hi = 1;
                for (let b = 0; b < 4; b++) {
                  const midT = 0.5 * (lo + hi);
                  if (isInsideGridCountry(slerpGeo(prev, pt, midT)) === prevInside) lo = midT;
                  else hi = midT;
                }
                const borderCross = slerpGeo(prev, pt, 0.5 * (lo + hi));
                curClip.push(borderCross);
                if (!inside) {
                  if (curClip.length >= 2) clippedFls.push(curClip);
                  curClip = [];
                }
              }
            }
            if (inside) {
              curClip.push(pt);
            }
          }
          if (curClip.length >= 2) clippedFls.push(curClip);

          for (const fl of clippedFls) {
            let activePts: GeoPoint[] = [];
            let activeOwn: NationId | null = null;
            let activeOther: NationId | null = null;
            const flushFl = () => {
              if (activePts.length >= 2 && activeOwn && activeOther) {
                if (
                  (!filterOwnGroup || activeOwn === filterOwnGroup) &&
                  (!filterOtherId || activeOther === filterOtherId)
                ) {
                  out.push({ ownGroup: activeOwn, otherId: activeOther, pts: activePts });
                }
              }
              activePts = [];
              activeOwn = null;
              activeOther = null;
            };

            for (let i = 0; i < fl.length - 1; i++) {
              const sides = classifySegmentSides(fl[i], fl[i + 1]) ?? {
                ownGroup: fallbackOwn,
                otherId: fallbackOther,
              };
              if (
                activePts.length > 0 &&
                (activeOwn !== sides.ownGroup || activeOther !== sides.otherId)
              ) {
                flushFl();
              }
              if (activePts.length === 0) {
                activePts.push(fl[i]);
                activeOwn = sides.ownGroup;
                activeOther = sides.otherId;
              }
              activePts.push(fl[i + 1]);
            }
            if (activePts.length > 0) flushFl();
          }
        }
      }
    }

    // B) Remaining LIVE outer segments of international borders across all controlled/occupied polygons
    const checkedPairs = new Set<string>();
    for (const polyCid of candidatePolys) {
      const geom = COUNTRY_GEOM_BY_ID[polyCid];
      if (!geom) continue;
      for (const nbId of geom.neighbors) {
        if (nbId === polyCid) continue;
        const pairKey = polyCid < nbId ? `${polyCid}|${nbId}` : `${nbId}|${polyCid}`;
        if (checkedPairs.has(pairKey)) continue;
        checkedPairs.add(pairKey);

        const chains = getMutualBorderChains(polyCid, nbId);
        if (chains.length === 0) continue;

        for (const chain of chains) {
          if (nearClickOnly) {
            let anyNear = false;
            for (let k = 0; k < chain.length; k++) {
              if (
                fastTangentKm(clickGeo.lon, clickGeo.lat, chain[k].lon, chain[k].lat) <=
                maxSnapKm + 260
              ) {
                anyNear = true;
                break;
              }
            }
            if (!anyNear) continue;
          }

          let activeSub: GeoPoint[] = [];
          let activeOwn: NationId | null = null;
          let activeOther: NationId | null = null;
          const flushSub = () => {
            if (activeSub.length >= 2 && activeOwn && activeOther) {
              if (
                (!filterOwnGroup || activeOwn === filterOwnGroup) &&
                (!filterOtherId || activeOther === filterOtherId)
              ) {
                out.push({ ownGroup: activeOwn, otherId: activeOther, pts: activeSub });
              }
            }
            activeSub = [];
            activeOwn = null;
            activeOther = null;
          };

          for (let i = 0; i < chain.length - 1; i++) {
            const segStart = chain[i];
            const segEnd = chain[i + 1];
            const segKm = haversineKm(segStart, segEnd);
            // Subdivide coarse 110m vector border edges into <= 22 km steps when an occupation grid
            // exists on either side so partial annexations meet surviving border edges within < 18 km!
            const hasPartialOcc =
              Boolean(state.occupationGrids[polyCid]) || Boolean(state.occupationGrids[nbId]);
            const subCount = hasPartialOcc && segKm > 22 ? Math.min(16, Math.ceil(segKm / 20)) : 1;

            for (let s = 0; s < subCount; s++) {
              const p0 = s === 0 ? segStart : slerpGeo(segStart, segEnd, s / subCount);
              const p1 = s + 1 === subCount ? segEnd : slerpGeo(segStart, segEnd, (s + 1) / subCount);
              const sides = classifySegmentSides(p0, p1);
              if (sides) {
                if (
                  activeSub.length > 0 &&
                  (activeOwn !== sides.ownGroup || activeOther !== sides.otherId)
                ) {
                  flushSub();
                }
                if (activeSub.length === 0) {
                  activeSub.push(p0);
                  activeOwn = sides.ownGroup;
                  activeOther = sides.otherId;
                }
                activeSub.push(p1);
              } else if (activeSub.length > 0) {
                flushSub();
              }
            }
          }
          if (activeSub.length > 0) flushSub();
        }
      }
    }

    return out;
  };

  // Stage 1: Fast local hit test within `maxSnapKm` of `clickGeo`
  const localCandidates = collectLiveSubChains(true);
  let bestDistKm = maxSnapKm;
  let bestOwnGroup: NationId | null = null;
  let bestNeighborId: NationId | null = null;

  for (const cand of localCandidates) {
    const pts = cand.pts;
    for (let i = 0; i < pts.length - 1; i++) {
      if (fastTangentKm(clickGeo.lon, clickGeo.lat, pts[i].lon, pts[i].lat) > bestDistKm + 220) {
        continue;
      }
      const proj = pointToSegmentClosestGeo(clickGeo, pts[i], pts[i + 1]);
      if (proj.distKm < bestDistKm) {
        bestDistKm = proj.distKm;
        bestOwnGroup = cand.ownGroup;
        bestNeighborId = cand.otherId;
      }
    }
  }

  if (!bestOwnGroup || !bestNeighborId) return null;

  // Stage 2: Collect ALL live border pieces between `bestOwnGroup` (entire homeland + annexed/occupied territories)
  // and `bestNeighborId`, stitch them end-to-end across annexed country boundaries, and pick the clicked contiguous chain!
  const wantOwnOrPuppet = bestOwnGroup === actorId;
  const matchesFriendlySide = (h: NationId | null): boolean =>
    wantOwnOrPuppet ? isOwnOrPuppet(h) : h === bestOwnGroup;

  const allPairPieces = collectLiveSubChains(false, bestOwnGroup, bestNeighborId).map((c) => c.pts);
  const stitchedChains = stitchContiguousBorderPolylines(
    state,
    allPairPieces,
    matchesFriendlySide,
    bestNeighborId,
    72,
  );

  let chosenChain: readonly GeoPoint[] | null = null;
  let chosenDist = Infinity;
  for (const chain of stitchedChains) {
    for (let i = 0; i < chain.length - 1; i++) {
      const proj = pointToSegmentClosestGeo(clickGeo, chain[i], chain[i + 1]);
      if (proj.distKm < chosenDist) {
        chosenDist = proj.distKm;
        chosenChain = chain;
      }
    }
  }
  if (!chosenChain) return null;

  const rawSpline = resampleFullContiguousChain(chosenChain, Math.max(8, unitCount * 3));

  // Nudge points ~15 km inward onto actor's/ally's actual controlled side of the live border
  const ownGeom = COUNTRY_GEOM_BY_ID[bestOwnGroup] ?? COUNTRY_GEOM_BY_ID[actorId];
  const ownCenter = ownGeom ? { lon: ownGeom.labelPos[0], lat: ownGeom.labelPos[1] } : clickGeo;
  const otherGeom = COUNTRY_GEOM_BY_ID[bestNeighborId];
  const bestNeighborCentroid = otherGeom
    ? { lon: otherGeom.labelPos[0], lat: otherGeom.labelPos[1] }
    : null;

  const nudged = rawSpline.map((pt, idx) => {
    const prev = rawSpline[Math.max(0, idx - 1)];
    const next = rawSpline[Math.min(rawSpline.length - 1, idx + 1)];
    const segBrng = haversineKm(prev, next) > 0.5 ? bearingRad(prev, next) : 0;

    for (const offsetKm of [15, 24, 34, 8]) {
      const cand1 = destinationGeo(pt, segBrng + Math.PI / 2, offsetKm);
      const cand2 = destinationGeo(pt, segBrng - Math.PI / 2, offsetKm);
      const h1 = resolveLandHostAtPoint(state, cand1);
      const h2 = resolveLandHostAtPoint(state, cand2);
      const ok1 = matchesFriendlySide(h1);
      const ok2 = matchesFriendlySide(h2);
      if (ok1 && !ok2) return cand1;
      if (ok2 && !ok1) return cand2;
    }

    const cand1 = destinationGeo(pt, segBrng + Math.PI / 2, 14);
    const cand2 = destinationGeo(pt, segBrng - Math.PI / 2, 14);
    const h1 = resolveLandHostAtPoint(state, cand1);
    const h2 = resolveLandHostAtPoint(state, cand2);
    if (h1 === bestNeighborId && h2 !== bestNeighborId && h2 !== null) return cand2;
    if (h2 === bestNeighborId && h1 !== bestNeighborId && h1 !== null) return cand1;

    if (bestNeighborCentroid) {
      const score1 =
        haversineKm(cand1, bestNeighborCentroid) - haversineKm(cand1, ownCenter) * 0.35;
      const score2 =
        haversineKm(cand2, bestNeighborCentroid) - haversineKm(cand2, ownCenter) * 0.35;
      return score1 >= score2 ? cand1 : cand2;
    }
    return haversineKm(cand1, ownCenter) <= haversineKm(cand2, ownCenter) ? cand1 : cand2;
  });

  return {
    neighborId: bestNeighborId,
    spline: nudged,
  };
}

// ============================================================================
// 2. CHOKEPOINT & BORDER CONFLICT ZONE AoE RULES
// ============================================================================

export function getChokepointAoERadiusKm(cp: Pick<ChokepointState, "radiusKm">): number {
  return Math.max(460, Math.round(cp.radiusKm * 1.75));
}

export function isNationDisruptingChokepoint(
  cp: Pick<ChokepointState, "blockadedBy" | "disruptors">,
  nationId: NationId,
): boolean {
  if (cp.disruptors && cp.disruptors.includes(nationId)) return true;
  return cp.blockadedBy === nationId && (!cp.disruptors || cp.disruptors.length === 0);
}

export function countWarshipsInChokepointAoE(
  state: GameState,
  cp: ChokepointState,
  nationId?: NationId,
): number {
  const radKm = getChokepointAoERadiusKm(cp);
  let count = 0;
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0 || (u.type !== "CARRIER_GROUP" && u.type !== "MISSILE_SUB")) continue;
    if (nationId && u.nationId !== nationId) continue;
    if (fastTangentKm(u.pos.lon, u.pos.lat, cp.pos.lon, cp.pos.lat) > radKm * 1.2) continue;
    if (haversineKm(u.pos, cp.pos) <= radKm) {
      count += 1;
    }
  }
  return count;
}

export function isInChokepointHostilityAoE(
  state: GameState,
  a: NationId,
  b: NationId,
  pos: GeoPoint,
): boolean {
  for (const cp of Object.values(state.chokepoints)) {
    const aDisrupts = isNationDisruptingChokepoint(cp, a);
    const bDisrupts = isNationDisruptingChokepoint(cp, b);
    if (!aDisrupts && !bDisrupts && cp.disruption < 0.2) continue;
    const radKm = getChokepointAoERadiusKm(cp);
    if (fastTangentKm(pos.lon, pos.lat, cp.pos.lon, cp.pos.lat) > radKm * 1.2) continue;
    if (haversineKm(pos, cp.pos) <= radKm) return true;
  }
  return false;
}

const CORE_CITY_IDS_BY_COUNTRY: Readonly<Record<NationId, readonly string[]>> = (() => {
  const map: Record<NationId, string[]> = {};
  for (const sc of WORLD_CITIES) {
    if (!map[sc.countryId]) map[sc.countryId] = [];
    map[sc.countryId].push(sc.id);
  }
  return map;
})();

/**
 * Resolves the de-jure living sovereign of `countryId` at the country level in O(1)
 * (using pre-indexed `CORE_CITY_IDS_BY_COUNTRY`, zero `Object.values` allocations!).
 */
export function getBaseTerritorySovereign(state: GameState, countryId: NationId): NationId {
  const known = getStretchAnswers(state)?.sovereigns;
  if (!known) return findBaseTerritorySovereign(state, countryId);
  let sovereign = known.get(countryId);
  if (sovereign === undefined) {
    sovereign = findBaseTerritorySovereign(state, countryId);
    known.set(countryId, sovereign);
  }
  return sovereign;
}

function findBaseTerritorySovereign(state: GameState, countryId: NationId): NationId {
  const nation = state.nations[countryId];
  if (!nation) return countryId;

  const coreCityIds = CORE_CITY_IDS_BY_COUNTRY[countryId];

  if (!nation.alive) {
    // An eliminated country can be split between occupiers: the one holding most of its cities leads
    let leadHolderId: NationId | null = null;
    let leadVp = 0;
    const vpByHolder: Record<NationId, number> = {};
    for (const cityId of coreCityIds ?? []) {
      const c = state.cities[cityId];
      if (!c || c.controllerId === countryId || !state.nations[c.controllerId]?.alive) continue;
      const vp = (vpByHolder[c.controllerId] ?? 0) + Math.max(1, c.vp);
      vpByHolder[c.controllerId] = vp;
      if (vp > leadVp) {
        leadVp = vp;
        leadHolderId = c.controllerId;
      }
    }
    if (leadHolderId) return leadHolderId;
    if (
      state.nations[state.playerNationId]?.alive &&
      state.nations[state.playerNationId]?.occupations[countryId]
    ) {
      return state.playerNationId;
    }
    for (const [nid, nat] of Object.entries(state.nations)) {
      if (nat.alive && nat.occupations[countryId]) {
        return nid;
      }
    }
    return countryId;
  }

  if (!coreCityIds || coreCityIds.length === 0 || state.occupationGrids[countryId]) {
    return countryId;
  }

  let singleOccupier: NationId | null = null;
  for (let i = 0; i < coreCityIds.length; i++) {
    const city = state.cities[coreCityIds[i]];
    if (!city) continue;
    if (city.controllerId === countryId) {
      return countryId;
    }
    if (singleOccupier === null) {
      singleOccupier = city.controllerId;
    } else if (singleOccupier !== city.controllerId) {
      return countryId;
    }
  }

  if (
    singleOccupier &&
    singleOccupier !== countryId &&
    state.nations[singleOccupier]?.alive &&
    !areHostileOrAtWar(state, singleOccupier, countryId)
  ) {
    return singleOccupier;
  }

  return countryId;
}

/**
 * Resolves the effective country-level sovereign of `countryId` for map borders, labels, and un-gridded supply:
 * living countries with partial `occupationGrids` keep `countryId` (since control splits inside the grid),
 * while fully annexed countries resolve to their annexing sovereign.
 */
export function getEffectiveCountrySovereign(state: GameState, countryId: NationId): NationId {
  const nation = state.nations[countryId];
  if (nation?.alive && state.occupationGrids[countryId]) {
    return countryId;
  }
  return getBaseTerritorySovereign(state, countryId);
}

/**
 * True if `ownerId` belongs to `empireId`'s sovereign realm (homeland, fully annexed territory, or puppet).
 */
export function isTerritoryControlledByEmpire(
  state: GameState,
  empireId: NationId,
  ownerId: NationId | null | undefined,
): boolean {
  if (!ownerId) return false;
  if (ownerId === empireId) return true;
  const ownerNat = state.nations[ownerId];
  if (ownerNat?.puppetOf === empireId) return true;
  return getBaseTerritorySovereign(state, ownerId) === empireId;
}

interface EmpireTopologyCache {
  readonly sig: number;
  readonly touchedByEmpire: Map<NationId, Set<NationId>>;
  readonly dynamicNeighborsByNation: Map<NationId, NationId[]>;
  readonly dynamicNeighborSetByNation: Map<NationId, Set<NationId>>;
}

const empireTopologyCacheMap = new WeakMap<GameState, EmpireTopologyCache>();
const EMPTY_POLY_SET: ReadonlySet<NationId> = new Set<NationId>();
const EMPTY_NEIGHBOR_ARR: readonly NationId[] = [];

function computeEmpireTopologySig(state: GameState): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < WORLD_COUNTRIES.length; i++) {
    const cid = WORLD_COUNTRIES[i].id;
    const nat = state.nations[cid];
    if (!nat) continue;
    let code = nat.alive ? 1 : 2;
    if (nat.puppetOf) {
      code ^= (nat.puppetOf.charCodeAt(0) << 4) ^ (nat.puppetOf.charCodeAt(2) << 10);
    }
    const occGrid = state.occupationGrids[cid];
    if (occGrid) {
      code ^= (occGrid.factions.length << 16) ^ (occGrid.cachedContours.length << 20);
      const firstFl = occGrid.cachedContours[0]?.frontlines[0]?.[0];
      if (firstFl) {
        code ^= Math.round(firstFl.lon * 20) ^ (Math.round(firstFl.lat * 20) << 8);
      }
    }
    h = Math.imul(h ^ code, 16777619) >>> 0;
  }
  for (let i = 0; i < WORLD_CITIES.length; i++) {
    const sc = WORLD_CITIES[i];
    const c = state.cities[sc.id];
    if (c && c.controllerId !== sc.countryId) {
      const code =
        (i << 6) ^ c.controllerId.charCodeAt(0) ^ (c.controllerId.charCodeAt(2) << 3);
      h = Math.imul(h ^ code, 16777619) >>> 0;
    }
  }
  return h;
}

/** What was worked out about borders during the current stable stretch. */
interface StretchAnswers {
  readonly stretch: StableStretch;
  topology?: EmpireTopologyCache;
  readonly liveChains: Map<string, GeoPoint[][]>;
  readonly sovereigns: Map<NationId, NationId>;
}

let stretchAnswers: StretchAnswers | null = null;

function getStretchAnswers(state: GameState): StretchAnswers | null {
  const stretch = getStableStretch(state);
  if (!stretch) return null;
  if (stretchAnswers?.stretch !== stretch) stretchAnswers = { stretch, liveChains: new Map(), sovereigns: new Map() };
  return stretchAnswers;
}

function getEmpireTopologyCache(state: GameState): EmpireTopologyCache {
  const answers = getStretchAnswers(state);
  if (!answers) return findEmpireTopology(state);
  answers.topology ??= findEmpireTopology(state);
  return answers.topology;
}

function findEmpireTopology(state: GameState): EmpireTopologyCache {
  const sig = computeEmpireTopologySig(state);
  const existing = empireTopologyCacheMap.get(state);
  if (existing && existing.sig === sig) {
    return existing;
  }

  const touchedByEmpire = new Map<NationId, Set<NationId>>();
  const ensureSet = (eid: NationId): Set<NationId> => {
    let s = touchedByEmpire.get(eid);
    if (!s) {
      s = new Set<NationId>();
      touchedByEmpire.set(eid, s);
    }
    return s;
  };

  for (let i = 0; i < WORLD_COUNTRIES.length; i++) {
    const cid = WORLD_COUNTRIES[i].id;
    const baseSov = getBaseTerritorySovereign(state, cid);
    ensureSet(baseSov).add(cid);
    const overlord = state.nations[baseSov]?.puppetOf;
    if (overlord) {
      ensureSet(overlord).add(cid);
    }
  }

  for (const grid of Object.values(state.occupationGrids)) {
    for (let f = 0; f < grid.factions.length; f++) {
      const fSov = getBaseTerritorySovereign(state, grid.factions[f]);
      ensureSet(fSov).add(grid.countryId);
      const overlord = state.nations[fSov]?.puppetOf;
      if (overlord) {
        ensureSet(overlord).add(grid.countryId);
      }
    }
  }

  for (let i = 0; i < WORLD_CITIES.length; i++) {
    const sc = WORLD_CITIES[i];
    const city = state.cities[sc.id];
    if (!city) continue;
    const ctrlSov = getBaseTerritorySovereign(state, city.controllerId);
    ensureSet(ctrlSov).add(city.countryId);
    const overlord = state.nations[ctrlSov]?.puppetOf;
    if (overlord) {
      ensureSet(overlord).add(city.countryId);
    }
  }

  const cache: EmpireTopologyCache = {
    sig,
    touchedByEmpire,
    dynamicNeighborsByNation: new Map<NationId, NationId[]>(),
    dynamicNeighborSetByNation: new Map<NationId, Set<NationId>>(),
  };
  empireTopologyCacheMap.set(state, cache);
  return cache;
}

/**
 * Collects all base country polygons `cid` in `WORLD_COUNTRIES` where `empireId` controls at least
 * part of the territory (homeland, fully annexed country, puppet, or partial occupation/cities).
 */
export function getEmpireTouchedPolygons(state: GameState, empireId: NationId): ReadonlySet<NationId> {
  return getEmpireTopologyCache(state).touchedByEmpire.get(empireId) ?? EMPTY_POLY_SET;
}

/**
 * Returns all whole-country mutual border chains `getMutualBorderChains(cidA, cidB)` across
 * `a`'s sovereign/annexed/puppet territories and `b`'s sovereign/annexed/puppet territories.
 */
export function getWholeEmpireMutualBorderChains(
  state: GameState,
  a: NationId,
  b: NationId,
): GeoPoint[][] {
  if (a === b) return [];
  const chains: GeoPoint[][] = [];
  const polysA: NationId[] = [];
  const polysB: NationId[] = [];
  for (const c of WORLD_COUNTRIES) {
    if (isTerritoryControlledByEmpire(state, a, c.id)) polysA.push(c.id);
    else if (isTerritoryControlledByEmpire(state, b, c.id)) polysB.push(c.id);
  }
  const setB = new Set<NationId>(polysB);
  const seenPairs = new Set<string>();
  for (let i = 0; i < polysA.length; i++) {
    const cidA = polysA[i];
    const geomA = COUNTRY_GEOM_BY_ID[cidA];
    if (!geomA) continue;
    for (let j = 0; j < geomA.neighbors.length; j++) {
      const nb = geomA.neighbors[j];
      if (!setB.has(nb)) continue;
      const key = cidA < nb ? `${cidA}|${nb}` : `${nb}|${cidA}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const mutual = getMutualBorderChains(cidA, nb);
      for (let m = 0; m < mutual.length; m++) {
        chains.push(mutual[m]);
      }
    }
  }
  return chains;
}

/**
 * Computes ALL live land border chains between `a`'s entire controlled empire (homeland + fully
 * annexed countries + puppets + partially annexed/occupied regions) and `b`'s entire controlled empire.
 */
export function computeLiveBilateralBorderChains(
  state: GameState,
  a: NationId,
  b: NationId,
): GeoPoint[][] {
  if (a === b) return [];
  const out: GeoPoint[][] = [];
  const isSideA = (cid: NationId | null): boolean => isTerritoryControlledByEmpire(state, a, cid);
  const isSideB = (cid: NationId | null): boolean => isTerritoryControlledByEmpire(state, b, cid);

  const isSegmentBetweenAB = (p0: GeoPoint, p1: GeoPoint): boolean => {
    const mid: GeoPoint = {
      lon: 0.5 * (p0.lon + p1.lon),
      lat: 0.5 * (p0.lat + p1.lat),
    };
    const perp = (haversineKm(p0, p1) > 0.2 ? bearingRad(p0, p1) : 0) + Math.PI / 2;
    return areOnSidesAB(
      resolveContourAwareHostAtPoint(state, destinationGeo(mid, perp, 12)),
      resolveContourAwareHostAtPoint(state, destinationGeo(mid, perp + Math.PI, 12)),
    );
  };
  const areOnSidesAB = (c1: NationId | null, c2: NationId | null): boolean => {
    if (!c1 || !c2 || c1 === c2) return false;
    return (isSideA(c1) && isSideB(c2)) || (isSideA(c2) && isSideB(c1));
  };

  // 1. Interior occupation / partial-annexation contours where `a` and `b` directly meet
  for (const grid of Object.values(state.occupationGrids)) {
    const hostSov = getBaseTerritorySovereign(state, grid.countryId);
    for (const snap of grid.cachedContours) {
      const occIsA = isSideA(snap.occupierId);
      const occIsB = isSideB(snap.occupierId);
      const hostIsA = isSideA(hostSov);
      const hostIsB = isSideB(hostSov);
      const defaultMatches = (occIsA && hostIsB) || (occIsB && hostIsA);
      const gridHasBoth =
        defaultMatches ||
        (grid.factions.some((f) => isSideA(f)) && grid.factions.some((f) => isSideB(f)));
      if (!gridHasBoth) continue;

      const geomHost = COUNTRY_GEOM_BY_ID[grid.countryId];
      const isInsideHost = (pt: GeoPoint): boolean =>
        geomHost ? pointInMultiPolygon(pt.lon, pt.lat, geomHost.polygons) : true;

      for (const rawFl of snap.frontlines) {
        if (rawFl.length < 2) continue;
        let cur: GeoPoint[] = [];
        for (let i = 0; i < rawFl.length; i++) {
          const pt = rawFl[i];
          const inside = isInsideHost(pt);
          if (i > 0) {
            const prev = rawFl[i - 1];
            const prevInside = isInsideHost(prev);
            if (inside !== prevInside) {
              let lo = 0;
              let hi = 1;
              for (let k = 0; k < 4; k++) {
                const midT = 0.5 * (lo + hi);
                if (isInsideHost(slerpGeo(prev, pt, midT)) === prevInside) lo = midT;
                else hi = midT;
              }
              cur.push(slerpGeo(prev, pt, 0.5 * (lo + hi)));
              if (!inside) {
                if (cur.length >= 2) out.push(cur);
                cur = [];
              }
            }
          }
          if (inside) cur.push({ lon: pt.lon, lat: pt.lat });
        }
        if (cur.length >= 2) {
          if (defaultMatches) {
            out.push(cur);
          } else {
            let sub: GeoPoint[] = [];
            for (let i = 0; i < cur.length - 1; i++) {
              if (isSegmentBetweenAB(cur[i], cur[i + 1])) {
                if (sub.length === 0) sub.push(cur[i]);
                sub.push(cur[i + 1]);
              } else if (sub.length >= 2) {
                out.push(sub);
                sub = [];
              } else {
                sub = [];
              }
            }
            if (sub.length >= 2) out.push(sub);
          }
        }
      }
    }
  }

  // 2. Mutual international borders across ALL touched polygons of `a`'s empire and `b`'s empire
  const polysA = getEmpireTouchedPolygons(state, a);
  const polysB = getEmpireTouchedPolygons(state, b);
  const checkedPairs = new Set<string>();

  for (const polyA of polysA) {
    const geomA = COUNTRY_GEOM_BY_ID[polyA];
    if (!geomA) continue;
    for (const nbId of geomA.neighbors) {
      if (nbId === polyA || !polysB.has(nbId)) continue;
      const pairKey = polyA < nbId ? `${polyA}|${nbId}` : `${nbId}|${polyA}`;
      if (checkedPairs.has(pairKey)) continue;
      checkedPairs.add(pairKey);

      const chains = getMutualBorderChains(polyA, nbId);
      if (chains.length === 0) continue;

      const neitherGridded = !state.occupationGrids[polyA] && !state.occupationGrids[nbId];
      if (
        neitherGridded &&
        ((isSideA(polyA) && isSideB(nbId)) || (isSideA(nbId) && isSideB(polyA)))
      ) {
        for (const ch of chains) {
          if (ch.length >= 2) {
            out.push(ch.map((p) => ({ lon: p.lon, lat: p.lat })));
          }
        }
        continue;
      }

      for (const stretches of getBorderStretches(polyA, nbId, 12, true)) {
        let activeSub: GeoPoint[] = [];
        for (const stretch of stretches) {
          const { start, end } = stretch;
          if (areOnSidesAB(...resolveBorderHosts(state, stretch))) {
            if (activeSub.length === 0) activeSub.push({ lon: start.lon, lat: start.lat });
            activeSub.push({ lon: end.lon, lat: end.lat });
          } else {
            if (activeSub.length >= 2) out.push(activeSub);
            activeSub = [];
          }
        }
        if (activeSub.length >= 2) {
          out.push(activeSub);
        }
      }
    }
  }

  return out;
}

/**
 * Returns all living foreign sovereign nations that dynamically neighbor `nationId`'s entire
 * current empire (homeland + fully annexed countries + puppets + partial occupied territories).
 */
export function getNationDynamicNeighbors(state: GameState, nationId: NationId): NationId[] {
  const topo = getEmpireTopologyCache(state);
  const cached = topo.dynamicNeighborsByNation.get(nationId);
  if (cached) return cached;

  const result = new Set<NationId>();
  const myPolys = topo.touchedByEmpire.get(nationId) ?? EMPTY_POLY_SET;

  for (const polyCid of myPolys) {
    const polyBaseSov = getBaseTerritorySovereign(state, polyCid);
    if (
      polyBaseSov !== nationId &&
      !isTerritoryControlledByEmpire(state, nationId, polyBaseSov) &&
      state.nations[polyBaseSov]?.alive
    ) {
      result.add(polyBaseSov);
    }

    const occGrid = state.occupationGrids[polyCid];
    if (occGrid) {
      for (const fid of occGrid.factions) {
        const effF = getBaseTerritorySovereign(state, fid);
        if (
          effF !== nationId &&
          !isTerritoryControlledByEmpire(state, nationId, effF) &&
          state.nations[effF]?.alive
        ) {
          result.add(effF);
        }
      }
    }

    const geom = COUNTRY_GEOM_BY_ID[polyCid];
    if (!geom) continue;
    const myWholePoly =
      !occGrid && isTerritoryControlledByEmpire(state, nationId, polyCid);

    for (const nbPoly of geom.neighbors) {
      const nbSov = getBaseTerritorySovereign(state, nbPoly);
      const nbGrid = state.occupationGrids[nbPoly];

      if (myWholePoly && !nbGrid) {
        if (
          nbSov !== nationId &&
          !isTerritoryControlledByEmpire(state, nationId, nbSov) &&
          state.nations[nbSov]?.alive
        ) {
          result.add(nbSov);
        }
        continue;
      }

      // When either side is partially occupied, check whether `nationId`'s controlled area actually touches `nbPoly`
      const chains = getMutualBorderChains(polyCid, nbPoly);
      if (chains.length === 0) {
        // Maritime strait neighbor entry
        if (
          myWholePoly &&
          nbSov !== nationId &&
          !isTerritoryControlledByEmpire(state, nationId, nbSov) &&
          state.nations[nbSov]?.alive
        ) {
          result.add(nbSov);
        }
        continue;
      }
      for (const stretches of getBorderStretches(polyCid, nbPoly, 12, false)) {
        for (const stretch of stretches) {
          const [c1, c2] = resolveBorderHosts(state, stretch);
          if (!c1 || !c2) continue;
          const s1 = getBaseTerritorySovereign(state, c1);
          const s2 = getBaseTerritorySovereign(state, c2);
          if (isTerritoryControlledByEmpire(state, nationId, s1) && !isTerritoryControlledByEmpire(state, nationId, s2)) {
            if (state.nations[s2]?.alive) result.add(s2);
          } else if (isTerritoryControlledByEmpire(state, nationId, s2) && !isTerritoryControlledByEmpire(state, nationId, s1)) {
            if (state.nations[s1]?.alive) result.add(s1);
          }
        }
      }
    }
  }

  result.delete(nationId);
  const arr = [...result];
  topo.dynamicNeighborsByNation.set(nationId, arr);
  topo.dynamicNeighborSetByNation.set(nationId, result);
  return arr;
}

export function areDynamicNeighbors(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return false;
  const topo = getEmpireTopologyCache(state);
  let setA = topo.dynamicNeighborSetByNation.get(a);
  if (!setA) {
    getNationDynamicNeighbors(state, a);
    setA = topo.dynamicNeighborSetByNation.get(a);
  }
  if (setA?.has(b)) return true;
  if (!state.nations[b]?.alive) {
    const bSov = getBaseTerritorySovereign(state, b);
    if (bSov !== a && setA?.has(bSov)) return true;
  }
  return false;
}

export function isInBorderConflictAoE(
  state: GameState,
  a: NationId,
  b: NationId,
  pos: GeoPoint,
  radiusKm = BORDER_CONFLICT_AOE_KM,
): boolean {
  // 1. Static mutual land border (across homeland + ALL annexed/occupied territories!) + pre-hostilities frozen frontline!
  const staticChains = getStaticBorderConflictChains(state, a, b);
  if (staticChains.length > 0) {
    if (isWithinKmOfChains(pos, staticChains, radiusKm)) {
      return true;
    }
    if (
      isPointInPreHostilitiesOccupiedZone(state, a, b, pos) ||
      isPointInPreHostilitiesOccupiedZone(state, b, a, pos)
    ) {
      return true;
    }
    return false;
  }

  // 2. Narrow maritime strait neighbors without shared land border (e.g. Taiwan Strait, Tsushima Strait, or annexed island neighbors):
  //    ONLY points lying simultaneously within `radiusKm` of BOTH empires' controlled polygons qualify!
  if (areDynamicNeighbors(state, a, b)) {
    return (
      isNearEmpirePolygonsKm(state, a, pos, radiusKm) &&
      isNearEmpirePolygonsKm(state, b, pos, radiusKm)
    );
  }

  return false;
}

function pointInGeoRing(pt: GeoPoint, ring: readonly GeoPoint[]): boolean {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lon;
    const yi = ring[i].lat;
    const xj = ring[j].lon;
    const yj = ring[j].lat;
    const intersect =
      yi > pt.lat !== yj > pt.lat &&
      pt.lon < ((xj - xi) * (pt.lat - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function isNearCountryPolygonKm(countryId: NationId, pos: GeoPoint, maxKm: number): boolean {
  const geom = COUNTRY_GEOM_BY_ID[countryId];
  if (!geom) return false;
  const [minLon, minLat, maxLon, maxLat] = geom.bbox;
  const padLat = maxKm / 110.5 + 0.5;
  if (pos.lat < minLat - padLat || pos.lat > maxLat + padLat) return false;
  const spansAntimeridian = maxLon - minLon > 300;
  if (!spansAntimeridian) {
    const cosLat = Math.max(0.2, Math.cos((pos.lat * Math.PI) / 180));
    const padLon = maxKm / (111.32 * cosLat) + 0.6;
    if (pos.lon < minLon - padLon || pos.lon > maxLon + padLon) return false;
  }

  for (const poly of geom.polygons) {
    const outer = poly[0];
    if (!outer || outer.length < 2) continue;
    for (let i = 0; i < outer.length - 1; i++) {
      const p0 = outer[i];
      if (fastTangentKm(pos.lon, pos.lat, p0[0], p0[1]) > maxKm + 180) continue;
      const d = pointToSegmentClosestGeo(
        pos,
        { lon: p0[0], lat: p0[1] },
        { lon: outer[i + 1][0], lat: outer[i + 1][1] },
      ).distKm;
      if (d <= maxKm) return true;
    }
  }
  return false;
}

function isNearEmpirePolygonsKm(state: GameState, empireId: NationId, pos: GeoPoint, maxKm: number): boolean {
  const polys = getEmpireTouchedPolygons(state, empireId);
  for (const cid of polys) {
    if (!isTerritoryControlledByEmpire(state, empireId, cid)) continue;
    if (isNearCountryPolygonKm(cid, pos, maxKm)) return true;
  }
  return (EMPTY_NEIGHBOR_ARR.length > 0);
}

/**
 * Snapshots the COMPLETE pre-hostilities live border chains (including newly annexed countries,
 * puppets, and partial occupation contours!) & occupied polygons between `a` and `b` ONCE when
 * `PROXY_HOSTILITY` starts so advancing troops during a border conflict NEVER rolls the border
 * conflict AoE deeper into the country, while 100% including all annexed territory borders!
 */
export function snapshotHostilitiesBorderBaseline(
  state: GameState,
  a: NationId,
  b: NationId,
): void {
  if (a === b) return;
  const eAB = state.nations[a]?.relations[b];
  const eBA = state.nations[b]?.relations[a];

  const liveChains = computeLiveBilateralBorderChains(state, a, b);
  const aInBPolygons: GeoPoint[][] = [];
  const bInAPolygons: GeoPoint[][] = [];

  for (const grid of Object.values(state.occupationGrids)) {
    const hostSov = getBaseTerritorySovereign(state, grid.countryId);
    for (const snap of grid.cachedContours) {
      if (
        isTerritoryControlledByEmpire(state, a, snap.occupierId) &&
        isTerritoryControlledByEmpire(state, b, hostSov)
      ) {
        for (const poly of snap.polygons) {
          if (poly.length >= 3) {
            aInBPolygons.push(poly.map((p) => ({ lon: p.lon, lat: p.lat })));
          }
        }
      } else if (
        isTerritoryControlledByEmpire(state, b, snap.occupierId) &&
        isTerritoryControlledByEmpire(state, a, hostSov)
      ) {
        for (const poly of snap.polygons) {
          if (poly.length >= 3) {
            bInAPolygons.push(poly.map((p) => ({ lon: p.lon, lat: p.lat })));
          }
        }
      }
    }
  }

  if (eAB) {
    eAB.frozenBorderChains = liveChains;
    eAB.frozenOccupiedPolygons = aInBPolygons;
  }
  if (eBA) {
    eBA.frozenBorderChains = liveChains.map((ch) => ch.map((p) => ({ lon: p.lon, lat: p.lat })));
    eBA.frozenOccupiedPolygons = bInAPolygons;
  }
}

export function clearHostilitiesBorderBaseline(
  state: GameState,
  a: NationId,
  b: NationId,
): void {
  const eAB = state.nations[a]?.relations[b];
  const eBA = state.nations[b]?.relations[a];
  if (eAB) {
    delete eAB.frozenBorderChains;
    delete eAB.frozenOccupiedPolygons;
  }
  if (eBA) {
    delete eBA.frozenBorderChains;
    delete eBA.frozenOccupiedPolygons;
  }
}

/** Returns two countries to peace without touching territory. */
export function standDownHostilities(state: GameState, a: NationId, b: NationId): void {
  for (const edge of [state.nations[a]?.relations[b], state.nations[b]?.relations[a]]) {
    if (!edge) continue;
    if (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") edge.stance = "NEUTRAL";
    edge.conflictStartedDay = undefined;
  }
  clearHostilitiesBorderBaseline(state, a, b);
}

/** A country that no longer exists cannot be at war: closes every conflict and talk it was part of. */
export function closeConflictsOfEliminatedNation(state: GameState, nationId: NationId): void {
  const fallen = state.nations[nationId];
  if (!fallen) return;
  for (const other of Object.values(state.nations)) {
    if (other.id === nationId) continue;
    if (areHostileOrAtWar(state, other.id, nationId)) standDownHostilities(state, other.id, nationId);
  }
  state.pendingPeaceDeals = state.pendingPeaceDeals.filter(
    (d) => d.victorId !== nationId && d.loserId !== nationId,
  );
  state.activeEvents = state.activeEvents.filter(
    (e) => !(e.counterpartyId === nationId && e.eventId.startsWith("DIPLO_")),
  );
}

const emptyBaselineUpgradedSet = new WeakSet<object>();

export function getStaticBorderConflictChains(
  state: GameState,
  a: NationId,
  b: NationId,
): GeoPoint[][] {
  if (!areInHostilities(state, a, b)) {
    const answers = getStretchAnswers(state);
    const key = `${a}|${b}`;
    const known = answers?.liveChains.get(key);
    if (known) return known;
    const chains = computeLiveBilateralBorderChains(state, a, b);
    answers?.liveChains.set(key, chains);
    return chains;
  }

  const eAB = state.nations[a]?.relations[b];
  const eBA = state.nations[b]?.relations[a];
  let frozen = eAB?.frozenBorderChains ?? eBA?.frozenBorderChains;

  // Fast O(1) path once snapshotted!
  if (frozen !== undefined && (frozen.length > 0 || (eAB && emptyBaselineUpgradedSet.has(eAB)))) {
    return frozen;
  }

  snapshotHostilitiesBorderBaseline(state, a, b);
  if (eAB) emptyBaselineUpgradedSet.add(eAB);
  if (eBA) emptyBaselineUpgradedSet.add(eBA);
  frozen = eAB?.frozenBorderChains ?? eBA?.frozenBorderChains;
  return frozen ?? [];
}

export function isPointInPreHostilitiesOccupiedZone(
  state: GameState,
  occupierId: NationId,
  baseCountryId: NationId,
  pt: GeoPoint,
): boolean {
  const edge = state.nations[occupierId]?.relations[baseCountryId];
  if (
    areInHostilities(state, occupierId, baseCountryId) &&
    edge &&
    edge.frozenBorderChains === undefined
  ) {
    snapshotHostilitiesBorderBaseline(state, occupierId, baseCountryId);
  }
  const polys = state.nations[occupierId]?.relations[baseCountryId]?.frozenOccupiedPolygons;
  if (!polys || polys.length === 0) return false;
  for (let i = 0; i < polys.length; i++) {
    if (pointInGeoRing(pt, polys[i])) return true;
  }
  return false;
}

type LandOwnerResolver = (state: GameState, pt: GeoPoint, countryId?: NationId | null) => NationId | null;
type CountryLookup = (pt: GeoPoint) => NationId | null;

let registeredLandOwnerResolver: LandOwnerResolver | null = null;
let registeredCountryLookup: CountryLookup | null = null;

export function registerLandLookups(resolveOwner: LandOwnerResolver, findCountry: CountryLookup): void {
  registeredLandOwnerResolver = resolveOwner;
  registeredCountryLookup = findCountry;
}

/** Who holds the land at `pt`. Pass the country it lies in as `countryId` when that is already known. */
export function resolveLandHostAtPoint(
  state: GameState,
  pt: GeoPoint,
  countryId?: NationId | null,
): NationId | null {
  if (registeredLandOwnerResolver) {
    return registeredLandOwnerResolver(state, pt, countryId);
  }
  // Fallback standalone polygon lookup if nav.ts has not registered yet
  for (let i = 0; i < WORLD_COUNTRIES.length; i++) {
    const c = WORLD_COUNTRIES[i];
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    if (pt.lat < minLat - 0.15 || pt.lat > maxLat + 0.15) continue;
    const spans = maxLon - minLon > 300;
    if (!spans && (pt.lon < minLon - 0.15 || pt.lon > maxLon + 0.15)) continue;
    if (pointInMultiPolygon(pt.lon, pt.lat, c.polygons)) {
      return c.id;
    }
  }
  return null;
}

/**
 * Non-Combatant Ally Sanctuary Rule:
 * Units belonging to `actorId` stationed on land controlled by `hostOwnerId` CANNOT attack, fire upon,
 * or invade `targetEnemyId` UNLESS `hostOwnerId` is `actorId` itself (or its puppet/annexed land/enemy battlefield)
 * OR `hostOwnerId` is ALSO an active combatant against `targetEnemyId` (`areHostileOrAtWar(state, hostOwnerId, targetEnemyId)`).
 */
export function canLaunchAttackFromHost(
  state: GameState,
  actorId: NationId,
  hostOwnerId: NationId | null,
  targetEnemyId: NationId,
): boolean {
  if (!hostOwnerId) return true; // International waters / ocean
  if (isTerritoryControlledByEmpire(state, actorId, hostOwnerId)) return true;
  const hostSov = getBaseTerritorySovereign(state, hostOwnerId);
  // Fighting on territory of an enemy of actorId (e.g. inside targetEnemyId or a co-belligerent enemy)
  if (areHostileOrAtWar(state, actorId, hostSov)) {
    return true;
  }
  // Host is an ally / third-party sanctuary: ONLY permitted if host is ALSO in conflict with targetEnemyId!
  return areHostileOrAtWar(state, hostSov, targetEnemyId);
}

export function canLaunchAttackFromPoint(
  state: GameState,
  actorId: NationId,
  originPos: GeoPoint,
  targetEnemyId: NationId,
): boolean {
  return canLaunchAttackFromHost(
    state,
    actorId,
    resolveLandHostAtPoint(state, originPos),
    targetEnemyId,
  );
}

export function isInConflictZoneAoE(
  state: GameState,
  a: NationId,
  b: NationId,
  pos: GeoPoint,
): boolean {
  if (isInBorderConflictAoE(state, a, b, pos) || isInChokepointHostilityAoE(state, a, b, pos)) {
    return true;
  }
  // Also include border conflict zones of formal co-belligerent allies who are ALSO fighting the enemy!
  const natA = state.nations[a];
  if (natA) {
    for (const [peerId, edge] of Object.entries(natA.relations)) {
      if (edge.stance === "ALLY" && areHostileOrAtWar(state, peerId, b)) {
        if (isInBorderConflictAoE(state, peerId, b, pos)) return true;
      }
    }
  }
  const natB = state.nations[b];
  if (natB) {
    for (const [peerId, edge] of Object.entries(natB.relations)) {
      if (edge.stance === "ALLY" && areHostileOrAtWar(state, peerId, a)) {
        if (isInBorderConflictAoE(state, peerId, a, pos)) return true;
      }
    }
  }
  return false;
}

/**
 * Master combat engagement check:
 * - Enforces Non-Combatant Ally Sanctuary: units inside an ally not at war/hostilities with the foe CANNOT strike or be struck!
 * - DECLARED_WAR ("Total War"): units engage anywhere outside non-combatant sanctuaries.
 * - PROXY_HOSTILITY ("Hostilities / Border Conflict"): units engage ONLY when inside an active
 *   STATIC Border Conflict AoE or Disrupted Chokepoint AoE!
 */
export function canEngageAtPoint(
  state: GameState,
  a: NationId,
  b: NationId,
  posA: GeoPoint,
  posB?: GeoPoint,
): boolean {
  if (a === b || areAlliedOrPartner(state, a, b)) return false;
  const fullWar = areAtFullWar(state, a, b);
  const inHostilities = !fullWar && areInHostilities(state, a, b);
  if (!fullWar && !inHostilities) return false;

  if (posB) {
    if (!canLaunchAttackFromPoint(state, a, posA, b)) return false;
    if (!canLaunchAttackFromPoint(state, b, posB, a)) return false;
  } else {
    const host = resolveLandHostAtPoint(state, posA);
    if (
      host &&
      !isTerritoryControlledByEmpire(state, a, host) &&
      !isTerritoryControlledByEmpire(state, b, host)
    ) {
      const hostSov = getBaseTerritorySovereign(state, host);
      if (!areHostileOrAtWar(state, a, hostSov) && !areHostileOrAtWar(state, b, hostSov)) {
        return false;
      }
    }
  }

  if (fullWar) return true;
  if (!isInConflictZoneAoE(state, a, b, posA)) return false;
  if (posB && !isInConflictZoneAoE(state, a, b, posB)) return false;
  return true;
}

/** Who partisans rose up against: the country holding the land under them. Null for ordinary troops and partisans on their own side's land. */
function getPartisanTarget(state: GameState, unit: UnitState): NationId | null {
  if (!unit.isInsurgent || unit.atSea) return null;
  const ownerId = resolveLandHostAtPoint(state, unit.pos);
  const holderId = ownerId && getBaseTerritorySovereign(state, ownerId);
  return !holderId || areAlliedOrPartner(state, holderId, unit.nationId) ? null : holderId;
}

/** Partisans fight whoever holds the land they rose up in, and its allies, even when the countries are at peace. */
export function isPartisanFoe(state: GameState, nationId: NationId, unit: UnitState): boolean {
  const holderId = getPartisanTarget(state, unit);
  if (!holderId || areAlliedOrPartner(state, nationId, unit.nationId)) return false;
  return nationId === holderId || isFormalAlly(state, nationId, holderId);
}

/** Whether two units may fight, with `a` standing at `posA`. */
export function canUnitsFight(state: GameState, a: UnitState, b: UnitState, posA: GeoPoint = a.pos): boolean {
  return (
    canEngageAtPoint(state, a.nationId, b.nationId, posA, b.pos) ||
    isPartisanFoe(state, a.nationId, b) ||
    isPartisanFoe(state, b.nationId, a)
  );
}

/**
 * Master land border crossing check for hostile territory:
 * - DECLARED_WAR: full invasion entry anywhere (subject to `canCrossLandTransition` non-combatant border rule).
 * - PROXY_HOSTILITY: ground units may skirmish ONLY within `BORDER_SKIRMISH_MAX_DEPTH_KM` (115 km)
 *   of the FIXED static mutual/pre-hostilities border (or a co-belligerent ally's shared border).
 */
export function canEnterHostileLandAtPoint(
  state: GameState,
  actorId: NationId,
  territoryOwnerId: NationId,
  pt: GeoPoint,
): boolean {
  if (areAtFullWar(state, actorId, territoryOwnerId)) return true;
  if (areInHostilities(state, actorId, territoryOwnerId)) {
    const staticChains = getStaticBorderConflictChains(state, actorId, territoryOwnerId);
    if (isWithinKmOfChains(pt, staticChains, BORDER_SKIRMISH_MAX_DEPTH_KM)) {
      return true;
    }
    if (isPointInPreHostilitiesOccupiedZone(state, actorId, territoryOwnerId, pt)) {
      return true;
    }
    // Check if a formal co-belligerent ally ALSO fighting `territoryOwnerId` shares a border at `pt`
    const actorNat = state.nations[actorId];
    if (actorNat) {
      for (const [allyId, edge] of Object.entries(actorNat.relations)) {
        if (edge.stance !== "ALLY" || !areHostileOrAtWar(state, allyId, territoryOwnerId)) {
          continue;
        }
        const allyChains = getStaticBorderConflictChains(state, allyId, territoryOwnerId);
        if (isWithinKmOfChains(pt, allyChains, BORDER_SKIRMISH_MAX_DEPTH_KM)) {
          return true;
        }
      }
    }
    return false;
  }
  return false;
}

export function checkEscalateToTotalWar(
  state: GameState,
  actorId: NationId,
  targetId: NationId,
): { ok: boolean; daysLeft: number; reason?: string } {
  if (actorId === targetId) return { ok: false, daysLeft: 0, reason: "Same nation" };
  if (areAtFullWar(state, actorId, targetId)) {
    return { ok: false, daysLeft: 0, reason: "Already at war" };
  }
  const e1 = state.nations[actorId]?.relations[targetId];
  const e2 = state.nations[targetId]?.relations[actorId];
  const truceRem = Math.max(0, Math.max(e1?.truceUntilTick ?? 0, e2?.truceUntilTick ?? 0) - state.tick);
  if (truceRem > 0) {
    return { ok: false, daysLeft: Math.ceil(truceRem / 8), reason: "Active truce" };
  }
  if (!areInHostilities(state, actorId, targetId)) {
    return { ok: false, daysLeft: HOSTILITIES_ESCALATION_MIN_DAYS, reason: "Start Hostilities first" };
  }
  const startedDay = Math.min(
    e1?.conflictStartedDay ?? state.day,
    e2?.conflictStartedDay ?? state.day,
  );
  const elapsed = Math.max(0, state.day - startedDay);
  if (elapsed < HOSTILITIES_ESCALATION_MIN_DAYS) {
    const rem = Math.max(1, Math.ceil(HOSTILITIES_ESCALATION_MIN_DAYS - elapsed));
    return { ok: false, daysLeft: rem, reason: `Hostilities (${rem}d to escalate)` };
  }
  return { ok: true, daysLeft: 0 };
}

// ============================================================================
// 3. NUCLEAR-ONLY CLICKABLE DEFCON SYSTEM
// ============================================================================

export function hasNuclearArsenal(nation: NationState | undefined): boolean {
  return Boolean(nation && nation.alive && nation.nuclearWarheads > 0);
}

export function isNuclearExchangeActive(state: GameState): boolean {
  if (
    state.worldFlags.nuclear_release ||
    state.worldFlags.nuclear_used ||
    state.worldFlags.defcon_locked_1
  ) {
    return true;
  }
  for (const imp of state.impacts) {
    if (imp.kind === "NUCLEAR_HIT") return true;
  }
  for (const s of Object.values(state.strikes)) {
    if (s.warhead === "NUCLEAR") return true;
  }
  return false;
}

export function getNationDefcon(nation: NationState | undefined): 1 | 2 | 3 | 4 | 5 {
  if (!hasNuclearArsenal(nation)) return 5;
  return nation!.defcon ?? 4;
}

export function getWorldHighestNuclearDefcon(
  state: GameState,
  excludeNationId?: NationId,
): 1 | 2 | 3 | 4 | 5 {
  if (isNuclearExchangeActive(state)) return 1;
  let best: 1 | 2 | 3 | 4 | 5 = 5;
  let foundNuclear = false;
  for (const nat of Object.values(state.nations)) {
    if (!hasNuclearArsenal(nat) || nat.id === excludeNationId) continue;
    foundNuclear = true;
    const lv = nat.defcon ?? 4;
    if (lv < best) best = lv;
  }
  return foundNuclear ? best : 4;
}

export function getNationWarLossStatus(
  state: GameState,
  nationId: NationId,
): {
  inConflict: boolean;
  inFullWar: boolean;
  losingWar: boolean;
  severelyLosingWar: boolean;
  coreHeldRatio: number;
  lostCoreCities: number;
} {
  const nat = state.nations[nationId];
  if (!nat?.alive) {
    return {
      inConflict: false,
      inFullWar: false,
      losingWar: false,
      severelyLosingWar: false,
      coreHeldRatio: 1,
      lostCoreCities: 0,
    };
  }

  let inFullWar = false;
  let inConflict = false;
  for (const other of Object.values(state.nations)) {
    if (!other.alive || other.id === nationId) continue;
    if (areAtFullWar(state, nationId, other.id)) {
      inFullWar = true;
      inConflict = true;
      break;
    }
    if (areInHostilities(state, nationId, other.id)) {
      inConflict = true;
    }
  }

  let totalVp = 0;
  let heldVp = 0;
  let lostCoreCities = 0;
  let capitalLostOrBesieged = false;

  for (const seed of WORLD_CITIES) {
    if (seed.countryId !== nationId) continue;
    const live = state.cities[seed.id];
    const vp = live ? live.vp : seed.vp;
    totalVp += vp;
    const ctrl = live ? live.controllerId : seed.countryId;
    if (ctrl === nationId || areAlliedOrPartner(state, nationId, ctrl)) {
      heldVp += vp;
      if (live?.isCapital && live.siegeProgress >= 0.45) {
        capitalLostOrBesieged = true;
      }
    } else if (areHostileOrAtWar(state, nationId, ctrl)) {
      lostCoreCities += 1;
      if (seed.isCapital) capitalLostOrBesieged = true;
    }
  }

  const vpRatio = totalVp > 0 ? heldVp / totalVp : 1;
  let landRatio = vpRatio;
  const grid = state.occupationGrids[nationId];
  if (grid && grid.landMask.length > 0) {
    const { cellShare } = getGridLines(grid);
    let totalLand = 0;
    let heldLand = 0;
    for (let i = 0; i < grid.landMask.length; i++) {
      if (grid.landMask[i] !== 1) continue;
      const share = cellShare?.[i] ?? 1;
      totalLand += share;
      let bestFaction: NationId = nationId;
      let bestW = -1;
      for (const f of grid.factions) {
        const w = grid.weights[f]?.[i] ?? 0;
        if (w > bestW) {
          bestW = w;
          bestFaction = f;
        }
      }
      if (bestFaction === nationId || areAlliedOrPartner(state, nationId, bestFaction)) {
        heldLand += share;
      }
    }
    if (totalLand > 0) landRatio = heldLand / totalLand;
  }

  const coreHeldRatio = 0.6 * vpRatio + 0.4 * landRatio;
  const losingWar =
    inConflict &&
    (lostCoreCities >= 1 || coreHeldRatio <= 0.92 || (inFullWar && nat.warExhaustion >= 50 && coreHeldRatio < 0.98));
  const severelyLosingWar =
    inConflict &&
    (coreHeldRatio <= 0.72 || lostCoreCities >= 2 || capitalLostOrBesieged);

  return {
    inConflict,
    inFullWar,
    losingWar,
    severelyLosingWar,
    coreHeldRatio,
    lostCoreCities,
  };
}

export function checkNationDefconEligibility(
  state: GameState,
  nationId: NationId,
  targetLevel: 1 | 2 | 3 | 4 | 5,
): { ok: boolean; reason?: string } {
  const nat = state.nations[nationId];
  if (!hasNuclearArsenal(nat)) {
    return { ok: false, reason: "Requires Nuclear Arsenal" };
  }
  const worldPeersBest = getWorldHighestNuclearDefcon(state, nationId);
  const loss = getNationWarLossStatus(state, nationId);

  if (targetLevel === 5) {
    if (loss.inConflict) return { ok: false, reason: "In Active Conflict" };
    return { ok: true };
  }
  if (targetLevel === 4) {
    return { ok: true };
  }
  if (targetLevel === 3) {
    if (loss.inConflict || worldPeersBest <= 3) return { ok: true };
    return { ok: false, reason: "Requires Active Conflict or World DEFCON ≤ 3" };
  }
  if (targetLevel === 2) {
    if (loss.losingWar || worldPeersBest <= 2) return { ok: true };
    return { ok: false, reason: "Requires Losing War or World DEFCON ≤ 2" };
  }
  // targetLevel === 1
  if (loss.severelyLosingWar || worldPeersBest === 1 || isNuclearExchangeActive(state)) {
    return { ok: true };
  }
  return { ok: false, reason: "Requires Severe Homeland Loss or World DEFCON 1" };
}

export function canActorLaunchNuclear(
  state: GameState,
  nationId: NationId,
): { ok: boolean; reason?: string } {
  const nat = state.nations[nationId];
  if (!hasNuclearArsenal(nat)) {
    return { ok: false, reason: "No Nuclear Warheads" };
  }
  const loss = getNationWarLossStatus(state, nationId);
  if (!loss.inConflict) {
    return { ok: false, reason: "Not in Conflict" };
  }
  if (getNationDefcon(nat) !== 1 && !isNuclearExchangeActive(state)) {
    const def1Check = checkNationDefconEligibility(state, nationId, 1);
    return {
      ok: false,
      reason: def1Check.ok ? "Switch to DEFCON 1 First" : (def1Check.reason ?? "Requires DEFCON 1"),
    };
  }
  return { ok: true };
}

// ============================================================================
// 4. UNIFIED CYBER OP ELIGIBILITY & DIPLOMATIC PROPOSAL ACCEPTANCE
// ============================================================================

export function checkStrategicCyberOpEligibility(
  state: GameState,
  actorId: NationId,
  targetId: NationId | undefined,
  op: StrategicCyberOpId,
): { ok: boolean; costBw: number; cdDays: number; reason: string } {
  const costBw = op === "SIPHON_FUNDS" ? 30 : op === "STUXNET_SABOTAGE" ? 40 : 50;
  const actor = state.nations[actorId];
  const target = targetId ? state.nations[targetId] : undefined;
  if (!actor?.alive || !target?.alive || actor.id === target.id) {
    return { ok: false, costBw, cdDays: 0, reason: "No Target" };
  }

  const cdTicks = Math.max(0, (actor.cyberCooldowns[op] ?? 0) - state.tick);
  const cdDays = Math.ceil(cdTicks / 8);
  if (op === "STUXNET_SABOTAGE" && !actor.researchedTechs.includes("CYBER_T2")) {
    return { ok: false, costBw, cdDays, reason: "Req Radar T2" };
  }
  if (op === "ASAT_STRIKE" && !actor.researchedTechs.includes("CYBER_T3")) {
    return { ok: false, costBw, cdDays, reason: "Req Radar T3" };
  }
  if (cdTicks > 0) {
    return { ok: false, costBw, cdDays, reason: `CD ${cdDays}d` };
  }
  if (areAlliedOrPartner(state, actorId, target.id)) {
    return {
      ok: false,
      costBw,
      cdDays: 0,
      reason: isFormalAlly(state, actorId, target.id) ? "Allied" : "Partner",
    };
  }
  if (op === "SIPHON_FUNDS" && target.researchedTechs.includes("CYBER_T4")) {
    return { ok: false, costBw, cdDays: 0, reason: "Firewall T4" };
  }
  if (op === "ASAT_STRIKE") {
    if (!areHostileOrAtWar(state, actorId, target.id)) {
      return { ok: false, costBw, cdDays: 0, reason: "Hostile Only" };
    }
    const sats =
      (target.satellites?.ISR ?? 0) +
      (target.satellites?.GPS ?? 0) +
      (target.satellites?.SBIRS ?? 0);
    if (sats <= 0) {
      return { ok: false, costBw, cdDays: 0, reason: "0 Enemy Sats" };
    }
  }
  if (Math.floor(actor.cyberBandwidth) < costBw) {
    return { ok: false, costBw, cdDays: 0, reason: `Need ${costBw}⚡` };
  }
  return {
    ok: true,
    costBw,
    cdDays: 0,
    reason:
      op === "SIPHON_FUNDS"
        ? "Steal $12-45B"
        : op === "STUXNET_SABOTAGE"
          ? "-55% Builds 45d"
          : "Kill Orbit Sat",
  };
}

export function getNationInfamy(nation: NationState | undefined, currentDay: number): number {
  if (!nation) return 0;
  const f = nation.flags.world_infamy;
  if (!f || typeof f.value !== "number") return 0;
  const elapsed = Math.max(0, currentDay - f.setOnDay);
  return Math.max(0, Math.round(f.value - elapsed * 0.15));
}

export function evaluateDiploProposalAcceptance(
  state: GameState,
  actorId: NationId,
  targetId: NationId,
  kind: "ALLY" | "TRADE_PACT",
  wanted?: ResourceKey,
): { accept: boolean; score: number; reason: string } {
  const actor = state.nations[actorId];
  const target = state.nations[targetId];
  if (!actor?.alive || !target?.alive || actorId === targetId) {
    return { accept: false, score: -99, reason: "Invalid" };
  }
  if (areHostileOrAtWar(state, actorId, targetId)) {
    return { accept: false, score: -99, reason: "In Conflict" };
  }
  const eActor = actor.relations[targetId];
  const eTarget = target.relations[actorId];
  if (
    eActor?.stance === "SANCTIONED_EMBARGOED" ||
    eTarget?.stance === "SANCTIONED_EMBARGOED"
  ) {
    return { accept: false, score: -80, reason: "Sanctioned" };
  }

  const breakFlag = target.flags[`left_ally_${actorId}`] ?? actor.flags[`left_ally_${targetId}`];
  if (
    kind === "ALLY" &&
    breakFlag &&
    (breakFlag.expiresOnDay === undefined || state.day < breakFlag.expiresOnDay)
  ) {
    return { accept: false, score: -60, reason: "Recent Split" };
  }

  const baseAlignGap = Math.abs((actor.alignX || 0) - (target.alignX || 0));
  const defaultRel = Math.round(clamp(38 - baseAlignGap * 0.42, -55, 60));
  const opinion = Math.round(eTarget?.relation ?? eActor?.relation ?? defaultRel);
  const opStr = opinion >= 0 ? `+${opinion}` : `${opinion}`;
  const infamy = getNationInfamy(actor, state.day);

  if (kind === "ALLY") {
    if (isFormalAlly(state, actorId, targetId)) {
      return { accept: false, score: 0, reason: "Already Allied" };
    }
    if ((eActor?.truceUntilTick ?? 0) > state.tick || (eTarget?.truceUntilTick ?? 0) > state.tick) {
      return { accept: false, score: -50, reason: "Active Truce" };
    }
    if (actor.occupations[targetId] || target.occupations[actorId]) {
      return { accept: false, score: -75, reason: "Occupied Land" };
    }

    let sharedFoeBonus = 0;
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === actorId || other.id === targetId) continue;
      if (areHostileOrAtWar(state, actorId, other.id) && areHostileOrAtWar(state, targetId, other.id)) {
        sharedFoeBonus = 32;
        break;
      }
    }

    const score = Math.round(opinion - baseAlignGap * 0.35 - infamy * 0.75 + sharedFoeBonus);
    if (baseAlignGap > 75 && sharedFoeBonus === 0) {
      return { accept: false, score, reason: "Rival Bloc" };
    }
    if (score < 18) {
      return {
        accept: false,
        score,
        reason: infamy >= 20 ? `Infamy (${infamy})` : `Need +25 (${opStr})`,
      };
    }
    return { accept: true, score, reason: `Opinion ${opStr}` };
  }

  // TRADE_PACT
  const score = Math.round(opinion - baseAlignGap * 0.18 - infamy * 0.45 + 14);
  if (score < 8) {
    return {
      accept: false,
      score,
      reason: infamy >= 20 ? `Infamy (${infamy})` : `Need +10 (${opStr})`,
    };
  }
  const quote = quoteTradeDeal(state, actorId, targetId, wanted);
  if (!quote.ok) return { accept: false, score, reason: quote.reason };
  return { accept: true, score, reason: `Opinion ${opStr}` };
}

// ============================================================================
// 5. BILATERAL CEASEFIRE & PEACE ACCEPTANCE / REJECTION EVALUATION
// ============================================================================

export function computeOccupiedTerritoryShare(
  state: GameState,
  hostCountryId: NationId,
  occupierId: NationId,
): number {
  if (hostCountryId === occupierId) return 0;

  let totalVp = 0;
  let occVp = 0;
  for (const city of Object.values(state.cities)) {
    if (city.countryId !== hostCountryId) continue;
    totalVp += city.vp;
    if (city.controllerId === occupierId) {
      occVp += city.vp;
    }
  }
  const vpShare = totalVp > 0 ? occVp / totalVp : 0;

  let landShare = 0;
  const grid = state.occupationGrids[hostCountryId];
  if (grid && grid.landMask.length > 0 && grid.weights[occupierId]) {
    const occW = grid.weights[occupierId];
    const { cellShare } = getGridLines(grid);
    let totalLand = 0;
    let occLand = 0;
    for (let i = 0; i < grid.landMask.length; i++) {
      if (grid.landMask[i] !== 1) continue;
      const share = cellShare?.[i] ?? 1;
      totalLand += share;
      const w = occW[i] ?? 0;
      if (w < 0.38) continue;
      let bestW = w;
      for (let f = 0; f < grid.factions.length; f++) {
        const fw = grid.weights[grid.factions[f]]?.[i] ?? 0;
        if (fw > bestW) {
          bestW = fw;
          break;
        }
      }
      if (bestW === w) occLand += share;
    }
    if (totalLand > 0) {
      landShare = occLand / totalLand;
    }
  }

  // Also count active ground maneuver divisions physically standing inside `hostCountryId`'s borders
  let groundDivsInside = 0;
  const hostGeom = COUNTRY_GEOM_BY_ID[hostCountryId];
  if (hostGeom) {
    const [minLon, minLat, maxLon, maxLat] = hostGeom.bbox;
    const spans = maxLon - minLon > 300;
    for (const u of Object.values(state.units)) {
      if (
        u.hp <= 0 ||
        u.atSea ||
        u.nationId !== occupierId ||
        (u.type !== "MECH_ARMOR" && u.type !== "SPEC_OPS")
      ) {
        continue;
      }
      if (u.pos.lat < minLat - 0.1 || u.pos.lat > maxLat + 0.1) continue;
      if (!spans && (u.pos.lon < minLon - 0.1 || u.pos.lon > maxLon + 0.1)) continue;
      if (pointInMultiPolygon(u.pos.lon, u.pos.lat, hostGeom.polygons)) {
        groundDivsInside += 1;
      }
    }
  }

  const unitFootprintShare = groundDivsInside > 0 ? Math.min(0.06, groundDivsInside * 0.015) : 0;
  const effectiveLand = Math.max(landShare, unitFootprintShare);
  return clamp(Math.max(vpShare, effectiveLand) * 0.65 + (0.5 * vpShare + 0.5 * effectiveLand) * 0.35, 0, 1);
}

/** Fighting strength of every nation's units, for `computeCeasefireMilitaryPower`. */
export function sumUnitPower(state: GameState): ReadonlyMap<NationId, number> {
  const unitPowerByNation = new Map<NationId, number>();
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0 || u.isInsurgent) continue;
    const bp = UNIT_BLUEPRINTS[u.type];
    if (!bp) continue;
    const hpScale = 0.4 + 0.6 * clamp(u.hp / Math.max(1, u.maxHp), 0, 1);
    const power = (bp.costMilIC * 1.8 + (bp.attack + bp.defense) * 0.5) * hpScale;
    unitPowerByNation.set(u.nationId, (unitPowerByNation.get(u.nationId) ?? 0) + power);
  }
  return unitPowerByNation;
}

export function computeCeasefireMilitaryPower(
  state: GameState,
  nationId: NationId,
  againstEnemyId?: NationId,
  unitPowerByNation = sumUnitPower(state),
): number {
  const nation = state.nations[nationId];
  if (!nation?.alive) return 1;

  const singleNationPower = (nat: NationState): number => {
    const unitPower = unitPowerByNation.get(nat.id) ?? 0;
    const reg = nat.regional;
    const regPower = reg
      ? reg.DRONES * 12 + reg.PLANES * 22 + reg.AIR_DEFENSE * 18 + reg.SRBM * 24
      : 0;
    const econMilPower = nat.gdpB * (0.035 + nat.milSpendShare * 1.4) + nat.dailyMilIC * 8;
    const credScale = clamp(0.75 + nat.credibility * 0.25, 0.6, 1.15);
    const nukeScale = 1 + Math.min(0.45, nat.nuclearWarheads * 0.0005);
    return Math.max(5, (econMilPower + unitPower + regPower) * credScale * nukeScale);
  };

  let total = singleNationPower(nation);
  if (againstEnemyId) {
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === nationId || other.id === againstEnemyId) continue;
      if (isFormalAlly(state, nationId, other.id) && areHostileOrAtWar(state, other.id, againstEnemyId)) {
        total += singleNationPower(other) * 0.45;
      }
    }
  }
  return total;
}

export function evaluateCeasefireAcceptance(
  state: GameState,
  proposerId: NationId,
  receiverId: NationId,
  terms: CeasefireTerms,
): { accept: boolean; score: number; reason: string; rejectionDetail: string } {
  const proposer = state.nations[proposerId];
  const receiver = state.nations[receiverId];
  if (!proposer?.alive || !receiver?.alive || proposerId === receiverId) {
    return {
      accept: false,
      score: -99,
      reason: "Invalid",
      rejectionDetail: "No valid counterparty for ceasefire talks.",
    };
  }
  if (!areHostileOrAtWar(state, proposerId, receiverId)) {
    return {
      accept: false,
      score: -99,
      reason: "At Peace",
      rejectionDetail: "No active hostilities to cease.",
    };
  }

  const rejFlag = proposer.flags[`cf_rej_${receiverId}_${terms}`];
  if (rejFlag?.value && rejFlag.expiresOnDay !== undefined && state.day < rejFlag.expiresOnDay) {
    const rem = Math.max(1, Math.ceil(rejFlag.expiresOnDay - state.day));
    return {
      accept: false,
      score: -40,
      reason: `Wait ${rem}d`,
      rejectionDetail: `${receiver.name} recently rejected these terms (${rem}d before re-sending).`,
    };
  }

  const proposerPower = computeCeasefireMilitaryPower(state, proposerId, receiverId);
  const receiverPower = computeCeasefireMilitaryPower(state, receiverId, proposerId);
  const proposerHoldsOfReceiver = computeOccupiedTerritoryShare(state, receiverId, proposerId);
  const receiverHoldsOfProposer = computeOccupiedTerritoryShare(state, proposerId, receiverId);

  const isFullWar = areAtFullWar(state, proposerId, receiverId);
  const e1 = proposer.relations[receiverId];
  const e2 = receiver.relations[proposerId];
  const startedDay = Math.min(
    e1?.conflictStartedDay ?? state.day,
    e2?.conflictStartedDay ?? state.day,
  );
  const conflictDays = isFullWar
    ? Math.max(15, state.day - startedDay)
    : Math.max(0, state.day - startedDay);

  const recExhaust = receiver.warExhaustion;
  const recLowStab = Math.max(0, 42 - receiver.stability) * 1.1;
  let receiverCapThreatened = false;
  for (const city of Object.values(state.cities)) {
    if (city.countryId === receiverId && city.isCapital) {
      if (city.controllerId !== receiverId || city.siegeProgress >= 0.35) {
        receiverCapThreatened = true;
      }
      break;
    }
  }

  if (terms === "RETAIN_GAINS") {
    // 1. Proposer occupies Receiver's homeland and demands to KEEP that captured land!
    if (proposerHoldsOfReceiver > 0.004) {
      const pride = receiver.isMajor || receiver.nuclearWarheads > 0 ? 38 : 22;
      const landResist = Math.min(36, proposerHoldsOfReceiver * 140);
      const reserveAdv =
        receiverPower > proposerPower
          ? Math.min(58, (receiverPower / Math.max(5, proposerPower) - 1) * 28)
          : 0;
      const resistance = pride + landResist + reserveAdv;

      const proposerDom =
        proposerPower > receiverPower * 1.35
          ? Math.min(52, (proposerPower / Math.max(5, receiverPower) - 1.2) * 18)
          : 0;
      const pressure =
        proposerDom +
        recExhaust * 1.15 +
        recLowStab +
        (receiverCapThreatened ? 38 : 0) +
        Math.min(12, conflictDays * 0.3);

      const score = Math.round(pressure - resistance);
      if (score < 10) {
        return {
          accept: false,
          score,
          reason: receiverPower >= proposerPower * 0.85 ? "Stronger Reserves" : "Won't Cede Land",
          rejectionDetail: `${receiver.name} refuses to surrender occupied territory, warning that its military reserves will regroup and crush our incursion.`,
        };
      }
      return {
        accept: true,
        score,
        reason: recExhaust >= 35 ? "War Exhaustion" : "Outmatched",
        rejectionDetail: "",
      };
    }

    // 2. Proposer holds NO Receiver land, while Receiver holds Proposer's land (freezing Receiver's gains)
    if (receiverHoldsOfProposer > 0.01) {
      if (receiverPower > proposerPower * 1.9 && recExhaust < 20) {
        return {
          accept: false,
          score: -18,
          reason: "Pressing Offensive",
          rejectionDetail: `${receiver.name} rejects an armistice while holding military superiority and pressing its offensive.`,
        };
      }
      return {
        accept: true,
        score: 24,
        reason: "Locks In Gains",
        rejectionDetail: "",
      };
    }

    // 3. Neither side holds significant territory
    if (receiverPower > proposerPower * 1.9 && recExhaust < 18 && conflictDays < 24) {
      return {
        accept: false,
        score: -14,
        reason: "Superior Forces",
        rejectionDetail: `${receiver.name} refuses to halt operations while holding superior unbloodied forces.`,
      };
    }
    return {
      accept: true,
      score: 18,
      reason: "Mutual Stand-Down",
      rejectionDetail: "",
    };
  }

  // terms === "RESTORE_BORDERS" (Mutual withdrawal back to original sovereign borders)
  // 1. Receiver does NOT occupy Proposer's homeland (e.g. Proposer occupied Receiver's border and offers to withdraw!)
  if (receiverHoldsOfProposer <= 0.005) {
    if (proposerHoldsOfReceiver > 0.004 && !isFullWar) {
      return {
        accept: true,
        score: 32,
        reason: "Recovers Land",
        rejectionDetail: "",
      };
    }
    if (receiverPower > proposerPower * 2.1 && recExhaust < 16 && isFullWar) {
      return {
        accept: false,
        score: -15,
        reason: "Pressing War",
        rejectionDetail: `${receiver.name} rejects a status-quo truce while advancing with superior forces.`,
      };
    }
    return {
      accept: true,
      score: 22,
      reason: proposerHoldsOfReceiver > 0.004 ? "Recovers Land" : "Status Quo",
      rejectionDetail: "",
    };
  }

  // 2. Receiver CURRENTLY occupies Proposer's land (e.g. Russia holding Crimea & Donbas) and is asked to vacate it!
  const gainResist =
    24 +
    Math.min(35, receiverHoldsOfProposer * 120) +
    (receiverPower > proposerPower
      ? Math.min(42, (receiverPower / Math.max(5, proposerPower) - 1) * 20)
      : 0);
  const counterGain = Math.min(45, proposerHoldsOfReceiver * 160);
  const strengthParity =
    proposerPower >= receiverPower * 0.8
      ? Math.min(38, (proposerPower / Math.max(5, receiverPower)) * 24)
      : 0;
  const fatigue = recExhaust * 1.35 + recLowStab + (receiverCapThreatened ? 42 : 0);
  const score = Math.round(counterGain + strengthParity + fatigue - gainResist);

  if (score < 8) {
    return {
      accept: false,
      score,
      reason: "Holds Occupied Land",
      rejectionDetail: `${receiver.name} refuses to vacate occupied territories while its armed forces hold the upper hand.`,
    };
  }
  return {
    accept: true,
    score,
    reason: recExhaust >= 35 ? "War Exhaustion" : "Forced Back",
    rejectionDetail: "",
  };
}
