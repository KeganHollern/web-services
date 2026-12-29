// Global Land & Ocean Spherical Navigation Grid + Border Permission Enforcement
// Ensures:
// 1) Land units ONLY travel on land (routing smoothly around bays, seas, and neutral countries).
// 2) Naval units (boats & submarines) ONLY travel on ocean water (routing around continents & through real straits).
// 3) Military units CANNOT leave sovereign borders unless actively at war with the destination territory.

import { UNIT_BLUEPRINTS, WORLD_COUNTRIES } from "../data/scenario-2024";
import {
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  canEnterHostileLandAtPoint,
  canLaunchAttackFromHost,
  getBaseTerritorySovereign,
  isFormalAlly,
  isTerritoryControlledByEmpire,
  registerLandLookups,
} from "./conflict";
import { clamp, clampLat, haversineKm, normalizeLon, pointInMultiPolygon, slerpGeo } from "./geo";
import { LandReach } from "./land-reach";
import { getStableStretch, StretchArrays, withStableBorders, type StableStretch } from "./stable-borders";
import type { GameState, GeoPoint, NationId, SerializedOccupationGrid } from "./types";

const GRID_STEP_DEG = 0.5;
const MIN_LAT = -65;
const MAX_LAT = 82;
const COLS = Math.round(360 / GRID_STEP_DEG); // 720
const ROWS = Math.round((MAX_LAT - MIN_LAT) / GRID_STEP_DEG); // 294
const TOTAL_CELLS = COLS * ROWS; // 211,680

interface NavGridData {
  /** -1 = Ocean water; >= 0 = index into WORLD_COUNTRIES */
  readonly ownerIdx: Int16Array;
  /** True if cell is ocean water (including carved narrow navigable straits like Suez/Panama/Gibraltar/Bosporus) */
  readonly oceanPassable: Uint8Array;
  /** True if cell is land (including narrow isthmus bridges like Sinai/Panama/Crimea/Istanbul) */
  readonly landPassable: Uint8Array;
  /** Connected ocean basin ID (>= 0 for oceanPassable cells; -1 otherwise) — separates World Ocean from Caspian/Great Lakes! */
  readonly oceanBasinId: Int16Array;
  /** Connected landmass ID (>= 0 for landPassable cells; -1 otherwise) — separates continents & islands in O(1)! */
  readonly landmassId: Int16Array;
  /** Guaranteed valid polygon-interior anchor point per country index (handles tiny islands & microstates) */
  readonly countryAnchorPoint: ReadonlyArray<GeoPoint>;
  /** 1 if any coastline or international polygon edge passes through/near this cell; 0 = 100% pure interior/open ocean! */
  readonly isBoundaryCell: Uint8Array;
  /** `isBoundaryCell` grown by one cell: anywhere else, the nearest coast or border is at least a full cell away */
  readonly isNearBoundary: Uint8Array;
  /** Every coastline and border line touching a cell, as flat `[lon0, lat0, lon1, lat1, ...]` runs */
  readonly borderLinesByCell: ReadonlyMap<number, readonly number[]>;
  /** Compact candidate country indices touching each boundary cell (empty for pure interior/ocean cells) */
  readonly boundaryCandidates: ReadonlyArray<readonly number[]>;
  /** Precomputed cos(lat) per row for zero-trig A* neighbor stepping */
  readonly cosLatByRow: Float32Array;
  /** 1 if at least one of the 8 cells around this one can be sailed: only there can units board or land */
  readonly isBesideWater: Uint8Array;
  readonly coastalNations: ReadonlySet<NationId>;
}

let cachedGrid: NavGridData | null = null;

// Reusable zero-allocation A* scratch buffers with a stamp generation counter
const astarGScore = new Float32Array(TOTAL_CELLS);
const astarCameFrom = new Int32Array(TOTAL_CELLS);
const astarStateStamp = new Uint32Array(TOTAL_CELLS); // stores (runStamp << 1) | isClosed
let astarRunCounter = 1;

function lonToCol(lon: number): number {
  const norm = normalizeLon(lon);
  let c = Math.floor((norm + 180) / GRID_STEP_DEG);
  if (c < 0) c += COLS;
  if (c >= COLS) c -= COLS;
  return c;
}

function latToRow(lat: number): number {
  const clamped = clamp(lat, MIN_LAT, MAX_LAT - 1e-4);
  return clamp(Math.floor((clamped - MIN_LAT) / GRID_STEP_DEG), 0, ROWS - 1);
}

function cellCenter(col: number, row: number): GeoPoint {
  return {
    lon: normalizeLon(-180 + (col + 0.5) * GRID_STEP_DEG),
    lat: MIN_LAT + (row + 0.5) * GRID_STEP_DEG,
  };
}

function wrapCol(col: number): number {
  return ((col % COLS) + COLS) % COLS;
}

function cellIdx(col: number, row: number): number {
  return row * COLS + wrapCol(col);
}

// Narrow real-world navigable straits & canals that 110m vector resolution can pinch closed.
// Marked oceanPassable = 1 so ships route through Suez, Panama, Gibraltar, Bosporus, Hormuz, Malacca, etc.!
const MARITIME_CHANNELS: ReadonlyArray<readonly [number, number, number, number]> = [
  [-6.2, 35.75, -5.1, 36.15], // Strait of Gibraltar
  [32.0, 27.2, 34.4, 31.6], // Suez Canal & full Gulf of Suez into Red Sea
  [26.0, 39.9, 29.4, 41.4], // Dardanelles, Marmara & Bosporus
  [42.8, 12.1, 44.0, 13.2], // Bab el-Mandeb
  [55.6, 25.9, 57.0, 27.0], // Strait of Hormuz
  [97.8, 2.4, 101.6, 5.8], // Upper Strait of Malacca
  [100.2, 0.9, 104.8, 3.2], // Lower Strait of Malacca & Singapore Strait
  [-80.2, 8.5, -79.3, 9.7], // Panama Canal
  [9.8, 54.3, 13.0, 56.2], // Danish Straits & Kiel Canal
  [-1.8, 50.1, 2.0, 51.2], // English Channel / Dover
  [118.8, 23.5, 120.4, 25.4], // Taiwan Strait
  [128.8, 33.8, 130.5, 35.2], // Korea / Tsushima Strait
  [36.3, 45.0, 36.8, 45.5], // Kerch Strait
];

/**
 * Permanent road/rail crossings over straits that the 110m coastline draws far too wide to walk across.
 * Land units treat these boxes as `countryId` soil, while ships keep sailing through the carved channel below.
 */
const LAND_BRIDGES: ReadonlyArray<{
  readonly countryId: NationId;
  readonly box: readonly [number, number, number, number];
}> = [
  { countryId: "TUR", box: [28.85, 41.05, 29.4, 41.25] }, // Bosporus bridges, Istanbul
];

function landBridgeCountryAt(pos: GeoPoint): NationId | null {
  for (const { countryId, box } of LAND_BRIDGES) {
    if (pos.lon >= box[0] && pos.lon <= box[2] && pos.lat >= box[1] && pos.lat <= box[3]) {
      return countryId;
    }
  }
  return null;
}

