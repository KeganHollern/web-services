// Free-map smooth frontline & multi-modal operational supply / encirclement engine for HEGEMON.
// Uses persistent simplex territory grids, compact quartic radial kernels, urban hold anchors,
// exact-topology Marching Squares + 2-pass Chaikin corner-cutting, and multi-modal supply BFS.

import {
  COUNTRY_GEOM_BY_ID,
  UNIT_BLUEPRINTS,
  WORLD_COUNTRIES,
  type WorldCountryGeometry,
} from "../data/scenario-2024";
import {
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  canEnterHostileLandAtPoint,
  getBaseTerritorySovereign,
  getEffectiveCountrySovereign,
} from "./conflict";
import {
  clamp,
  clampLat,
  fastTangentKm,
  haversineKm,
  normalizeLon,
  pointInMultiPolygon,
} from "./geo";
import { type GridLines, type Range, getGridLines, isFinelyDivided, layGridLines } from "./grid-lines";
import { getCountryAtPoint } from "./nav";
import { ensureOccupationRecord, syncHeldSites } from "./occupation";
import { withStableBorders } from "./stable-borders";
import { getGroundHold } from "./trenches";
import type {
  CityId,
  CityState,
  GameState,
  GeoPoint,
  NationId,
  OccupationContourSnapshot,
  SerializedOccupationGrid,
  UnitState,
} from "./types";

const DEG2RAD = Math.PI / 180;
const KM_PER_DEG_LAT = 111.32;

// ---------------------------------------------------------------------------
// Static Spatial Metadata & Caches (derived lazily from immutable world data)
// ---------------------------------------------------------------------------

interface BorderContactEdge {
  readonly bIdx: number;
  readonly owner: NationId;
}

interface GridStaticMeta {
  readonly key: string;
  readonly lines: GridLines;
  /** For landMask === 0 cells touching >= 1 land cell: sovereign owner at cell center, or null for open water. */
  readonly borderOwner: readonly (NationId | null | undefined)[];
  /** True for landMask === 1 cells that touch at least one open-water (borderOwner === null) neighbor. */
  readonly isCoastalLandCell: Uint8Array;
  /** Pre-indexed foreign-border neighbor cells for each land cell (empty on interior land cells). */
  readonly landBorderContacts: ReadonlyArray<readonly BorderContactEdge[]>;
}

const GRID_STATIC_CACHE = new Map<string, GridStaticMeta>();
/** The same for grids of large countries, whose lines move with the fighting */
const metaByFittedGrid = new WeakMap<SerializedOccupationGrid, GridStaticMeta>();
const CITY_COASTAL_CACHE = new Map<CityId, boolean>();
const UNIT_COUNTRY_CACHE = new Map<string, { lon: number; lat: number; countryId: NationId | null }>();

const NEIGHBOR_DX = [-1, 0, 1, -1, 1, -1, 0, 1] as const;
const NEIGHBOR_DY = [-1, -1, -1, 0, 0, 1, 1, 1] as const;
/** Half of the eight directions: enough to meet every pair of neighbouring cells once. */
const HALF_NEIGHBORS = [
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const;


// ---------------------------------------------------------------------------
// 1. Fast Country Picking at Arbitrary Geo Coordinates
// ---------------------------------------------------------------------------

function isPointInCountry(lon: number, lat: number, geom: WorldCountryGeometry): boolean {
  const [minLon, minLat, maxLon, maxLat] = geom.bbox;
  if (lat < minLat || lat > maxLat || lon < minLon || lon > maxLon) return false;
  return pointInMultiPolygon(lon, lat, geom.polygons);
}

/**
 * Fast O(1) interior raster + boundary polygon check via `getCountryAtPoint`
 * so map clicks, grid borders, and unit spatial queries pick exact sovereign territories.
 */
export function findCountryAtGeo(pos: GeoPoint): NationId | null {
  return getCountryAtPoint(pos);
}

/**
 * Fast country lookup for a unit by checking cached position, previous country, own nation & neighbors first,
 * falling back to full `WORLD_COUNTRIES` scan and a 22 km coastal beachhead snap for ground units.
 */
function findUnitCountryFast(
  unitId: string,
  pos: GeoPoint,
  _hintNationId: NationId,
  snapCoastalGround: boolean,
): NationId | null {
  const lon = normalizeLon(pos.lon);
  const lat = pos.lat;

  const prev = UNIT_COUNTRY_CACHE.get(unitId);
  if (prev && Math.abs(prev.lon - lon) < 1e-5 && Math.abs(prev.lat - lat) < 1e-5) {
    return prev.countryId;
  }

  // O(1) interior raster + boundary polygon lookup via nav grid!
  let found = getCountryAtPoint({ lon, lat });

  if (found === null && snapCoastalGround) {
    // Coarse Natural Earth coastlines can leave coastal/amphibious ground brigades 5-20 km offshore.
    const dLat = 0.18;
    const cosLat = Math.max(0.2, Math.cos(lat * DEG2RAD));
    const dLon = 0.18 / cosLat;
    const offsets: readonly [number, number][] = [
      [dLon, 0],
      [-dLon, 0],
      [0, dLat],
      [0, -dLat],
    ];
    for (let i = 0; i < offsets.length; i++) {
      const near = getCountryAtPoint({
        lon: normalizeLon(lon + offsets[i][0]),
        lat: clampLat(lat + offsets[i][1]),
      });
      if (near !== null) {
        found = near;
        break;
      }
    }
  }

  if (UNIT_COUNTRY_CACHE.size > 4096) {
    UNIT_COUNTRY_CACHE.clear();
  }
  UNIT_COUNTRY_CACHE.set(unitId, { lon, lat, countryId: found });
  return found;
}

function isCityCoastal(city: CityState): boolean {
  const cached = CITY_COASTAL_CACHE.get(city.id);
  if (cached !== undefined) return cached;

  const lat = city.pos.lat;
  const lon = normalizeLon(city.pos.lon);
  const cosLat = Math.max(0.2, Math.cos(lat * DEG2RAD));
  const rLat = 0.34; // ~38 km
  const rLon = 0.34 / cosLat;

  let coastal = false;
  for (let i = 0; i < 8; i++) {
    const ang = (i * Math.PI) / 4;
    const sampleLon = normalizeLon(lon + Math.cos(ang) * rLon);
    const sampleLat = clampLat(lat + Math.sin(ang) * rLat);
    if (findCountryAtGeo({ lon: sampleLon, lat: sampleLat }) === null) {
      coastal = true;
      break;
    }
  }
  CITY_COASTAL_CACHE.set(city.id, coastal);
  return coastal;
}

// ---------------------------------------------------------------------------
// Diplomatic Helpers
// ---------------------------------------------------------------------------

function areNationsAtWar(state: GameState, a: NationId, b: NationId): boolean {
  return areHostileOrAtWar(state, a, b);
}

function isCountryAtWar(state: GameState, countryId: NationId): boolean {
  const nation = state.nations[countryId];
  if (nation) {
    const peers = Object.keys(nation.relations);
    for (let i = 0; i < peers.length; i++) {
      const st = nation.relations[peers[i]]?.stance;
      if (st === "DECLARED_WAR" || st === "PROXY_HOSTILITY") {
        return true;
      }
    }
  }
  const allIds = Object.keys(state.nations);
  for (let i = 0; i < allIds.length; i++) {
    const other = state.nations[allIds[i]];
    if (!other || other.id === countryId) continue;
    const st = other.relations[countryId]?.stance;
    if (st === "DECLARED_WAR" || st === "PROXY_HOSTILITY") {
      return true;
    }
  }
  return false;
}

function buildCountriesAtWarSet(state: GameState): Set<NationId> {
  const atWar = new Set<NationId>();
  const allIds = Object.keys(state.nations);
  for (let i = 0; i < allIds.length; i++) {
    const idA = allIds[i];
    const nation = state.nations[idA];
    if (!nation) continue;
    const peers = Object.keys(nation.relations);
    for (let j = 0; j < peers.length; j++) {
      const idB = peers[j];
      const st = nation.relations[idB]?.stance;
      if (st === "DECLARED_WAR" || st === "PROXY_HOSTILITY") {
        atWar.add(idA);
        atWar.add(idB);
      }
    }
  }
  return atWar;
}

function areAlliedOrSame(state: GameState, a: NationId, b: NationId): boolean {
  const sa = getBaseTerritorySovereign(state, a);
  const sb = getBaseTerritorySovereign(state, b);
  if (sa === sb) return true;
  if (areNationsAtWar(state, sa, sb)) return false;
  const na = state.nations[sa];
  const nb = state.nations[sb];
  if (!na || !nb) return false;
  if (na.puppetOf === sb || nb.puppetOf === sa) return true;
  if (na.puppetOf !== undefined && na.puppetOf === nb.puppetOf) return true;
  const sAB = na.relations[sb]?.stance;
  const sBA = nb.relations[sa]?.stance;
  return sAB === "ALLY" || sBA === "ALLY";
}

function areFriendlyForSupply(
  state: GameState,
  unitNationId: NationId,
  hubControllerId: NationId,
  atWarSet?: ReadonlySet<NationId>,
): boolean {
  const su = getBaseTerritorySovereign(state, unitNationId);
  const sh = getBaseTerritorySovereign(state, hubControllerId);
  if (areAlliedOrSame(state, su, sh)) return true;
  if (areNationsAtWar(state, su, sh)) return false;
  const nu = state.nations[su];
  const nh = state.nations[sh];
  if (!nu || !nh) return false;
  const sUH = nu.relations[sh]?.stance;
  const sHU = nh.relations[su]?.stance;
  if (sUH === "STRATEGIC_PARTNER" || sHU === "STRATEGIC_PARTNER") {
    if (atWarSet) {
      return atWarSet.has(su) && atWarSet.has(sh);
    }
    return isCountryAtWar(state, unitNationId) && isCountryAtWar(state, hubControllerId);
  }
  return false;
}

/**
 * Which of `factions` hold land in `countryId` together. Occupiers at war with its owner but not with each other are one
 * side and share a number; the owner and every settled occupier stand alone.
 */
export function groupOccupiersIntoSides(
  state: GameState,
  countryId: NationId,
  factions: readonly NationId[],
): number[] {
  const ownerId = getBaseTerritorySovereign(state, countryId);
  const alliances: { side: number; members: NationId[] }[] = [];
  return factions.map((id, index) => {
    const isInvader = id !== countryId && id !== ownerId && areNationsAtWar(state, id, ownerId);
    if (!isInvader) return index;
    const joined = alliances.find(({ members }) => members.every((other) => !areNationsAtWar(state, id, other)));
    if (joined) {
      joined.members.push(id);
      return joined.side;
    }
    alliances.push({ side: index, members: [id] });
    return index;
  });
}

function nationHasTech(state: GameState, nationId: NationId, techId: string): boolean {
  const techs = state.nations[nationId]?.researchedTechs;
  return techs !== undefined && techs.includes(techId);
}

// ---------------------------------------------------------------------------
// 2. Occupation Grid Instantiation & Static Border Metadata
// ---------------------------------------------------------------------------

function computeClampedCountryBbox(
  state: GameState,
  countryId: NationId,
  geom: WorldCountryGeometry,
): [number, number, number, number] {
  let minLon = geom.bbox[0];
  let minLat = geom.bbox[1];
  let maxLon = geom.bbox[2];
  let maxLat = geom.bbox[3];

  if (countryId === "RUS") {
    // Main Eurasia clamp avoids -180..+180 antimeridian stretch across empty ocean.
    minLon = 27;
    maxLon = 180;
    minLat = 41;
    maxLat = 78;
    const units = Object.values(state.units);
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.hp <= 0 || UNIT_BLUEPRINTS[u.type].frontlineWeight <= 0) continue;
      if (!u.isInsurgent && !areNationsAtWar(state, u.nationId, "RUS")) continue;
      const lon = normalizeLon(u.pos.lon);
      const lat = u.pos.lat;
      // Include Kaliningrad if combat actively reaches it while keeping Eurasia crisp.
      if (lon >= 19 && lon < 27 && lat >= 53.5 && lat <= 56 && isPointInCountry(lon, lat, geom)) {
        minLon = Math.min(minLon, 19.2);
      }
    }
    for (const c of Object.values(state.cities)) {
      if (c.countryId === "RUS" && c.controllerId !== "RUS" && c.pos.lon >= 19 && c.pos.lon < 27) {
        minLon = Math.min(minLon, 19.2);
        break;
      }
    }
  } else if (countryId === "USA") {
    // Continental USA unless ground combat occurs in Alaska / Hawaii.
    minLon = -126;
    maxLon = -66;
    minLat = 24;
    maxLat = 50;
    const units = Object.values(state.units);
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.hp <= 0 || UNIT_BLUEPRINTS[u.type].frontlineWeight <= 0) continue;
      if (!u.isInsurgent && !areNationsAtWar(state, u.nationId, "USA")) continue;
      const lon = normalizeLon(u.pos.lon);
      const lat = u.pos.lat;
      if ((lon < -126 || lon > -66 || lat < 24 || lat > 50) && isPointInCountry(lon, lat, geom)) {
        minLon = Math.min(minLon, lon - 2.5);
        maxLon = Math.max(maxLon, lon + 2.5);
        minLat = Math.min(minLat, lat - 2.0);
        maxLat = Math.max(maxLat, lat + 2.0);
      }
    }
    minLon = Math.max(geom.bbox[0], minLon);
    maxLon = Math.min(geom.bbox[2], maxLon);
    minLat = Math.max(geom.bbox[1], minLat);
    maxLat = Math.min(geom.bbox[3], maxLat);
  } else if (countryId === "FRA") {
    // Metropolitan France unless hostile ground units fight in French Guiana.
    let guianaActive = false;
    const units = Object.values(state.units);
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.hp <= 0 || UNIT_BLUEPRINTS[u.type].frontlineWeight <= 0) continue;
      if (!u.isInsurgent && !areNationsAtWar(state, u.nationId, "FRA")) continue;
      const lon = normalizeLon(u.pos.lon);
      if (lon < -20 && isPointInCountry(lon, u.pos.lat, geom)) {
        guianaActive = true;
        break;
      }
    }
    if (!guianaActive) {
      minLon = -5.2;
      maxLon = 10.0;
      minLat = 41.2;
      maxLat = 51.5;
    }
  } else if (countryId === "FJI") {
    // Avoid -180..+180 wrap on Fiji.
    minLon = 177.0;
    maxLon = 180.0;
    minLat = -18.6;
    maxLat = -15.8;
  }

  const rawSpanLon = Math.max(0.4, maxLon - minLon);
  const rawSpanLat = Math.max(0.4, maxLat - minLat);
  const padLon = Math.max(0.18, rawSpanLon * 0.045);
  const padLat = Math.max(0.18, rawSpanLat * 0.045);

  return [
    Math.max(-180, minLon - padLon),
    Math.max(-85, minLat - padLat),
    Math.min(180, maxLon + padLon),
    Math.min(85, maxLat + padLat),
  ];
}

function registerFactionOnGrid(grid: SerializedOccupationGrid, factionId: NationId): number[] {
  let arr = grid.weights[factionId];
  if (!arr) {
    arr = new Array<number>(grid.width * grid.height).fill(0);
    grid.weights[factionId] = arr;
  }
  if (!grid.factions.includes(factionId)) {
    grid.factions.push(factionId);
  }
  return arr;
}

function getGridStaticMeta(grid: SerializedOccupationGrid): GridStaticMeta {
  if (grid.lonLines || grid.latLines) {
    let meta = metaByFittedGrid.get(grid);
    if (!meta) {
      meta = buildGridStaticMeta(grid, "");
      metaByFittedGrid.set(grid, meta);
    }
    return meta;
  }
  const key = `${grid.countryId}:${grid.width}x${grid.height}:${grid.minLon.toFixed(3)},${grid.minLat.toFixed(3)},${grid.maxLon.toFixed(3)},${grid.maxLat.toFixed(3)}`;
  const existing = GRID_STATIC_CACHE.get(key);
  if (existing) return existing;
  const meta = buildGridStaticMeta(grid, key);
  GRID_STATIC_CACHE.set(key, meta);
  return meta;
}

function buildGridStaticMeta(grid: SerializedOccupationGrid, key: string): GridStaticMeta {
  const { width, height, landMask } = grid;
  const total = width * height;
  const lines = getGridLines(grid);

  const borderOwner = new Array<NationId | null | undefined>(total).fill(undefined);
  const isCoastalLandCell = new Uint8Array(total);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (landMask[idx] === 1) continue;

      let touchesLand = false;
      for (let d = 0; d < 8; d++) {
        const nx = x + NEIGHBOR_DX[d];
        const ny = y + NEIGHBOR_DY[d];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height && landMask[ny * width + nx] === 1) {
          touchesLand = true;
          break;
        }
      }
      if (!touchesLand) continue;

      const owner = findCountryAtGeo({ lon: lines.lonOf(x), lat: lines.latOf(y) });
      borderOwner[idx] = owner === grid.countryId ? null : owner;
    }
  }

  const EMPTY_CONTACTS: readonly BorderContactEdge[] = [];
  const landBorderContacts: Array<readonly BorderContactEdge[]> = new Array(total).fill(EMPTY_CONTACTS);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (landMask[idx] !== 1) continue;
      let coastal = false;
      let contacts: BorderContactEdge[] | null = null;
      for (let d = 0; d < 8; d++) {
        const nx = x + NEIGHBOR_DX[d];
        const ny = y + NEIGHBOR_DY[d];
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (landMask[nIdx] === 0) {
          const bOwner = borderOwner[nIdx];
          if (bOwner === null) {
            coastal = true;
          } else if (bOwner) {
            if (!contacts) contacts = [];
            contacts.push({ bIdx: nIdx, owner: bOwner });
          }
        }
      }
      if (coastal) isCoastalLandCell[idx] = 1;
      if (contacts) landBorderContacts[idx] = contacts;
    }
  }

  return { key, lines, borderOwner, isCoastalLandCell, landBorderContacts };
}

