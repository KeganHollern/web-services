// Renderer-agnostic spherical coordinate math (S^2 great-circle / slerp / geodesic domes)
// Works identically for 2D Canvas projections today and 3D Three.js Globe meshes tomorrow.

import type { GeoPoint } from "./types";

export const EARTH_RADIUS_KM = 6371;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

export function normalizeLon(lon: number): number {
  let x = ((lon + 180) % 360 + 360) % 360 - 180;
  if (x === -180 && lon > 0) x = 180;
  return x;
}

export function clampLat(lat: number): number {
  return Math.max(-85, Math.min(85, lat));
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/** Shortest signed longitude delta from lonA to lonB in [-180, 180]. */
export function deltaLon(lonA: number, lonB: number): number {
  return normalizeLon(lonB - lonA);
}

/** Great-circle Haversine distance in km. */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const lat1 = a.lat * DEG2RAD;
  const lat2 = b.lat * DEG2RAD;
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = deltaLon(a.lon, b.lon) * DEG2RAD;

  const sinLat = Math.sin(dLat * 0.5);
  const sinLon = Math.sin(dLon * 0.5);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Fast local tangent-plane distance approximation in km (for tight kernel loops). */
export function fastTangentKm(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5) * DEG2RAD);
  const dx = deltaLon(lon1, lon2) * cosLat * 111.32;
  const dy = (lat2 - lat1) * 111.32;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Initial great-circle bearing in radians (0 = North, +PI/2 = East). */
export function bearingRad(from: GeoPoint, to: GeoPoint): number {
  const lat1 = from.lat * DEG2RAD;
  const lat2 = to.lat * DEG2RAD;
  const dLon = deltaLon(from.lon, to.lon) * DEG2RAD;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return Math.atan2(y, x);
}

export function geoToVec3(p: GeoPoint): [number, number, number] {
  const lat = p.lat * DEG2RAD;
  const lon = p.lon * DEG2RAD;
  const cl = Math.cos(lat);
  return [cl * Math.cos(lon), cl * Math.sin(lon), Math.sin(lat)];
}

export function vec3ToGeo(x: number, y: number, z: number, altKm = 0): GeoPoint {
  const len = Math.hypot(x, y, z) || 1;
  const nx = x / len;
  const ny = y / len;
  const nz = z / len;
  return {
    lon: normalizeLon(Math.atan2(ny, nx) * RAD2DEG),
    lat: clampLat(Math.asin(clamp(nz, -1, 1)) * RAD2DEG),
    altKm,
  };
}

/** Spherical linear interpolation along the shortest great-circle arc on S^2, with optional parabolic altitude. */
export function slerpGeo(a: GeoPoint, b: GeoPoint, t: number, apogeeKm = 0): GeoPoint {
  const tt = clamp(t, 0, 1);
  const [ax, ay, az] = geoToVec3(a);
  const [bx, by, bz] = geoToVec3(b);
  const dot = clamp(ax * bx + ay * by + az * bz, -1, 1);
  const omega = Math.acos(dot);
  const alt = apogeeKm > 0 ? 4 * apogeeKm * tt * (1 - tt) : 0;

  if (omega < 1e-5) {
    return {
      lon: normalizeLon(a.lon + deltaLon(a.lon, b.lon) * tt),
      lat: clampLat(a.lat + (b.lat - a.lat) * tt),
      altKm: alt,
    };
  }
  const sinOmega = Math.sin(omega);
  const wA = Math.sin((1 - tt) * omega) / sinOmega;
  const wB = Math.sin(tt * omega) / sinOmega;
  return vec3ToGeo(wA * ax + wB * bx, wA * ay + wB * by, wA * az + wB * bz, alt);
}

/** Step from `current` toward `target` by `stepKm` along the great circle. */
export function stepTowardGeo(current: GeoPoint, target: GeoPoint, stepKm: number): { pos: GeoPoint; arrived: boolean } {
  const dist = haversineKm(current, target);
  if (dist <= stepKm || dist < 0.5) {
    return { pos: { lon: target.lon, lat: target.lat, altKm: target.altKm ?? 0 }, arrived: true };
  }
  return { pos: slerpGeo(current, target, stepKm / dist), arrived: false };
}