function buildNavGrid(): NavGridData {
  if (cachedGrid) return cachedGrid;

  const total = COLS * ROWS;
  const ownerIdx = new Int16Array(total).fill(-1);
  const oceanPassable = new Uint8Array(total).fill(1);
  const landPassable = new Uint8Array(total).fill(0);

  // Rasterize all 176 countries using fast bbox filter + pointInMultiPolygon
  for (let ci = 0; ci < WORLD_COUNTRIES.length; ci++) {
    const c = WORLD_COUNTRIES[ci];
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    const r0 = latToRow(Math.max(MIN_LAT, minLat - 0.5));
    const r1 = latToRow(Math.min(MAX_LAT - 0.01, maxLat + 0.5));
    const spansAntimeridian = maxLon - minLon > 300;

    for (let r = r0; r <= r1; r++) {
      const lat = MIN_LAT + (r + 0.5) * GRID_STEP_DEG;
      if (lat < minLat - 0.05 || lat > maxLat + 0.05) continue;

      if (spansAntimeridian) {
        for (let col = 0; col < COLS; col++) {
          const id = r * COLS + col;
          if (ownerIdx[id] !== -1) continue;
          const lon = -180 + (col + 0.5) * GRID_STEP_DEG;
          if (pointInMultiPolygon(lon, lat, c.polygons)) {
            ownerIdx[id] = ci;
            landPassable[id] = 1;
            oceanPassable[id] = 0;
          }
        }
      } else {
        const c0 = Math.max(0, Math.floor((minLon + 180) / GRID_STEP_DEG) - 1);
        const c1 = Math.min(COLS - 1, Math.ceil((maxLon + 180) / GRID_STEP_DEG) + 1);
        for (let col = c0; col <= c1; col++) {
          const id = r * COLS + col;
          if (ownerIdx[id] !== -1) continue;
          const lon = -180 + (col + 0.5) * GRID_STEP_DEG;
          if (pointInMultiPolygon(lon, lat, c.polygons)) {
            ownerIdx[id] = ci;
            landPassable[id] = 1;
            oceanPassable[id] = 0;
          }
        }
      }
    }
  }

  // Ensure every small island / microstate country has at least 1 land cell at its labelPos
  for (let ci = 0; ci < WORLD_COUNTRIES.length; ci++) {
    const c = WORLD_COUNTRIES[ci];
    const col = lonToCol(c.labelPos[0]);
    const row = latToRow(c.labelPos[1]);
    const id = cellIdx(col, row);
    if (ownerIdx[id] === -1) {
      ownerIdx[id] = ci;
      landPassable[id] = 1;
    }
  }

  // Carve navigable ocean channels across critical real-world canals/straits
  // Note: Suez & Panama allow BOTH ship canal transit AND land bridge crossing!
  for (const [lon0, lat0, lon1, lat1] of MARITIME_CHANNELS) {
    if (lon0 > lon1) continue;
    const r0 = latToRow(lat0);
    const r1 = latToRow(lat1);
    const c0 = lonToCol(lon0);
    const c1 = lonToCol(lon1);
    for (let r = r0; r <= r1; r++) {
      for (let col = c0; col <= c1; col++) {
        oceanPassable[cellIdx(col, r)] = 1;
      }
    }
  }

  // Bridge cells count as land for their owner on top of the carved channel
  for (const { countryId, box } of LAND_BRIDGES) {
    for (let r = latToRow(box[1]); r <= latToRow(box[3]); r++) {
      for (let col = lonToCol(box[0]); col <= lonToCol(box[2]); col++) {
        const id = cellIdx(col, r);
        if (ownerIdx[id] !== -1 || !landBridgeCountryAt(cellCenter(col, r))) continue;
        ownerIdx[id] = WORLD_COUNTRIES.findIndex((c) => c.id === countryId);
        landPassable[id] = 1;
      }
    }
  }

  // Detect coastal nations & mark boundary cells where borders or coastlines pass
  const isBoundaryCell = new Uint8Array(total);
  const candidateSets: Array<number[] | null> = new Array(total).fill(null);
  const addCandidate = (id: number, ci: number): void => {
    isBoundaryCell[id] = 1;
    let arr = candidateSets[id];
    if (!arr) {
      arr = [ci];
      candidateSets[id] = arr;
    } else if (!arr.includes(ci)) {
      arr.push(ci);
    }
  };
  const borderLinesByCell = new Map<number, number[]>();
  const addBorderLine = (id: number, lon0: number, lat0: number, lon1: number, lat1: number): void => {
    const lines = borderLinesByCell.get(id);
    if (lines) lines.push(lon0, lat0, lon1, lat1);
    else borderLinesByCell.set(id, [lon0, lat0, lon1, lat1]);
  };

  // Walk every polygon edge of all 176 countries once on startup (~2ms) so any cell touched by
  // a coastline or international border is flagged in `isBoundaryCell`, leaving ~94% of cells O(1)!
  for (let ci = 0; ci < WORLD_COUNTRIES.length; ci++) {
    const c = WORLD_COUNTRIES[ci];
    for (const poly of c.polygons) {
      for (const ring of poly) {
        const n = ring.length;
        for (let i = 0; i < n - 1; i++) {
          const lon0 = ring[i][0];
          const lat0 = ring[i][1];
          const lon1 = ring[i + 1][0];
          const lat1 = ring[i + 1][1];
          if (Math.abs(lon1 - lon0) > 180) continue; // skip antimeridian wrap jump

          const rMin = latToRow(Math.min(lat0, lat1) - 0.04);
          const rMax = latToRow(Math.max(lat0, lat1) + 0.04);
          const cMin = Math.max(0, Math.floor((Math.min(lon0, lon1) - 0.04 + 180) / GRID_STEP_DEG));
          const cMax = Math.min(
            COLS - 1,
            Math.floor((Math.max(lon0, lon1) + 0.04 + 180) / GRID_STEP_DEG),
          );
          for (let r = rMin; r <= rMax; r++) {
            const rowOff = r * COLS;
            for (let col = cMin; col <= cMax; col++) {
              addCandidate(rowOff + col, ci);
              addBorderLine(rowOff + col, lon0, lat0, lon1, lat1);
            }
          }
        }
      }
    }
  }

  for (const { box } of LAND_BRIDGES) {
    const [w, south, e, north] = box;
    for (let r = latToRow(south); r <= latToRow(north); r++) {
      for (let col = lonToCol(w); col <= lonToCol(e); col++) {
        const id = cellIdx(col, r);
        isBoundaryCell[id] = 1;
        addBorderLine(id, w, south, e, south);
        addBorderLine(id, w, north, e, north);
        addBorderLine(id, w, south, w, north);
        addBorderLine(id, e, south, e, north);
      }
    }
  }

  const coastal = new Set<NationId>();
  for (let r = 0; r < ROWS; r++) {
    for (let col = 0; col < COLS; col++) {
      const id = r * COLS + col;
      const owner = ownerIdx[id];
      let touchesDifferentOwner = false;
      let touchesSea = false;
      for (let dr = -1; dr <= 1; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nid = cellIdx(col + dc, nr);
          const nOwner = ownerIdx[nid];
          if (nOwner !== owner) {
            touchesDifferentOwner = true;
            if (owner >= 0) addCandidate(id, owner);
            if (nOwner >= 0) addCandidate(id, nOwner);
          }
          if (nOwner === -1) {
            touchesSea = true;
          }
        }
      }
      if (touchesDifferentOwner) {
        isBoundaryCell[id] = 1;
      }
      if (owner >= 0 && touchesSea && r >= 1 && r < ROWS - 1) {
        coastal.add(WORLD_COUNTRIES[owner].id);
      }
    }
  }

  const emptyArr: readonly number[] = [];
  const boundaryCandidates: Array<readonly number[]> = new Array(total);
  for (let i = 0; i < total; i++) {
    boundaryCandidates[i] = candidateSets[i] ?? emptyArr;
  }

  const cosLatByRow = new Float32Array(ROWS);
  for (let r = 0; r < ROWS; r++) {
    cosLatByRow[r] = Math.max(
      0.25,
      Math.cos(((MIN_LAT + (r + 0.5) * GRID_STEP_DEG) * Math.PI) / 180),
    );
  }

  const isNearBoundary = new Uint8Array(total);
  for (let r = 0; r < ROWS; r++) {
    for (let col = 0; col < COLS; col++) {
      if (isBoundaryCell[r * COLS + col] === 0) continue;
      for (let dr = -1; dr <= 1; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= ROWS) continue;
        for (let dc = -1; dc <= 1; dc++) isNearBoundary[cellIdx(col + dc, nr)] = 1;
      }
    }
  }

  const isBesideWater = new Uint8Array(total);
  for (let r = 1; r < ROWS - 1; r++) {
    for (let col = 0; col < COLS; col++) {
      if (oceanPassable[r * COLS + col] === 0) continue;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (dr !== 0 || dc !== 0) isBesideWater[cellIdx(col + dc, r + dr)] = 1;
        }
      }
    }
  }

  // Precompute a guaranteed polygon-interior anchor point for every country (including microstates/islands)
  const countryAnchorPoint: GeoPoint[] = new Array(WORLD_COUNTRIES.length);
  for (let ci = 0; ci < WORLD_COUNTRIES.length; ci++) {
    const c = WORLD_COUNTRIES[ci];
    const lbl: GeoPoint = { lon: normalizeLon(c.labelPos[0]), lat: clampLat(c.labelPos[1]) };
    if (pointInMultiPolygon(lbl.lon, lbl.lat, c.polygons)) {
      countryAnchorPoint[ci] = lbl;
      continue;
    }
    let foundPt: GeoPoint | null = null;
    for (const poly of c.polygons) {
      const outer = poly[0];
      if (!outer || outer.length < 3) continue;
      let sumLon = 0;
      let sumLat = 0;
      const cnt = Math.max(1, outer.length - 1);
      for (let k = 0; k < cnt; k++) {
        sumLon += outer[k][0];
        sumLat += outer[k][1];
      }
      const centroid: GeoPoint = {
        lon: normalizeLon(sumLon / cnt),
        lat: clampLat(sumLat / cnt),
      };
      if (pointInMultiPolygon(centroid.lon, centroid.lat, c.polygons)) {
        foundPt = centroid;
        break;
      }
      for (let k = 0; k < cnt; k++) {
        const midLon = normalizeLon(0.85 * outer[k][0] + 0.15 * centroid.lon);
        const midLat = clampLat(0.85 * outer[k][1] + 0.15 * centroid.lat);
        if (pointInMultiPolygon(midLon, midLat, c.polygons)) {
          foundPt = { lon: midLon, lat: midLat };
          break;
        }
      }
      if (foundPt) break;
    }
    countryAnchorPoint[ci] = foundPt ?? lbl;
  }

  cachedGrid = {
    ownerIdx,
    oceanPassable,
    landPassable,
    oceanBasinId: new Int16Array(total).fill(-1),
    landmassId: new Int16Array(total).fill(-1),
    countryAnchorPoint,
    isBoundaryCell,
    isNearBoundary,
    borderLinesByCell,
    boundaryCandidates,
    cosLatByRow,
    isBesideWater,
    coastalNations: coastal,
  };

  // Label connected ocean basins (World Ocean vs. enclosed Caspian / Great Lakes) and landmasses (continents &
  // islands). Two cells only join when a unit can really travel between them, so an "in reach" answer here is
  // never contradicted by the exact coastline check that moves the units.
  const grid = cachedGrid;
  labelConnectedRegions(grid.oceanPassable, grid.oceanBasinId, (c, r, nc, nr) =>
    isWaterEdgeOpen(grid, c, r, nc, nr),
  );
  labelConnectedRegions(
    grid.landPassable,
    grid.landmassId,
    (c, r, nc, nr) => getLandEdgeKind(grid, c, r, nc, nr) !== EDGE_BLOCKED,
  );
  return grid;
}

/**
 * Flood-fills region IDs. Four neighbors are enough: `runGridAStar` only allows a diagonal step when
 * all of the orthogonal steps around it are open too.
 */
function labelConnectedRegions(
  passable: Uint8Array,
  out: Int16Array,
  isEdgeOpen: (c: number, r: number, nc: number, nr: number) => boolean,
): void {
  const queue = new Int32Array(TOTAL_CELLS);
  let nextId = 0;
  for (let start = 0; start < TOTAL_CELLS; start++) {
    if (passable[start] !== 1 || out[start] !== -1) continue;
    const regionId = nextId++;
    let head = 0;
    let tail = 0;
    out[start] = regionId;
    queue[tail++] = start;
    while (head < tail) {
      const cur = queue[head++];
      const r = Math.floor(cur / COLS);
      const c = cur - r * COLS;
      for (let k = 0; k < 4; k++) {
        const nr = r + (k === 0 ? 1 : k === 1 ? -1 : 0);
        if (nr < 0 || nr >= ROWS) continue;
        const nc = wrapCol(c + (k === 2 ? 1 : k === 3 ? -1 : 0));
        const nid = nr * COLS + nc;
        if (passable[nid] !== 1 || out[nid] !== -1 || !isEdgeOpen(c, r, nc, nr)) continue;
        out[nid] = regionId;
        queue[tail++] = nid;
      }
    }
  }
}

// ----------------------------------------------------------------------------
// Cell-to-cell walkability. The grid is coarse (0.5 deg) but units are moved against the exact coastline, so a
// step between two passable cells is only legal when the straight line between their waypoints really is clear.
// ----------------------------------------------------------------------------
const EDGE_UNKNOWN = 0;
const EDGE_OPEN = 1;
const EDGE_BLOCKED = 2;
/** All land, but clips the corner of a country that owns neither cell: needs a live border permission check. */
const EDGE_VIA_THIRD_COUNTRY = 3;
const waterEdgeCache = new Uint8Array(TOTAL_CELLS * 4);
const landEdgeCache = new Uint8Array(TOTAL_CELLS * 4);
const landNodeCache = new Map<number, GeoPoint>();

/** Direction-independent cache slot for the edge between two neighboring cells. */
function edgeSlot(c: number, r: number, nc: number, nr: number): number {
  if (nr < r || (nr === r && wrapCol(c + 1) !== nc)) {
    return edgeSlot(nc, nr, c, r);
  }
  const dir = nr === r ? 0 : nc === c ? 1 : nc === wrapCol(c + 1) ? 2 : 3;
  return cellIdx(c, r) * 4 + dir;
}

const crossingScratch: number[] = [];

/**
 * Visits the short hop `a` -> `b` once per stretch of unchanging terrain: it is split wherever it crosses a
 * coastline, a border or a cell edge, so a cape or inlet is never stepped over however thin it is.
 */
function visitTerrainStretches(
  grid: NavGridData,
  a: GeoPoint,
  b: GeoPoint,
  visit: (p: GeoPoint) => boolean,
): boolean {
  const dLon = normalizeLon(b.lon - a.lon);
  const dLat = b.lat - a.lat;
  const cuts = crossingScratch;
  cuts.length = 0;
  cuts.push(0, 1);

  const x0 = (Math.min(a.lon, a.lon + dLon) + 180) / GRID_STEP_DEG;
  const x1 = (Math.max(a.lon, a.lon + dLon) + 180) / GRID_STEP_DEG;
  const y0 = (Math.min(a.lat, b.lat) - MIN_LAT) / GRID_STEP_DEG;
  const y1 = (Math.max(a.lat, b.lat) - MIN_LAT) / GRID_STEP_DEG;
  for (let gx = Math.ceil(x0); gx <= x1; gx++) {
    if (dLon !== 0) cuts.push((gx * GRID_STEP_DEG - 180 - a.lon) / dLon);
  }
  for (let gy = Math.ceil(y0); gy <= y1; gy++) {
    if (dLat !== 0) cuts.push((gy * GRID_STEP_DEG + MIN_LAT - a.lat) / dLat);
  }
  for (let r = Math.max(0, Math.floor(y0)); r <= Math.min(ROWS - 1, Math.floor(y1)); r++) {
    for (let c = Math.floor(x0); c <= Math.floor(x1); c++) {
      const lines = grid.borderLinesByCell.get(cellIdx(c, r));
      if (!lines) continue;
      for (let i = 0; i < lines.length; i += 4) {
        const px = normalizeLon(lines[i] - a.lon);
        const py = lines[i + 1] - a.lat;
        const ex = lines[i + 2] - lines[i];
        const ey = lines[i + 3] - lines[i + 1];
        const det = dLon * ey - dLat * ex;
        if (det === 0) continue;
        const t = (px * ey - py * ex) / det;
        const u = (px * dLat - py * dLon) / det;
        if (t > 0 && t < 1 && u >= 0 && u <= 1) cuts.push(t);
      }
    }
  }

  // Copied out first: `visit` may call back into this function
  const sorted = Float64Array.from(cuts).sort();
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] < 1e-3) continue;
    const t = (sorted[i] + sorted[i - 1]) / 2;
    if (!visit({ lon: normalizeLon(a.lon + dLon * t), lat: a.lat + dLat * t })) return false;
  }
  return true;
}