/** Size of the cells around a place, in kilometres. */
function getCellSizeKm(grid: SerializedOccupationGrid, lines: GridLines, pos: GeoPoint): number {
  const lat = grid.latLines ? pos.lat : 0.5 * (grid.minLat + grid.maxLat);
  const wideKm = lines.colWidth(lines.colAt(pos.lon)) * Math.max(0.2, Math.cos(lat * DEG2RAD)) * KM_PER_DEG_LAT;
  const highKm = lines.rowHeight(lines.rowAt(pos.lat)) * KM_PER_DEG_LAT;
  return Math.sqrt(0.5 * (wideKm * wideKm + highKm * highKm));
}

type Bounds = readonly [minLon: number, minLat: number, maxLon: number, maxLat: number];

/** Number of columns and rows of a grid whose cells are all the same size, and the size of those cells. */
function measureEvenGrid([minLon, minLat, maxLon, maxLat]: Bounds): { width: number; height: number; cellKm: number } {
  const midLat = 0.5 * (minLat + maxLat);
  const cosMid = Math.max(0.25, Math.cos(midLat * DEG2RAD));
  const spanLonKm = Math.max(10, (maxLon - minLon) * cosMid * KM_PER_DEG_LAT);
  const spanLatKm = Math.max(10, (maxLat - minLat) * KM_PER_DEG_LAT);

  let width: number;
  let height: number;
  if (spanLonKm >= spanLatKm) {
    width = clamp(Math.round(spanLonKm / 20), 24, 64);
    height = clamp(Math.round(width * (spanLatKm / spanLonKm)), 24, 64);
  } else {
    height = clamp(Math.round(spanLatKm / 20), 24, 64);
    width = clamp(Math.round(height * (spanLonKm / spanLatKm)), 24, 64);
  }
  return { width, height, cellKm: Math.max(spanLonKm / width, spanLatKm / height) };
}

function buildOccupationGridForBounds(
  countryId: NationId,
  geom: WorldCountryGeometry,
  bounds: Bounds,
  fitted?: { lonLines: number[]; latLines: number[] },
): SerializedOccupationGrid {
  const [minLon, minLat, maxLon, maxLat] = bounds;
  const even = measureEvenGrid(bounds);
  const width = fitted ? fitted.lonLines.length - 1 : even.width;
  const height = fitted ? fitted.latLines.length - 1 : even.height;

  const total = width * height;
  const landMask = new Array<number>(total).fill(0);
  const coreWeights = new Array<number>(total).fill(0);
  const grid: SerializedOccupationGrid = {
    countryId,
    width,
    height,
    minLon,
    maxLon,
    minLat,
    maxLat,
    ...fitted,
    landMask,
    factions: [countryId],
    weights: { [countryId]: coreWeights },
    cachedContours: [],
    dirty: false,
  };
  const lines = getGridLines(grid);

  let landCount = 0;
  for (let y = 0; y < height; y++) {
    const lat = lines.latOf(y);
    for (let x = 0; x < width; x++) {
      const lon = lines.lonOf(x);
      // Fast O(1) nav-grid interior check (94% of cells) with exact polygon fallback
      const hitOwner = getCountryAtPoint({ lon, lat });
      if (hitOwner === countryId || (hitOwner === null && isPointInCountry(lon, lat, geom))) {
        const idx = y * width + x;
        landMask[idx] = 1;
        coreWeights[idx] = 1.0;
        landCount++;
      }
    }
  }

  // Fallback for micro-islands narrower than cell spacing: anchor at labelPos.
  if (landCount === 0) {
    const lx = clamp(lines.colAt(geom.labelPos[0]), 0, width - 1);
    const ly = clamp(lines.rowAt(geom.labelPos[1]), 0, height - 1);
    const idx = ly * width + lx;
    landMask[idx] = 1;
    coreWeights[idx] = 1.0;
  }

  return grid;
}

/** Hands everything held on one grid of a country over to another grid of it. */
function copyHoldings(from: SerializedOccupationGrid, to: SerializedOccupationGrid): void {
  for (const id of from.factions) registerFactionOnGrid(to, id);
  const ownerId = from.factions.includes(from.countryId) ? from.countryId : from.factions[0];
  const fromLines = getGridLines(from);
  const toLines = getGridLines(to);
  for (let y = 0; y < to.height; y++) {
    const oldY = fromLines.rowAt(toLines.latOf(y));
    for (let x = 0; x < to.width; x++) {
      const idx = y * to.width + x;
      if (to.landMask[idx] !== 1) continue;
      const oldIdx = findNearestLandCell(from, fromLines.colAt(toLines.lonOf(x)), oldY);
      for (const id of to.factions) {
        to.weights[id][idx] = oldIdx === null ? (id === ownerId ? 1 : 0) : (from.weights[id]?.[oldIdx] ?? 0);
      }
    }
  }
}

/** The cell itself, or a land cell beside it when its middle lies in the sea. */
function findNearestLandCell({ width, height, landMask }: SerializedOccupationGrid, x: number, y: number): number | null {
  if (x < 0 || x >= width || y < 0 || y >= height) return null;
  if (landMask[y * width + x] === 1) return y * width + x;
  for (const [dx, dy] of [[0, -1], [-1, 0], [1, 0], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx >= 0 && nx < width && ny >= 0 && ny < height && landMask[ny * width + nx] === 1) return ny * width + nx;
  }
  return null;
}

/** Cells larger than this cannot follow a front, so the grid gets smaller ones where the fighting is. */
const COARSE_CELL_KM = 26;
const FINE_CELL_KM = 20;
const MAX_FITTED_CELLS = 6500;
/** Small cells have to reach this far around every enemy unit. */
const FITTED_REACH_KM = 130;
/** They are laid out further than that, so a moving front does not need new ones all the time. */
const FITTED_SPARE_KM = 300;

/**
 * Gives a large country small cells where enemies stand or hold land, and large ones elsewhere. Returns the grid it was
 * given when that still fits.
 */
function fitGridToFighting(
  state: GameState,
  grid: SerializedOccupationGrid,
  placements: readonly GroundUnitPlacement[],
  cities: readonly CityState[],
): SerializedOccupationGrid {
  const geom = COUNTRY_GEOM_BY_ID[grid.countryId];
  const bounds: Bounds = [grid.minLon, grid.minLat, grid.maxLon, grid.maxLat];
  const even = measureEvenGrid(bounds);
  if (!geom || even.cellKm <= COARSE_CELL_KM) return grid;

  const ownerId = getBaseTerritorySovereign(state, grid.countryId);
  const lonRanges: Range[] = [];
  const latRanges: Range[] = [];
  const include = (pos: GeoPoint, km: number) => {
    const lon = normalizeLon(pos.lon);
    const dLat = km / KM_PER_DEG_LAT;
    const dLon = dLat / Math.max(0.2, Math.cos(pos.lat * DEG2RAD));
    lonRanges.push([lon - dLon, lon + dLon]);
    latRanges.push([pos.lat - dLat, pos.lat + dLat]);
  };
  const enemies = placements.filter(
    ({ unit, creditFactionId }) => unit.isInsurgent || areNationsAtWar(state, creditFactionId, ownerId),
  );
  for (const { unit } of enemies) include(unit.pos, FITTED_REACH_KM);
  const stillFits = enemies.every(
    (_, i) => isFinelyDivided(grid.lonLines, ...lonRanges[i]) && isFinelyDivided(grid.latLines, ...latRanges[i]),
  );
  if (stillFits) return grid;

  lonRanges.length = 0;
  latRanges.length = 0;
  for (const { unit } of enemies) include(unit.pos, FITTED_SPARE_KM);
  for (const city of cities) if (city.controllerId !== ownerId) include(city.pos, FITTED_REACH_KM);
  const lines = getGridLines(grid);
  const { width, height, landMask, weights } = grid;
  const others = grid.factions.filter((id) => id !== ownerId && id !== grid.countryId).map((id) => weights[id]);
  for (let idx = 0; idx < width * height; idx++) {
    if (landMask[idx] !== 1 || !others.some((held) => held[idx] > 0.02)) continue;
    const x = idx % width;
    include({ lon: lines.lonOf(x), lat: lines.latOf((idx - x) / width) }, FITTED_REACH_KM);
  }

  const midLat = latRanges.reduce((sum, [from, to]) => sum + from + to, 0) / (2 * latRanges.length);
  const kmPerDegLon = KM_PER_DEG_LAT * Math.max(0.25, Math.cos(midLat * DEG2RAD));
  const coarseLon = (1.5 * (grid.maxLon - grid.minLon)) / even.width;
  const coarseLat = (1.5 * (grid.maxLat - grid.minLat)) / even.height;
  for (let cellKm = FINE_CELL_KM; cellKm < even.cellKm; cellKm *= 1.1) {
    const lonLines = layGridLines(grid.minLon, grid.maxLon, lonRanges, cellKm / kmPerDegLon, coarseLon);
    const latLines = layGridLines(grid.minLat, grid.maxLat, latRanges, cellKm / KM_PER_DEG_LAT, coarseLat);
    if ((lonLines.length - 1) * (latLines.length - 1) > MAX_FITTED_CELLS) continue;
    const fitted = buildOccupationGridForBounds(grid.countryId, geom, bounds, { lonLines, latLines });
    copyHoldings(grid, fitted);
    fitted.factions = [...grid.factions];
    fitted.cachedContours = grid.cachedContours;
    fitted.dirty = true;
    return fitted;
  }
  return grid;
}

/**
 * Ensures an occupation grid exists for `countryId` when conflict or occupation occurs.
 * Countries at peace with no foreign occupation need zero grid until instantiated.
 */
/**
 * The grid of `countryId`, made or enlarged when fighting needs it. Pass the same `checked` set to every call made while
 * no unit moves, so the units are only searched for far-off fighting once per country.
 */
export function ensureOccupationGrid(
  state: GameState,
  countryId: NationId,
  checked?: Set<NationId>,
): SerializedOccupationGrid | null {
  const geom = COUNTRY_GEOM_BY_ID[countryId];
  if (!geom) return null;

  const existing = state.occupationGrids[countryId];

  if (existing) {
    // Only scan units for dynamic Alaska/Guiana/Kaliningrad expansion on the 3 multi-theater powers
    const isMultiTheater = countryId === "RUS" || countryId === "USA" || countryId === "FRA";
    if (!isMultiTheater || checked?.has(countryId)) {
      registerFactionOnGrid(existing, countryId);
      return existing;
    }
    checked?.add(countryId);
    const desiredBounds = computeClampedCountryBbox(state, countryId, geom);
    // Expand dynamically if USA/FRA/RUS combat spreads outside initial clamped sub-theater.
    const needsExpand =
      desiredBounds[0] < existing.minLon - 0.5 ||
      desiredBounds[1] < existing.minLat - 0.5 ||
      desiredBounds[2] > existing.maxLon + 0.5 ||
      desiredBounds[3] > existing.maxLat + 0.5;

    if (!needsExpand) {
      registerFactionOnGrid(existing, countryId);
      return existing;
    }

    const mergedBounds: [number, number, number, number] = [
      Math.min(existing.minLon, desiredBounds[0]),
      Math.min(existing.minLat, desiredBounds[1]),
      Math.max(existing.maxLon, desiredBounds[2]),
      Math.max(existing.maxLat, desiredBounds[3]),
    ];
    const reachTo = (lines: readonly number[] | undefined, min: number, max: number, step: number) =>
      lines && [
        ...layGridLines(min, lines[0], [], step, step).slice(0, -1),
        ...lines,
        ...layGridLines(lines[lines.length - 1], max, [], step, step).slice(1),
      ];
    const even = measureEvenGrid(mergedBounds);
    const lonLines = reachTo(existing.lonLines, mergedBounds[0], mergedBounds[2], (mergedBounds[2] - mergedBounds[0]) / even.width);
    const latLines = reachTo(existing.latLines, mergedBounds[1], mergedBounds[3], (mergedBounds[3] - mergedBounds[1]) / even.height);
    const expanded = buildOccupationGridForBounds(
      countryId,
      geom,
      mergedBounds,
      lonLines && latLines && { lonLines, latLines },
    );
    copyHoldings(existing, expanded);
    expanded.dirty = true;
    state.occupationGrids[countryId] = expanded;
    return expanded;
  }

  const desiredBounds = computeClampedCountryBbox(state, countryId, geom);
  const grid = buildOccupationGridForBounds(countryId, geom, desiredBounds);
  const baseSov = getBaseTerritorySovereign(state, countryId);
  if (baseSov !== countryId) {
    const coreArr = grid.weights[countryId];
    grid.factions = [baseSov];
    grid.weights = { [baseSov]: coreArr };
  }
  state.occupationGrids[countryId] = grid;
  return grid;
}

// ---------------------------------------------------------------------------
// 3. Region Painting & Nov 6, 2024 Initial Ukraine Frontline Seed
// ---------------------------------------------------------------------------

/**
 * Paints land cells matching `predicate(lon, lat)` toward `factionId` with simplex blend `weight` (default 1.0).
 */
export function paintRegionForFaction(
  grid: SerializedOccupationGrid,
  factionId: NationId,
  predicate: (lon: number, lat: number) => boolean,
  weight = 1.0,
): void {
  const w = clamp(weight, 0, 1);
  if (w <= 0) return;

  const targetWeights = registerFactionOnGrid(grid, factionId);
  const { width, height, landMask, factions } = grid;
  const lines = getGridLines(grid);

  let changed = false;
  for (let y = 0; y < height; y++) {
    const lat = lines.latOf(y);
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (landMask[idx] !== 1) continue;
      const lon = lines.lonOf(x);
      if (!predicate(lon, lat)) continue;

      if (w >= 0.9999) {
        for (let f = 0; f < factions.length; f++) {
          const fid = factions[f];
          grid.weights[fid][idx] = fid === factionId ? 1.0 : 0.0;
        }
      } else {
        const keep = 1.0 - w;
        let sum = 0;
        for (let f = 0; f < factions.length; f++) {
          const arr = grid.weights[factions[f]];
          arr[idx] *= keep;
          sum += arr[idx];
        }
        targetWeights[idx] += w;
        sum += w;
        if (sum > 1e-8) {
          const inv = 1.0 / sum;
          for (let f = 0; f < factions.length; f++) {
            grid.weights[factions[f]][idx] *= inv;
          }
        }
      }
      changed = true;
    }
  }

  if (changed) {
    grid.dirty = true;
  }
}

function isNov2024RusOccupiedUkraine(lon: number, lat: number): boolean {
  return (
    (lat < 46.08 && lon > 32.4 && lon < 36.7) ||
    (lon > 37.55 && lat < 49.6) ||
    (lat < 47.15 && lon > 34.8 && lon <= 37.55)
  );
}

/**
 * Creates `UKR`'s Nov 6, 2024 occupation grid, paints Russian-occupied Crimea & eastern/southern Ukraine,
 * flips `UKR` cities inside the zone to `RUS`, initializes `RUS`'s `OccupationRecord`, and extracts contours.
 */
export function seedInitialFrontline2024(state: GameState): void {
  const ukrGrid = ensureOccupationGrid(state, "UKR");
  if (!ukrGrid) return;

  paintRegionForFaction(ukrGrid, "RUS", isNov2024RusOccupiedUkraine, 1.0);

  const cities = Object.values(state.cities);
  for (let i = 0; i < cities.length; i++) {
    const city = cities[i];
    if (city.countryId === "UKR" && isNov2024RusOccupiedUkraine(city.pos.lon, city.pos.lat)) {
      city.controllerId = "RUS";
    }
  }

  syncHeldSites(state);
  ensureOccupationRecord(state, "RUS", "UKR");

  ukrGrid.cachedContours = extractSmoothContours(state, ukrGrid);
  ukrGrid.dirty = false;
}

// ---------------------------------------------------------------------------
// 4. Linear-Interpolated Marching Squares + Chaikin Corner-Cutting + Pockets
// ---------------------------------------------------------------------------

interface DirectedEdgeSegment {
  readonly startEdge: number;
  readonly endEdge: number;
  readonly p0: GeoPoint;
  readonly p1: GeoPoint;
  readonly startBothLand: boolean;
  readonly endBothLand: boolean;
}

function chaikinClosed(ring: readonly GeoPoint[], passes = 2): GeoPoint[] {
  let pts: GeoPoint[] = [];
  for (let i = 0; i < ring.length; i++) {
    const cur = ring[i];
    const prev = pts.length > 0 ? pts[pts.length - 1] : null;
    if (!prev || Math.abs(cur.lon - prev.lon) > 1e-7 || Math.abs(cur.lat - prev.lat) > 1e-7) {
      pts.push(cur);
    }
  }
  if (
    pts.length > 1 &&
    Math.abs(pts[0].lon - pts[pts.length - 1].lon) <= 1e-7 &&
    Math.abs(pts[0].lat - pts[pts.length - 1].lat) <= 1e-7
  ) {
    pts.pop();
  }
  if (pts.length < 3) return [];

  for (let pass = 0; pass < passes; pass++) {
    const n = pts.length;
    const next = new Array<GeoPoint>(n * 2);
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      next[i * 2] = {
        lon: 0.75 * a.lon + 0.25 * b.lon,
        lat: 0.75 * a.lat + 0.25 * b.lat,
      };
      next[i * 2 + 1] = {
        lon: 0.25 * a.lon + 0.75 * b.lon,
        lat: 0.25 * a.lat + 0.75 * b.lat,
      };
    }
    pts = next;
  }

  if (pts.length >= 3) {
    pts.push({ lon: pts[0].lon, lat: pts[0].lat });
  }
  return pts;
}