/** Destination point given start, bearingRad (0 = North, PI/2 = East), and distance in km. */
export function destinationGeo(origin: GeoPoint, brngRad: number, distKm: number): GeoPoint {
  const ang = distKm / EARTH_RADIUS_KM;
  const lat1 = origin.lat * DEG2RAD;
  const lon1 = origin.lon * DEG2RAD;

  const sinLat1 = Math.sin(lat1);
  const cosLat1 = Math.cos(lat1);
  const sinAng = Math.sin(ang);
  const cosAng = Math.cos(ang);

  const sinLat2 = sinLat1 * cosAng + cosLat1 * sinAng * Math.cos(brngRad);
  const lat2 = Math.asin(clamp(sinLat2, -1, 1));
  const y = Math.sin(brngRad) * sinAng * cosLat1;
  const x = cosAng - sinLat1 * sinLat2;
  const lon2 = lon1 + Math.atan2(y, x);

  return {
    lon: normalizeLon(lon2 * RAD2DEG),
    lat: clampLat(lat2 * RAD2DEG),
  };
}

/** Generates a true spherical geodesic circle (accounts for polar latitude stretching!). */
export function geodesicCircle(center: GeoPoint, radiusKm: number, segments = 48): GeoPoint[] {
  const pts: GeoPoint[] = [];
  for (let i = 0; i <= segments; i++) {
    const brng = (i / segments) * Math.PI * 2;
    pts.push(destinationGeo(center, brng, radiusKm));
  }
  return pts;
}

/** Splits a GeoPoint polyline whenever consecutive points jump across the +-180 antimeridian. */
export function splitAntimeridian(points: readonly GeoPoint[]): GeoPoint[][] {
  if (points.length === 0) return [];
  const segments: GeoPoint[][] = [[points[0]]];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    if (Math.abs(curr.lon - prev.lon) > 180) {
      segments.push([curr]);
    } else {
      segments[segments.length - 1].push(curr);
    }
  }
  return segments;
}

type MultiPolygon = readonly (readonly (readonly (readonly [number, number])[])[])[];

/** The edges of one ring that pass through a band of latitude, as flat `[xi, yi, xj, yj, ...]` runs. */
interface BandedRing {
  readonly polygon: number;
  readonly isHole: boolean;
  readonly edges: number[];
}

const BANDS_PER_DEG = 4;
const bandsByShape = new WeakMap<MultiPolygon, Map<number, BandedRing[]>>();

function sortIntoBands(polygons: MultiPolygon): Map<number, BandedRing[]> {
  const bands = new Map<number, BandedRing[]>();
  polygons.forEach((rings, polygon) => {
    rings.forEach((ring, ringIndex) => {
      const inBand = new Map<number, BandedRing>();
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        // Skip antimeridian wrap edges, and level ones, which a point can never be left or right of
        if (Math.abs(xi - xj) > 180 || yi === yj) continue;
        const last = Math.floor(Math.max(yi, yj) * BANDS_PER_DEG);
        for (let band = Math.floor(Math.min(yi, yj) * BANDS_PER_DEG); band <= last; band++) {
          let banded = inBand.get(band);
          if (!banded) {
            banded = { polygon, isHole: ringIndex > 0, edges: [] };
            inBand.set(band, banded);
            const list = bands.get(band);
            if (list) list.push(banded);
            else bands.set(band, [banded]);
          }
          banded.edges.push(xi, yi, xj, yj);
        }
      }
    });
  });
  return bands;
}

/**
 * Point-in-MultiPolygon check (outer ring inside && not in any hole ring). Outlines have thousands of points, so they are
 * sorted by latitude the first time, and only the edges level with the point are looked at. `polygons` must never change.
 */
export function pointInMultiPolygon(lon: number, lat: number, polygons: MultiPolygon): boolean {
  let bands = bandsByShape.get(polygons);
  if (!bands) {
    bands = sortIntoBands(polygons);
    bandsByShape.set(polygons, bands);
  }
  const rings = bands.get(Math.floor(lat * BANDS_PER_DEG));
  if (!rings) return false;
  let inPolygon = -1;
  for (const { polygon, isHole, edges } of rings) {
    if (inPolygon >= 0 && polygon !== inPolygon) return true;
    if (isHole && inPolygon < 0) continue;
    let inside = false;
    for (let k = 0; k < edges.length; k += 4) {
      const yi = edges[k + 1];
      const yj = edges[k + 3];
      if (yi > lat === yj > lat) continue;
      const xi = edges[k];
      if (lon < ((edges[k + 2] - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
    }
    if (inside) inPolygon = isHole ? -1 : polygon;
  }
  return inPolygon >= 0;
}