function isWaterEdgeOpen(grid: NavGridData, c: number, r: number, nc: number, nr: number): boolean {
  const slot = edgeSlot(c, r, nc, nr);
  let kind = waterEdgeCache[slot];
  if (kind === EDGE_UNKNOWN) {
    const touchesCoast =
      grid.isBoundaryCell[cellIdx(c, r)] === 1 ||
      grid.isBoundaryCell[cellIdx(nc, nr)] === 1 ||
      grid.isBoundaryCell[cellIdx(c, nr)] === 1 ||
      grid.isBoundaryCell[cellIdx(nc, r)] === 1;
    kind =
      !touchesCoast || visitTerrainStretches(grid, cellCenter(c, r), cellCenter(nc, nr), isNavigableWaterPoint)
        ? EDGE_OPEN
        : EDGE_BLOCKED;
    waterEdgeCache[slot] = kind;
  }
  return kind === EDGE_OPEN;
}

/** Waypoint that stands for a land cell: a point on the owner's own soil, pulled away from the sea. */
function getLandNode(grid: NavGridData, col: number, row: number): GeoPoint {
  const id = cellIdx(col, row);
  const center = cellCenter(col, row);
  if (grid.isBoundaryCell[id] === 0) return center;
  const cached = landNodeCache.get(id);
  if (cached) return cached;

  const ownerId = grid.ownerIdx[id] >= 0 ? WORLD_COUNTRIES[grid.ownerIdx[id]].id : null;
  const onOwnSoil = (p: GeoPoint): boolean => getCountryAtPoint(p) === ownerId;
  let node = safePermittedCellPoint(grid, col, row, onOwnSoil);
  if (!onOwnSoil(node) && grid.ownerIdx[id] >= 0) node = grid.countryAnchorPoint[grid.ownerIdx[id]];
  landNodeCache.set(id, node);
  return node;
}

function getLandEdgeKind(grid: NavGridData, c: number, r: number, nc: number, nr: number): number {
  const slot = edgeSlot(c, r, nc, nr);
  let kind = landEdgeCache[slot];
  if (kind === EDGE_UNKNOWN) {
    const idA = cellIdx(c, r);
    const idB = cellIdx(nc, nr);
    if (
      grid.isBoundaryCell[idA] === 0 &&
      grid.isBoundaryCell[idB] === 0 &&
      grid.isBoundaryCell[cellIdx(c, nr)] === 0 &&
      grid.isBoundaryCell[cellIdx(nc, r)] === 0
    ) {
      kind = EDGE_OPEN;
    } else {
      const ownerA = grid.ownerIdx[idA] >= 0 ? WORLD_COUNTRIES[grid.ownerIdx[idA]].id : null;
      const ownerB = grid.ownerIdx[idB] >= 0 ? WORLD_COUNTRIES[grid.ownerIdx[idB]].id : null;
      kind = EDGE_OPEN;
      visitTerrainStretches(grid, getLandNode(grid, c, r), getLandNode(grid, nc, nr), (p) => {
        const cid = getCountryAtPoint(p);
        if (!cid) {
          kind = EDGE_BLOCKED;
          return false;
        }
        if (cid !== ownerA && cid !== ownerB) kind = EDGE_VIA_THIRD_COUNTRY;
        return true;
      });
    }
    landEdgeCache[slot] = kind;
  }
  return kind;
}

/**
 * Picks the grid cell a free-standing point joins the grid at: the closest passable cell whose waypoint can be
 * reached from `pt` in a straight line. A point can sit on the far side of a cape or inlet from its own cell's
 * waypoint, so the containing cell is only the first candidate.
 */
function findGridEntry(
  pt: GeoPoint,
  isPassable: (col: number, row: number) => boolean,
  nodeAt: (col: number, row: number) => GeoPoint,
  isLegClear: (node: GeoPoint) => boolean,
): { col: number; row: number } | null {
  const c0 = lonToCol(pt.lon);
  const r0 = latToRow(pt.lat);
  for (let ring = 0; ring <= 3; ring++) {
    let best: { col: number; row: number } | null = null;
    let bestDist = Infinity;
    for (let dr = -ring; dr <= ring; dr++) {
      const row = r0 + dr;
      if (row < 0 || row >= ROWS) continue;
      for (let dc = -ring; dc <= ring; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
        const col = wrapCol(c0 + dc);
        if (!isPassable(col, row)) continue;
        const node = nodeAt(col, row);
        const d = haversineKm(pt, node);
        if (d < bestDist && isLegClear(node)) {
          bestDist = d;
          best = { col, row };
        }
      }
    }
    if (best) return best;
  }
  return null;
}

function dropRepeatedPoints(points: GeoPoint[]): GeoPoint[] {
  return points.filter((p, i) => i === 0 || p.lon !== points[i - 1].lon || p.lat !== points[i - 1].lat);
}

export function getOceanBasinAt(pt: GeoPoint): number {
  const grid = buildNavGrid();
  const id = cellIdx(lonToCol(pt.lon), latToRow(pt.lat));
  return grid.oceanBasinId[id];
}

/** True if `pt` is open ocean water OR lies inside a carved navigable strait/canal (Suez, Panama, Bosporus, Gibraltar, Hormuz, Malacca, etc.). */
export function isNavigableWaterPoint(pt: GeoPoint): boolean {
  const grid = buildNavGrid();
  if (pt.lat >= MIN_LAT && pt.lat < MAX_LAT) {
    const id = cellIdx(lonToCol(pt.lon), latToRow(pt.lat));
    if (
      grid.oceanPassable[id] === 1 &&
      (grid.ownerIdx[id] !== -1 || landBridgeCountryAt(pt) !== null)
    ) {
      return true;
    }
  }
  return !isPointOnLand(pt);
}

export function isNationCoastal(nationId: NationId): boolean {
  return buildNavGrid().coastalNations.has(nationId);
}

/** O(1) interior raster fast-path + exact boundary polygon check for whether a point is on land. */
export function isPointOnLand(pos: GeoPoint): boolean {
  const grid = buildNavGrid();
  if (pos.lat >= MIN_LAT && pos.lat < MAX_LAT) {
    const id = cellIdx(lonToCol(pos.lon), latToRow(pos.lat));
    if (grid.isBoundaryCell[id] === 0) {
      return grid.ownerIdx[id] >= 0;
    }
    const owner = grid.ownerIdx[id];
    if (owner >= 0 && pointInMultiPolygon(pos.lon, pos.lat, WORLD_COUNTRIES[owner].polygons)) {
      return true;
    }
    const cands = grid.boundaryCandidates[id];
    for (let i = 0; i < cands.length; i++) {
      const ci = cands[i];
      if (ci === owner) continue;
      if (pointInMultiPolygon(pos.lon, pos.lat, WORLD_COUNTRIES[ci].polygons)) {
        return true;
      }
    }
    return landBridgeCountryAt(pos) !== null;
  }

  for (const c of WORLD_COUNTRIES) {
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    if (pos.lat < minLat - 0.2 || pos.lat > maxLat + 0.2) continue;
    const spans = maxLon - minLon > 300;
    if (!spans && (pos.lon < minLon - 0.2 || pos.lon > maxLon + 0.2)) continue;
    if (pointInMultiPolygon(pos.lon, pos.lat, c.polygons)) return true;
  }
  return false;
}

export function getCountryAtPoint(pos: GeoPoint): NationId | null {
  const grid = buildNavGrid();
  if (pos.lat >= MIN_LAT && pos.lat < MAX_LAT) {
    const id = cellIdx(lonToCol(pos.lon), latToRow(pos.lat));
    const owner = grid.ownerIdx[id];
    if (grid.isBoundaryCell[id] === 0) {
      return owner >= 0 ? WORLD_COUNTRIES[owner].id : null;
    }
    if (owner >= 0 && pointInMultiPolygon(pos.lon, pos.lat, WORLD_COUNTRIES[owner].polygons)) {
      return WORLD_COUNTRIES[owner].id;
    }
    const cands = grid.boundaryCandidates[id];
    for (let i = 0; i < cands.length; i++) {
      const ci = cands[i];
      if (ci === owner) continue;
      if (pointInMultiPolygon(pos.lon, pos.lat, WORLD_COUNTRIES[ci].polygons)) {
        return WORLD_COUNTRIES[ci].id;
      }
    }
    return landBridgeCountryAt(pos);
  }

  for (const c of WORLD_COUNTRIES) {
    const [minLon, minLat, maxLon, maxLat] = c.bbox;
    if (pos.lat < minLat - 0.2 || pos.lat > maxLat + 0.2) continue;
    const spans = maxLon - minLon > 300;
    if (!spans && (pos.lon < minLon - 0.2 || pos.lon > maxLon + 0.2)) continue;
    if (pointInMultiPolygon(pos.lon, pos.lat, c.polygons)) return c.id;
  }
  return null;
}

/** Who holds the land of one contested country, cell by cell. Filled in as cells are asked about. */
interface GridHolders {
  readonly grid: SerializedOccupationGrid;
  readonly rivalIds: readonly NationId[];
  readonly rivalWeights: ReadonlyArray<readonly number[]>;
  /** Only kept while borders are stable */
  readonly holderByCell: Array<NationId | null | undefined> | null;
}

/** What one country's land units may do, by rule rather than by place. A string names the foe whose border strip decides. */
interface LandRules {
  /** By base country: `null` when only the holder of the spot matters */
  readonly stripFoe: Map<NationId, NationId | null>;
  /** By holder of the spot */
  readonly entry: Map<NationId, boolean | NationId>;
  /** By country index: the answer for all of its cells, or `null` when they differ */
  readonly wholeCountry: Array<boolean | null | undefined>;
  /** By cell, for countries where the answer differs from place to place: 0 when not asked yet, else 1 or 2 for yes */
  readonly cellEntry: Uint8Array;
  readonly crossings: Map<NationId, Map<NationId, boolean | null>>;
  readonly coastSpots: Map<string, Map<number, CoastPortPair | null>>;
  reach?: LandReach;
}

interface LandMemory {
  readonly stretch: StableStretch;
  readonly holdersByCountry: Map<NationId, GridHolders>;
  readonly rulesByActor: Map<NationId, LandRules>;
  /** Who holds the middle of each cell: 0 when not asked yet, else the position in `holderIds` plus one */
  readonly holderByCell: Int16Array;
  readonly holderIds: Array<NationId | null>;
}

let landMemory: LandMemory | null = null;
const cellHolders = new StretchArrays(() => new Int16Array(TOTAL_CELLS));
const cellEntries = new StretchArrays(() => new Uint8Array(TOTAL_CELLS));
const cellAreas = new StretchArrays(() => new Uint16Array(TOTAL_CELLS));