function chaikinOpen(line: readonly GeoPoint[], passes = 2): GeoPoint[] {
  let pts: GeoPoint[] = [];
  for (let i = 0; i < line.length; i++) {
    const cur = line[i];
    const prev = pts.length > 0 ? pts[pts.length - 1] : null;
    if (!prev || Math.abs(cur.lon - prev.lon) > 1e-7 || Math.abs(cur.lat - prev.lat) > 1e-7) {
      pts.push(cur);
    }
  }
  if (pts.length < 2) return [];
  if (pts.length === 2) return pts;

  for (let pass = 0; pass < passes; pass++) {
    const n = pts.length;
    const next: GeoPoint[] = [pts[0]];
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      next.push(
        {
          lon: 0.75 * a.lon + 0.25 * b.lon,
          lat: 0.75 * a.lat + 0.25 * b.lat,
        },
        {
          lon: 0.25 * a.lon + 0.75 * b.lon,
          lat: 0.25 * a.lat + 0.75 * b.lat,
        },
      );
    }
    next.push(pts[n - 1]);
    pts = next;
  }
  return pts;
}

/**
 * Runs exact-edge-indexed Linear-Interpolated Marching Squares on a virtual `(W+2) x (H+2)` scalar field
 * whose outer rim is strictly negative (`-1`), producing closed polygon rings and optional interior frontline curves.
 */
function runMarchingSquares(
  grid: SerializedOccupationGrid,
  vPhi: Float64Array,
  vLand: Uint8Array,
  extractInteriorFrontlines: boolean,
): { polygons: GeoPoint[][]; frontlines: GeoPoint[][] } {
  const W = grid.width;
  const H = grid.height;
  const VW = W + 2;
  const VH = H + 2;
  const V_OFFSET = VW * VH;
  const lines = getGridLines(grid);

  const segments: DirectedEdgeSegment[] = [];
  const segByStartEdge = new Map<number, DirectedEdgeSegment>();

  const edgeIds = [0, 0, 0, 0];
  const edgePts: [GeoPoint, GeoPoint, GeoPoint, GeoPoint] = [
    { lon: 0, lat: 0 },
    { lon: 0, lat: 0 },
    { lon: 0, lat: 0 },
    { lon: 0, lat: 0 },
  ];
  const edgeBothLand = [false, false, false, false];

  const emit = (eStart: 0 | 1 | 2 | 3, eEnd: 0 | 1 | 2 | 3): void => {
    const seg: DirectedEdgeSegment = {
      startEdge: edgeIds[eStart],
      endEdge: edgeIds[eEnd],
      p0: edgePts[eStart],
      p1: edgePts[eEnd],
      startBothLand: edgeBothLand[eStart],
      endBothLand: edgeBothLand[eEnd],
    };
    segments.push(seg);
    segByStartEdge.set(seg.startEdge, seg);
  };

  for (let vy = 0; vy < VH - 1; vy++) {
    const row0 = vy * VW;
    const row1 = (vy + 1) * VW;
    const lat0 = clampLat(lines.latOf(vy - 1));
    const lat1 = clampLat(lines.latOf(vy));

    for (let vx = 0; vx < VW - 1; vx++) {
      const v0 = vPhi[row0 + vx];
      const v1 = vPhi[row0 + vx + 1];
      const v2 = vPhi[row1 + vx + 1];
      const v3 = vPhi[row1 + vx];

      const mask = (v0 > 0 ? 1 : 0) | (v1 > 0 ? 2 : 0) | (v2 > 0 ? 4 : 0) | (v3 > 0 ? 8 : 0);
      if (mask === 0 || mask === 15) continue;

      const lon0 = clamp(lines.lonOf(vx - 1), -180, 180);
      const lon1 = clamp(lines.lonOf(vx), -180, 180);

      const l0 = vLand[row0 + vx] === 1;
      const l1 = vLand[row0 + vx + 1] === 1;
      const l2 = vLand[row1 + vx + 1] === 1;
      const l3 = vLand[row1 + vx] === 1;

      edgeIds[0] = row0 + vx;
      edgeIds[1] = V_OFFSET + row0 + (vx + 1);
      edgeIds[2] = row1 + vx;
      edgeIds[3] = V_OFFSET + row0 + vx;

      edgeBothLand[0] = l0 && l1;
      edgeBothLand[1] = l1 && l2;
      edgeBothLand[2] = l3 && l2;
      edgeBothLand[3] = l0 && l3;

      if ((mask & 1) !== ((mask >> 1) & 1)) {
        const denom = v0 - v1;
        const t = Math.abs(denom) < 1e-12 ? 0.5 : clamp(v0 / denom, 0, 1);
        edgePts[0] = { lon: clamp(lon0 + t * (lon1 - lon0), -180, 180), lat: lat0 };
      }
      if (((mask >> 1) & 1) !== ((mask >> 2) & 1)) {
        const denom = v1 - v2;
        const t = Math.abs(denom) < 1e-12 ? 0.5 : clamp(v1 / denom, 0, 1);
        edgePts[1] = { lon: lon1, lat: clampLat(lat0 + t * (lat1 - lat0)) };
      }
      if (((mask >> 3) & 1) !== ((mask >> 2) & 1)) {
        const denom = v3 - v2;
        const t = Math.abs(denom) < 1e-12 ? 0.5 : clamp(v3 / denom, 0, 1);
        edgePts[2] = { lon: clamp(lon0 + t * (lon1 - lon0), -180, 180), lat: lat1 };
      }
      if ((mask & 1) !== ((mask >> 3) & 1)) {
        const denom = v0 - v3;
        const t = Math.abs(denom) < 1e-12 ? 0.5 : clamp(v0 / denom, 0, 1);
        edgePts[3] = { lon: lon0, lat: clampLat(lat0 + t * (lat1 - lat0)) };
      }

      switch (mask) {
        case 1:
          emit(0, 3);
          break;
        case 2:
          emit(1, 0);
          break;
        case 3:
          emit(1, 3);
          break;
        case 4:
          emit(2, 1);
          break;
        case 5: {
          const vc = 0.25 * (v0 + v1 + v2 + v3);
          if (vc > 0) {
            emit(0, 1);
            emit(2, 3);
          } else {
            emit(0, 3);
            emit(2, 1);
          }
          break;
        }
        case 6:
          emit(2, 0);
          break;
        case 7:
          emit(2, 3);
          break;
        case 8:
          emit(3, 2);
          break;
        case 9:
          emit(0, 2);
          break;
        case 10: {
          const vc = 0.25 * (v0 + v1 + v2 + v3);
          if (vc > 0) {
            emit(3, 0);
            emit(1, 2);
          } else {
            emit(1, 0);
            emit(3, 2);
          }
          break;
        }
        case 11:
          emit(1, 2);
          break;
        case 12:
          emit(3, 1);
          break;
        case 13:
          emit(0, 1);
          break;
        case 14:
          emit(3, 0);
          break;
        default:
          break;
      }
    }
  }

  // Stitch closed polygon rings via exact integer edge IDs.
  const visitedEdges = new Set<number>();
  const polygons: GeoPoint[][] = [];

  for (let i = 0; i < segments.length; i++) {
    const startSeg = segments[i];
    if (visitedEdges.has(startSeg.startEdge)) continue;

    const rawRing: GeoPoint[] = [];
    let cur: DirectedEdgeSegment | undefined = startSeg;
    while (cur && !visitedEdges.has(cur.startEdge)) {
      visitedEdges.add(cur.startEdge);
      rawRing.push(cur.p0);
      cur = segByStartEdge.get(cur.endEdge);
    }

    if (rawRing.length >= 3) {
      const smoothed = chaikinClosed(rawRing, 2);
      if (smoothed.length >= 4) {
        polygons.push(smoothed);
      }
    }
  }

  if (!extractInteriorFrontlines) {
    return { polygons, frontlines: [] };
  }

  // Extract interior contested land frontline segments (where adjacent cells on the crossed edge are BOTH land).
  const interiorSegs: DirectedEdgeSegment[] = [];
  const interiorByStart = new Map<number, DirectedEdgeSegment>();
  const interiorEndEdges = new Set<number>();

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg.startBothLand && !seg.endBothLand) continue;

    let p0 = seg.p0;
    let p1 = seg.p1;
    let sEdge = seg.startEdge;
    let eEdge = seg.endEdge;

    // Trim border-straddling half-cell cleanly at cell-boundary midpoint so ribbons meet borders without jutting into sea.
    if (seg.startBothLand && !seg.endBothLand) {
      p1 = { lon: 0.5 * (seg.p0.lon + seg.p1.lon), lat: 0.5 * (seg.p0.lat + seg.p1.lat) };
      eEdge = -1 - i;
    } else if (!seg.startBothLand && seg.endBothLand) {
      p0 = { lon: 0.5 * (seg.p0.lon + seg.p1.lon), lat: 0.5 * (seg.p0.lat + seg.p1.lat) };
      sEdge = -1_000_000 - i;
    }

    const trimmed: DirectedEdgeSegment = {
      startEdge: sEdge,
      endEdge: eEdge,
      p0,
      p1,
      startBothLand: seg.startBothLand,
      endBothLand: seg.endBothLand,
    };
    interiorSegs.push(trimmed);
    interiorByStart.set(sEdge, trimmed);
    if (eEdge >= 0) {
      interiorEndEdges.add(eEdge);
    }
  }

  const visitedInterior = new Set<number>();
  const frontlines: GeoPoint[][] = [];

  // Pass 1: Open interior frontline chains (starting where no previous interior segment feeds in).
  for (let i = 0; i < interiorSegs.length; i++) {
    const seg = interiorSegs[i];
    if (visitedInterior.has(seg.startEdge)) continue;
    if (seg.startEdge >= 0 && interiorEndEdges.has(seg.startEdge)) continue;

    const chain: GeoPoint[] = [seg.p0];
    let cur: DirectedEdgeSegment | undefined = seg;
    while (cur && !visitedInterior.has(cur.startEdge)) {
      visitedInterior.add(cur.startEdge);
      chain.push(cur.p1);
      cur = cur.endEdge >= 0 ? interiorByStart.get(cur.endEdge) : undefined;
    }
    const smoothed = chaikinOpen(chain, 2);
    if (smoothed.length >= 2) {
      frontlines.push(smoothed);
    }
  }

  // Pass 2: Closed interior frontline loops (wholly interior encirclement cauldrons).
  for (let i = 0; i < interiorSegs.length; i++) {
    const seg = interiorSegs[i];
    if (visitedInterior.has(seg.startEdge)) continue;

    const loop: GeoPoint[] = [];
    let cur: DirectedEdgeSegment | undefined = seg;
    while (cur && !visitedInterior.has(cur.startEdge)) {
      visitedInterior.add(cur.startEdge);
      loop.push(cur.p0);
      cur = cur.endEdge >= 0 ? interiorByStart.get(cur.endEdge) : undefined;
    }
    const smoothed = chaikinClosed(loop, 2);
    if (smoothed.length >= 4) {
      frontlines.push(smoothed);
    }
  }

  return { polygons, frontlines };
}

function getDominantCellControllers(grid: SerializedOccupationGrid): NationId[] {
  const total = grid.width * grid.height;
  const out = new Array<NationId>(total).fill("");
  const { factions, landMask, weights, countryId } = grid;

  for (let idx = 0; idx < total; idx++) {
    if (landMask[idx] !== 1) continue;
    let bestFaction = countryId;
    let bestW = weights[countryId]?.[idx] ?? -1;
    for (let f = 0; f < factions.length; f++) {
      const fid = factions[f];
      if (fid === countryId) continue;
      const w = weights[fid]?.[idx] ?? 0;
      if (w > bestW) {
        bestW = w;
        bestFaction = fid;
      }
    }
    out[idx] = bestFaction;
  }
  return out;
}

interface GridCellComponent {
  readonly id: number;
  readonly factionId: NationId;
  readonly cells: number[];
  readonly touchesBorderNations: Set<NationId>;
  readonly borderEdges: BorderContactEdge[];
  readonly touchesCoast: boolean;
  readonly boundaryInteriorCounts: Map<NationId, number>;
}

interface GridComponentDecomposition {
  readonly cellControllers: NationId[];
  readonly cellCompId: Int32Array;
  readonly components: GridCellComponent[];
}

function decomposeGridComponents(
  grid: SerializedOccupationGrid,
  meta: GridStaticMeta,
): GridComponentDecomposition {
  const { width, height, landMask } = grid;
  const total = width * height;
  const cellControllers = getDominantCellControllers(grid);
  const cellCompId = new Int32Array(total).fill(-1);
  const components: GridCellComponent[] = [];
  const queue = new Int32Array(total);

  for (let startIdx = 0; startIdx < total; startIdx++) {
    if (landMask[startIdx] !== 1 || cellCompId[startIdx] !== -1) continue;

    const factionId = cellControllers[startIdx];
    const compId = components.length;
    const cells: number[] = [];
    const touchesBorderNations = new Set<NationId>();
    const borderEdges: BorderContactEdge[] = [];
    const boundaryInteriorCounts = new Map<NationId, number>();
    let touchesCoast = false;

    let head = 0;
    let tail = 0;
    queue[tail++] = startIdx;
    cellCompId[startIdx] = compId;

    while (head < tail) {
      const idx = queue[head++];
      cells.push(idx);
      if (meta.isCoastalLandCell[idx] === 1) {
        touchesCoast = true;
      }
      const cellContacts = meta.landBorderContacts[idx];
      for (let c = 0; c < cellContacts.length; c++) {
        const edge = cellContacts[c];
        touchesBorderNations.add(edge.owner);
        borderEdges.push(edge);
      }
      const x = idx % width;
      const y = (idx - x) / width;

      for (let d = 0; d < 8; d++) {
        const nx = x + NEIGHBOR_DX[d];
        const ny = y + NEIGHBOR_DY[d];
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;

        if (landMask[nIdx] === 1) {
          const nCtrl = cellControllers[nIdx];
          if (nCtrl === factionId) {
            if (cellCompId[nIdx] === -1) {
              cellCompId[nIdx] = compId;
              queue[tail++] = nIdx;
            }
          } else {
            boundaryInteriorCounts.set(nCtrl, (boundaryInteriorCounts.get(nCtrl) ?? 0) + 1);
          }
        }
      }
    }

    components.push({
      id: compId,
      factionId,
      cells,
      touchesBorderNations,
      borderEdges,
      touchesCoast,
      boundaryInteriorCounts,
    });
  }

  return { cellControllers, cellCompId, components };
}

/** Pairs of neighbouring areas inside one country that belong to different holders who are `together`. */
function listTouchingAreas(
  grid: SerializedOccupationGrid,
  { cellCompId, components }: GridComponentDecomposition,
  together: (a: NationId, b: NationId) => boolean,
): [number, number][] {
  const { width, height } = grid;
  const holders = new Set(components.map((comp) => comp.factionId));
  if (holders.size < 2) return [];
  const seen = new Set<number>();
  const pairs: [number, number][] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = cellCompId[y * width + x];
      if (a < 0) continue;
      for (const [dx, dy] of HALF_NEIGHBORS) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny >= height) continue;
        const b = cellCompId[ny * width + nx];
        if (b < 0 || b === a) continue;
        const key = Math.min(a, b) * components.length + Math.max(a, b);
        if (seen.has(key)) continue;
        seen.add(key);
        if (together(components[a].factionId, components[b].factionId)) pairs.push([a, b]);
      }
    }
  }
  return pairs;
}

function isBorderHelpfulToFaction(
  state: GameState,
  grid: SerializedOccupationGrid,
  meta: GridStaticMeta,
  comp: GridCellComponent,
  factionId: NationId,
  atWarSet?: ReadonlySet<NationId>,
): boolean {
  if (comp.touchesBorderNations.size === 0) return false;
  const { width } = grid;

  let hasGriddedBorder = false;
  for (const borderNation of comp.touchesBorderNations) {
    const neighborGrid = state.occupationGrids[borderNation];
    if (!neighborGrid || neighborGrid.factions.length <= 1) {
      if (areFriendlyForSupply(state, factionId, borderNation, atWarSet)) {
        return true;
      }
    } else {
      hasGriddedBorder = true;
    }
  }
  if (!hasGriddedBorder) return false;

  for (let e = 0; e < comp.borderEdges.length; e++) {
    const { bIdx, owner: borderNation } = comp.borderEdges[e];
    const neighborGrid = state.occupationGrids[borderNation];
    if (!neighborGrid || neighborGrid.factions.length <= 1) continue;

    const nx = bIdx % width;
    const ny = (bIdx - nx) / width;
    const neighborLines = getGridLines(neighborGrid);
    const gx = neighborLines.colAt(meta.lines.lonOf(nx));
    const gy = neighborLines.rowAt(meta.lines.latOf(ny));
    if (gx >= 0 && gx < neighborGrid.width && gy >= 0 && gy < neighborGrid.height) {
      const gIdx = gy * neighborGrid.width + gx;
      if (neighborGrid.landMask[gIdx] === 1) {
        let bestF = neighborGrid.countryId;
        let bestW = -1;
        for (let k = 0; k < neighborGrid.factions.length; k++) {
          const fk = neighborGrid.factions[k];
          const wk = neighborGrid.weights[fk]?.[gIdx] ?? 0;
          if (wk > bestW) {
            bestW = wk;
            bestF = fk;
          }
        }
        if (areFriendlyForSupply(state, factionId, bestF, atWarSet)) {
          return true;
        }
      } else if (areFriendlyForSupply(state, factionId, borderNation, atWarSet)) {
        return true;
      }
    } else if (areFriendlyForSupply(state, factionId, borderNation, atWarSet)) {
      return true;
    }
  }
  return false;
}

function isGridComponentSuppliedOrAnchored(
  state: GameState,
  grid: SerializedOccupationGrid,
  meta: GridStaticMeta,
  decomp: GridComponentDecomposition,
  comp: GridCellComponent,
  carriers: readonly UnitState[],
  citiesInCountry: readonly CityState[],
  atWarSet?: ReadonlySet<NationId>,
): boolean {
  const factionId = comp.factionId;

  // 1. Friendly or allied cross-border land connection.
  if (isBorderHelpfulToFaction(state, grid, meta, comp, factionId, atWarSet)) {
    return true;
  }

  // 2. Contains Homeland Capital or an un-encircled supplied friendly city.
  for (let i = 0; i < citiesInCountry.length; i++) {
    const city = citiesInCountry[i];
    if (!areFriendlyForSupply(state, factionId, city.controllerId, atWarSet)) continue;
    const cx = clamp(meta.lines.colAt(city.pos.lon), 0, grid.width - 1);
    const cy = clamp(meta.lines.rowAt(city.pos.lat), 0, grid.height - 1);
    const cIdx = cy * grid.width + cx;
    if (decomp.cellCompId[cIdx] === comp.id) {
      if ((city.isCapital && city.countryId === city.controllerId) || !city.encircled) {
        return true;
      }
    }
  }

  // 3. Coastal component supported by a friendly CARRIER_GROUP (< 450 km).
  if (comp.touchesCoast && carriers.length > 0) {
    for (let c = 0; c < carriers.length; c++) {
      const carrier = carriers[c];
      if (!areFriendlyForSupply(state, factionId, carrier.nationId, atWarSet)) continue;
      for (let i = 0; i < comp.cells.length; i++) {
        const idx = comp.cells[i];
        if (meta.isCoastalLandCell[idx] !== 1) continue;
        const x = idx % grid.width;
        const y = (idx - x) / grid.width;
        if (haversineKm(carrier.pos, { lon: meta.lines.lonOf(x), lat: meta.lines.latOf(y) }) < 450) {
          return true;
        }
      }
    }
  }

  return false;
}

function extractPocketComponentContours(
  grid: SerializedOccupationGrid,
  pocketCells: readonly number[],
): GeoPoint[][] {
  if (pocketCells.length === 0) return [];
  const W = grid.width;
  const H = grid.height;
  const VW = W + 2;
  const VH = H + 2;
  const inPocket = new Uint8Array(W * H);
  for (let i = 0; i < pocketCells.length; i++) {
    inPocket[pocketCells[i]] = 1;
  }

  const vPhi = new Float64Array(VW * VH).fill(-1.0);
  const vLand = new Uint8Array(VW * VH);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (grid.landMask[idx] === 1) {
        vLand[(y + 1) * VW + (x + 1)] = 1;
        vPhi[(y + 1) * VW + (x + 1)] = inPocket[idx] === 1 ? 1.0 : -1.0;
      }
    }
  }

  // 1-cell ghost extension into non-land perimeter so coastal cauldrons close smoothly.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      if (grid.landMask[idx] === 1) continue;
      let sum = 0;
      let count = 0;
      for (let d = 0; d < 8; d++) {
        const nx = x + NEIGHBOR_DX[d];
        const ny = y + NEIGHBOR_DY[d];
        if (nx >= 0 && nx < W && ny >= 0 && ny < H && grid.landMask[ny * W + nx] === 1) {
          sum += inPocket[ny * W + nx] === 1 ? 1.0 : -1.0;
          count++;
        }
      }
      if (count > 0) {
        const gPhi = sum / count;
        vPhi[(y + 1) * VW + (x + 1)] = Math.abs(gPhi) < 1e-6 ? -1e-6 : gPhi;
      }
    }
  }

  return runMarchingSquares(grid, vPhi, vLand, false).polygons;
}

function listUnitsNearGrid(state: GameState, grid: SerializedOccupationGrid): UnitState[] {
  const padLon = 2.2;
  const padLat = 2.0;
  return Object.values(state.units).filter((u) => {
    if (u.hp <= 0 || u.pos.lat < grid.minLat - padLat || u.pos.lat > grid.maxLat + padLat) return false;
    const lon = normalizeLon(u.pos.lon);
    return lon >= grid.minLon - padLon && lon <= grid.maxLon + padLon;
  });
}

function computeOccupierIntensity(
  state: GameState,
  grid: SerializedOccupationGrid,
  occupierId: NationId,
  nearbyUnits: readonly UnitState[],
): number {
  const atWar = areNationsAtWar(state, occupierId, grid.countryId);
  if (!atWar) {
    return 0;
  }
  let heat = 0.34;

  for (const u of nearbyUnits) {
    const isOccupierSide = u.nationId === occupierId || areAlliedOrSame(state, u.nationId, occupierId);
    const isDefenderSide = u.nationId === grid.countryId || areAlliedOrSame(state, u.nationId, grid.countryId);
    if (!isOccupierSide && !isDefenderSide) continue;

    if (u.engagedWithId) {
      heat += 0.14;
    } else if (u.posture === "ATTACK" || u.posture === "FRONTLINE") {
      heat += 0.06;
    } else if (UNIT_BLUEPRINTS[u.type].frontlineWeight > 0) {
      heat += 0.03;
    }
    if (heat >= 1.0) return 1.0;
  }

  return clamp(heat, 0, 1);
}

/**
 * Extracts smooth Chaikin-curved occupied territory polygons, interior land battle frontlines,
 * and encircled disconnected pocket contours for every foreign occupier on `grid`.
 */
export function extractSmoothContours(
  state: GameState,
  grid: SerializedOccupationGrid,
  includePockets = true,
): OccupationContourSnapshot[] {
  const total = grid.width * grid.height;
  const { factions, countryId } = grid;

  if (factions.length <= 1) return [];

  const meta = getGridStaticMeta(grid);
  const decomp = includePockets ? decomposeGridComponents(grid, meta) : null;
  const cellControllers = decomp ? decomp.cellControllers : getDominantCellControllers(grid);

  let compSupplied: boolean[] | null = null;
  if (decomp) {
    const carriers: UnitState[] = [];
    const allUnits = Object.values(state.units);
    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i];
      if (u.hp > 0 && u.type === "CARRIER_GROUP") {
        carriers.push(u);
      }
    }

    const citiesInCountry: CityState[] = [];
    const allCities = Object.values(state.cities);
    for (let i = 0; i < allCities.length; i++) {
      const c = allCities[i];
      if (c.countryId === countryId) {
        citiesInCountry.push(c);
      }
    }

    compSupplied = new Array<boolean>(decomp.components.length);
    for (let c = 0; c < decomp.components.length; c++) {
      compSupplied[c] = isGridComponentSuppliedOrAnchored(
        state,
        grid,
        meta,
        decomp,
        decomp.components[c],
        carriers,
        citiesInCountry,
      );
    }
  }

  const prevPocketsByOccupier = new Map<NationId, GeoPoint[][]>();
  if (!includePockets && grid.cachedContours.length > 0) {
    for (let i = 0; i < grid.cachedContours.length; i++) {
      const prev = grid.cachedContours[i];
      prevPocketsByOccupier.set(prev.occupierId, prev.pockets);
    }
  }

  const sides = groupOccupiersIntoSides(state, countryId, factions);
  const sideOf = new Map(factions.map((id, f) => [id, sides[f]]));
  if (decomp && compSupplied) spreadSupplyBetweenAllies(grid, decomp, sideOf, compSupplied);

  const cellsHeld = new Map<NationId, number>();
  const areaHeld = new Map<NationId, CellArea>();
  cellControllers.forEach((holder, idx) => {
    cellsHeld.set(holder, (cellsHeld.get(holder) ?? 0) + 1);
    const x = idx % grid.width;
    const y = (idx - x) / grid.width;
    const area = areaHeld.get(holder);
    if (!area) areaHeld.set(holder, { x0: x, x1: x, y0: y, y1: y });
    else {
      area.x0 = Math.min(area.x0, x);
      area.x1 = Math.max(area.x1, x);
      area.y1 = y;
    }
  });

  const nearbyUnits = listUnitsNearGrid(state, grid);
  const snapshots: OccupationContourSnapshot[] = [];
  const sideWeights = sumWeightsBySide(grid, sides);

  for (const side of new Set(sides)) {
    const holders = factions.filter((id) => id !== countryId && sideOf.get(id) === side && cellsHeld.has(id));
    if (holders.length === 0) continue;

    // How far ahead of everyone else the side is on each cell: positive on its own land
    const ownWeights = sideWeights.get(side)!;
    const rivals = [...sideWeights].flatMap(([other, sum]) => (other === side ? [] : [sum]));
    const lead = new Float64Array(total);
    for (let idx = 0; idx < total; idx++) {
      let strongestRival = 0;
      for (const rival of rivals) strongestRival = Math.max(strongestRival, rival[idx]);
      lead[idx] = keepOffZero(ownWeights[idx] - strongestRival);
    }

    const whole = traceField(grid, (idx) => lead[idx], true);
    const isAlliance = holders.length > 1;
    const fronts = splitFrontByHolder(state, grid, cellControllers, new Set(holders), whole.frontlines);
    const sideLeadId = holders.reduce((best, id) => (cellsHeld.get(id)! > cellsHeld.get(best)! ? id : best));

    for (const occupierId of holders) {
      let polygons = whole.polygons;
      if (isAlliance) {
        const share = (idx: number) => (lead[idx] > 0 && cellControllers[idx] !== occupierId ? -lead[idx] : lead[idx]);
        polygons = traceField(grid, share, false, areaHeld.get(occupierId)).polygons;
      }

      let pockets: GeoPoint[][];
      if (decomp && compSupplied) {
        // Identify encircled pocket contours:
        // (a) occupier's own disconnected pockets cut off from friendly borders / ports / carriers, and
        // (b) defender cauldrons completely encircled inside this occupier's territory.
        const pocketCellIndices: number[] = [];
        for (let c = 0; c < decomp.components.length; c++) {
          const comp = decomp.components[c];
          if (compSupplied[c]) continue;

          if (comp.factionId === occupierId) {
            for (let k = 0; k < comp.cells.length; k++) {
              pocketCellIndices.push(comp.cells[k]);
            }
          } else if (comp.factionId === countryId) {
            let dominantSurrounder: NationId | null = null;
            let bestBoundary = 0;
            for (const [surrId, cnt] of comp.boundaryInteriorCounts.entries()) {
              if (cnt > bestBoundary) {
                bestBoundary = cnt;
                dominantSurrounder = surrId;
              }
            }
            if (dominantSurrounder === occupierId) {
              for (let k = 0; k < comp.cells.length; k++) {
                pocketCellIndices.push(comp.cells[k]);
              }
            }
          }
        }
        pockets = extractPocketComponentContours(grid, pocketCellIndices);
      } else {
        pockets = prevPocketsByOccupier.get(occupierId) ?? [];
      }

      snapshots.push({
        occupierId,
        color: state.nations[occupierId]?.color ?? "#ff5236",
        polygons,
        frontlines: fronts.get(occupierId) ?? [],
        pockets,
        intensity: computeOccupierIntensity(state, grid, occupierId, nearbyUnits),
        ...(isAlliance && { sideLeadId }),
        ...(isAlliance && occupierId === sideLeadId && { sidePolygons: whole.polygons }),
      });
    }
  }

  return snapshots;
}

/** An area next to a supplied area of an ally is supplied too. */
function spreadSupplyBetweenAllies(
  grid: SerializedOccupationGrid,
  decomp: GridComponentDecomposition,
  sideOf: ReadonlyMap<NationId, number>,
  isSupplied: boolean[],
): void {
  const links = listTouchingAreas(grid, decomp, (a, b) => sideOf.get(a) === sideOf.get(b));
  for (let changed = links.length > 0; changed; ) {
    changed = false;
    for (const [a, b] of links) {
      if (isSupplied[a] === isSupplied[b]) continue;
      isSupplied[a] = isSupplied[b] = true;
      changed = true;
    }
  }
}

function sumWeightsBySide(grid: SerializedOccupationGrid, sides: readonly number[]): Map<number, Float64Array> {
  const sums = new Map<number, Float64Array>();
  grid.factions.forEach((id, f) => {
    const own = grid.weights[id];
    if (!own) return;
    const sum = sums.get(sides[f]);
    if (!sum) sums.set(sides[f], Float64Array.from(own));
    else for (let idx = 0; idx < sum.length; idx++) sum[idx] += own[idx];
  });
  return sums;
}

function keepOffZero(value: number): number {
  if (Math.abs(value) >= 1e-6) return value;
  return value >= 0 ? 1e-6 : -1e-6;
}

/** A block of grid cells, with both ends included. */
interface CellArea {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/** Outlines the land where `fieldAt` is positive for a cell. All of that land has to lie in `area`, if one is given. */
function traceField(
  grid: SerializedOccupationGrid,
  fieldAt: (idx: number) => number,
  withFrontlines: boolean,
  area?: CellArea,
): { polygons: GeoPoint[][]; frontlines: GeoPoint[][] } {
  const { width: W, height: H, landMask } = grid;
  const VW = W + 2;
  // The cells around the area decide where its outline runs, and those in turn look at their own neighbours
  const x0 = Math.max(0, (area?.x0 ?? 0) - 2);
  const x1 = Math.min(W - 1, (area?.x1 ?? W) + 2);
  const y0 = Math.max(0, (area?.y0 ?? 0) - 2);
  const y1 = Math.min(H - 1, (area?.y1 ?? H) + 2);
  const vPhi = new Float64Array(VW * (H + 2)).fill(-1.0);
  const vLand = new Uint8Array(VW * (H + 2));

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = y * W + x;
      if (landMask[idx] !== 1) continue;
      vPhi[(y + 1) * VW + (x + 1)] = fieldAt(idx);
      vLand[(y + 1) * VW + (x + 1)] = 1;
    }
  }

  // 1-cell ghost extension into non-land halo so closed polygons extend slightly past
  // GeoJSON borders for gap-free renderer clipping while outer virtual rim (-1) closes all rings.
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = y * W + x;
      if (landMask[idx] === 1) continue;

      let sumPhi = 0;
      let count = 0;
      for (let d = 0; d < 8; d++) {
        const nx = x + NEIGHBOR_DX[d];
        const ny = y + NEIGHBOR_DY[d];
        if (nx >= 0 && nx < W && ny >= 0 && ny < H && landMask[ny * W + nx] === 1) {
          sumPhi += vPhi[(ny + 1) * VW + (nx + 1)];
          count++;
        }
      }
      if (count > 0) vPhi[(y + 1) * VW + (x + 1)] = keepOffZero(sumPhi / count);
    }
  }

  return runMarchingSquares(grid, vPhi, vLand, withFrontlines);
}

/**
 * Gives every holder on a side its part of the side's outer line. Occupiers at war with the owner only have a front
 * where they face an enemy; a settled occupier keeps its whole border.
 */
function splitFrontByHolder(
  state: GameState,
  grid: SerializedOccupationGrid,
  cellControllers: readonly NationId[],
  holders: ReadonlySet<NationId>,
  lines: readonly GeoPoint[][],
): Map<NationId, GeoPoint[][]> {
  const [first] = holders;
  const hasOnlyTheOwnerToFace = cellControllers.every((id) => id === "" || id === grid.countryId || holders.has(id));
  if (holders.size === 1 && (hasOnlyTheOwnerToFace || !areNationsAtWar(state, first, grid.countryId))) {
    return new Map([[first, [...lines]]]);
  }

  const { width, height, landMask } = grid;
  const gridLines = getGridLines(grid);
  const facesEnemy = new Map<string, boolean>();
  /** Whose land is on the near side of this spot on the line, if an enemy is on the far side. */
  const findHolder = (lon: number, lat: number): NationId | null => {
    const gx = gridLines.colPos(lon) - 0.5;
    const gy = gridLines.rowPos(lat) - 0.5;
    let near: NationId | null = null;
    let far: NationId | null = null;
    let nearDist = Infinity;
    let farDist = Infinity;
    for (let y = Math.floor(gy) - 1; y <= Math.floor(gy) + 2; y++) {
      for (let x = Math.floor(gx) - 1; x <= Math.floor(gx) + 2; x++) {
        if (x < 0 || x >= width || y < 0 || y >= height || landMask[y * width + x] !== 1) continue;
        const controller = cellControllers[y * width + x];
        const dist = (x - gx) ** 2 + (y - gy) ** 2;
        if (holders.has(controller)) {
          if (dist < nearDist) [near, nearDist] = [controller, dist];
        } else if (dist < farDist) [far, farDist] = [controller, dist];
      }
    }
    if (!near) return null;
    if (!far) return near;
    const key = `${near}|${far}`;
    if (!facesEnemy.has(key)) facesEnemy.set(key, far === grid.countryId || areNationsAtWar(state, near, far));
    return facesEnemy.get(key) ? near : null;
  };

  const parts = new Map<NationId, GeoPoint[][]>();
  for (const line of lines) {
    let part: GeoPoint[] = [];
    let partHolder: NationId | null = null;
    for (let i = 0; i + 1 < line.length; i++) {
      const [from, to] = [line[i], line[i + 1]];
      const holder = findHolder((from.lon + to.lon) / 2, (from.lat + to.lat) / 2);
      if (holder && holder === partHolder) {
        part.push(to);
      } else if (holder) {
        part = [from, to];
        parts.set(holder, [...(parts.get(holder) ?? []), part]);
      }
      partHolder = holder;
    }
  }
  return parts;
}

// ---------------------------------------------------------------------------
// 5. Frontline Field Evolution & Multi-Modal Supply / Encirclement Solver
// ---------------------------------------------------------------------------

/** For each grid, which factions fought together on it when its fronts were last drawn. */
const sidesKeyOfGrid = new WeakMap<SerializedOccupationGrid, string>();

/** Ground next to what an ally already holds goes to that ally more readily, so allied areas stay in one piece. */
const CLAIM_PER_OWN_NEIGHBOR = 0.35;

/** The sides from `groupOccupiersIntoSides` that have several members, as lists of faction numbers. */
function listAlliances(sides: readonly number[]): number[][] {
  const members = new Map<number, number[]>();
  sides.forEach((side, faction) => members.set(side, [...(members.get(side) ?? []), faction]));
  return [...members.values()].filter((list) => list.length > 1);
}