/** Answers about land kept for the current stable stretch, or null outside of one. */
function getLandMemory(state: GameState): LandMemory | null {
  const stretch = getStableStretch(state);
  if (!stretch) return null;
  if (landMemory?.stretch !== stretch) {
    landMemory = {
      stretch,
      holdersByCountry: new Map(),
      rulesByActor: new Map(),
      holderByCell: cellHolders.borrow(stretch),
      holderIds: [],
    };
  }
  return landMemory;
}

function getLandRules(state: GameState, actorId: NationId): LandRules | null {
  const memory = getLandMemory(state);
  if (!memory) return null;
  let rules = memory.rulesByActor.get(actorId);
  if (!rules) {
    rules = {
      stripFoe: new Map(),
      entry: new Map(),
      wholeCountry: [],
      cellEntry: cellEntries.borrow(memory.stretch),
      crossings: new Map(),
      coastSpots: new Map(),
    };
    memory.rulesByActor.set(actorId, rules);
  }
  return rules;
}

function remember<K, V>(answers: Map<K, V> | undefined, key: K, work: () => V): V {
  if (!answers) return work();
  let answer = answers.get(key);
  if (answer === undefined) {
    answer = work();
    answers.set(key, answer);
  }
  return answer;
}

function describeGridHolders(
  state: GameState,
  grid: SerializedOccupationGrid,
  baseCid: NationId,
  isKept: boolean,
): GridHolders {
  const rivalIds = grid.factions.filter((id) => id !== baseCid && state.nations[id]?.alive !== false);
  return {
    grid,
    rivalIds,
    rivalWeights: rivalIds.map((id) => grid.weights[id] ?? []),
    holderByCell: isKept ? new Array(grid.width * grid.height) : null,
  };
}

/** Holder of one cell of a contested country, or null when nobody clearly holds it. */
function findGridHolder(state: GameState, holders: GridHolders, baseCid: NationId, idx: number): NationId | null {
  const known = holders.holderByCell?.[idx];
  if (known !== undefined) return known;
  let holder: NationId | null = null;
  if (holders.grid.landMask[idx] === 1) {
    let best = baseCid;
    let bestWeight = state.nations[baseCid]?.alive === false ? -1 : (holders.grid.weights[baseCid]?.[idx] ?? 0);
    for (let i = 0; i < holders.rivalWeights.length; i++) {
      const w = holders.rivalWeights[i][idx] ?? 0;
      if (w > bestWeight) {
        bestWeight = w;
        best = holders.rivalIds[i];
      }
    }
    if (bestWeight > 0.05) holder = best;
  }
  if (holders.holderByCell) holders.holderByCell[idx] = holder;
  return holder;
}

/**
 * Resolves the de-facto sovereign controller of a specific land point `pt`, accounting for
 * annexed/occupied regions in `state.occupationGrids` as well as fully eliminated states.
 */
export function getEffectiveLandOwnerAtPoint(
  state: GameState,
  pt: GeoPoint,
  baseCountryOverride?: NationId | null,
): NationId | null {
  const baseCid = baseCountryOverride !== undefined ? baseCountryOverride : getCountryAtPoint(pt);
  if (!baseCid) return null;

  const baseNation = state.nations[baseCid];
  const occ = state.occupationGrids[baseCid];
  if (
    occ &&
    occ.width > 0 &&
    occ.height > 0 &&
    pt.lon >= occ.minLon &&
    pt.lon <= occ.maxLon &&
    pt.lat >= occ.minLat &&
    pt.lat <= occ.maxLat
  ) {
    const fx = clamp(
      (pt.lon - occ.minLon) / Math.max(1e-6, occ.maxLon - occ.minLon),
      0,
      0.999999,
    );
    const fy = clamp(
      (pt.lat - occ.minLat) / Math.max(1e-6, occ.maxLat - occ.minLat),
      0,
      0.999999,
    );
    const idx = Math.floor(fy * occ.height) * occ.width + Math.floor(fx * occ.width);
    const memory = getLandMemory(state);
    const holders = remember(memory?.holdersByCountry, baseCid, () =>
      describeGridHolders(state, occ, baseCid, memory !== null),
    );
    const holder = findGridHolder(state, holders, baseCid, idx);
    if (holder) return holder;
  }

  if (baseNation && !baseNation.alive) {
    for (const [nid, nat] of Object.entries(state.nations)) {
      if (nat.alive && nat.occupations[baseCid]) {
        return nid;
      }
    }
    for (const city of Object.values(state.cities)) {
      if (city.countryId === baseCid && city.controllerId !== baseCid) {
        return city.controllerId;
      }
    }
  }

  return baseCid;
}

registerLandLookups(getEffectiveLandOwnerAtPoint, getCountryAtPoint);

/**
 * SOVEREIGN & ALLIED TERRITORY RULE (Country-level):
 * Military land units may enter:
 * - `actorId`'s own homeland,
 * - Formal Allies (`isFormalAlly` — `stance === "ALLY"`, puppet, overlord, or sibling puppet),
 * - Active Total War enemies (`areAtFullWar`),
 * - Completely annexed/eliminated territories occupied by `actorId`.
 * (Note: Crossing FROM a non-combatant ally INTO an enemy is blocked by `canCrossLandTransition`!)
 */
export function canLandUnitEnterCountry(
  state: GameState,
  actorId: NationId,
  territoryCountryId: NationId | null,
): boolean {
  if (!territoryCountryId) return false;
  if (isTerritoryControlledByEmpire(state, actorId, territoryCountryId)) return true;

  const targetSov = getBaseTerritorySovereign(state, territoryCountryId);
  const actor = state.nations[actorId];
  const target = state.nations[targetSov];
  if (!actor || !target) return false;

  // Formal mutual-defense ally or puppet relationship -> friendly stationing permitted!
  if (isFormalAlly(state, actorId, targetSov)) {
    return true;
  }

  // Actively declared full war!
  if (areAtFullWar(state, actorId, targetSov)) {
    return true;
  }

  return false;
}

/**
 * Non-Combatant Ally Border-Crossing Rule:
 * Prevents `actorId` troops stationed inside a non-combatant ally (`fromOwnerId`) from crossing
 * directly into hostile/war enemy territory (`toOwnerId`) unless `fromOwnerId` is ALSO in conflict
 * with `toOwnerId`!
 */
export function canCrossLandTransition(
  state: GameState,
  actorId: NationId,
  fromOwnerId: NationId | null,
  toOwnerId: NationId | null,
  toPt: GeoPoint,
): boolean {
  if (!toOwnerId) return false;
  if (!fromOwnerId || fromOwnerId === toOwnerId) return true;
  const crossings = getLandRules(state, actorId)?.crossings;
  const byDestination = crossings && remember(crossings, fromOwnerId, () => new Map<NationId, boolean | null>());
  const rule = remember(byDestination, toOwnerId, () => getCrossingRule(state, actorId, fromOwnerId, toOwnerId));
  return rule ?? canEnterHostileLandAtPoint(state, fromOwnerId, toOwnerId, toPt);
}

/** Whether `actorId` may cross between two holders' land, or null when the host's own border strip decides. */
function getCrossingRule(
  state: GameState,
  actorId: NationId,
  fromOwnerId: NationId,
  toOwnerId: NationId,
): boolean | null {
  // Moving into own, allied, puppet, or annexed eliminated territory is always a peaceful/friendly entry
  if (
    toOwnerId === actorId ||
    isFormalAlly(state, actorId, toOwnerId) ||
    state.nations[toOwnerId]?.puppetOf === actorId ||
    (state.nations[toOwnerId]?.alive === false &&
      Boolean(state.nations[actorId]?.occupations[toOwnerId]))
  ) {
    return true;
  }

  // Moving into hostile / enemy territory `toOwnerId` from `fromOwnerId`:
  if (!canLaunchAttackFromHost(state, actorId, fromOwnerId, toOwnerId)) {
    return false;
  }

  // If `fromOwnerId` is an independent ally that is only in localized Border Hostilities (NOT Total War)
  // with `toOwnerId`, clamp cross-border entry to `fromOwnerId`'s border skirmish strip too!
  if (
    fromOwnerId !== actorId &&
    state.nations[fromOwnerId]?.puppetOf !== actorId &&
    !areHostileOrAtWar(state, actorId, fromOwnerId) &&
    !areAtFullWar(state, fromOwnerId, toOwnerId)
  ) {
    return null;
  }

  return true;
}

/**
 * Coarse country-graph reachability permission: allows traversing into a neighboring country node
 * when at full war OR in active localized border hostilities (actual cell/point passability is still
 * clamped to the 270 km Border Conflict AoE by `canLandUnitEnterPoint` / `isLandCellPermitted`).
 */
export function canLandUnitReachCountry(
  state: GameState,
  actorId: NationId,
  territoryCountryId: NationId | null,
): boolean {
  if (!territoryCountryId) return false;
  if (canLandUnitEnterCountry(state, actorId, territoryCountryId)) return true;
  return areHostileOrAtWar(state, actorId, territoryCountryId);
}

/**
 * Point-level border check: respects adjusted peacetime borders after partial territorial annexations
 * AND localized 270 km Border Conflict AoEs during `PROXY_HOSTILITY`!
 * - Allows `actorId` inside its own homeland AND inside regions it annexed/occupies from another country.
 * - During `PROXY_HOSTILITY`, permits entering hostile land ONLY within the 270 km Border Conflict AoE.
 * - Blocks `actorId` from marching deep beyond 270 km without escalating to Total War, and blocks crossing
 *   peacetime/truce borders.
 */
export function canLandUnitEnterPoint(
  state: GameState,
  actorId: NationId,
  pt: GeoPoint,
  baseCountryOverride?: NationId | null,
): boolean {
  const baseCid =
    baseCountryOverride !== undefined ? baseCountryOverride : getCountryAtPoint(pt);
  if (!baseCid) return false;

  const rules = getLandRules(state, actorId);
  const stripFoe = remember(rules?.stripFoe, baseCid, () => getBorderStripFoe(state, actorId, baseCid));
  if (stripFoe) return canEnterHostileLandAtPoint(state, actorId, stripFoe, pt);

  const holderId = getEffectiveLandOwnerAtPoint(state, pt, baseCid);
  if (!holderId) return false;
  const entry = remember(rules?.entry, holderId, () => getEntryRule(state, actorId, holderId));
  return typeof entry === "boolean" ? entry : canEnterHostileLandAtPoint(state, actorId, entry, pt);
}

/** The country `actorId` is in border hostilities with over `baseCid`, whoever holds the spot itself. */
function getBorderStripFoe(state: GameState, actorId: NationId, baseCid: NationId): NationId | null {
  const baseSov = getBaseTerritorySovereign(state, baseCid);

  // HARD BORDER-CONFLICT CLAMP:
  // While `actorId` and foreign sovereign `baseSov` (including `baseSov`'s annexed territories!) are in
  // localized Hostilities (`PROXY_HOSTILITY`), cells newly painted inside `baseCid` do NOT grant free-roam
  // past the static 115 km border strip! Driving deep strictly requires Escalating to Total War.
  if (
    !isTerritoryControlledByEmpire(state, actorId, baseSov) &&
    state.nations[baseSov]?.alive !== false &&
    areInHostilities(state, actorId, baseSov)
  ) {
    return baseSov;
  }
  return null;
}