/** How many of the eight cells around `idx` each of `factions` controls. */
function countControlledNeighbors(
  factions: readonly number[],
  idx: number,
  cellCtrl: Int16Array,
  width: number,
  height: number,
): number[] {
  const counts = factions.map(() => 0);
  const x = idx % width;
  const y = (idx - x) / width;
  for (let d = 0; d < 8; d++) {
    const nx = x + NEIGHBOR_DX[d];
    const ny = y + NEIGHBOR_DY[d];
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const at = factions.indexOf(cellCtrl[ny * width + nx]);
    if (at >= 0) counts[at]++;
  }
  return counts;
}

function indexOfLargest(values: readonly number[]): number {
  return values.reduce((best, value, i) => (value > values[best] ? i : best), 0);
}

/**
 * Allies push the enemy out together: on every cell their holds add up and count for one of them. That is whoever has
 * the city there, else whoever already holds the cell, else whoever pushes hardest for it.
 */
function poolAlliedHolds(
  grid: SerializedOccupationGrid,
  alliances: readonly (readonly number[])[],
  priorCellCtrl: Int16Array,
  injections: Float64Array,
  cityHolders: ReadonlyMap<number, number>,
): void {
  const { width, height, landMask, factions, weights } = grid;
  const total = width * height;
  for (const allies of alliances) {
    const holds = allies.map((f) => weights[factions[f]]);
    for (let idx = 0; idx < total; idx++) {
      if (landMask[idx] !== 1) continue;
      let sum = 0;
      let holdersHere = 0;
      for (const hold of holds) {
        if (hold[idx] === 0) continue;
        sum += hold[idx];
        holdersHere++;
      }
      if (sum <= 0) continue;

      let holder = allies.indexOf(cityHolders.get(idx) ?? -1);
      if (holder < 0) holder = allies.indexOf(priorCellCtrl[idx]);
      if (holdersHere === 1 && holder >= 0 && holds[holder][idx] > 0) continue;
      if (holder < 0) {
        const pushes = allies.map((f) => injections[f * total + idx]);
        if (pushes.some((push) => push > 0)) {
          const around = countControlledNeighbors(allies, idx, priorCellCtrl, width, height);
          holder = indexOfLargest(pushes.map((push, i) => push * (1 + CLAIM_PER_OWN_NEIGHBOR * around[i])));
        } else {
          holder = indexOfLargest(holds.map((hold) => hold[idx]));
        }
      }
      holds.forEach((hold, i) => {
        hold[idx] = i === holder ? sum : 0;
      });
    }
  }
}

/** The ally on whose behalf a gap at `idx` is closed: whoever has the most of the cell, else the most cells around it. */
function findGapHolder(
  allies: readonly number[],
  idx: number,
  cellCtrl: Int16Array,
  cellWeights: Float64Array,
  width: number,
  height: number,
): number {
  const holds = allies.map((f) => cellWeights[f * width * height + idx]);
  if (holds.some((hold) => hold > 0)) return allies[indexOfLargest(holds)];
  return allies[indexOfLargest(countControlledNeighbors(allies, idx, cellCtrl, width, height))];
}

interface GroundUnitPlacement {
  readonly unit: UnitState;
  readonly countryId: NationId;
  readonly creditFactionId: NationId;
  readonly power: number;
  readonly radiusKm: number;
}

interface SupplyTheaterGraph {
  /** Component node ID for each un-gridded (or 100%-homeland) country `C` -> node index. */
  readonly countryNodeId: Map<NationId, number>;
  /** Component node ID for `occupationGrids[C]` cell component `compId` -> node index. */
  readonly gridCompNodeId: Map<string, number>;
  /** Connected theater root ID per graph node (via same/friendly controller Union-Find). */
  readonly nodeTheaterRoot: Int32Array;
  /** Homeland capital owner NationIds reachable within each theater root. */
  readonly rootCapitalOwners: Map<number, NationId[]>;
}

class UnionFind {
  private readonly parent: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let r = x;
    while (this.parent[r] !== r) r = this.parent[r];
    let c = x;
    while (c !== r) {
      const nxt = this.parent[c];
      this.parent[c] = r;
      c = nxt;
    }
    return r;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function buildSupplyTheaterGraph(
  state: GameState,
  gridDecomps: ReadonlyMap<NationId, GridComponentDecomposition>,
  gridMetas: ReadonlyMap<NationId, GridStaticMeta>,
  carriers: readonly UnitState[],
  submarines: readonly UnitState[],
  atWarSet: ReadonlySet<NationId>,
): SupplyTheaterGraph {
  const countryNodeId = new Map<NationId, number>();
  const gridCompNodeId = new Map<string, number>();
  const nodeFaction: NationId[] = [];

  for (let i = 0; i < WORLD_COUNTRIES.length; i++) {
    const cid = WORLD_COUNTRIES[i].id;
    if (!gridDecomps.has(cid)) {
      const nid = nodeFaction.length;
      countryNodeId.set(cid, nid);
      nodeFaction.push(getEffectiveCountrySovereign(state, cid));
    }
  }

  for (const [cid, decomp] of gridDecomps.entries()) {
    for (let c = 0; c < decomp.components.length; c++) {
      const nid = nodeFaction.length;
      gridCompNodeId.set(`${cid}:${c}`, nid);
      nodeFaction.push(decomp.components[c].factionId);
    }
  }

  const uf = new UnionFind(nodeFaction.length);

  // 1. Connect un-gridded adjacent friendly countries.
  for (let i = 0; i < WORLD_COUNTRIES.length; i++) {
    const geom = WORLD_COUNTRIES[i];
    const nidA = countryNodeId.get(geom.id);
    if (nidA === undefined) continue;
    const neighbors = geom.neighbors;
    for (let j = 0; j < neighbors.length; j++) {
      const nidB = countryNodeId.get(neighbors[j]);
      if (nidB !== undefined && nidB > nidA && areFriendlyForSupply(state, geom.id, neighbors[j], atWarSet)) {
        uf.union(nidA, nidB);
      }
    }
  }

  // 2. Connect gridded cell components to bordering un-gridded or gridded neighbor countries,
  //    plus un-blockaded domestic archipelago straits (e.g., Honshu-Hokkaido, Great Britain-Belfast, Java-Sumatra).
  for (const [cid, decomp] of gridDecomps.entries()) {
    const grid = state.occupationGrids[cid];
    const meta = gridMetas.get(cid);
    if (!grid || !meta) continue;

    // Supply passes through land that friends hold in the same country
    const areFriends = (a: NationId, b: NationId) => areFriendlyForSupply(state, a, b, atWarSet);
    for (const [a, b] of listTouchingAreas(grid, decomp, areFriends)) {
      uf.union(gridCompNodeId.get(`${cid}:${a}`)!, gridCompNodeId.get(`${cid}:${b}`)!);
    }

    const coreCoastalComps: number[] = [];
    for (let c = 0; c < decomp.components.length; c++) {
      const comp = decomp.components[c];
      if (comp.factionId === cid && comp.touchesCoast) {
        coreCoastalComps.push(c);
      }
    }
    if (coreCoastalComps.length > 1) {
      for (let i = 0; i < coreCoastalComps.length; i++) {
        const compA = decomp.components[coreCoastalComps[i]];
        const idxA = compA.cells[0];
        const posA: GeoPoint = {
          lon: meta.lines.lonOf(idxA % grid.width),
          lat: meta.lines.latOf(Math.floor(idxA / grid.width)),
        };
        let blockadedA = false;
        for (let s = 0; s < carriers.length; s++) {
          if (areNationsAtWar(state, cid, carriers[s].nationId) && haversineKm(posA, carriers[s].pos) < 350) {
            blockadedA = true;
            break;
          }
        }
        if (!blockadedA) {
          for (let s = 0; s < submarines.length; s++) {
            if (areNationsAtWar(state, cid, submarines[s].nationId) && haversineKm(posA, submarines[s].pos) < 280) {
              blockadedA = true;
              break;
            }
          }
        }
        if (blockadedA) continue;

        for (let j = i + 1; j < coreCoastalComps.length; j++) {
          const compB = decomp.components[coreCoastalComps[j]];
          const idxB = compB.cells[0];
          const posB: GeoPoint = {
            lon: meta.lines.lonOf(idxB % grid.width),
            lat: meta.lines.latOf(Math.floor(idxB / grid.width)),
          };
          if (haversineKm(posA, posB) < 950) {
            const nodeA = gridCompNodeId.get(`${cid}:${compA.id}`);
            const nodeB = gridCompNodeId.get(`${cid}:${compB.id}`);
            if (nodeA !== undefined && nodeB !== undefined) {
              uf.union(nodeA, nodeB);
            }
          }
        }
      }
    }

    for (let c = 0; c < decomp.components.length; c++) {
      const comp = decomp.components[c];
      const nodeA = gridCompNodeId.get(`${cid}:${comp.id}`);
      if (nodeA === undefined) continue;

      let hasGriddedBorder = false;
      for (const borderNation of comp.touchesBorderNations) {
        const ungriddedNode = countryNodeId.get(borderNation);
        if (ungriddedNode !== undefined) {
          if (areFriendlyForSupply(state, comp.factionId, borderNation, atWarSet)) {
            uf.union(nodeA, ungriddedNode);
          }
        } else {
          hasGriddedBorder = true;
        }
      }

      if (hasGriddedBorder) {
        for (let e = 0; e < comp.borderEdges.length; e++) {
          const { bIdx, owner: borderNation } = comp.borderEdges[e];
          const nGrid = state.occupationGrids[borderNation];
          const nDecomp = gridDecomps.get(borderNation);
          const nMeta = gridMetas.get(borderNation);
          if (!nGrid || !nDecomp || !nMeta) continue;

          const nx = bIdx % grid.width;
          const ny = (bIdx - nx) / grid.width;
          const gx = clamp(nMeta.lines.colAt(meta.lines.lonOf(nx)), 0, nGrid.width - 1);
          const gy = clamp(nMeta.lines.rowAt(meta.lines.latOf(ny)), 0, nGrid.height - 1);
          const gComp = nDecomp.cellCompId[gy * nGrid.width + gx];
          if (gComp >= 0) {
            const nFaction = nDecomp.components[gComp].factionId;
            if (areFriendlyForSupply(state, comp.factionId, nFaction, atWarSet)) {
              const nodeB = gridCompNodeId.get(`${borderNation}:${gComp}`);
              if (nodeB !== undefined) {
                uf.union(nodeA, nodeB);
              }
            }
          }
        }
      }
    }
  }

  const nodeTheaterRoot = new Int32Array(nodeFaction.length);
  for (let i = 0; i < nodeFaction.length; i++) {
    nodeTheaterRoot[i] = uf.find(i);
  }

  const rootCapitalOwners = new Map<number, NationId[]>();
  const cities = Object.values(state.cities);

  for (let i = 0; i < cities.length; i++) {
    const city = cities[i];
    if (!city.isCapital || city.countryId !== city.controllerId) continue;

    const node = getCityTheaterNode(state, city, countryNodeId, gridCompNodeId, gridDecomps, gridMetas, atWarSet);
    if (node === -1) continue;
    const root = nodeTheaterRoot[node];
    let owners = rootCapitalOwners.get(root);
    if (!owners) {
      owners = [city.controllerId];
      rootCapitalOwners.set(root, owners);
    } else if (!owners.includes(city.controllerId)) {
      owners.push(city.controllerId);
    }
  }

  return {
    countryNodeId,
    gridCompNodeId,
    nodeTheaterRoot,
    rootCapitalOwners,
  };
}

function getCityTheaterNode(
  state: GameState,
  city: CityState,
  countryNodeId: ReadonlyMap<NationId, number>,
  gridCompNodeId: ReadonlyMap<string, number>,
  gridDecomps: ReadonlyMap<NationId, GridComponentDecomposition>,
  gridMetas: ReadonlyMap<NationId, GridStaticMeta>,
  atWarSet?: ReadonlySet<NationId>,
): number {
  const ungridded = countryNodeId.get(city.countryId);
  if (ungridded !== undefined) return ungridded;

  const grid = state.occupationGrids[city.countryId];
  const decomp = gridDecomps.get(city.countryId);
  const meta = gridMetas.get(city.countryId);
  if (!grid || !decomp || !meta) return -1;

  const cx = clamp(meta.lines.colAt(city.pos.lon), 0, grid.width - 1);
  const cy = clamp(meta.lines.rowAt(city.pos.lat), 0, grid.height - 1);
  const cIdx = cy * grid.width + cx;

  if (
    decomp.cellCompId[cIdx] >= 0 &&
    areFriendlyForSupply(state, city.controllerId, decomp.cellControllers[cIdx], atWarSet)
  ) {
    return gridCompNodeId.get(`${city.countryId}:${decomp.cellCompId[cIdx]}`) ?? -1;
  }

  for (let d = 0; d < 8; d++) {
    const nx = cx + NEIGHBOR_DX[d];
    const ny = cy + NEIGHBOR_DY[d];
    if (nx < 0 || nx >= grid.width || ny < 0 || ny >= grid.height) continue;
    const nIdx = ny * grid.width + nx;
    if (
      decomp.cellCompId[nIdx] >= 0 &&
      areFriendlyForSupply(state, city.controllerId, decomp.cellControllers[nIdx], atWarSet)
    ) {
      return gridCompNodeId.get(`${city.countryId}:${decomp.cellCompId[nIdx]}`) ?? -1;
    }
  }
  return -1;
}

function doesRootReachFriendlyHomelandCapital(
  state: GameState,
  theater: SupplyTheaterGraph,
  root: number,
  factionId: NationId,
  atWarSet?: ReadonlySet<NationId>,
): boolean {
  const owners = theater.rootCapitalOwners.get(root);
  if (!owners) return false;
  for (let i = 0; i < owners.length; i++) {
    if (owners[i] === factionId || areFriendlyForSupply(state, factionId, owners[i], atWarSet)) {
      return true;
    }
  }
  return false;
}

/** A unit's wide influence shapes the front; this much stronger pull keeps the ground it stands on in its hands. */
/** A cell is left alone when it is held almost as firmly as the cells around it. */
const MIN_GAP = 1e-4;
const CORE_HOLD_KM = 70;
const CORE_HOLD_WEIGHT = 4;
const INV_CORE_HOLD_R2 = 1 / (CORE_HOLD_KM * CORE_HOLD_KM);

/** How far boats from a friendly city reach troops cut off on a coast, and how much they carry. */
const SEA_SUPPLY_RANGE_KM = 500;
const SEA_SUPPLY_EFFICIENCY = 0.7;

function isSeaBlockaded(
  state: GameState,
  unit: UnitState,
  carriers: readonly UnitState[],
  submarines: readonly UnitState[],
): boolean {
  const isEnemyWithin = (ships: readonly UnitState[], km: number): boolean =>
    ships.some((ship) => areNationsAtWar(state, unit.nationId, ship.nationId) && haversineKm(unit.pos, ship.pos) < km);
  return isEnemyWithin(carriers, 360) || isEnemyWithin(submarines, 280);
}

/** Supply for aircraft based in their own country but far from any city. */
const REMOTE_AIRFIELD_SUPPLY = 0.5;

/**
 * Steps smooth free-map frontline radial kernels, city anchors, gap-sealing simplex fields,
 * contour extraction, and (when `solveSupply === true`) multi-modal city/unit operational supply & encirclement.
 */
export function stepFrontlinesAndSupply(
  state: GameState,
  dtHours: number,
  solveSupply = true,
  supplyHours = dtHours,
): void {
  const work = frontlineAndSupplyPieces(state, dtHours, solveSupply, supplyHours);
  while (!work.next().done);
}

/** `stepFrontlinesAndSupply` in pieces, so the live game can spread one supply solve over several frames. */
export function* frontlineAndSupplyPieces(
  state: GameState,
  dtHours: number,
  solveSupply: boolean,
  supplyHours: number,
): Generator<void, void> {
  const dt = Math.max(0, dtHours);
  // Hours since supply was last solved. The live game moves the front many times between two solves,
  // so this is not the same as `dtHours` there.
  const supplyDt = solveSupply ? Math.max(0, supplyHours) : 0;
  const allUnits = Object.values(state.units);
  const allCities = Object.values(state.cities);

  const carriers: UnitState[] = [];
  const submarines: UnitState[] = [];
  const strikeWings: UnitState[] = [];
  const unitCountries = new Map<string, NationId | null>();
  const placementsByCountry = new Map<NationId, GroundUnitPlacement[]>();

  // -------------------------------------------------------------------------
  // Step 5A: Classify active conflict countries & map ground units to nations
  // -------------------------------------------------------------------------
  const atWarSet = buildCountriesAtWarSet(state);
  const checkedGrids = new Set<NationId>();
  const friendsByNation = new Map<NationId, Map<NationId, boolean>>();
  const isFriendly = (nationId: NationId, holderId: NationId): boolean => {
    let friends = friendsByNation.get(nationId);
    if (!friends) {
      friends = new Map();
      friendsByNation.set(nationId, friends);
    }
    let answer = friends.get(holderId);
    if (answer === undefined) {
      answer = areFriendlyForSupply(state, nationId, holderId, atWarSet);
      friends.set(holderId, answer);
    }
    return answer;
  };
  const activeConflictCountries = new Set<NationId>(Object.keys(state.occupationGrids));
  const nationIds = Object.keys(state.nations);

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i];
    if (u.hp <= 0) continue;

    const bp = UNIT_BLUEPRINTS[u.type];
    if (u.type === "CARRIER_GROUP") carriers.push(u);
    else if (u.type === "MISSILE_SUB") submarines.push(u);
    else if (u.type === "STRIKE_WING") strikeWings.push(u);