/** Whether `actorId` may enter land held by `holderId`, or the foe whose border strip decides. */
function getEntryRule(state: GameState, actorId: NationId, holderId: NationId): boolean | NationId {
  if (canLandUnitEnterCountry(state, actorId, holderId)) return true;
  const holderSov = getBaseTerritorySovereign(state, holderId);
  return areInHostilities(state, actorId, holderSov) ? holderSov : false;
}

function isLandCellPermitted(
  grid: NavGridData,
  state: GameState,
  actorId: NationId,
  col: number,
  row: number,
): boolean {
  if (row < 0 || row >= ROWS) return false;
  const id = cellIdx(col, row);
  const ownerIdx = grid.ownerIdx[id];
  if (!grid.landPassable[id] || ownerIdx < 0) return false;
  const cid = WORLD_COUNTRIES[ownerIdx].id;
  const rules = getLandRules(state, actorId);
  let whole = rules?.wholeCountry[ownerIdx];
  if (whole === undefined) {
    whole =
      !state.occupationGrids[cid] && state.nations[cid]?.alive !== false && !areInHostilities(state, actorId, cid)
        ? canLandUnitEnterCountry(state, actorId, cid)
        : null;
    if (rules) rules.wholeCountry[ownerIdx] = whole;
  }
  if (whole !== null) return whole;
  const known = rules?.cellEntry[id];
  if (known) return known === 2;
  const isOpen = canLandUnitEnterPoint(state, actorId, cellCenter(col, row), cid);
  if (rules) rules.cellEntry[id] = isOpen ? 2 : 1;
  return isOpen;
}

/** Who holds the land at the middle of a cell. */
function getCellHolder(grid: NavGridData, state: GameState, id: number): NationId | null {
  const memory = getLandMemory(state);
  const known = memory?.holderByCell[id];
  if (memory && known) return memory.holderIds[known - 1];

  const ownerIdx = grid.ownerIdx[id];
  if (ownerIdx < 0) return null;
  const row = Math.floor(id / COLS);
  const holder = getEffectiveLandOwnerAtPoint(state, cellCenter(id - row * COLS, row), WORLD_COUNTRIES[ownerIdx].id);
  if (memory) {
    let index = memory.holderIds.indexOf(holder);
    if (index < 0) index = memory.holderIds.push(holder) - 1;
    memory.holderByCell[id] = index + 1;
  }
  return holder;
}

/** Whether the borders let `actorId` step from one cell to a neighboring one it may stand in. */
function isCellStepAllowed(
  grid: NavGridData,
  state: GameState,
  actorId: NationId,
  fromId: number,
  toId: number,
): boolean {
  const from = getCellHolder(grid, state, fromId);
  const to = getCellHolder(grid, state, toId);
  if (!from || !to || from === to) return true;
  const toRow = Math.floor(toId / COLS);
  return canCrossLandTransition(state, actorId, from, to, cellCenter(toId - toRow * COLS, toRow));
}

/** False when no route `actorId`'s land units could take leads from one cell to the other. */
function isCellInReach(grid: NavGridData, state: GameState, actorId: NationId, startId: number, goalId: number): boolean {
  const memory = getLandMemory(state);
  const rules = getLandRules(state, actorId);
  if (!memory || !rules) return true;
  if (!rules.reach) {
    rules.reach = new LandReach(
      COLS,
      ROWS,
      cellAreas.borrow(memory.stretch),
      (id) => {
        const row = Math.floor(id / COLS);
        return isLandCellPermitted(grid, state, actorId, id - row * COLS, row);
      },
      (fc, fr, tc, tr) =>
        getLandEdgeKind(grid, fc, fr, tc, tr) !== EDGE_BLOCKED &&
        isCellStepAllowed(grid, state, actorId, fr * COLS + fc, tr * COLS + tc),
    );
  }
  return rules.reach.canReach(startId, goalId);
}

function isTrueOceanCell(grid: NavGridData, col: number, row: number): boolean {
  if (row < 0 || row >= ROWS) return false;
  const id = cellIdx(col, row);
  return grid.oceanPassable[id] === 1;
}

/** Finds nearest true ocean water coordinate (not on any landmass polygon) within search rings. */
export function snapToNearestOcean(
  target: GeoPoint,
  maxRings = 24,
  requiredBasinId = -1,
): GeoPoint | null {
  const grid = buildNavGrid();
  const c0 = lonToCol(target.lon);
  const r0 = latToRow(target.lat);
  const id0 = cellIdx(c0, r0);

  if (
    isNavigableWaterPoint(target) &&
    (requiredBasinId < 0 || grid.oceanBasinId[id0] === requiredBasinId)
  ) {
    return { lon: normalizeLon(target.lon), lat: clampLat(target.lat) };
  }

  let best: GeoPoint | null = null;
  let bestDist = Infinity;

  for (let ring = 0; ring <= maxRings; ring++) {
    for (let dr = -ring; dr <= ring; dr++) {
      const r = r0 + dr;
      if (r < 1 || r >= ROWS - 1) continue;
      for (let dc = -ring; dc <= ring; dc++) {
        if (ring > 0 && Math.abs(dr) !== ring && Math.abs(dc) !== ring) continue;
        const col = wrapCol(c0 + dc);
        const id = cellIdx(col, r);
        if (
          grid.oceanPassable[id] === 1 &&
          (requiredBasinId < 0 || grid.oceanBasinId[id] === requiredBasinId)
        ) {
          const pt = cellCenter(col, r);
          if (isNavigableWaterPoint(pt)) {
            const d = haversineKm(target, pt);
            if (d < bestDist) {
              bestDist = d;
              best = pt;
            }
          }
        }
      }
    }
    if (best) return best;
  }
  return null;
}

/** Finds nearest permitted land coordinate for `actorId` (staying strictly inside allowed borders). */
export function snapToNearestPermittedLand(
  state: GameState,
  actorId: NationId,
  target: GeoPoint,
  maxRings = 16,
): { point: GeoPoint; col: number; row: number } | null {
  const grid = buildNavGrid();
  const c0 = lonToCol(target.lon);
  const r0 = latToRow(target.lat);

  const exactOwner = getCountryAtPoint(target);
  if (
    exactOwner &&
    canLandUnitEnterPoint(state, actorId, target, exactOwner) &&
    isLandCellPermitted(grid, state, actorId, c0, r0)
  ) {
    return {
      point: { lon: normalizeLon(target.lon), lat: clampLat(target.lat) },
      col: c0,
      row: r0,
    };
  }

  let best: { point: GeoPoint; col: number; row: number } | null = null;
  let bestDist = Infinity;

  for (let ring = 0; ring <= maxRings; ring++) {
    for (let dr = -ring; dr <= ring; dr++) {
      const r = r0 + dr;
      if (r < 0 || r >= ROWS) continue;
      for (let dc = -ring; dc <= ring; dc++) {
        if (ring > 0 && Math.abs(dr) !== ring && Math.abs(dc) !== ring) continue;
        const col = wrapCol(c0 + dc);
        if (!isLandCellPermitted(grid, state, actorId, col, r)) continue;
        const id = cellIdx(col, r);
        let pt = cellCenter(col, r);
        let owner = getCountryAtPoint(pt);
        // Microstate / small island fallback when 0.5-deg cell center misses a small vector polygon
        if (!owner && grid.ownerIdx[id] >= 0) {
          const anchorPt = grid.countryAnchorPoint[grid.ownerIdx[id]];
          const anchorCid = WORLD_COUNTRIES[grid.ownerIdx[id]].id;
          if (canLandUnitEnterPoint(state, actorId, anchorPt, anchorCid)) {
            pt = anchorPt;
            owner = anchorCid;
          }
        }
        if (!owner || !canLandUnitEnterPoint(state, actorId, pt, owner)) continue;
        const d = haversineKm(target, pt);
        if (d < bestDist) {
          bestDist = d;
          best = { point: pt, col, row: r };
        }
      }
    }
    if (best) return best;
  }
  return null;
}

// Fast binary min-heap for A* pathfinding on the 720x294 grid
class MinHeap {
  private nodes: number[] = [];
  private priorities: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, priority: number): void {
    const nodes = this.nodes;
    const prios = this.priorities;
    let i = nodes.length;
    nodes.push(node);
    prios.push(priority);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (prios[p] <= priority) break;
      nodes[i] = nodes[p];
      prios[i] = prios[p];
      i = p;
    }
    nodes[i] = node;
    prios[i] = priority;
  }

  pop(): number {
    const nodes = this.nodes;
    const prios = this.priorities;
    const top = nodes[0];
    const lastNode = nodes.pop()!;
    const lastPrio = prios.pop()!;
    const len = nodes.length;
    if (len > 0) {
      let i = 0;
      while (true) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && prios[l] < (smallest === i ? lastPrio : prios[smallest])) smallest = l;
        if (r < len && prios[r] < (smallest === i ? lastPrio : prios[smallest])) smallest = r;
        if (smallest === i) break;
        nodes[i] = nodes[smallest];
        prios[i] = prios[smallest];
        i = smallest;
      }
      nodes[i] = lastNode;
      prios[i] = lastPrio;
    }
    return top;
  }
}

function gridHeuristic(c1: number, r1: number, c2: number, r2: number): number {
  let dc = Math.abs(c1 - c2);
  if (dc > COLS / 2) dc = COLS - dc;
  const dr = Math.abs(r1 - r2);
  const cosLat = Math.cos(((MIN_LAT + ((r1 + r2) * 0.5 + 0.5) * GRID_STEP_DEG) * Math.PI) / 180);
  return Math.hypot(dc * Math.max(0.25, cosLat), dr);
}

/**
 * Verifies that all of great-circle segment A->B passes `predicate`: every `stepKm` in the open, and on every
 * single stretch of terrain near coasts and borders.
 */
function segmentClear(
  a: GeoPoint,
  b: GeoPoint,
  predicate: (p: GeoPoint) => boolean,
  stepKm = 7,
  maxChordKm = 560,
  canTransition?: (prevPt: GeoPoint, nextPt: GeoPoint) => boolean,
): boolean {
  const distKm = haversineKm(a, b);
  if (distKm > maxChordKm) return false; // Cap segment chord length so paths hug coastlines & borders smoothly
  const grid = buildNavGrid();
  let prevPt = a;
  const visit = (pt: GeoPoint): boolean => {
    if (!predicate(pt) || (canTransition && !canTransition(prevPt, pt))) return false;
    prevPt = pt;
    return true;
  };
  const isNear = (p: GeoPoint): boolean => grid.isNearBoundary[cellIdx(lonToCol(p.lon), latToRow(p.lat))] === 1;

  const hops = Math.max(1, Math.ceil(distKm / stepKm));
  let hopStart = a;
  for (let i = 1; i <= hops; i++) {
    const hopEnd = i === hops ? b : slerpGeo(a, b, i / hops);
    if ((isNear(hopStart) || isNear(hopEnd)) && !visitTerrainStretches(grid, hopStart, hopEnd, visit)) {
      return false;
    }
    if (i < hops ? !visit(hopEnd) : canTransition && !canTransition(prevPt, b)) return false;
    hopStart = hopEnd;
  }
  return true;
}

/** True when a ship or embarked unit can sail straight from `a` to `b`. */
export function isWaterSegmentClear(a: GeoPoint, b: GeoPoint, maxChordKm = 720): boolean {
  return segmentClear(a, b, isNavigableWaterPoint, 12, maxChordKm);
}

/** True when `actorId`'s land units can drive straight from `a` to `b` on permitted soil. */
export function isLandSegmentClear(
  state: GameState,
  actorId: NationId,
  a: GeoPoint,
  b: GeoPoint,
  maxChordKm = 560,
): boolean {
  return segmentClear(
    a,
    b,
    (p) => {
      const cid = getCountryAtPoint(p);
      return cid !== null && canLandUnitEnterPoint(state, actorId, p, cid);
    },
    7,
    maxChordKm,
    (prevPt, nextPt) => {
      const fromOwner = getEffectiveLandOwnerAtPoint(state, prevPt);
      const toOwner = getEffectiveLandOwnerAtPoint(state, nextPt);
      if (!fromOwner || !toOwner || fromOwner === toOwner) return true;
      return canCrossLandTransition(state, actorId, fromOwner, toOwner, nextPt);
    },
  );
}

/** Checks if a direct segment passes right through any stationary friendly unit's core footprint. */
function segmentCrossesFriendlyCrowd(
  a: GeoPoint,
  b: GeoPoint,
  crowd: FriendlyCrowdMap,
  startCellId: number,
  goalCellId: number,
): boolean {
  if (crowd.blockers.length === 0) return false;
  const distKm = haversineKm(a, b);
  const steps = Math.max(2, Math.ceil(distKm / 24));
  for (let i = 1; i < steps; i++) {
    const pt = slerpGeo(a, b, i / steps);
    const cid = cellIdx(lonToCol(pt.lon), latToRow(pt.lat));
    if (cid === startCellId || cid === goalCellId) continue;
    if ((crowd.cellCost.get(cid) ?? 0) >= 2.2) return true;
    for (let bi = 0; bi < crowd.blockers.length; bi++) {
      const blk = crowd.blockers[bi];
      if (Math.abs(pt.lat - blk.lat) > 0.45) continue;
      if (haversineKm(pt, blk) <= 38) return true;
    }
  }
  return false;
}

/** String-pulls a grid cell path into smooth segments that stay strictly inside valid terrain and avoid stationary friendly stacks. */
function stringPullPath(
  rawPoints: GeoPoint[],
  isValidPoint: (p: GeoPoint) => boolean,
  crowd?: FriendlyCrowdMap,
  startCellId = -1,
  goalCellId = -1,
  sampleStepKm = 7,
  maxLookahead = 10,
  maxChordKm = 560,
  canTransition?: (prevPt: GeoPoint, nextPt: GeoPoint) => boolean,
): GeoPoint[] {
  if (rawPoints.length <= 2) return rawPoints;
  const pulled: GeoPoint[] = [rawPoints[0]];
  let anchor = 0;

  while (anchor < rawPoints.length - 1) {
    let furthest = anchor + 1;
    const limit = Math.min(rawPoints.length - 1, anchor + maxLookahead);
    for (let probe = limit; probe > anchor + 1; probe--) {
      if (
        !segmentClear(
          rawPoints[anchor],
          rawPoints[probe],
          isValidPoint,
          sampleStepKm,
          maxChordKm,
          canTransition,
        )
      ) {
        continue;
      }
      if (
        crowd &&
        crowd.blockers.length > 0 &&
        segmentCrossesFriendlyCrowd(
          rawPoints[anchor],
          rawPoints[probe],
          crowd,
          startCellId,
          goalCellId,
        )
      ) {
        continue;
      }
      furthest = probe;
      break;
    }
    pulled.push(rawPoints[furthest]);
    anchor = furthest;
  }

  return pulled;
}

/** Cells to search before it pays to find out whether there is a way at all. Many routes are found sooner. */
const LONG_SEARCH_CELLS = 400;

function runGridAStar(
  grid: NavGridData,
  startCol: number,
  startRow: number,
  goalCol: number,
  goalRow: number,
  isPassable: (col: number, row: number) => boolean,
  allowWrap: boolean,
  maxExpansions = 35000,
  extraCellCost?: (cellId: number) => number,
  heuristicWeight = 1.0,
  canStep?: (fromCol: number, fromRow: number, toCol: number, toRow: number) => boolean,
  /** Asked once the search has gone on for a while, to stop it from looking everywhere for a way that does not exist */
  isGoalInReach?: () => boolean,
): Array<[number, number]> | null {
  if (startCol === goalCol && startRow === goalRow) {
    return [[goalCol, goalRow]];
  }

  astarRunCounter = (astarRunCounter + 1) >>> 0;
  if (astarRunCounter >= 0x3fffffff) {
    astarStateStamp.fill(0);
    astarRunCounter = 1;
  }
  const seenTag = astarRunCounter << 1;
  const closedTag = seenTag | 1;

  const startId = startRow * COLS + startCol;
  const goalId = goalRow * COLS + goalCol;
  astarGScore[startId] = 0;
  astarCameFrom[startId] = -1;
  astarStateStamp[startId] = seenTag;

  const open = new MinHeap();
  open.push(startId, gridHeuristic(startCol, startRow, goalCol, goalRow));

  let expansions = 0;
  while (open.size > 0 && expansions < maxExpansions) {
    const curr = open.pop();
    if (curr === goalId) {
      const cells: Array<[number, number]> = [];
      let trace = curr;
      while (trace !== -1 && trace !== startId) {
        const r = Math.floor(trace / COLS);
        const c = trace - r * COLS;
        cells.push([c, r]);
        trace = astarCameFrom[trace];
      }
      cells.reverse();
      return cells;
    }

    if (astarStateStamp[curr] === closedTag) continue;
    astarStateStamp[curr] = closedTag;
    expansions += 1;
    if (expansions === LONG_SEARCH_CELLS && isGoalInReach && !isGoalInReach()) return null;

    const r = Math.floor(curr / COLS);
    const c = curr - r * COLS;
    const cosLat = grid.cosLatByRow[r];
    const currG = astarGScore[curr];

    for (let dr = -1; dr <= 1; dr++) {
      const nr = r + dr;
      if (nr < 0 || nr >= ROWS) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        let nc = c + dc;
        if (nc < 0 || nc >= COLS) {
          if (!allowWrap) continue;
          nc = wrapCol(nc);
        }
        const nid = nr * COLS + nc;
        if (astarStateStamp[nid] === closedTag) continue;

        if (!isPassable(nc, nr)) continue;
        if (canStep && !canStep(c, r, nc, nr)) continue;
        // Prevent diagonal corner-cutting across land/sea/border/non-combatant barriers!
        if (dr !== 0 && dc !== 0) {
          if (!isPassable(nc, r) || !isPassable(c, nr)) continue;
          if (
            canStep &&
            (!canStep(c, r, nc, r) ||
              !canStep(nc, r, nc, nr) ||
              !canStep(c, r, c, nr) ||
              !canStep(c, nr, nc, nr))
          ) {
            continue;
          }
        }

        const stepCost =
          Math.hypot(dc * cosLat, dr) + (extraCellCost ? extraCellCost(nid) : 0);
        const prevStamp = astarStateStamp[nid];
        const prevG = prevStamp === seenTag ? astarGScore[nid] : Infinity;
        const tentativeG = currG + stepCost;

        if (tentativeG < prevG) {
          astarGScore[nid] = tentativeG;
          astarCameFrom[nid] = curr;
          astarStateStamp[nid] = seenTag;
          open.push(nid, tentativeG + heuristicWeight * gridHeuristic(nc, nr, goalCol, goalRow));
        }
      }
    }
  }

  return null;
}

function areFriendlyNations(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return true;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (!na || !nb) return false;
  if (na.puppetOf === b || nb.puppetOf === a) return true;
  const st = na.relations[b]?.stance ?? nb.relations[a]?.stance;
  return st === "ALLY" || st === "STRATEGIC_PARTNER";
}

interface FriendlyCrowdMap {
  readonly cellCost: Map<number, number>;
  readonly blockers: GeoPoint[];
}

function buildFriendlyCrowdCostMap(
  state: GameState,
  actorId: NationId,
  naval: boolean,
  startCellId: number,
  goalCellId: number,
  excludeUnitIds?: ReadonlySet<string>,
): FriendlyCrowdMap {
  const cellCost = new Map<number, number>();
  const blockers: GeoPoint[] = [];
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0) continue;
    if (excludeUnitIds?.has(u.id)) continue;
    if (!areFriendlyNations(state, actorId, u.nationId)) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (naval) {
      if (dom !== "NAVAL" && !u.atSea) continue;
    } else {
      if (u.atSea || (dom !== "GROUND" && dom !== "STRATEGIC")) continue;
    }
    // Only route A* detours around STATIONARY / combat-locked friendly units;
    // actively marching allies flow past each other via continuous lane steering without bloating narrow corridors!
    const isStationary = u.waypoints.length === 0 || Boolean(u.engagedWithId);
    if (!isStationary) continue;

    const uc = lonToCol(u.pos.lon);
    const ur = latToRow(u.pos.lat);
    const centerId = cellIdx(uc, ur);
    if (centerId === startCellId || centerId === goalCellId) continue;

    blockers.push(u.pos);
    cellCost.set(centerId, (cellCost.get(centerId) ?? 0) + 2.8);

    for (let dr = -1; dr <= 1; dr++) {
      const nr = ur + dr;
      if (nr < 0 || nr >= ROWS) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const nid = cellIdx(uc + dc, nr);
        if (nid === startCellId || nid === goalCellId) continue;
        const ringPen = dr === 0 || dc === 0 ? 0.55 : 0.25;
        cellCost.set(nid, (cellCost.get(nid) ?? 0) + ringPen);
      }
    }
  }
  return { cellCost, blockers };
}

/** Pulls a border/coastal grid cell center safely inside permitted land so waypoints never sit on an illegal edge. */
function safePermittedCellPoint(
  grid: NavGridData,
  col: number,
  row: number,
  isValidLandPoint: (p: GeoPoint) => boolean,
): GeoPoint {
  const center = cellCenter(col, row);
  const id = cellIdx(col, row);
  if (grid.isBoundaryCell[id] === 0 && isValidLandPoint(center)) {
    return center;
  }

  // Push away from non-permitted or ocean 8-neighbors first
  let pushLon = 0;
  let pushLat = 0;
  for (let dr = -1; dr <= 1; dr++) {
    const nr = row + dr;
    if (nr < 0 || nr >= ROWS) continue;
    for (let dc = -1; dc <= 1; dc++) {
      if (dr === 0 && dc === 0) continue;
      const nbPt = cellCenter(wrapCol(col + dc), nr);
      if (!isValidLandPoint(nbPt)) {
        pushLon -= dc;
        pushLat -= dr;
      }
    }
  }
  if (pushLon !== 0 || pushLat !== 0) {
    const mag = Math.hypot(pushLon, pushLat);
    for (const offsetDeg of [0.16, 0.24]) {
      const nudged: GeoPoint = {
        lon: normalizeLon(center.lon + (pushLon / mag) * offsetDeg),
        lat: clampLat(center.lat + (pushLat / mag) * offsetDeg),
      };
      if (isValidLandPoint(nudged)) return nudged;
    }
  }

  if (isValidLandPoint(center)) return center;

  for (const radDeg of [0.14, 0.24]) {
    for (let k = 0; k < 8; k++) {
      const ang = (k * Math.PI) / 4;
      const probe: GeoPoint = {
        lon: normalizeLon(center.lon + Math.cos(ang) * radDeg),
        lat: clampLat(center.lat + Math.sin(ang) * radDeg),
      };
      if (isValidLandPoint(probe)) return probe;
    }
  }
  return center;
}

const COUNTRY_NEIGHBORS_BY_ID: Readonly<Record<NationId, readonly NationId[]>> = Object.fromEntries(
  WORLD_COUNTRIES.map((c) => [c.id, c.neighbors]),
);

/**
 * Fast 176-node country-graph BFS verifying whether `startCountry` and `goalCountry` are connected
 * through countries `cid` that `actorId` can legally traverse (or that have active occupation grids).
 * Prevents flooding 28,000 grid cells when neutral buffer states separate two warring countries!
 */