    if (bp.domain === "NAVAL" || u.atSea) {
      unitCountries.set(u.id, null);
      continue;
    }

    const isGroundFrontline = bp.frontlineWeight > 0;
    if (!solveSupply) {
      if (!isGroundFrontline) continue;
      if (!atWarSet.has(u.nationId) && !u.isInsurgent && !state.occupationGrids[u.nationId]) {
        continue;
      }
    }

    const standingCountry = findUnitCountryFast(u.id, u.pos, u.nationId, isGroundFrontline);
    unitCountries.set(u.id, standingCountry);

    if (!isGroundFrontline || standingCountry === null) continue;

    const standingSov = getBaseTerritorySovereign(state, standingCountry);
    const atWarWithCountry =
      areNationsAtWar(state, u.nationId, standingSov) &&
      (areAtFullWar(state, u.nationId, standingSov) ||
        Boolean(state.occupationGrids[standingCountry]) ||
        canEnterHostileLandAtPoint(state, u.nationId, standingSov, u.pos));
    const alliedLiberator =
      u.nationId !== standingSov &&
      !u.isInsurgent &&
      !atWarWithCountry &&
      areAlliedOrSame(state, u.nationId, standingSov);
    const hostileInsurgent = Boolean(u.isInsurgent) && u.nationId !== standingSov;

    if (
      atWarWithCountry ||
      hostileInsurgent ||
      (alliedLiberator &&
        (activeConflictCountries.has(standingCountry) ||
          Boolean(state.occupationGrids[standingCountry])))
    ) {
      activeConflictCountries.add(standingCountry);
      const grid = ensureOccupationGrid(state, standingCountry, checkedGrids);
      if (grid) {
        registerFactionOnGrid(grid, u.nationId);
      }
    }

    const hpRatio = clamp(u.hp / Math.max(1, u.maxHp), 0, 1);
    const orgRatio = clamp(u.org / Math.max(1, u.maxOrg), 0, 1);
    const supRatio = clamp(u.supplyStock, 0, 1);
    const dronesMult = nationHasTech(state, u.nationId, "DRONES_T4") ? 1.25 : 1.0;
    const power =
      bp.frontlineWeight *
      hpRatio *
      (0.25 + 0.75 * orgRatio) *
      (0.3 + 0.7 * supRatio) *
      dronesMult *
      getGroundHold(u);

    const creditFactionId =
      u.nationId === standingSov || alliedLiberator ? standingSov : u.nationId;

    let list = placementsByCountry.get(standingCountry);
    if (!list) {
      list = [];
      placementsByCountry.set(standingCountry, list);
    }
    list.push({
      unit: u,
      countryId: standingCountry,
      creditFactionId,
      power,
      radiusKm: Math.max(40, bp.footprintKm),
    });
  }

  for (const cid of activeConflictCountries) {
    ensureOccupationGrid(state, cid, checkedGrids);
  }

  // Group cities by sovereign countryId for quick urban anchor lookup.
  const citiesByCountry = new Map<NationId, CityState[]>();
  for (let i = 0; i < allCities.length; i++) {
    const city = allCities[i];
    let arr = citiesByCountry.get(city.countryId);
    if (!arr) {
      arr = [];
      citiesByCountry.set(city.countryId, arr);
    }
    arr.push(city);
    if (city.controllerId !== city.countryId) {
      const grid = ensureOccupationGrid(state, city.countryId, checkedGrids);
      if (grid) {
        registerFactionOnGrid(grid, city.controllerId);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 5B: Compact Quartic Radial Kernel Injection, Urban Anchors & Smoothing
  // (Only executes when dt > 0 so pure supply-solve calls with dt === 0 skip 100% of kernel math!)
  // -------------------------------------------------------------------------
  const gridIds = Object.keys(state.occupationGrids);

  for (let g = 0; dt > 0 && g < gridIds.length; g++) {
    const cid = gridIds[g];
    if (!state.occupationGrids[cid]) continue;

    const placements = placementsByCountry.get(cid) ?? [];
    const grid = fitGridToFighting(state, state.occupationGrids[cid], placements, citiesByCountry.get(cid) ?? []);
    state.occupationGrids[cid] = grid;
    for (let p = 0; p < placements.length; p++) {
      registerFactionOnGrid(grid, placements[p].creditFactionId);
    }
    const countryCities = citiesByCountry.get(cid) ?? [];
    for (let c = 0; c < countryCities.length; c++) {
      registerFactionOnGrid(grid, countryCities[c].controllerId);
    }

    const factions = grid.factions;
    const numFactions = factions.length;
    // Fast-path: uncontested 100%-homeland grid (factions === [cid]) already has weight 1.0 on all land cells.
    if (numFactions <= 1) {
      continue;
    }

    const meta = getGridStaticMeta(grid);
    const { lines } = meta;
    const { width, height, landMask } = grid;
    const total = width * height;
    const factionIndex = new Map<NationId, number>();
    for (let f = 0; f < numFactions; f++) {
      factionIndex.set(factions[f], f);
    }

    const sides = groupOccupiersIntoSides(state, cid, factions);
    const alliances = listAlliances(sides);
    const alliesOf = factions.map((_, f) => alliances.find((members) => members.includes(f)) ?? [f]);
    const sidesKey = factions.map((fid, f) => `${fid}${sides[f]}${areNationsAtWar(state, fid, cid) ? "w" : ""}`).join();
    if (sidesKeyOfGrid.get(grid) !== sidesKey) {
      // Who fights whom decides which borders are fronts, so a new alliance or peace redraws them
      sidesKeyOfGrid.set(grid, sidesKey);
      grid.dirty = true;
    }

    const injections = new Float64Array(numFactions * total);
    const cityAnchorStrength = new Float64Array(numFactions * total);
    const nearUnitCount = new Uint16Array(numFactions * total);

    // Precompute each land cell's current dominant controller so peacetime annexed borders
    // remain 100% frozen against non-warring neighbors' unit/city radial kernels!
    const priorCellCtrl = new Int16Array(total).fill(-1);
    const factionAtWarMatrix = new Uint8Array(numFactions * numFactions);
    for (let fa = 0; fa < numFactions; fa++) {
      for (let fb = 0; fb < numFactions; fb++) {
        if (fa === fb) {
          factionAtWarMatrix[fa * numFactions + fb] = 1;
        } else {
          const ownerAlive = state.nations[factions[fb]]?.alive !== false;
          if (!ownerAlive || areNationsAtWar(state, factions[fa], factions[fb])) {
            factionAtWarMatrix[fa * numFactions + fb] = 1;
          }
        }
      }
    }
    const weightsOf = factions.map((fid) => grid.weights[fid]);
    for (let idx = 0; idx < total; idx++) {
      if (landMask[idx] !== 1) continue;
      let bestF = 0;
      let bestW = -1;
      for (let f = 0; f < numFactions; f++) {
        const w = weightsOf[f][idx] ?? 0;
        if (w > bestW) {
          bestW = w;
          bestF = f;
        }
      }
      priorCellCtrl[idx] = bestF;
    }

    // 1. Ground unit compact quartic radial kernel injection: P_u * (1 - (d / R_u)^2)^2
    for (let p = 0; p < placements.length; p++) {
      const pl = placements[p];
      const fIdx = factionIndex.get(pl.creditFactionId);
      if (fIdx === undefined || pl.power <= 0) continue;

      const uLon = normalizeLon(pl.unit.pos.lon);
      const uLat = pl.unit.pos.lat;
      const R = pl.radiusKm;
      const sealR = 1.6 * R;

      const cosLat = Math.max(0.2, Math.cos(uLat * DEG2RAD));
      const kmPerDegLon = KM_PER_DEG_LAT * cosLat;
      const dLatDeg = sealR / KM_PER_DEG_LAT;
      const dLonDeg = sealR / kmPerDegLon;

      const x0 = clamp(lines.colAt(uLon - dLonDeg), 0, width - 1);
      const x1 = clamp(lines.colAt(uLon + dLonDeg), 0, width - 1);
      const y0 = clamp(lines.rowAt(uLat - dLatDeg), 0, height - 1);
      const y1 = clamp(lines.rowAt(uLat + dLatDeg), 0, height - 1);

      const rSq = R * R;
      const sealRSq = sealR * sealR;
      const invR2 = 1.0 / rSq;

      for (let y = y0; y <= y1; y++) {
        const cellLat = lines.latOf(y);
        const dyKm = (cellLat - uLat) * KM_PER_DEG_LAT;
        const dySq = dyKm * dyKm;
        const rowOff = y * width;
        for (let x = x0; x <= x1; x++) {
          const idx = rowOff + x;
          if (landMask[idx] !== 1) continue;
          const cellOwnerF = priorCellCtrl[idx];
          // On ground an ally already holds, a unit helps that ally keep it
          const creditF: number = cellOwnerF >= 0 && sides[cellOwnerF] === sides[fIdx] ? cellOwnerF : fIdx;
          if (cellOwnerF >= 0 && factionAtWarMatrix[creditF * numFactions + cellOwnerF] === 0) {
            continue;
          }
          const cellLon = lines.lonOf(x);
          const dxKm = (cellLon - uLon) * kmPerDegLon;
          const distSq = dxKm * dxKm + dySq;
          if (distSq < sealRSq) {
            if (!pl.unit.isInsurgent) {
              if (
                cid !== pl.creditFactionId &&
                state.nations[cid]?.alive !== false &&
                state.nations[cid]?.puppetOf !== pl.creditFactionId &&
                areInHostilities(state, pl.creditFactionId, cid) &&
                !canEnterHostileLandAtPoint(state, pl.creditFactionId, cid, {
                  lon: cellLon,
                  lat: cellLat,
                })
              ) {
                continue;
              }
              if (cellOwnerF >= 0 && cellOwnerF !== creditF) {
                const ownerFactionId = factions[cellOwnerF];
                if (
                  state.nations[ownerFactionId]?.alive !== false &&
                  !areAtFullWar(state, pl.creditFactionId, ownerFactionId) &&
                  !canEnterHostileLandAtPoint(state, pl.creditFactionId, ownerFactionId, {
                    lon: cellLon,
                    lat: cellLat,
                  })
                ) {
                  continue;
                }
              }
            }
            nearUnitCount[creditF * total + idx]++;
            if (distSq < rSq) {
              const q = 1.0 - distSq * invR2;
              const near = Math.max(0, 1.0 - distSq * INV_CORE_HOLD_R2);
              injections[creditF * total + idx] += pl.power * (q * q + CORE_HOLD_WEIGHT * near * near);
            }
          }
        }
      }
    }

    // 2. Controlled cities inject a local 45 km urban hold anchor for city.controllerId.
    const urbanRadiusKm = 45;

    for (let c = 0; c < countryCities.length; c++) {
      const city = countryCities[c];
      const fIdx = factionIndex.get(city.controllerId);
      if (fIdx === undefined) continue;

      const cLon = normalizeLon(city.pos.lon);
      const cLat = city.pos.lat;
      const effectiveUrbanKm = Math.max(urbanRadiusKm, 0.72 * getCellSizeKm(grid, lines, { lon: cLon, lat: cLat }));
      const urbanRSq = effectiveUrbanKm * effectiveUrbanKm;
      const invUrbanR2 = 1.0 / urbanRSq;
      const anchorPower =
        (city.isCapital ? 2.2 : 1.45) *
        clamp(city.nodeHealth, 0.1, 1.0) *
        (1.0 - 0.75 * clamp(city.siegeProgress, 0, 1.0));

      const cosLat = Math.max(0.2, Math.cos(cLat * DEG2RAD));
      const kmPerDegLon = KM_PER_DEG_LAT * cosLat;
      const dLatDeg = effectiveUrbanKm / KM_PER_DEG_LAT;
      const dLonDeg = effectiveUrbanKm / kmPerDegLon;

      const x0 = clamp(lines.colAt(cLon - dLonDeg), 0, width - 1);
      const x1 = clamp(lines.colAt(cLon + dLonDeg), 0, width - 1);
      const y0 = clamp(lines.rowAt(cLat - dLatDeg), 0, height - 1);
      const y1 = clamp(lines.rowAt(cLat + dLatDeg), 0, height - 1);

      for (let y = y0; y <= y1; y++) {
        const dyKm = (lines.latOf(y) - cLat) * KM_PER_DEG_LAT;
        const dySq = dyKm * dyKm;
        const rowOff = y * width;
        for (let x = x0; x <= x1; x++) {
          const idx = rowOff + x;
          if (landMask[idx] !== 1) continue;
          const cellOwnerF = priorCellCtrl[idx];
          const creditF: number = cellOwnerF >= 0 && sides[cellOwnerF] === sides[fIdx] ? cellOwnerF : fIdx;
          if (cellOwnerF >= 0 && factionAtWarMatrix[creditF * numFactions + cellOwnerF] === 0) {
            continue;
          }
          const dxKm = (lines.lonOf(x) - cLon) * kmPerDegLon;
          const distSq = dxKm * dxKm + dySq;
          if (distSq < urbanRSq) {
            const q = 1.0 - distSq * invUrbanR2;
            const k = anchorPower * q * q;
            injections[creditF * total + idx] += k;
            cityAnchorStrength[creditF * total + idx] += k;
          }
        }
      }
    }

    // 3. Persistent simplex update on land cells.
    let maxShift = 0;
    if (dt > 0) {
      const weightsBefore = alliances.length > 0 ? factions.map((fid) => grid.weights[fid].slice()) : null;
      for (let idx = 0; idx < total; idx++) {
        if (landMask[idx] !== 1) continue;

        let totalInj = 0;
        for (let f = 0; f < numFactions; f++) {
          totalInj += injections[f * total + idx];
        }
        if (totalInj <= 1e-6) continue;

        const alpha = 1.0 - Math.exp(-0.28 * totalInj * dt);
        const keep = 1.0 - alpha;
        const invTotalInj = 1.0 / totalInj;

        let sumW = 0;
        for (let f = 0; f < numFactions; f++) {
          const arr = grid.weights[factions[f]];
          const prev = arr[idx];
          const target = injections[f * total + idx] * invTotalInj;
          const next = prev * keep + target * alpha;
          const diff = Math.abs(next - prev);
          if (diff > maxShift) maxShift = diff;
          arr[idx] = next;
          sumW += next;
        }
        if (sumW > 1e-8) {
          const inv = 1.0 / sumW;
          for (let f = 0; f < numFactions; f++) {
            grid.weights[factions[f]][idx] *= inv;
          }
        }
      }

      if (weightsBefore) {
        const cityHolders = new Map<number, number>();
        for (const city of countryCities) {
          const f = factionIndex.get(city.controllerId);
          const x = lines.colAt(normalizeLon(city.pos.lon));
          const y = lines.rowAt(city.pos.lat);
          if (f !== undefined && x >= 0 && x < width && y >= 0 && y < height) cityHolders.set(y * width + x, f);
        }
        poolAlliedHolds(grid, alliances, priorCellCtrl, injections, cityHolders);
        maxShift = 0;
        for (let f = 0; f < numFactions; f++) {
          const after = grid.weights[factions[f]];
          for (let idx = 0; idx < total; idx++) {
            maxShift = Math.max(maxShift, Math.abs(after[idx] - weightsBefore[f][idx]));
          }
        }
      }

      // 4. Bounded 8-neighbor gap-sealing smoothing:
      //    Active when within 1.6 * R_u of friendly units (bridging adjacent brigades)
      //    or >= 5 of 8 land neighbors controlled by f near active fronts (>= 6 unconditionally for pinholes).
      if (numFactions > 1) {
        const held = factions.map((fid) => grid.weights[fid]);
        const snapshotWeights = new Float64Array(numFactions * total);
        const cellCtrl = new Int16Array(total).fill(-1);
        const isFullyHeld = new Uint8Array(total);

        for (let idx = 0; idx < total; idx++) {
          if (landMask[idx] !== 1) continue;
          let bestF = 0;
          let bestW = -1;
          for (let f = 0; f < numFactions; f++) {
            const w = held[f][idx];
            snapshotWeights[f * total + idx] = w;
            if (w > bestW) {
              bestW = w;
              bestF = f;
            }
          }
          cellCtrl[idx] = bestF;
          if (bestW >= 1 - MIN_GAP) isFullyHeld[idx] = 1;
        }

        // What everyone on the same side holds together
        const heldBySide = new Map<readonly number[], Float64Array>();
        for (const allies of new Set(alliesOf)) {
          const together = new Float64Array(total);
          for (const f of allies) {
            for (let idx = 0; idx < total; idx++) together[idx] += snapshotWeights[f * total + idx];
          }
          heldBySide.set(allies, together);
        }

        const sealRate = Math.min(0.32, 0.075 * dt);
        const neighborsBySide = new Uint8Array(numFactions);
        const gapHolders = new Map<readonly number[], number>();
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            if (landMask[idx] !== 1) continue;

            const curCellCtrlF = cellCtrl[idx];
            let landNeighbors = 0;
            neighborsBySide.fill(0);
            for (let d = 0; d < 8; d++) {
              const nx = x + NEIGHBOR_DX[d];
              const ny = y + NEIGHBOR_DY[d];
              if (nx >= 0 && nx < width && ny >= 0 && ny < height && landMask[ny * width + nx] === 1) {
                landNeighbors++;
                neighborsBySide[sides[cellCtrl[ny * width + nx]]]++;
              }
            }
            if (landNeighbors === 0) continue;
            // Far from the front there is no gap to close
            if (isFullyHeld[idx] === 1 && neighborsBySide[sides[curCellCtrlF]] === landNeighbors) continue;

            let modified = false;
            gapHolders.clear();
            for (let f = 0; f < numFactions; f++) {
              if (factionAtWarMatrix[f * numFactions + curCellCtrlF] === 0) {
                continue;
              }
              const ctrlNeighbors = neighborsBySide[sides[f]];
              if (ctrlNeighbors < Math.min(2, landNeighbors)) continue;

              // Allies close gaps together, on behalf of the one who has (or would get) the cell
              const allies = alliesOf[f];
              if (allies.length > 1) {
                let holder = gapHolders.get(allies);
                if (holder === undefined) {
                  holder = findGapHolder(allies, idx, cellCtrl, snapshotWeights, width, height);
                  gapHolders.set(allies, holder);
                }
                if (f !== holder) continue;
              }

              let unitCount = 0;
              let ownPush = 0;
              for (const ally of allies) {
                unitCount += nearUnitCount[ally * total + idx];
                ownPush += injections[ally * total + idx];
              }
              const nearFriendly = unitCount > 0;
              const eligible =
                (nearFriendly && ((unitCount >= 2 && ctrlNeighbors >= 2) || ctrlNeighbors >= 5)) ||
                ctrlNeighbors >= Math.min(6, landNeighbors);

              if (!eligible) continue;

              const cellPt = {
                lon: lines.lonOf(x),
                lat: lines.latOf(y),
              };
              if (
                cid !== factions[f] &&
                state.nations[cid]?.alive !== false &&
                state.nations[cid]?.puppetOf !== factions[f] &&
                areInHostilities(state, factions[f], cid) &&
                !canEnterHostileLandAtPoint(state, factions[f], cid, cellPt)
              ) {
                continue;
              }
              if (curCellCtrlF !== f) {
                const ownerFid = factions[curCellCtrlF];
                if (
                  state.nations[ownerFid]?.alive !== false &&
                  !areAtFullWar(state, factions[f], ownerFid) &&
                  !canEnterHostileLandAtPoint(state, factions[f], ownerFid, cellPt)
                ) {
                  continue;
                }
              }

              const heldTogether = heldBySide.get(allies)!;
              let sumNeighborW = 0;
              for (let d = 0; d < 8; d++) {
                const nx = x + NEIGHBOR_DX[d];
                const ny = y + NEIGHBOR_DY[d];
                if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                const nIdx = ny * width + nx;
                if (landMask[nIdx] !== 1) continue;
                sumNeighborW += heldTogether[nIdx];
              }

              // Respect uncaptured enemy urban hold anchors unless directly overwhelmed.
              let hostileAnchor = 0;
              for (let o = 0; o < numFactions; o++) {
                if (sides[o] !== sides[f]) hostileAnchor += cityAnchorStrength[o * total + idx];
              }
              if (hostileAnchor > ownPush + 0.15) continue;

              const avgW = sumNeighborW / landNeighbors;
              const curW = held[f][idx];
              if (avgW > curW + MIN_GAP) {
                const delta = sealRate * (avgW - curW);
                held[f][idx] = curW + delta;
                if (delta > maxShift) maxShift = delta;
                modified = true;
              }
            }

            if (modified) {
              let sumW = 0;
              for (let f = 0; f < numFactions; f++) {
                sumW += held[f][idx];
              }
              if (sumW > 1e-8) {
                const inv = 1.0 / sumW;
                for (let f = 0; f < numFactions; f++) {
                  held[f][idx] *= inv;
                }
              }
            }
          }
        }
      }
    }

    if (maxShift > (solveSupply ? 0.003 : 0.012)) {
      grid.dirty = true;
    }
  }

  // Fast wall-clock visual frontline painting path: extract updated contours on dirty grids
  // without running the full 176-nation BFS + Union-Find supply graph on intermediate animation frames!
  if (!solveSupply) {
    for (let g = 0; g < gridIds.length; g++) {
      const cid = gridIds[g];
      const grid = state.occupationGrids[cid];
      if (!grid) continue;
      if (grid.dirty || (grid.cachedContours.length === 0 && grid.factions.length > 1)) {
        grid.cachedContours = extractSmoothContours(state, grid, false);
        grid.dirty = false;
      }
    }
    return;
  }

  // -------------------------------------------------------------------------
  // Step 5C: Multi-Modal City & Unit Supply + Empty Pocket Collapse
  // -------------------------------------------------------------------------
  yield;
  const gridDecomps = new Map<NationId, GridComponentDecomposition>();
  const gridMetas = new Map<NationId, GridStaticMeta>();

  for (let g = 0; g < gridIds.length; g++) {
    const cid = gridIds[g];
    const grid = state.occupationGrids[cid];
    if (!grid || grid.factions.length <= 1) continue;
    const meta = getGridStaticMeta(grid);
    gridMetas.set(cid, meta);
    gridDecomps.set(cid, decomposeGridComponents(grid, meta));
  }

  const theater = withStableBorders(state, () =>
    buildSupplyTheaterGraph(state, gridDecomps, gridMetas, carriers, submarines, atWarSet),
  );

  // 1. Solve CityState supply connectivity, encirclement & effective supplyCapacity.
  const hasBlackoutEffects = state.cyberEffects.some(
    (e) => e.ability === "CYBER_BLACKOUT" && e.expiresAtTick > state.tick,
  );
  for (let i = 0; i < allCities.length; i++) {
    const city = allCities[i];
    const isHomelandCapital = city.isCapital && city.countryId === city.controllerId;
    const isPeacefulUngriddedCore =
      city.countryId === city.controllerId &&
      !atWarSet.has(city.countryId) &&
      !gridDecomps.has(city.countryId);

    if (isHomelandCapital || isPeacefulUngriddedCore) {
      city.supplyConnected = 1.0;
      city.encircled = false;
    } else {
      const node = getCityTheaterNode(
        state,
        city,
        theater.countryNodeId,
        theater.gridCompNodeId,
        gridDecomps,
        gridMetas,
        atWarSet,
      );
      const root = node >= 0 ? theater.nodeTheaterRoot[node] : -1;
      const overlandConnected =
        root >= 0 && doesRootReachFriendlyHomelandCapital(state, theater, root, city.controllerId, atWarSet);

      if (overlandConnected) {
        city.supplyConnected = 1.0;
        city.encircled = false;
      } else {
        // Check coastal / near friendly CARRIER_GROUP (< 450 km)
        let carrierConnected = false;
        let coastalChecked = false;
        let coastal = false;
        for (let c = 0; c < carriers.length; c++) {
          const carrier = carriers[c];
          if (!isFriendly(city.controllerId, carrier.nationId)) continue;
          const dist = haversineKm(city.pos, carrier.pos);
          if (dist < 450) {
            if (dist < 320) {
              carrierConnected = true;
              break;
            }
            if (!coastalChecked) {
              coastal = isCityCoastal(city);
              coastalChecked = true;
            }
            if (coastal) {
              carrierConnected = true;
              break;
            }
          }
        }

        if (carrierConnected) {
          city.supplyConnected = nationHasTech(state, city.controllerId, "LOGISTICS_T3") ? 1.0 : 0.85;
          city.encircled = false;
        } else {
          // Check airbridge within 1200 km of a friendly STRIKE_WING
          let airConnected = false;
          for (let s = 0; s < strikeWings.length; s++) {
            const wing = strikeWings[s];
            if (wing.supplyStock < 0.15) continue;
            if (!isFriendly(city.controllerId, wing.nationId)) continue;
            if (haversineKm(city.pos, wing.pos) <= 1200) {
              airConnected = true;
              break;
            }
          }

          if (airConnected) {
            city.supplyConnected = nationHasTech(state, city.controllerId, "LOGISTICS_T1") ? 0.85 : 0.72;
            city.encircled = false;
          } else {
            // Un-blockaded coastal port cities (e.g. annexed islands, Kaliningrad, Alaska) stay supplied by merchant sea lanes
            if (!coastalChecked) {
              coastal = isCityCoastal(city);
              coastalChecked = true;
            }
            let portBlockaded = false;
            if (coastal && atWarSet.has(city.controllerId)) {
              for (let s = 0; s < carriers.length && !portBlockaded; s++) {
                if (
                  areNationsAtWar(state, city.controllerId, carriers[s].nationId) &&
                  haversineKm(city.pos, carriers[s].pos) < 360
                ) {
                  portBlockaded = true;
                }
              }
              for (let s = 0; s < submarines.length && !portBlockaded; s++) {
                if (
                  areNationsAtWar(state, city.controllerId, submarines[s].nationId) &&
                  haversineKm(city.pos, submarines[s].pos) < 280
                ) {
                  portBlockaded = true;
                }
              }
            }
            if (coastal && !portBlockaded) {
              city.supplyConnected = atWarSet.has(city.controllerId) ? 0.88 : 1.0;
              city.encircled = false;
            } else {
              city.encircled = true;
              city.supplyConnected = 0.15;
            }
          }
        }
      }
    }

    const baseCap = city.isCapital ? 90 : city.vp * 4.5;
    const damageResist = nationHasTech(state, city.controllerId, "LOGISTICS_T4") ? 0.325 : 0.65;
    let blackoutMult = 1.0;
    if (hasBlackoutEffects) {
      for (let e = 0; e < state.cyberEffects.length; e++) {
        const eff = state.cyberEffects[e];
        if (
          eff.ability === "CYBER_BLACKOUT" &&
          eff.expiresAtTick > state.tick &&
          eff.actorId !== city.controllerId &&
          (!eff.targetNationId || eff.targetNationId === city.controllerId) &&
          haversineKm(eff.center, city.pos) <= eff.radiusKm
        ) {
          blackoutMult = nationHasTech(state, city.controllerId, "LOGISTICS_T4") ? 0.5 : 0.15;
          break;
        }
      }
    }

    city.supplyCapacity =
      baseCap *
      clamp(city.nodeHealth, 0.1, 1.0) *
      (1.0 - damageResist * clamp(city.supplyDamage, 0, 1.0)) *
      city.supplyConnected *
      blackoutMult;
  }

  // 2. Decay empty encircled grid cells without defending units gently (+0.04 * dtHours)
  //    so pinched-off undefended pockets collapse cleanly!
  if (supplyDt > 0) {
    for (let g = 0; g < gridIds.length; g++) {
      const cid = gridIds[g];
      const grid = state.occupationGrids[cid];
      const decomp = gridDecomps.get(cid);
      const meta = gridMetas.get(cid);
      if (!grid || !decomp || !meta) continue;

      const countryCities = citiesByCountry.get(cid) ?? [];
      const placements = placementsByCountry.get(cid) ?? [];

      for (let c = 0; c < decomp.components.length; c++) {
        const comp = decomp.components[c];
        const node = theater.gridCompNodeId.get(`${cid}:${comp.id}`);
        const root = node !== undefined ? theater.nodeTheaterRoot[node] : -1;
        const reachesCapital =
          root >= 0 && doesRootReachFriendlyHomelandCapital(state, theater, root, comp.factionId, atWarSet);
        if (reachesCapital) continue;

        if (isGridComponentSuppliedOrAnchored(state, grid, meta, decomp, comp, carriers, countryCities, atWarSet)) {
          continue;
        }

        // Check if any living ground unit defends this pocket component.
        let hasDefender = false;
        for (let p = 0; p < placements.length; p++) {
          const pl = placements[p];
          if (!areFriendlyForSupply(state, comp.factionId, pl.creditFactionId)) continue;
          const ux = clamp(meta.lines.colAt(normalizeLon(pl.unit.pos.lon)), 0, grid.width - 1);
          const uy = clamp(meta.lines.rowAt(pl.unit.pos.lat), 0, grid.height - 1);
          const uComp = decomp.cellCompId[uy * grid.width + ux];
          if (uComp === comp.id) {
            hasDefender = true;
            break;
          }
          // Also check within 55 km of any cell in the pocket.
          for (let k = 0; k < comp.cells.length; k++) {
            const idx = comp.cells[k];
            const lon = meta.lines.lonOf(idx % grid.width);
            const lat = meta.lines.latOf(Math.floor(idx / grid.width));
            if (fastTangentKm(pl.unit.pos.lon, pl.unit.pos.lat, lon, lat) < 55) {
              hasDefender = true;
              break;
            }
          }
          if (hasDefender) break;
        }
        if (hasDefender) continue;

        // Find dominant surrounding controller to absorb the empty pocket.
        let surrFaction = cid;
        let bestCount = -1;
        for (const [surrId, cnt] of comp.boundaryInteriorCounts.entries()) {
          if (cnt > bestCount) {
            bestCount = cnt;
            surrFaction = surrId;
          }
        }
        if (surrFaction === comp.factionId) continue;
        if (
          state.nations[comp.factionId]?.alive !== false &&
          !areNationsAtWar(state, surrFaction, comp.factionId)
        ) {
          continue;
        }

        registerFactionOnGrid(grid, surrFaction);
        const sides = groupOccupiersIntoSides(state, cid, grid.factions);
        const side = sides[grid.factions.indexOf(surrFaction)];
        const takers = new Set(grid.factions.filter((_, f) => sides[f] === side));
        const takerOf = shareOutPocket(grid, decomp, comp, takers);
        const fArr = grid.weights[comp.factionId];
        const decay = 0.04 * supplyDt;

        for (const [idx, takerId] of takerOf) {
          const delta = Math.min(fArr[idx], decay);
          if (delta > 1e-5) {
            fArr[idx] -= delta;
            grid.weights[takerId][idx] += delta;
            if (delta > 0.002) grid.dirty = true;
          }
        }
      }
    }
  }

  // 3. Recompute cached smooth contours whenever grid.dirty is set, and prune completely peaceful grids.
  for (let g = 0; g < gridIds.length; g++) {
    const cid = gridIds[g];
    const grid = state.occupationGrids[cid];
    if (!grid) continue;

    if (
      (dt > 0 && grid.dirty && (grid.cachedContours.length === 0 || (state.tick & 1) === 0)) ||
      (grid.cachedContours.length === 0 && grid.factions.length > 1)
    ) {
      grid.cachedContours = extractSmoothContours(state, grid);
      grid.dirty = false;
    }

    // Prune grid only if country returned to full peace with zero foreign occupation or hostile units.
    if (
      !activeConflictCountries.has(cid) ||
      (!atWarSet.has(cid) &&
        grid.cachedContours.length === 0 &&
        (placementsByCountry.get(cid)?.length ?? 0) === 0)
    ) {
      let anyForeignWeight = false;
      const total = grid.width * grid.height;
      for (let f = 0; f < grid.factions.length && !anyForeignWeight; f++) {
        const fid = grid.factions[f];
        if (fid === cid) continue;
        const arr = grid.weights[fid];
        for (let idx = 0; idx < total; idx++) {
          if (grid.landMask[idx] === 1 && arr[idx] > 0.02) {
            anyForeignWeight = true;
            break;
          }
        }
      }
      if (!atWarSet.has(cid) && !anyForeignWeight && grid.cachedContours.length === 0) {
        let hasOccupationRecord = false;
        for (let n = 0; n < nationIds.length; n++) {
          if (state.nations[nationIds[n]]?.occupations[cid]) {
            hasOccupationRecord = true;
            break;
          }
        }
        if (!hasOccupationRecord) {
          delete state.occupationGrids[cid];
        }
      }
    }
  }

  yield;
  withStableBorders(state, () =>
    supplyUnits(state, supplyDt, {
      allUnits,
      allCities,
      theater,
      gridDecomps,
      gridMetas,
      atWarSet,
      isFriendly,
      carriers,
      submarines,
      unitCountries,
    }),
  );
}