function isCountryGraphReachableForActor(
  state: GameState,
  actorId: NationId,
  startCountry: NationId | null,
  goalCountry: NationId | null,
): boolean {
  if (!startCountry || !goalCountry) return true;
  if (startCountry === goalCountry) return true;

  const visited = new Set<NationId>([startCountry]);
  const queue: NationId[] = [startCountry];
  let head = 0;

  while (head < queue.length) {
    const curr = queue[head++];
    const currSov = getBaseTerritorySovereign(state, curr);
    const neighbors = COUNTRY_NEIGHBORS_BY_ID[curr];
    if (!neighbors) continue;
    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i];
      if (visited.has(nb)) continue;
      const nbSov = getBaseTerritorySovereign(state, nb);
      if (!canLandUnitReachCountry(state, actorId, nbSov) && !state.occupationGrids[nb]) {
        continue;
      }
      // Block country-graph transition from non-combatant ally `currSov` into enemy `nbSov`
      // unless active occupation grids hold mixed controllers along `curr` or `nb`
      if (
        !state.occupationGrids[curr] &&
        !state.occupationGrids[nb] &&
        !isTerritoryControlledByEmpire(state, actorId, nbSov) &&
        !isFormalAlly(state, actorId, nbSov) &&
        !canLaunchAttackFromHost(state, actorId, currSov, nbSov)
      ) {
        continue;
      }
      if (nb === goalCountry) return true;
      visited.add(nb);
      queue.push(nb);
    }
  }
  return false;
}

/**
 * Computes a realistic OVERLAND path from `from` to `to`:
 * - Stays 100% on land (routes around seas, lakes, bays, and oceans).
 * - Stays 100% inside `actorId`'s sovereign borders + active war enemy territories (NEVER enters neutral states!).
 * - Prefers interior clearance from jagged borders and routes smoothly around friendly unit stacks!
 * - Returns `[]` if destination is unreachable overland.
 */
export function computeLandPath(
  state: GameState,
  actorId: NationId,
  from: GeoPoint,
  to: GeoPoint,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  return withStableBorders(state, () => findLandPath(state, actorId, from, to, excludeUnitIds));
}

function findLandPath(
  state: GameState,
  actorId: NationId,
  from: GeoPoint,
  to: GeoPoint,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  const grid = buildNavGrid();

  // First check destination point permission (respecting adjusted peacetime annexed borders)!
  const destCountry = getCountryAtPoint(to);
  if (!destCountry || !canLandUnitEnterPoint(state, actorId, to, destCountry)) {
    // Reject leaving borders into ocean or non-war nations!
    return [];
  }

  const startSnap = snapToNearestPermittedLand(state, actorId, from, 8);
  const goalSnap = snapToNearestPermittedLand(state, actorId, to, 4);
  if (!startSnap || !goalSnap) return [];

  const isPermittedCell = (c: number, r: number): boolean => isLandCellPermitted(grid, state, actorId, c, r);
  const nodeAt = (c: number, r: number): GeoPoint => getLandNode(grid, c, r);
  const startCell =
    findGridEntry(startSnap.point, isPermittedCell, nodeAt, (node) =>
      isLandSegmentClear(state, actorId, startSnap.point, node),
    ) ?? startSnap;
  const goalCell =
    findGridEntry(goalSnap.point, isPermittedCell, nodeAt, (node) =>
      isLandSegmentClear(state, actorId, node, goalSnap.point),
    ) ?? goalSnap;

  const startCellId = cellIdx(startCell.col, startCell.row);
  const goalCellId = cellIdx(goalCell.col, goalCell.row);

  // O(1) landmass disconnect short-circuit: never run A* across oceans/seas (e.g. China -> Taiwan, USA -> Eurasia)!
  if (
    grid.landmassId[startCellId] >= 0 &&
    grid.landmassId[goalCellId] >= 0 &&
    grid.landmassId[startCellId] !== grid.landmassId[goalCellId]
  ) {
    return [];
  }

  // O(V) country-neighbor short-circuit: never flood-fill grid when neutral states block all land borders!
  const startOwnerIdx = grid.ownerIdx[startCellId];
  const goalOwnerIdx = grid.ownerIdx[goalCellId];
  const startCid = startOwnerIdx >= 0 ? WORLD_COUNTRIES[startOwnerIdx].id : getCountryAtPoint(startSnap.point);
  const goalCid = goalOwnerIdx >= 0 ? WORLD_COUNTRIES[goalOwnerIdx].id : destCountry;
  if (!isCountryGraphReachableForActor(state, actorId, startCid, goalCid)) {
    return [];
  }

  const isValidLandPoint = (p: GeoPoint): boolean => {
    const cid = getCountryAtPoint(p);
    return cid !== null && canLandUnitEnterPoint(state, actorId, p, cid);
  };

  const checkPointTransition = (prevPt: GeoPoint, nextPt: GeoPoint): boolean => {
    const fromOwner = getEffectiveLandOwnerAtPoint(state, prevPt);
    const toOwner = getEffectiveLandOwnerAtPoint(state, nextPt);
    if (!fromOwner || !toOwner || fromOwner === toOwner) return true;
    return canCrossLandTransition(state, actorId, fromOwner, toOwner, nextPt);
  };

  const crowdCost = buildFriendlyCrowdCostMap(
    state,
    actorId,
    false,
    startCellId,
    goalCellId,
    excludeUnitIds,
  );

  // Fast direct overland check first when clear of borders, non-combatant sanctuary edges, AND friendly divisions
  if (
    !segmentCrossesFriendlyCrowd(from, goalSnap.point, crowdCost, startCellId, goalCellId) &&
    segmentClear(from, goalSnap.point, isValidLandPoint, 7, 560, checkPointTransition)
  ) {
    return [goalSnap.point];
  }

  const isGoalInReach = () => isCellInReach(grid, state, actorId, startCellId, goalCellId);
  if (getLandRules(state, actorId)?.reach && !isGoalInReach()) return [];

  // Terrain between cells is known up front. Borders move with the war, so legs that touch occupied, contested or
  // third-party soil are checked against the live rules afterwards, and the search reruns around any that fail.
  const closedEdges = new Set<number>();
  const canStep = (fc: number, fr: number, tc: number, tr: number): boolean =>
    getLandEdgeKind(grid, fc, fr, tc, tr) !== EDGE_BLOCKED &&
    (closedEdges.size === 0 || !closedEdges.has(edgeSlot(fc, fr, tc, tr))) &&
    isCellStepAllowed(grid, state, actorId, fr * COLS + fc, tr * COLS + tc);

  const hasUniformRules = new Map<number, boolean>();
  const isUniformCountry = (ownerIdx: number): boolean => {
    let uniform = hasUniformRules.get(ownerIdx);
    if (uniform === undefined) {
      const cid = ownerIdx >= 0 ? WORLD_COUNTRIES[ownerIdx].id : null;
      uniform =
        cid !== null &&
        !state.occupationGrids[cid] &&
        state.nations[cid]?.alive !== false &&
        !areInHostilities(state, actorId, cid);
      hasUniformRules.set(ownerIdx, uniform);
    }
    return uniform;
  };
  const findIllegalLeg = (cells: ReadonlyArray<readonly [number, number]>): number => {
    for (let i = 1; i < cells.length; i++) {
      const [ac, ar] = cells[i - 1];
      const [bc, br] = cells[i];
      if (
        getLandEdgeKind(grid, ac, ar, bc, br) === EDGE_OPEN &&
        isUniformCountry(grid.ownerIdx[cellIdx(ac, ar)]) &&
        isUniformCountry(grid.ownerIdx[cellIdx(bc, br)])
      ) {
        continue;
      }
      if (!segmentClear(nodeAt(ac, ar), nodeAt(bc, br), isValidLandPoint, 7, 560, checkPointTransition)) {
        return i;
      }
    }
    return -1;
  };

  let route: Array<[number, number]> | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const cells = runGridAStar(
      grid,
      startCell.col,
      startCell.row,
      goalCell.col,
      goalCell.row,
      isPermittedCell,
      true,
      28000,
      (nid) => {
        // Gentle border/coast inset penalty (+0.42) keeps paths off jagged border edges + stationary friendly avoidance!
        const borderPen = grid.isBoundaryCell[nid] === 1 ? 0.42 : 0;
        return borderPen + (crowdCost.cellCost.get(nid) ?? 0);
      },
      1.0,
      canStep,
      isGoalInReach,
    );
    if (!cells) break;
    route = startCellId === goalCellId ? cells : [[startCell.col, startCell.row], ...cells];
    const badLeg = findIllegalLeg(route);
    if (badLeg < 0) break;
    closedEdges.add(edgeSlot(...route[badLeg - 1], ...route[badLeg]));
  }
  if (!route) return [];

  const raw = dropRepeatedPoints([
    from,
    // Off its own ground (a city drawn just offshore, a border that moved): step back onto it first
    ...(isValidLandPoint(from) ? [] : [startSnap.point]),
    ...route.map(([c, r]) => nodeAt(c, r)),
    isValidLandPoint(goalSnap.point)
      ? goalSnap.point
      : safePermittedCellPoint(grid, goalSnap.col, goalSnap.row, isValidLandPoint),
  ]);

  const smoothed = stringPullPath(
    raw,
    isValidLandPoint,
    crowdCost,
    startCellId,
    goalCellId,
    7,
    10,
    560,
    checkPointTransition,
  );
  return smoothed.slice(1);
}

/**
 * Computes a realistic OCEAN path for Boats / Submarines from `from` to `to`:
 * - Stays 100% on ocean water (routes around peninsulas, islands, and continents, threading real straits/canals).
 * - Routes smoothly around friendly fleets when `state` and `actorId` are provided.
 * - Never attempts to route between disconnected inland seas (e.g., World Ocean -> Caspian Sea).
 * - If user clicks a coastal city/shoreline, automatically snaps destination to offshore ocean water!
 */
export function computeOceanPath(
  from: GeoPoint,
  to: GeoPoint,
  state?: GameState,
  actorId?: NationId,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  const grid = buildNavGrid();

  const oceanStart = snapToNearestOcean(from, 16);
  if (!oceanStart) return [];

  const startCell = findGridEntry(
    oceanStart,
    (c, r) => isTrueOceanCell(grid, c, r),
    cellCenter,
    (node) => isWaterSegmentClear(oceanStart, node),
  );
  if (!startCell) return [];
  const startCellId = cellIdx(startCell.col, startCell.row);
  const startBasin = grid.oceanBasinId[startCellId];

  const oceanGoal = snapToNearestOcean(to, 12, startBasin);
  if (!oceanGoal) return [];

  const goalCell = findGridEntry(
    oceanGoal,
    (c, r) => isTrueOceanCell(grid, c, r) && grid.oceanBasinId[cellIdx(c, r)] === startBasin,
    cellCenter,
    (node) => isWaterSegmentClear(node, oceanGoal),
  );
  if (!goalCell) return [];
  const goalCellId = cellIdx(goalCell.col, goalCell.row);

  const isValidWaterPoint = (p: GeoPoint): boolean => isNavigableWaterPoint(p);

  const crowdCost: FriendlyCrowdMap =
    state && actorId
      ? buildFriendlyCrowdCostMap(state, actorId, true, startCellId, goalCellId, excludeUnitIds)
      : { cellCost: new Map<number, number>(), blockers: [] };

  const needsStartLeadIn = haversineKm(from, oceanStart) > 4;

  if (
    !segmentCrossesFriendlyCrowd(oceanStart, oceanGoal, crowdCost, startCellId, goalCellId) &&
    segmentClear(oceanStart, oceanGoal, isValidWaterPoint, 12, 720)
  ) {
    return needsStartLeadIn ? [oceanStart, oceanGoal] : [oceanGoal];
  }

  const cells = runGridAStar(
    grid,
    startCell.col,
    startCell.row,
    goalCell.col,
    goalCell.row,
    (c, r) => isTrueOceanCell(grid, c, r),
    true,
    45000,
    crowdCost.cellCost.size > 0 ? (nid) => crowdCost.cellCost.get(nid) ?? 0 : undefined,
    1.22,
    (c, r, nc, nr) => isWaterEdgeOpen(grid, c, r, nc, nr),
  );
  if (!cells) return [];

  const raw = dropRepeatedPoints([
    oceanStart,
    cellCenter(startCell.col, startCell.row),
    ...cells.map(([c, r]) => cellCenter(c, r)),
    oceanGoal,
  ]);

  // Use 12 km open-water sampling & 8-cell lookahead on 55 km ocean cells so trans-oceanic paths smooth in < 0.8ms!
  const smoothed = stringPullPath(
    raw,
    isValidWaterPoint,
    crowdCost,
    startCellId,
    goalCellId,
    12,
    8,
    680,
  );
  return needsStartLeadIn ? smoothed : smoothed.slice(1);
}