/** Who takes over each cell of a pocket: the nearest of the `takers` around it. */
function shareOutPocket(
  grid: SerializedOccupationGrid,
  { cellControllers, cellCompId }: GridComponentDecomposition,
  pocket: GridCellComponent,
  takers: ReadonlySet<NationId>,
): Map<number, NationId> {
  const { width, height } = grid;
  const listAround = (idx: number): number[] => {
    const x = idx % width;
    const y = (idx - x) / width;
    const around: number[] = [];
    for (let d = 0; d < 8; d++) {
      const nx = x + NEIGHBOR_DX[d];
      const ny = y + NEIGHBOR_DY[d];
      if (nx >= 0 && nx < width && ny >= 0 && ny < height) around.push(ny * width + nx);
    }
    return around;
  };

  const takerOf = new Map<number, NationId>();
  for (const idx of pocket.cells) {
    const next = listAround(idx).find((other) => takers.has(cellControllers[other]));
    if (next !== undefined) takerOf.set(idx, cellControllers[next]);
  }
  // A map visits what is added while it is walked, so this spreads outward one ring at a time
  for (const [idx, takerId] of takerOf) {
    for (const other of listAround(idx)) {
      if (cellCompId[other] === pocket.id && !takerOf.has(other)) takerOf.set(other, takerId);
    }
  }
  return takerOf;
}

/** What `stepFrontlinesAndSupply` already knows by the time units get their supply. */
interface SupplyScene {
  readonly allUnits: readonly UnitState[];
  readonly allCities: readonly CityState[];
  readonly theater: SupplyTheaterGraph;
  readonly gridDecomps: ReadonlyMap<NationId, GridComponentDecomposition>;
  readonly gridMetas: ReadonlyMap<NationId, GridStaticMeta>;
  readonly atWarSet: ReadonlySet<NationId>;
  readonly isFriendly: (nationId: NationId, holderId: NationId) => boolean;
  readonly carriers: readonly UnitState[];
  readonly submarines: readonly UnitState[];
  readonly unitCountries: ReadonlyMap<string, NationId | null>;
}