interface CoastPortPair {
  readonly landPt: GeoPoint;
  readonly seaPt: GeoPoint;
  readonly basin: number;
}

/** Where units on this land cell can board or land, and the water next to it. */
function findCoastSpot(
  grid: NavGridData,
  c: number,
  r: number,
  requiredBasin: number,
  isValidLandPoint: (p: GeoPoint) => boolean,
): CoastPortPair | null {
  const landPt = safePermittedCellPoint(grid, c, r, isValidLandPoint);
  if (!isValidLandPoint(landPt)) return null;
  // Boarding and landing both cross this leg, so every point must be permitted soil or open water
  const isShoreLegPoint = (p: GeoPoint): boolean => isNavigableWaterPoint(p) || isValidLandPoint(p);

  for (let sdr = -1; sdr <= 1; sdr++) {
    const sr = r + sdr;
    if (sr < 1 || sr >= ROWS - 1) continue;
    for (let sdc = -1; sdc <= 1; sdc++) {
      if (sdr === 0 && sdc === 0) continue;
      const sc = wrapCol(c + sdc);
      const sid = cellIdx(sc, sr);
      if (grid.oceanPassable[sid] !== 1) continue;
      const basin = grid.oceanBasinId[sid];
      if (requiredBasin >= 0 && basin !== requiredBasin) continue;
      const seaPt = cellCenter(sc, sr);
      // A carved channel cell can be dry land: units only board or land at a point that really is at sea
      if (
        !isPointOnLand(seaPt) &&
        isNavigableWaterPoint(seaPt) &&
        segmentClear(landPt, seaPt, isShoreLegPoint, 7)
      ) {
        return { landPt, seaPt, basin };
      }
    }
  }
  return null;
}

/**
 * Scans outward around `(refCol, refRow)` on `refLandmass` for the nearest permitted coastal land cell
 * directly adjacent to a navigable ocean cell (optionally restricted to `requiredBasin`).
 */
function findNearestPermittedCoastPair(
  grid: NavGridData,
  state: GameState,
  actorId: NationId,
  refPt: GeoPoint,
  refCol: number,
  refRow: number,
  maxRings: number,
  requiredBasin = -1,
  attackTargetEnemyId?: NationId,
): CoastPortPair | null {
  const refLandmass = grid.landmassId[cellIdx(refCol, refRow)];
  const isValidLandPoint = (p: GeoPoint): boolean => {
    const cid = getCountryAtPoint(p);
    if (!cid || !canLandUnitEnterPoint(state, actorId, p, cid)) return false;
    if (attackTargetEnemyId) {
      const host = getEffectiveLandOwnerAtPoint(state, p, cid);
      if (!canLaunchAttackFromHost(state, actorId, host, attackTargetEnemyId)) {
        return false;
      }
    }
    return true;
  };
  const coastSpots = getLandRules(state, actorId)?.coastSpots;
  const knownSpots =
    coastSpots &&
    remember(
      coastSpots,
      `${attackTargetEnemyId ?? ""}|${requiredBasin}`,
      () => new Map<number, CoastPortPair | null>(),
    );

  let best: CoastPortPair | null = null;
  let bestDist = Infinity;

  for (let ring = 0; ring <= maxRings; ring++) {
    for (let dr = -ring; dr <= ring; dr++) {
      const r = refRow + dr;
      if (r < 1 || r >= ROWS - 1) continue;
      for (let dc = -ring; dc <= ring; dc++) {
        if (ring > 0 && Math.abs(dr) !== ring && Math.abs(dc) !== ring) continue;
        const c = wrapCol(refCol + dc);
        const id = cellIdx(c, r);
        if (grid.isBesideWater[id] === 0) continue;
        if (refLandmass >= 0 && grid.landmassId[id] !== refLandmass) continue;
        if (!isLandCellPermitted(grid, state, actorId, c, r)) continue;

        const spot = remember(knownSpots, id, () => findCoastSpot(grid, c, r, requiredBasin, isValidLandPoint));
        if (!spot) continue;
        const d = haversineKm(refPt, spot.landPt);
        if (d < bestDist) {
          bestDist = d;
          best = spot;
        }
      }
    }
    // Allow 1 extra ring after first hit to pick the truest minimum Euclidean distance
    if (best && ring >= 1) return best;
  }

  return best;
}

/**
 * Computes a realistic AMPHIBIOUS / SEA-LIFT path (`Overland -> Port -> Ocean Route -> Enemy Beach -> Inland`)
 * ONLY when no pure overland route exists between `from` and `to`, while strictly enforcing war border permissions!
 */
export function computeAmphibiousPath(
  state: GameState,
  actorId: NationId,
  from: GeoPoint,
  to: GeoPoint,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  return withStableBorders(state, () => findAmphibiousPath(state, actorId, from, to, excludeUnitIds));
}

function findAmphibiousPath(
  state: GameState,
  actorId: NationId,
  from: GeoPoint,
  to: GeoPoint,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  const grid = buildNavGrid();

  const destCountry = getCountryAtPoint(to);
  if (!destCountry || !canLandUnitEnterPoint(state, actorId, to, destCountry)) {
    return [];
  }

  const effectiveDestOwner =
    getEffectiveLandOwnerAtPoint(state, to, destCountry) ?? destCountry;
  const isFriendlyDest =
    effectiveDestOwner === actorId ||
    isFormalAlly(state, actorId, effectiveDestOwner) ||
    state.nations[effectiveDestOwner]?.puppetOf === actorId ||
    (state.nations[effectiveDestOwner]?.alive === false &&
      Boolean(state.nations[actorId]?.occupations[effectiveDestOwner]));

  // Overseas amphibious sea-lift invasions onto foreign hostile soil require Total War (never Border Hostilities!)
  if (!isFriendlyDest && !areAtFullWar(state, actorId, effectiveDestOwner)) {
    return [];
  }
  const attackEnemyId = !isFriendlyDest ? effectiveDestOwner : undefined;

  const goalSnap = snapToNearestPermittedLand(state, actorId, to, 4);
  if (!goalSnap) return [];

  // Case A: Unit is ALREADY embarked at sea (mid-voyage redirection!)
  const fromCountry = getCountryAtPoint(from);
  if (
    isNavigableWaterPoint(from) &&
    (!fromCountry || !canLandUnitEnterPoint(state, actorId, from, fromCountry))
  ) {
    const curOcean = snapToNearestOcean(from, 4);
    if (!curOcean) return [];
    const curBasin = getOceanBasinAt(curOcean);
    const landing = findNearestPermittedCoastPair(
      grid,
      state,
      actorId,
      goalSnap.point,
      goalSnap.col,
      goalSnap.row,
      36,
      curBasin,
    );
    if (!landing) return [];
    const seaLeg = computeOceanPath(from, landing.seaPt, state, actorId);
    if (seaLeg.length === 0 && haversineKm(from, landing.seaPt) > 65) return [];
    const inlandLeg =
      haversineKm(landing.landPt, goalSnap.point) > 16
        ? computeLandPath(state, actorId, landing.landPt, goalSnap.point, excludeUnitIds)
        : [];
    return [...seaLeg, landing.landPt, ...inlandLeg];
  }

  // Case B: Unit starts on land -> march to nearest reachable permitted port -> sail -> land on beach -> push inland
  const startSnap = snapToNearestPermittedLand(state, actorId, from, 8);
  if (!startSnap) return [];

  // Cannot launch an amphibious invasion against `attackEnemyId` from a non-combatant ally's territory!
  if (attackEnemyId) {
    const startHost = getEffectiveLandOwnerAtPoint(state, startSnap.point);
    if (!canLaunchAttackFromHost(state, actorId, startHost, attackEnemyId)) {
      return [];
    }
  }

  // First check nearest coast on start landmass
  const primaryEmbark = findNearestPermittedCoastPair(
    grid,
    state,
    actorId,
    startSnap.point,
    startSnap.col,
    startSnap.row,
    42,
    -1,
    attackEnemyId,
  );
  if (!primaryEmbark) return [];

  let chosenEmbark: CoastPortPair | null = null;
  let chosenLanding = findNearestPermittedCoastPair(
    grid,
    state,
    actorId,
    goalSnap.point,
    goalSnap.col,
    goalSnap.row,
    38,
    primaryEmbark.basin,
  );

  if (chosenLanding) {
    chosenEmbark = primaryEmbark;
  } else {
    // Fallback if primaryEmbark touched an enclosed sea (e.g. Caspian): find target's main ocean basin first!
    const anyLanding = findNearestPermittedCoastPair(
      grid,
      state,
      actorId,
      goalSnap.point,
      goalSnap.col,
      goalSnap.row,
      38,
    );
    if (!anyLanding) return [];
    const matchingEmbark = findNearestPermittedCoastPair(
      grid,
      state,
      actorId,
      startSnap.point,
      startSnap.col,
      startSnap.row,
      46,
      anyLanding.basin,
      attackEnemyId,
    );
    if (!matchingEmbark) return [];
    chosenEmbark = matchingEmbark;
    chosenLanding = anyLanding;
  }

  let legToPort: GeoPoint[] = [];
  if (
    haversineKm(from, chosenEmbark.landPt) > 18 ||
    !isLandSegmentClear(state, actorId, from, chosenEmbark.landPt)
  ) {
    legToPort = computeLandPath(state, actorId, from, chosenEmbark.landPt, excludeUnitIds);
    if (legToPort.length === 0) return [];
  } else {
    legToPort = [chosenEmbark.landPt];
  }

  const seaLeg = computeOceanPath(chosenEmbark.seaPt, chosenLanding.seaPt, state, actorId);
  if (seaLeg.length === 0 && haversineKm(chosenEmbark.seaPt, chosenLanding.seaPt) > 75) {
    return [];
  }

  let inlandLeg: GeoPoint[] = [];
  if (haversineKm(chosenLanding.landPt, goalSnap.point) > 16) {
    inlandLeg = computeLandPath(state, actorId, chosenLanding.landPt, goalSnap.point, excludeUnitIds);
    if (inlandLeg.length === 0) {
      // Still allow landing at the beachhead if inland path was pinched
      inlandLeg = [];
    }
  }

  return [...legToPort, chosenEmbark.seaPt, ...seaLeg, chosenLanding.landPt, ...inlandLeg];
}