/** Two-pass multi-modal unit supply & encirclement solver (with hub saturation). */
function supplyUnits(state: GameState, supplyDt: number, scene: SupplyScene): void {
  const { allUnits, allCities, theater, gridDecomps, gridMetas, atWarSet, isFriendly } = scene;
  const { carriers, submarines, unitCountries } = scene;
  const suppliedCitiesByRoot = new Map<number, CityState[]>();
  const activeSuppliedCities: CityState[] = [];
  for (let i = 0; i < allCities.length; i++) {
    const city = allCities[i];
    if (city.encircled || city.supplyCapacity <= 0.5) continue;
    activeSuppliedCities.push(city);
    const node = getCityTheaterNode(
      state,
      city,
      theater.countryNodeId,
      theater.gridCompNodeId,
      gridDecomps,
      gridMetas,
      atWarSet,
    );
    const root = node >= 0 ? theater.nodeTheaterRoot[node] : -1;
    if (root >= 0) {
      let arr = suppliedCitiesByRoot.get(root);
      if (!arr) {
        arr = [];
        suppliedCitiesByRoot.set(root, arr);
      }
      arr.push(city);
    }
  }

  interface UnitSupplyMatch {
    readonly unit: UnitState;
    readonly encircled: boolean;
    readonly hubKey: string | null;
    readonly hubCapacity: number;
    readonly rawEfficiency: number;
  }

  const hubLoad = new Map<string, number>();
  const matches: UnitSupplyMatch[] = [];
  /** What a hub can still deliver to one more unit, so units spread out instead of crowding the nearest city. */
  const getRoomFactor = (hubKey: string, capacity: number, demand: number): number =>
    Math.min(1, capacity / Math.max(0.1, (hubLoad.get(hubKey) ?? 0) + demand));

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i];
    if (u.hp <= 0) continue;

    const bp = UNIT_BLUEPRINTS[u.type];

    // Blue-water naval assets & embarked amphibious sea-lift convoys carry onboard at-sea stores.
    if (bp.domain === "NAVAL" || u.atSea) {
      u.encircled = false;
      const hasBlueWaterTech = nationHasTech(state, u.nationId, "LOGISTICS_T3");
      if (u.atSea) {
        matches.push({
          unit: u,
          encircled: false,
          hubKey: null,
          hubCapacity: 100,
          rawEfficiency: hasBlueWaterTech ? 0.95 : 0.78,
        });
        continue;
      }
      let hasFriendlyPort = false;
      let minPortKm = Infinity;
      for (let c = 0; c < activeSuppliedCities.length; c++) {
        const city = activeSuppliedCities[c];
        if (isFriendly(u.nationId, city.controllerId)) {
          hasFriendlyPort = true;
          if (hasBlueWaterTech) break;
          if (Math.abs(u.pos.lat - city.pos.lat) < 23) {
            const dist = haversineKm(u.pos, city.pos);
            if (dist < minPortKm) {
              minPortKm = dist;
              if (minPortKm <= 2400) break;
            }
          }
        }
      }
      const navalEff = !hasFriendlyPort
        ? 0.35
        : hasBlueWaterTech || minPortKm <= 2400
          ? 1.0
          : 0.88;
      matches.push({
        unit: u,
        encircled: false,
        hubKey: null,
        hubCapacity: 100,
        rawEfficiency: navalEff,
      });
      continue;
    }

    // Air units draw from friendly airbases/cities within combat radius or carriers within 550 km.
    if (bp.domain === "AIR") {
      const airRangeKm = Math.max(650, bp.combatRadiusKm);
      const maxDLat = airRangeKm / 108;
      let bestKey: string | null = null;
      let bestCap = 1;
      let bestEff = 0;
      let bestScore = 0;

      for (let c = 0; c < activeSuppliedCities.length; c++) {
        const city = activeSuppliedCities[c];
        if (Math.abs(u.pos.lat - city.pos.lat) > maxDLat) continue;
        if (fastTangentKm(u.pos.lon, u.pos.lat, city.pos.lon, city.pos.lat) > airRangeKm * 1.18) {
          continue;
        }
        if (!isFriendly(u.nationId, city.controllerId)) continue;
        const dist = haversineKm(u.pos, city.pos);
        if (dist > airRangeKm) continue;
        const eff = city.supplyConnected * (1.0 - 0.28 * Math.pow(dist / airRangeKm, 1.5));
        if (eff <= bestScore) continue;
        const score = eff * getRoomFactor(`city:${city.id}`, city.supplyCapacity, bp.supplyDemand);
        if (score > bestScore) {
          bestScore = score;
          bestEff = eff;
          bestKey = `city:${city.id}`;
          bestCap = city.supplyCapacity;
        }
      }

      for (let c = 0; c < carriers.length; c++) {
        const carrier = carriers[c];
        if (!isFriendly(u.nationId, carrier.nationId)) continue;
        const dist = haversineKm(u.pos, carrier.pos);
        if (dist > 550) continue;
        const hasBlueWater = nationHasTech(state, carrier.nationId, "LOGISTICS_T3");
        const eff = (hasBlueWater ? 1.0 : 0.9) * (1.0 - 0.25 * (dist / 550));
        const score = eff * getRoomFactor(`carrier:${carrier.id}`, hasBlueWater ? 48 : 32, bp.supplyDemand);
        if (score > bestScore) {
          bestScore = score;
          bestEff = eff;
          bestKey = `carrier:${carrier.id}`;
          bestCap = hasBlueWater ? 48 : 32;
        }
      }

      if (bestKey !== null) {
        hubLoad.set(bestKey, (hubLoad.get(bestKey) ?? 0) + bp.supplyDemand);
        matches.push({
          unit: u,
          encircled: false,
          hubKey: bestKey,
          hubCapacity: bestCap,
          rawEfficiency: bestEff,
        });
      } else {
        // Out of reach of any airbase. Over friendly soil that means thin supply, not a siege.
        const below = findUnitCountryFast(u.id, u.pos, u.nationId, true);
        const overFriendlySoil = below !== null && isFriendly(u.nationId, below);
        matches.push({
          unit: u,
          encircled: !overFriendlySoil,
          hubKey: null,
          hubCapacity: 0,
          rawEfficiency: overFriendlySoil ? REMOTE_AIRFIELD_SUPPLY : 0,
        });
      }
      continue;
    }

    // Partisans of a fallen country have nobody to supply them. Its land now counts as the occupier's, who won't.
    if (u.isInsurgent && !state.nations[u.nationId]?.alive) {
      matches.push({ unit: u, encircled: true, hubKey: null, hubCapacity: 0, rawEfficiency: 0 });
      continue;
    }

    // Ground & Strategic surface units: determine reachable theater roots & amphibious beachhead support.
    const standingCountry = unitCountries.get(u.id) ?? findUnitCountryFast(u.id, u.pos, u.nationId, true);
    const reachableRoots: number[] = [];
    let anchoredByTheaterOrBorder = false;
    let holdsCoast = false;

    if (standingCountry !== null) {
      const grid = state.occupationGrids[standingCountry];
      const decomp = gridDecomps.get(standingCountry);
      const meta = gridMetas.get(standingCountry);

      if (!grid || !decomp || !meta) {
        const standingSov = getBaseTerritorySovereign(state, standingCountry);
        if (!areNationsAtWar(state, u.nationId, standingSov) && !u.isInsurgent) {
          const nid = theater.countryNodeId.get(standingCountry);
          if (nid !== undefined) {
            const root = theater.nodeTheaterRoot[nid];
            reachableRoots.push(root);
            if (doesRootReachFriendlyHomelandCapital(state, theater, root, u.nationId, atWarSet)) {
              anchoredByTheaterOrBorder = true;
            }
          }
        }
      } else {
        const ux = clamp(meta.lines.colAt(normalizeLon(u.pos.lon)), 0, grid.width - 1);
        const uy = clamp(meta.lines.rowAt(u.pos.lat), 0, grid.height - 1);

        // Check cell under unit plus immediate 8-neighbors so frontline attackers touching their own line stay supplied.
        for (let dy = -1; dy <= 1; dy++) {
          const ny = uy + dy;
          if (ny < 0 || ny >= grid.height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = ux + dx;
            if (nx < 0 || nx >= grid.width) continue;
            const nIdx = ny * grid.width + nx;

            if (grid.landMask[nIdx] === 1) {
              const compId = decomp.cellCompId[nIdx];
              if (compId >= 0) {
                const comp = decomp.components[compId];
                const friendlyCell =
                  isFriendly(u.nationId, comp.factionId) ||
                  (comp.factionId === standingCountry &&
                    !u.isInsurgent &&
                    areAlliedOrSame(state, u.nationId, standingCountry));
                if (friendlyCell) {
                  if (comp.touchesCoast) holdsCoast = true;
                  const nid = theater.gridCompNodeId.get(`${standingCountry}:${compId}`);
                  if (nid !== undefined) {
                    const root = theater.nodeTheaterRoot[nid];
                    if (!reachableRoots.includes(root)) {
                      reachableRoots.push(root);
                      if (doesRootReachFriendlyHomelandCapital(state, theater, root, u.nationId, atWarSet)) {
                        anchoredByTheaterOrBorder = true;
                      }
                    }
                  }
                  if (!anchoredByTheaterOrBorder && isBorderHelpfulToFaction(state, grid, meta, comp, u.nationId, atWarSet)) {
                    anchoredByTheaterOrBorder = true;
                  }
                }
              }
            } else {
              const bOwner = meta.borderOwner[nIdx];
              if (bOwner && isFriendly(u.nationId, bOwner)) {
                const bNode = theater.countryNodeId.get(bOwner);
                if (bNode !== undefined) {
                  const root = theater.nodeTheaterRoot[bNode];
                  if (!reachableRoots.includes(root)) {
                    reachableRoots.push(root);
                    if (doesRootReachFriendlyHomelandCapital(state, theater, root, u.nationId, atWarSet)) {
                      anchoredByTheaterOrBorder = true;
                    }
                  }
                } else {
                  anchoredByTheaterOrBorder = true;
                }
              }
            }
          }
        }
      }
    }

    let bestKey: string | null = null;
    let bestCap = 1;
    let bestEff = 0;
    let bestScore = 0;

    // Candidate 1: Friendly supplied cities within 650 km through friendly-controlled territory (bucketed by theater root!).
    let bestLongHaulCity: CityState | null = null;
    let bestLongHaulDist = Infinity;

    for (let r = 0; r < reachableRoots.length; r++) {
      const rootCities = suppliedCitiesByRoot.get(reachableRoots[r]);
      if (!rootCities) continue;
      for (let c = 0; c < rootCities.length; c++) {
        const city = rootCities[c];
        if (!isFriendly(u.nationId, city.controllerId)) continue;
        anchoredByTheaterOrBorder = true;

        if (Math.abs(u.pos.lat - city.pos.lat) <= 6.1) {
          const dist = haversineKm(u.pos, city.pos);
          if (dist <= 650) {
            const distEff = 1.0 - 0.35 * Math.pow(dist / 650, 1.6);
            const eff = distEff * city.supplyConnected;
            if (eff <= bestScore) continue;
            const score = eff * getRoomFactor(`city:${city.id}`, city.supplyCapacity, bp.supplyDemand);
            if (score > bestScore) {
              bestScore = score;
              bestEff = eff;
              bestKey = `city:${city.id}`;
              bestCap = city.supplyCapacity;
            }
          } else if (bestKey === null && dist < bestLongHaulDist) {
            bestLongHaulDist = dist;
            bestLongHaulCity = city;
          }
        } else if (bestKey === null) {
          const dist = fastTangentKm(u.pos.lon, u.pos.lat, city.pos.lon, city.pos.lat);
          if (dist < bestLongHaulDist) {
            bestLongHaulDist = dist;
            bestLongHaulCity = city;
          }
        }
      }
    }

    // Candidate 2: Friendly CARRIER_GROUP within 380 km for amphibious beachheads!
    for (let c = 0; c < carriers.length; c++) {
      const carrier = carriers[c];
      if (Math.abs(u.pos.lat - carrier.pos.lat) > 3.6) continue;
      if (!isFriendly(u.nationId, carrier.nationId)) continue;
      const dist = haversineKm(u.pos, carrier.pos);
      if (dist <= 380) {
        const hasAmphibTech =
          nationHasTech(state, u.nationId, "LOGISTICS_T3") ||
          nationHasTech(state, carrier.nationId, "LOGISTICS_T3");
        const eff = (hasAmphibTech ? 1.0 : 0.86) * (1.0 - 0.3 * (dist / 380));
        const score = eff * getRoomFactor(`carrier:${carrier.id}`, hasAmphibTech ? 51 : 34, bp.supplyDemand);
        if (score > bestScore) {
          bestScore = score;
          bestEff = eff;
          bestKey = `carrier:${carrier.id}`;
          bestCap = hasAmphibTech ? 51 : 34;
        }
      }
    }

    // Candidate 3: Long-haul overland rail trunk when connected to friendly theater (> 650 km from hub, e.g. Siberia).
    if (bestKey === null && anchoredByTheaterOrBorder && bestLongHaulCity !== null) {
      const inFriendlyCore =
        standingCountry !== null && areFriendlyForSupply(state, u.nationId, standingCountry);
      const decayScale = inFriendlyCore ? 2100 : 550;
      const minFloor = inFriendlyCore ? 0.38 : 0.14;
      bestEff =
        clamp(0.64 * Math.exp(-(bestLongHaulDist - 650) / decayScale), minFloor, 0.64) *
        bestLongHaulCity.supplyConnected;
      bestKey = `city:${bestLongHaulCity.id}`;
      bestCap = bestLongHaulCity.supplyCapacity;
    }

    // Candidate 4: a pocket with its back to open water is supplied by boat from a friendly city nearby.
    if (bestKey === null && !anchoredByTheaterOrBorder && holdsCoast && !isSeaBlockaded(state, u, carriers, submarines)) {
      for (const city of activeSuppliedCities) {
        if (!isFriendly(u.nationId, city.controllerId)) continue;
        const dist = haversineKm(u.pos, city.pos);
        if (dist > SEA_SUPPLY_RANGE_KM) continue;
        const eff = SEA_SUPPLY_EFFICIENCY * city.supplyConnected;
        if (eff > bestEff) {
          bestEff = eff;
          bestKey = `city:${city.id}`;
          bestCap = city.supplyCapacity;
        }
      }
    }

    if (bestKey === null && !anchoredByTheaterOrBorder) {
      matches.push({
        unit: u,
        encircled: true,
        hubKey: null,
        hubCapacity: 0,
        rawEfficiency: 0,
      });
    } else {
      if (bestKey !== null) {
        hubLoad.set(bestKey, (hubLoad.get(bestKey) ?? 0) + bp.supplyDemand);
      }
      matches.push({
        unit: u,
        encircled: false,
        hubKey: bestKey,
        hubCapacity: bestCap,
        rawEfficiency: bestKey !== null ? bestEff : 0.35,
      });
    }
  }

  // Pass 2: Apply hub saturation & smooth supplyStock lerp. The rates are per 3 hours and compound, so
  // one 12-hour solve gives the same result as four 3-hour ones.
  const refillAlpha = 1 - Math.pow(1 - 3 / 12, supplyDt / 3);
  const drainAlpha = 1 - Math.pow(1 - 3 / 54, supplyDt / 3);

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const u = m.unit;
    u.encircled = m.encircled;

    let targetSupply = 0;
    if (!m.encircled) {
      let satFactor = 1.0;
      if (m.hubKey !== null) {
        const load = hubLoad.get(m.hubKey) ?? 0;
        const cap = Math.max(1, m.hubCapacity);
        if (load > cap) {
          satFactor = clamp(cap / load, 0.2, 1.0);
        }
      }
      targetSupply = clamp(m.rawEfficiency * satFactor, 0, 1);
    }

    if (supplyDt > 0) {
      const alpha = targetSupply >= u.supplyStock ? refillAlpha : drainAlpha;
      u.supplyStock = clamp(u.supplyStock + (targetSupply - u.supplyStock) * alpha, 0, 1);
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Core Sovereign Land Held Ratio
// ---------------------------------------------------------------------------

/**
 * Moves every cell `fromId` holds inside `hostId` to `toId` and leaves other occupiers' ground alone.
 * The grid is dropped once nobody else holds land on it.
 */
export function transferGridControl(
  state: GameState,
  hostId: NationId,
  fromId: NationId,
  toId: NationId,
): void {
  const grid = state.occupationGrids[hostId];
  if (!grid) return;
  const total = grid.width * grid.height;
  registerFactionOnGrid(grid, toId);
  const from = grid.weights[fromId];
  const to = grid.weights[toId];
  if (from && fromId !== toId) {
    for (let idx = 0; idx < total; idx++) {
      if (grid.landMask[idx] !== 1) continue;
      to[idx] = clamp((to[idx] ?? 0) + (from[idx] ?? 0), 0, 1);
      from[idx] = 0;
    }
  }

  const othersHoldLand = grid.factions.some((fid) => {
    if (fid === hostId || fid === toId) return false;
    const w = grid.weights[fid];
    return grid.landMask.some((land, idx) => land === 1 && (w?.[idx] ?? 0) > 0.5);
  });
  if (!othersHoldLand) {
    delete state.occupationGrids[hostId];
    return;
  }
  grid.cachedContours = extractSmoothContours(state, grid);
  grid.dirty = false;
}

/**
 * Returns `1.0` if `occupationGrids[countryId]` does not exist;
 * otherwise returns the fraction of `landMask === 1` cells where `countryId` holds the highest weight.
 */
export function getCoreLandHeldRatio(state: GameState, countryId: NationId): number {
  const grid = state.occupationGrids[countryId];
  if (!grid) return 1.0;

  const { width, height, landMask, factions, weights } = grid;
  const total = width * height;
  const coreArr = weights[countryId];
  if (!coreArr) return 0.0;

  const { cellShare } = getGridLines(grid);
  let landCount = 0;
  let heldCount = 0;

  for (let idx = 0; idx < total; idx++) {
    if (landMask[idx] !== 1) continue;
    const share = cellShare?.[idx] ?? 1;
    landCount += share;

    const coreW = coreArr[idx];
    let highest = true;
    for (let f = 0; f < factions.length; f++) {
      const fid = factions[f];
      if (fid === countryId) continue;
      if ((weights[fid]?.[idx] ?? 0) > coreW) {
        highest = false;
        break;
      }
    }
    if (highest) heldCount += share;
  }

  return landCount > 0 ? heldCount / landCount : 1.0;
}
