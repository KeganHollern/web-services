import {
  CYBER_ABILITIES,
  isRegionalSupportUnitType,
  UNIT_BLUEPRINTS,
  WORLD_COUNTRIES,
  type WorldCountryGeometry,
} from "../data/scenario-2024";
import {
  areAtFullWar,
  areDynamicNeighbors,
  areHostileOrAtWar,
  areInHostilities,
  BORDER_CONFLICT_AOE_KM,
  BORDER_SKIRMISH_MAX_DEPTH_KM,
  getBaseTerritorySovereign,
  getBorderStretches,
  getChokepointAoERadiusKm,
  getEffectiveCountrySovereign,
  getEmpireTouchedPolygons,
  getMutualBorderChains,
  getStaticBorderConflictChains,
  getSymmetricStance,
  isInBorderConflictAoE,
  isInConflictZoneAoE,
  isNationDisruptingChokepoint,
  minDistanceToChainsKm,
  resolveBorderHosts,
} from "../engine/conflict";
import {
  clamp,
  clampLat,
  deltaLon,
  fastTangentKm,
  geodesicCircle,
  haversineKm,
  normalizeLon,
  slerpGeo,
  splitAntimeridian,
} from "../engine/geo";
import { getCountryAtPoint, getEffectiveLandOwnerAtPoint } from "../engine/nav";
import type {
  ActiveCyberEffect,
  ChokepointId,
  CityId,
  CityState,
  DiploStance,
  GameState,
  GeoPoint,
  HudOverlayState,
  ImpactMarker,
  MapViewportRenderer,
  NationId,
  OccupationContourSnapshot,
  StrikeState,
  UnitId,
  UnitState,
} from "../engine/types";
import { drawResistanceOverlay, drawResourceOverlay, resistanceColor } from "./map-mode-overlays";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MILLER_MAX = 1.25 * Math.log(Math.tan(Math.PI * 0.25 + 0.4 * 85 * DEG2RAD));
const WORLD_ASPECT = 1.76;
const WORLD_NORM_X = 4096;
const WORLD_NORM_Y = WORLD_NORM_X / WORLD_ASPECT;

const INK = "#0c0b0a";
const CREAM = "#f0e7d6";
const RED = "#ff5236";
const AMBER = "#e0a94f";
const TEAL = "#63b3a8";
const SLATE = "#4f7cac";
const RULE = "#3a3631";
const SOVEREIGN_BLUE = "#3b82f6";
const SOVEREIGN_SKY = "#7dd3fc";

const UNIT_PLAIN_LABELS: Readonly<Record<UnitState["type"], string>> = {
  MECH_ARMOR: "Tank",
  SPEC_OPS: "Infantry",
  STRIKE_WING: "Jet",
  DRONE_SWARM: "Drone",
  CARRIER_GROUP: "Ship",
  MISSILE_SUB: "Sub",
  SAM_ABM: "SAM Site",
  OTH_RADAR: "Radar",
  MISSILE_COMPLEX: "SRBM",
};

interface CachedCountryPath {
  readonly geom: WorldCountryGeometry;
  readonly path: Path2D;
  readonly labelNx: number;
  readonly labelNy: number;
  readonly minNx: number;
  readonly maxNx: number;
  readonly minNy: number;
  readonly maxNy: number;
  readonly spanNx: number;
}

interface RenderedUnitHit {
  readonly id: UnitId;
  readonly x: number;
  readonly y: number;
  readonly nationId: NationId;
}

export interface Canvas2DRendererOptions {
  /** Called once per frame: the check it returns decides which units are drawn in that frame. */
  readonly createVisibilityCheck?: (state: GameState) => (unit: UnitState) => boolean;
}

/** The former border between two joined countries, by who holds both sides of it. */
interface AbsorbedSeam {
  readonly sovereignId: NationId;
  readonly path: Path2D;
}

/** Fronts are repainted about this often, so looking for moved seams more often shows nothing new. */
const SEAM_REFRESH_MS = 250;
/** Time per frame for seams that are due. The rest wait for the next frame and keep their old line until then. */
const SEAM_BUDGET_MS = 1;

function millerV(latDeg: number): number {
  const rad = clampLat(latDeg) * DEG2RAD;
  const m = 1.25 * Math.log(Math.tan(Math.PI * 0.25 + 0.4 * rad));
  return clamp(0.5 - m / (2 * MILLER_MAX), 0, 1);
}

function invMillerLat(v: number): number {
  const m = (0.5 - clamp(v, 0, 1)) * (2 * MILLER_MAX);
  const rad = (Math.atan(Math.exp(m / 1.25)) - Math.PI * 0.25) / 0.4;
  return clampLat(rad * RAD2DEG);
}

function lonToNx(lon: number): number {
  return ((normalizeLon(lon) + 180) / 360) * WORLD_NORM_X;
}

function latToNy(lat: number): number {
  return millerV(lat) * WORLD_NORM_Y;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return `rgba(120, 120, 120, ${alpha})`;
}

/** Built-in tactical fog-of-war / sensor visibility check (used when no custom override is provided). */
export function isDetected(state: GameState, unit: UnitState): boolean {
  const playerId = state.playerNationId;
  if (!playerId || !state.nations[playerId]) return true;
  if (unit.nationId === playerId) return true;

  const player = state.nations[playerId];
  const rel = player.relations[unit.nationId];
  if (rel?.stance === "ALLY") return true;
  if (unit.revealUntilTick >= state.tick) return true;

  // Orbital Recon Sweep or friendly Cyber reveal
  for (const eff of state.cyberEffects) {
    if (eff.expiresAtTick < state.tick) continue;
    if (eff.ability !== "SAT_RECON") continue;
    const isFriendlyActor = eff.actorId === playerId || player.relations[eff.actorId]?.stance === "ALLY";
    if (isFriendlyActor && fastTangentKm(eff.center.lon, eff.center.lat, unit.pos.lon, unit.pos.lat) <= eff.radiusKm) {
      return true;
    }
  }

  const bp = UNIT_BLUEPRINTS[unit.type];
  let sig = bp.signature;
  if (unit.type === "MISSILE_SUB" && player.researchedTechs.includes("AI_CHIPS_T3")) {
    sig *= 2.1;
  }
  const sigFactor = Math.sqrt(clamp(sig, 0.06, 1.15));

  // Friendly cities provide local border surveillance (~340 km scaled by signature)
  const cityRange = 340 * sigFactor;
  for (const city of Object.values(state.cities)) {
    const isFriendlyCity = city.controllerId === playerId || player.relations[city.controllerId]?.stance === "ALLY";
    if (!isFriendlyCity) continue;
    if (fastTangentKm(city.pos.lon, city.pos.lat, unit.pos.lon, unit.pos.lat) <= cityRange) {
      return true;
    }
  }

  // Friendly unit sensors
  for (const obs of Object.values(state.units)) {
    const isFriendlyObs = obs.nationId === playerId || player.relations[obs.nationId]?.stance === "ALLY";
    if (!isFriendlyObs || obs.hp <= 0) continue;
    const obsBp = UNIT_BLUEPRINTS[obs.type];
    let sensorKm = obsBp.sensorKm;
    if (obs.type === "OTH_RADAR" && player.researchedTechs.includes("CYBER_T1")) sensorKm += 350;
    if (obsBp.domain === "GROUND" && player.researchedTechs.includes("DRONES_T4")) sensorKm += 100;
    if (obs.emcon) sensorKm *= 0.28;

    if (fastTangentKm(obs.pos.lon, obs.pos.lat, unit.pos.lon, unit.pos.lat) <= sensorKm * sigFactor) {
      return true;
    }
  }

  return false;
}

export class Canvas2DMapRenderer implements MapViewportRenderer {
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private width = 1280;
  private height = 720;
  private dpr = 1;

  private centerLon = 18;
  private centerLat = 28;
  private zoom = 1.45;

  private animTarget: { lon: number; lat: number; zoom: number } | null = null;
  private lastRenderMs = 0;

  private readonly cachedCountries: readonly CachedCountryPath[];
  private readonly cachedCountryById: ReadonlyMap<NationId, CachedCountryPath>;
  private readonly hatchPatterns = new Map<string, CanvasPattern>();
  private readonly mutualBorderPathCache = new Map<string, Path2D | null>();
  private readonly geodesicRingCache = new Map<string, readonly GeoPoint[]>();
  private readonly textWidthCache = new Map<string, number>();
  private frameEffectiveSovereign: Record<NationId, NationId> | null = null;
  private readonly contourPathCache = new WeakMap<
    OccupationContourSnapshot,
    {
      polyPath: Path2D | null;
      pocketPath: Path2D | null;
      flPath: Path2D | null;
    }
  >();
  private readonly sidePathCache = new WeakMap<
    OccupationContourSnapshot,
    { area: Path2D | null; front: Path2D | null }
  >();
  private readonly hostilityZoneCache = new Map<
    string,
    {
      combatAoEPath: Path2D | null;
      groundLimitPath: Path2D | null;
      aoeLabelPos: GeoPoint | null;
      advanceLabelPos: GeoPoint | null;
    }
  >();
  private renderedUnits: RenderedUnitHit[] = [];
  private readonly createVisibilityCheck: (state: GameState) => (unit: UnitState) => boolean;
  private isUnitVisible: (unit: UnitState) => boolean = () => false;
  private seamState: GameState | null = null;
  private readonly seamsByPair = new Map<string, { seams: AbsorbedSeam[]; foundMs: number }>();

  constructor(options?: Canvas2DRendererOptions) {
    this.createVisibilityCheck =
      options?.createVisibilityCheck ?? ((state) => (unit) => isDetected(state, unit));
    this.cachedCountries = this.buildCountryCache();
    this.cachedCountryById = new Map(this.cachedCountries.map((c) => [c.geom.id, c]));
  }

  private buildCountryCache(): CachedCountryPath[] {
    return WORLD_COUNTRIES.map((geom) => {
      const path = new Path2D();
      let minNx = Infinity;
      let maxNx = -Infinity;
      let minNy = Infinity;
      let maxNy = -Infinity;

      for (const poly of geom.polygons) {
        for (const ring of poly) {
          if (ring.length < 3) continue;
          let started = false;
          let prevLon = ring[0][0];
          for (let i = 0; i < ring.length; i++) {
            const lon = ring[i][0];
            const lat = ring[i][1];
            const nx = lonToNx(lon);
            const ny = latToNy(lat);
            if (nx < minNx) minNx = nx;
            if (nx > maxNx) maxNx = nx;
            if (ny < minNy) minNy = ny;
            if (ny > maxNy) maxNy = ny;

            if (!started || Math.abs(lon - prevLon) > 180) {
              path.moveTo(nx, ny);
              started = true;
            } else {
              path.lineTo(nx, ny);
            }
            prevLon = lon;
          }
          path.closePath();
        }
      }

      if (!Number.isFinite(minNx)) {
        minNx = 0;
        maxNx = WORLD_NORM_X;
        minNy = 0;
        maxNy = WORLD_NORM_Y;
      }

      return {
        geom,
        path,
        labelNx: lonToNx(geom.labelPos[0]),
        labelNy: latToNy(geom.labelPos[1]),
        minNx,
        maxNx,
        minNy,
        maxNy,
        spanNx: Math.max(8, maxNx - minNx),
      };
    });
  }

  public mount(canvas: HTMLCanvasElement): void {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false });
    this.hatchPatterns.clear();
    const rect = canvas.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      this.resize(rect.width, rect.height, dpr);
    }
  }

  public resize(width: number, height: number, dpr: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dpr = clamp(dpr || 1, 1, 3);
    if (this.canvas) {
      this.canvas.width = Math.round(this.width * this.dpr);
      this.canvas.height = Math.round(this.height * this.dpr);
    }
  }

  public dispose(): void {
    this.hatchPatterns.clear();
    this.mutualBorderPathCache.clear();
    this.geodesicRingCache.clear();
    this.textWidthCache.clear();
    this.frameEffectiveSovereign = null;
    this.renderedUnits = [];
    this.ctx = null;
    this.canvas = null;
  }

  private getCachedGeodesicCircle(
    center: GeoPoint,
    radiusKm: number,
    steps: number,
  ): readonly GeoPoint[] {
    const qlon = Math.round(normalizeLon(center.lon) * 50);
    const qlat = Math.round(center.lat * 50);
    const qrad = Math.round(radiusKm);
    const key = `${qlon}:${qlat}:${qrad}:${steps}`;
    const hit = this.geodesicRingCache.get(key);
    if (hit) return hit;
    if (this.geodesicRingCache.size > 512) {
      this.geodesicRingCache.clear();
    }
    const built = geodesicCircle(center, radiusKm, steps);
    this.geodesicRingCache.set(key, built);
    return built;
  }

  private measureTextCached(ctx: CanvasRenderingContext2D, text: string): number {
    const key = `${ctx.font}|${text}`;
    const hit = this.textWidthCache.get(key);
    if (hit !== undefined) return hit;
    if (this.textWidthCache.size > 2048) {
      this.textWidthCache.clear();
    }
    const w = ctx.measureText(text).width;
    this.textWidthCache.set(key, w);
    return w;
  }

  private rebuildFrameEffectiveSovereigns(state: GameState): void {
    const totalCoreByCountry: Record<NationId, number> = {};
    const singleOccByCountry: Record<NationId, NationId | null> = {};
    const mixedByCountry: Record<NationId, boolean> = {};

    for (const city of Object.values(state.cities)) {
      const cid = city.countryId;
      totalCoreByCountry[cid] = (totalCoreByCountry[cid] ?? 0) + 1;
      if (mixedByCountry[cid]) continue;
      if (city.controllerId === cid) {
        mixedByCountry[cid] = true;
        continue;
      }
      const prevOcc = singleOccByCountry[cid];
      if (prevOcc === undefined) {
        singleOccByCountry[cid] = city.controllerId;
      } else if (prevOcc !== city.controllerId) {
        mixedByCountry[cid] = true;
      }
    }

    let firstFallbackOccupierByTarget: Record<NationId, NationId> | null = null;
    const map: Record<NationId, NationId> = {};

    for (let i = 0; i < this.cachedCountries.length; i++) {
      const cid = this.cachedCountries[i].geom.id;
      const nation = state.nations[cid];

      if (nation?.alive && state.occupationGrids[cid]) {
        map[cid] = cid;
        continue;
      }

      const totalCore = totalCoreByCountry[cid] ?? 0;
      const singleOccupier = singleOccByCountry[cid] ?? null;
      const mixed = Boolean(mixedByCountry[cid]);

      if (totalCore > 0 && !mixed && singleOccupier && singleOccupier !== cid) {
        const stillAtWar =
          Boolean(nation?.alive) &&
          (state.nations[singleOccupier]?.relations[cid]?.stance === "DECLARED_WAR" ||
            nation?.relations[singleOccupier]?.stance === "DECLARED_WAR");
        if (!stillAtWar || !nation?.alive) {
          map[cid] = singleOccupier;
          continue;
        }
      }

      if (!nation?.alive) {
        if (state.nations[state.playerNationId]?.occupations[cid]) {
          map[cid] = state.playerNationId;
          continue;
        }
        if (!firstFallbackOccupierByTarget) {
          firstFallbackOccupierByTarget = {};
          for (const [nid, nat] of Object.entries(state.nations)) {
            if (!nat.alive) continue;
            for (const occTarget of Object.keys(nat.occupations)) {
              if (!firstFallbackOccupierByTarget[occTarget]) {
                firstFallbackOccupierByTarget[occTarget] = nid;
              }
            }
          }
        }
        if (firstFallbackOccupierByTarget[cid]) {
          map[cid] = firstFallbackOccupierByTarget[cid];
          continue;
        }
      }

      map[cid] = cid;
    }

    this.frameEffectiveSovereign = map;
  }

  private getWorldMetrics(): { baseW: number; worldW: number; scale: number; camNx: number; camNy: number } {
    const baseW = Math.max(this.width, this.height * WORLD_ASPECT);
    const worldW = baseW * this.zoom;
    const scale = worldW / WORLD_NORM_X;
    return {
      baseW,
      worldW,
      scale,
      camNx: lonToNx(this.centerLon),
      camNy: latToNy(this.centerLat),
    };
  }

  public panTo(target: GeoPoint, zoom?: number): void {
    const nextLon = normalizeLon(target.lon);
    const nextLat = clampLat(target.lat);
    const nextZoom = zoom !== undefined ? clamp(zoom, 1.0, 18.0) : this.zoom;
    if (this.lastRenderMs === 0) {
      this.centerLon = nextLon;
      this.centerLat = nextLat;
      this.zoom = nextZoom;
      this.animTarget = null;
    } else {
      this.animTarget = { lon: nextLon, lat: nextLat, zoom: nextZoom };
    }
  }

  public zoomBy(factor: number, pivotScreenX?: number, pivotScreenY?: number): void {
    this.animTarget = null;
    const px = pivotScreenX ?? this.width * 0.5;
    const py = pivotScreenY ?? this.height * 0.5;

    const oldMetrics = this.getWorldMetrics();
    const pivotLon = this.centerLon + ((px - this.width * 0.5) / oldMetrics.worldW) * 360;
    const pivotNy = oldMetrics.camNy + (py - this.height * 0.5) / oldMetrics.scale;

    this.zoom = clamp(this.zoom * factor, 1.0, 18.0);

    const newMetrics = this.getWorldMetrics();
    this.centerLon = normalizeLon(pivotLon - ((px - this.width * 0.5) / newMetrics.worldW) * 360);
    const nextCamNy = clamp(pivotNy - (py - this.height * 0.5) / newMetrics.scale, 0, WORLD_NORM_Y);
    this.centerLat = invMillerLat(nextCamNy / WORLD_NORM_Y);
  }

  public panByPixels(dx: number, dy: number): void {
    this.animTarget = null;
    const { worldW, scale, camNy } = this.getWorldMetrics();
    this.centerLon = normalizeLon(this.centerLon - (dx / worldW) * 360);
    const nextNy = clamp(camNy - dy / scale, 0, WORLD_NORM_Y);
    this.centerLat = invMillerLat(nextNy / WORLD_NORM_Y);
  }

  public getCamera(): { centerLon: number; centerLat: number; zoom: number } {
    return {
      centerLon: this.centerLon,
      centerLat: this.centerLat,
      zoom: this.zoom,
    };
  }

  public screenToGeo(screenX: number, screenY: number): GeoPoint | null {
    const { worldW, scale, camNy } = this.getWorldMetrics();
    const ny = camNy + (screenY - this.height * 0.5) / scale;
    const v = ny / WORLD_NORM_Y;
    if (v < -0.04 || v > 1.04) return null;
    const dLon = ((screenX - this.width * 0.5) / worldW) * 360;
    return {
      lon: normalizeLon(this.centerLon + dLon),
      lat: invMillerLat(clamp(v, 0, 1)),
    };
  }

  public geoToScreen(point: GeoPoint): { x: number; y: number; visible: boolean } | null {
    const { worldW, scale, camNy } = this.getWorldMetrics();
    const dLon = deltaLon(this.centerLon, point.lon);
    const x = this.width * 0.5 + (dLon / 360) * worldW;
    const y = this.height * 0.5 + (latToNy(point.lat) - camNy) * scale;
    const margin = 96;
    const visible = x >= -margin && x <= this.width + margin && y >= -margin && y <= this.height + margin;
    return { x, y, visible };
  }

  private elevateY(surfaceY: number, altKm = 0): number {
    if (altKm <= 0) return surfaceY;
    const lift = Math.min(185, Math.sqrt(altKm) * 2.9 * Math.pow(this.zoom, 0.35));
    return surfaceY - lift;
  }

  public queryUnitsInScreenRect(state: GameState, x0: number, y0: number, x1: number, y1: number): UnitId[] {
    const minX = Math.min(x0, x1);
    const maxX = Math.max(x0, x1);
    const minY = Math.min(y0, y1);
    const maxY = Math.max(y0, y1);

    const hits: UnitId[] = [];
    if (this.renderedUnits.length > 0) {
      for (const ru of this.renderedUnits) {
        if (ru.nationId !== state.playerNationId) continue;
        if (ru.x >= minX && ru.x <= maxX && ru.y >= minY && ru.y <= maxY) {
          hits.push(ru.id);
        }
      }
      return hits;
    }

    for (const u of Object.values(state.units)) {
      if (
        u.hp <= 0 ||
        u.nationId !== state.playerNationId ||
        isRegionalSupportUnitType(u.type)
      ) {
        continue;
      }
      const sc = this.geoToScreen(u.pos);
      if (sc && sc.x >= minX && sc.x <= maxX && sc.y >= minY && sc.y <= maxY) {
        hits.push(u.id);
      }
    }
    return hits;
  }

  public pickCityAt(state: GameState, screenX: number, screenY: number): CityId | null {
    let bestCityId: CityId | null = null;
    let bestScore = 16;
    for (const city of Object.values(state.cities)) {
      const sc = this.geoToScreen(city.pos);
      if (!sc || !sc.visible) continue;
      const starRadius = city.isCapital ? 17 : (city.fortLevel ?? 0) > 0 ? 16 : 15.5;
      const d = Math.hypot(sc.x - screenX, sc.y - screenY);
      if (d <= Math.min(bestScore, starRadius)) {
        bestScore = d;
        bestCityId = city.id;
        continue;
      }

      const underSiege = city.siegeProgress > 0 || city.siegeWedgesMask > 0;
      const hasFallout = city.nuclearFalloutTicks > 0;
      const showLabel =
        underSiege ||
        hasFallout ||
        (city.isCapital && this.zoom >= 1.65) ||
        (!city.isCapital && this.zoom >= 2.85);
      if (showLabel) {
        const fontPx = city.isCapital ? (this.zoom >= 3.5 ? 12 : 10.5) : 10;
        const occupied = city.controllerId !== city.countryId;
        const prefix = hasFallout ? "☢ " : occupied ? "⚑ " : "";
        const text = `${prefix}${city.name.toUpperCase()}`;
        let labelW = text.length * fontPx * 0.56;
        if (this.ctx) {
          this.ctx.font = `600 ${fontPx}px "Sofia Sans Condensed", sans-serif`;
          labelW = this.measureTextCached(this.ctx, text);
        }
        const plateMinX = sc.x + 5;
        const plateMaxX = sc.x + 10 + labelW;
        const plateHalfH = Math.max(8, fontPx * 0.68);
        if (
          screenX >= plateMinX &&
          screenX <= plateMaxX &&
          Math.abs(screenY - sc.y) <= plateHalfH
        ) {
          const plateScore = Math.min(
            14.5,
            9 + Math.abs(screenY - sc.y) * 0.35 + (screenX - plateMinX) * 0.03,
          );
          if (plateScore < bestScore) {
            bestScore = plateScore;
            bestCityId = city.id;
          }
        }
      }
    }
    return bestCityId;
  }

  public pickAt(
    state: GameState,
    screenX: number,
    screenY: number,
    includeNations = true,
  ):
    | { kind: "UNIT"; id: UnitId }
    | { kind: "CITY"; id: CityId }
    | { kind: "CHOKEPOINT"; id: ChokepointId }
    | { kind: "NATION"; id: NationId }
    | null {
    // 1. Units (using rendered stack positions)
    let bestUnitId: UnitId | null = null;
    let bestUnitDist = 22;
    for (let i = this.renderedUnits.length - 1; i >= 0; i--) {
      const ru = this.renderedUnits[i];
      const d = Math.hypot(ru.x - screenX, ru.y - screenY);
      if (d < bestUnitDist) {
        bestUnitDist = d;
        bestUnitId = ru.id;
      }
    }
    if (bestUnitId) return { kind: "UNIT", id: bestUnitId };

    // 2. Chokepoints
    let bestCpId: ChokepointId | null = null;
    let bestCpDist = 18;
    for (const cp of Object.values(state.chokepoints)) {
      const sc = this.geoToScreen(cp.pos);
      if (!sc || !sc.visible) continue;
      const d = Math.hypot(sc.x - screenX, sc.y - screenY);
      if (d < bestCpDist) {
        bestCpDist = d;
        bestCpId = cp.id;
      }
    }
    if (bestCpId) return { kind: "CHOKEPOINT", id: bestCpId };

    // 3. Cities (comfortable star/dot radius + rendered name plate)
    const bestCityId = this.pickCityAt(state, screenX, screenY);
    if (bestCityId) return { kind: "CITY", id: bestCityId };

    if (!includeNations) return null;

    // 4. Effective Sovereign Nation (respecting shifted ceasefire/annexed territory) via O(1) raster lookup
    const geo = this.screenToGeo(screenX, screenY);
    if (!geo) return null;
    const cid = getCountryAtPoint(geo);
    if (!cid) return null;
    const effectiveCid = getEffectiveLandOwnerAtPoint(state, geo, cid) ?? cid;
    return { kind: "NATION", id: effectiveCid };
  }

  private getHatchPattern(ctx: CanvasRenderingContext2D, color: string): CanvasPattern | null {
    const existing = this.hatchPatterns.get(color);
    if (existing) return existing;
    if (typeof document === "undefined") return null;

    const tile = document.createElement("canvas");
    tile.width = 16;
    tile.height = 16;
    const tctx = tile.getContext("2d");
    if (!tctx) return null;

    tctx.fillStyle = hexToRgba(color, 0.28);
    tctx.fillRect(0, 0, 16, 16);

    tctx.strokeStyle = hexToRgba(color, 0.88);
    tctx.lineWidth = 2;
    tctx.beginPath();
    tctx.moveTo(-4, 16);
    tctx.lineTo(16, -4);
    tctx.moveTo(0, 20);
    tctx.lineTo(20, 0);
    tctx.stroke();

    const pat = ctx.createPattern(tile, "repeat");
    if (pat) {
      // Scale pattern inversely during normalized-world draws using setTransform on pattern
      this.hatchPatterns.set(color, pat);
    }
    return pat;
  }

  public render(state: GameState, hud: HudOverlayState, nowMs: number): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const dtMs = this.lastRenderMs > 0 ? clamp(nowMs - this.lastRenderMs, 1, 64) : 16;
    this.lastRenderMs = nowMs;
    this.isUnitVisible = this.createVisibilityCheck(state);

    if (!hud.isLobby) {
      this.rebuildFrameEffectiveSovereigns(state);
    } else {
      this.frameEffectiveSovereign = null;
    }

    // Smooth camera glide when panTo was invoked
    if (this.animTarget) {
      const alpha = 1 - Math.exp(-dtMs * 0.014);
      const dLon = deltaLon(this.centerLon, this.animTarget.lon);
      const dLat = this.animTarget.lat - this.centerLat;
      const dZoom = this.animTarget.zoom - this.zoom;

      if (Math.abs(dLon) < 0.02 && Math.abs(dLat) < 0.02 && Math.abs(dZoom) < 0.005) {
        this.centerLon = this.animTarget.lon;
        this.centerLat = this.animTarget.lat;
        this.zoom = this.animTarget.zoom;
        this.animTarget = null;
      } else {
        this.centerLon = normalizeLon(this.centerLon + dLon * alpha);
        this.centerLat = clampLat(this.centerLat + dLat * alpha);
        this.zoom = clamp(this.zoom + dZoom * alpha, 1.0, 18.0);
      }
    }

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 1. Ocean void + subtle tactical phosphor backdrop
    ctx.fillStyle = INK;
    ctx.fillRect(0, 0, this.width, this.height);

    if (hud.mapMode === "STRATCOM") {
      const grad = ctx.createRadialGradient(
        this.width * 0.5,
        this.height * 0.5,
        40,
        this.width * 0.5,
        this.height * 0.5,
        Math.max(this.width, this.height) * 0.72,
      );
      grad.addColorStop(0, "rgba(25, 42, 38, 0.16)");
      grad.addColorStop(1, "rgba(12, 11, 10, 0)");
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, this.width, this.height);
    }

    // 2. 10-degree Spherical Graticule Grid
    this.renderGraticule(ctx, hud);

    // 3. Sovereign Countries + Occupation Frontline Contours
    this.renderCountries(ctx, state, hud, nowMs);

    // 3b. Active Player Border / Regional Hostilities Combat AoE & Max Battle Lines
    if (!hud.isLobby) {
      this.renderActiveHostilitiesZones(ctx, state, hud, nowMs);
    }

    // 4. Supply Lanes / Diplomatic Arcs / STRATCOM Geodesic Umbrellas
    if (hud.mapMode === "SUPPLY") {
      this.renderSupplyNetwork(ctx, state, nowMs);
    } else if (hud.mapMode === "DIPLOMATIC") {
      this.renderDiplomaticArcs(ctx, state, hud);
    }

    if (!hud.isLobby) {
      this.renderStratcomDomes(ctx, state, hud, nowMs);
    }

    // 5. Maritime Chokepoints
    this.renderChokepoints(ctx, state, hud, nowMs);

    // 6. Country Labels
    this.renderCountryLabels(ctx, state, hud);

    // 7. Cities (Capitals, Resource Hubs, 6-Wedge Siege Rings, Fallout)
    this.renderCities(ctx, state, hud, nowMs);

    // 8. Active Cyber Effects
    this.renderCyberEffects(ctx, state, nowMs);

    // 9. Units & Movement Vectors
    const isLandMode =
      !hud.isLobby && (hud.mapMode === "RESISTANCE" || hud.mapMode === "RESOURCES");
    ctx.save();
    if (isLandMode) ctx.globalAlpha = 0.28; // these modes are about the ground, not the armies
    this.renderUnits(ctx, state, hud, nowMs);
    ctx.restore();
    if (isLandMode) {
      const drawOverlay = hud.mapMode === "RESOURCES" ? drawResourceOverlay : drawResistanceOverlay;
      drawOverlay(ctx, state, this.zoom, (geo) => this.geoToScreen(geo));
    }

    // 10. Ballistic / Hypersonic / Cruise Strikes & Impact Shockwaves
    this.renderStrikesAndImpacts(ctx, state, nowMs);

    // 11. Interactive HUD Canvas Overlays (Marquee, Frontline Spline, Strike/Cyber/Paradrop Reticles)
    this.renderHudOverlays(ctx, state, hud, nowMs);

    ctx.restore();
  }

  private renderGraticule(ctx: CanvasRenderingContext2D, hud: HudOverlayState): void {
    const { worldW, scale, camNx, camNy } = this.getWorldMetrics();
    const isStratcom = hud.mapMode === "STRATCOM";

    ctx.save();
    ctx.lineWidth = 1;

    // Latitude parallels every 10 deg (-80..+80)
    for (let lat = -80; lat <= 80; lat += 10) {
      const y = this.height * 0.5 + (latToNy(lat) - camNy) * scale;
      if (y < -2 || y > this.height + 2) continue;
      ctx.strokeStyle =
        lat === 0
          ? isStratcom
            ? "rgba(99, 179, 168, 0.26)"
            : "rgba(154, 145, 132, 0.22)"
          : isStratcom
            ? "rgba(99, 179, 168, 0.11)"
            : "rgba(154, 145, 132, 0.08)";
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.width, y);
      ctx.stroke();

      if (this.zoom >= 1.5 && lat % 20 === 0) {
        ctx.fillStyle = "rgba(154, 145, 132, 0.35)";
        ctx.font = '500 10px "Sofia Sans Condensed", sans-serif';
        ctx.fillText(`${lat > 0 ? `${lat}°N` : lat < 0 ? `${-lat}°S` : "EQ 0°"}`, 6, y - 3);
      }
    }

    // Longitude meridians every 10 deg across wrapped copies (-1, 0, +1)
    for (const wrap of [-1, 0, 1]) {
      for (let lon = -180; lon < 180; lon += 10) {
        const nx = lonToNx(lon) + wrap * WORLD_NORM_X;
        const x = this.width * 0.5 + (nx - camNx) * scale;
        if (x < -2 || x > this.width + 2) continue;
        const topY = Math.max(0, this.height * 0.5 + (0 - camNy) * scale);
        const botY = Math.min(this.height, this.height * 0.5 + (WORLD_NORM_Y - camNy) * scale);
        ctx.strokeStyle =
          lon === 0 || lon === -180
            ? isStratcom
              ? "rgba(99, 179, 168, 0.24)"
              : "rgba(154, 145, 132, 0.2)"
            : isStratcom
              ? "rgba(99, 179, 168, 0.1)"
              : "rgba(154, 145, 132, 0.075)";
        ctx.beginPath();
        ctx.moveTo(x, topY);
        ctx.lineTo(x, botY);
        ctx.stroke();
      }
    }

    // Subtle polar bounds frame if zoomed out
    const northEdge = this.height * 0.5 - camNy * scale;
    const southEdge = this.height * 0.5 + (WORLD_NORM_Y - camNy) * scale;
    if (northEdge > 0 || southEdge < this.height || worldW < this.width * 1.1) {
      ctx.strokeStyle = "rgba(99, 179, 168, 0.18)";
      ctx.beginPath();
      if (northEdge > 0) {
        ctx.moveTo(0, northEdge);
        ctx.lineTo(this.width, northEdge);
      }
      if (southEdge < this.height) {
        ctx.moveTo(0, southEdge);
        ctx.lineTo(this.width, southEdge);
      }
      ctx.stroke();
    }

    ctx.restore();
  }

  private isAtWarWithPlayer(state: GameState, countryId: NationId): boolean {
    if (!countryId || countryId === state.playerNationId) return false;
    return areAtFullWar(state, state.playerNationId, countryId);
  }

  private isInHostilitiesWithPlayer(state: GameState, countryId: NationId): boolean {
    if (!countryId || countryId === state.playerNationId) return false;
    return areInHostilities(state, state.playerNationId, countryId);
  }

  private isHostileOrAtWarWithPlayer(state: GameState, countryId: NationId): boolean {
    if (!countryId || countryId === state.playerNationId) return false;
    return areHostileOrAtWar(state, state.playerNationId, countryId);
  }

  private isAlliedWithPlayer(state: GameState, countryId: NationId): boolean {
    if (!countryId || countryId === state.playerNationId) return false;
    const player = state.nations[state.playerNationId];
    const nation = state.nations[countryId];
    return (
      player?.relations[countryId]?.stance === "ALLY" ||
      nation?.relations[state.playerNationId]?.stance === "ALLY" ||
      nation?.puppetOf === state.playerNationId ||
      player?.puppetOf === countryId
    );
  }

  private traceRoundedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  private getEffectiveSovereignId(state: GameState, countryId: NationId): NationId {
    if (this.frameEffectiveSovereign) {
      return this.frameEffectiveSovereign[countryId] ?? countryId;
    }
    return getEffectiveCountrySovereign(state, countryId);
  }

  private getCountryFillAndStroke(
    countryId: NationId,
    state: GameState,
    hud: HudOverlayState,
    pulse = 0.5,
  ): { fill: string; stroke: string; strokePx: number } {
    const effectiveId = hud.isLobby
      ? countryId
      : this.getEffectiveSovereignId(state, countryId);
    const nation = state.nations[effectiveId];
    const isInspected =
      hud.inspectedNationId === countryId || hud.inspectedNationId === effectiveId;
    const isPlayer = state.playerNationId === effectiveId;
    const atWarWithPlayer = !isPlayer && this.isAtWarWithPlayer(state, effectiveId);
    const inHostilitiesWithPlayer =
      !isPlayer && !atWarWithPlayer && this.isInHostilitiesWithPlayer(state, effectiveId);
    const isAlly = !isPlayer && this.isAlliedWithPlayer(state, effectiveId);

    if (!hud.isLobby && (hud.mapMode === "RESISTANCE" || hud.mapMode === "RESOURCES")) {
      const resistance =
        hud.mapMode === "RESISTANCE" && effectiveId !== countryId
          ? nation?.occupations[countryId]?.resistance
          : undefined;
      const strokePx = hud.inspectedNationId === countryId || isPlayer ? 1.5 : 0.85;
      const stroke =
        hud.inspectedNationId === countryId ? CREAM : isPlayer ? SOVEREIGN_SKY : "#47423c";
      if (resistance !== undefined) {
        return { fill: resistanceColor(resistance, 0.5), stroke, strokePx };
      }
      return {
        fill: isPlayer ? "rgba(59, 130, 246, 0.16)" : "rgba(30, 28, 25, 0.88)",
        stroke,
        strokePx,
      };
    }

    if (hud.mapMode === "STRATCOM") {
      let fill = "#111413";
      let stroke = "#2f443f";
      if (isPlayer) {
        fill = "rgba(99, 179, 168, 0.13)";
        stroke = TEAL;
      } else if (atWarWithPlayer) {
        fill = "rgba(255, 82, 54, 0.16)";
        stroke = RED;
      } else if (inHostilitiesWithPlayer) {
        fill = "rgba(234, 112, 45, 0.14)";
        stroke = AMBER;
      } else if (isAlly) {
        fill = "rgba(99, 179, 168, 0.08)";
        stroke = "rgba(99, 179, 168, 0.65)";
      }
      if (hud.inspectedNationId === countryId) stroke = CREAM;
      return {
        fill,
        stroke,
        strokePx:
          hud.inspectedNationId === countryId ||
          isPlayer ||
          atWarWithPlayer ||
          inHostilitiesWithPlayer
            ? 1.6
            : 0.95,
      };
    }

    if (hud.mapMode === "DIPLOMATIC") {
      const refId = hud.inspectedNationId || state.playerNationId;
      const refNation = state.nations[refId];
      if (effectiveId === refId) {
        return { fill: hexToRgba(CREAM, 0.46), stroke: CREAM, strokePx: 1.8 };
      }
      const stance: DiploStance =
        nation?.puppetOf === refId || refNation?.puppetOf === effectiveId
          ? "ALLY"
          : getSymmetricStance(state, refId, effectiveId);

      switch (stance) {
        case "ALLY":
          return { fill: hexToRgba(TEAL, 0.48), stroke: TEAL, strokePx: 1.25 };
        case "STRATEGIC_PARTNER":
          return { fill: hexToRgba(SLATE, 0.46), stroke: "#7aa5cc", strokePx: 1.1 };
        case "RIVAL_TARIFFED":
        case "SANCTIONED_EMBARGOED":
          return { fill: hexToRgba(AMBER, 0.38), stroke: AMBER, strokePx: 1.15 };
        case "PROXY_HOSTILITY":
          return {
            fill: `rgba(239, 108, 42, ${(0.44 + 0.08 * pulse).toFixed(3)})`,
            stroke: "#ff7a3d",
            strokePx: 1.55,
          };
        case "DECLARED_WAR":
          return { fill: hexToRgba(RED, 0.52), stroke: RED, strokePx: 1.7 };
        case "NEUTRAL":
        default:
          return { fill: "rgba(38, 35, 32, 0.72)", stroke: "#47423c", strokePx: 0.85 };
      }
    }

    if (hud.mapMode === "SUPPLY") {
      if (!nation) {
        return { fill: "rgba(34, 32, 29, 0.7)", stroke: RULE, strokePx: 0.8 };
      }
      const maxShortage = Math.max(
        nation.resourceShortage.ENG ?? 0,
        nation.resourceShortage.MIN ?? 0,
        nation.resourceShortage.CHIP ?? 0,
      );
      let fill = "rgba(56, 118, 108, 0.44)";
      if (maxShortage > 0.45 || nation.swiftSanctioned) {
        fill = hexToRgba(RED, 0.42);
      } else if (maxShortage > 0.12) {
        fill = hexToRgba(AMBER, 0.42);
      } else if (nation.gdpB > 1500) {
        fill = hexToRgba(TEAL, 0.48);
      }
      return {
        fill,
        stroke: hud.inspectedNationId === countryId ? CREAM : isPlayer ? SOVEREIGN_SKY : "#4a453e",
        strokePx: hud.inspectedNationId === countryId || isPlayer ? 1.5 : 0.85,
      };
    }

    // POLITICAL Mode — Lobby vs. High-Clarity War/Peace Sovereign Palette
    if (hud.isLobby) {
      const lobbySelectedId = hud.inspectedNationId || state.playerNationId;
      if (countryId === lobbySelectedId) {
        return {
          fill: "rgba(59, 130, 246, 0.44)",
          stroke: CREAM,
          strokePx: 2.0,
        };
      }
      if (areAtFullWar(state, lobbySelectedId, countryId)) {
        return {
          fill: "rgba(255, 68, 46, 0.34)",
          stroke: RED,
          strokePx: 1.85,
        };
      }
      if (areInHostilities(state, lobbySelectedId, countryId)) {
        return {
          fill: "rgba(255, 76, 46, 0.28)",
          stroke: RED,
          strokePx: 1.65,
        };
      }
      return {
        fill: "rgba(32, 30, 27, 0.86)",
        stroke: "#3a3631",
        strokePx: 0.8,
      };
    }

    const isDirectInspect = hud.inspectedNationId === countryId;

    // Active Campaign POLITICAL Mode:
    // 1. Player Country (or Annexed into Player Empire) — Unified Crisp Sovereign Cobalt-Blue
    if (isPlayer) {
      return {
        fill: "rgba(59, 130, 246, 0.34)",
        stroke: SOVEREIGN_SKY,
        strokePx: 1.5,
      };
    }

    // 2. Active War Enemy (or Territory Annexed by War Enemy) — Unmistakable War Crimson
    if (atWarWithPlayer) {
      return {
        fill: `rgba(255, 68, 46, ${(0.34 + 0.08 * pulse).toFixed(3)})`,
        stroke: RED,
        strokePx: isDirectInspect ? 2.4 : 2.1,
      };
    }

    // 3. Allies & Puppets — Calm Muted Teal
    if (isAlly) {
      return {
        fill: "rgba(99, 179, 168, 0.16)",
        stroke: isDirectInspect ? CREAM : "rgba(99, 179, 168, 0.55)",
        strokePx: isDirectInspect ? 1.65 : 1.05,
      };
    }

    // 4. Localized Hostilities / Border Conflict (PROXY_HOSTILITY) — Contested Amber-Red
    if (inHostilitiesWithPlayer) {
      return {
        fill: `rgba(234, 112, 45, ${(0.22 + 0.06 * pulse).toFixed(3)})`,
        stroke: isDirectInspect ? CREAM : "#f28b49",
        strokePx: isDirectInspect ? 2.0 : 1.55,
      };
    }

    // 5. Sanctioned / Tariffed — Subtle Warm Slate-Amber
    const bilateralStance = getSymmetricStance(state, state.playerNationId, effectiveId);
    if (
      bilateralStance === "SANCTIONED_EMBARGOED" ||
      bilateralStance === "RIVAL_TARIFFED"
    ) {
      return {
        fill: isDirectInspect ? "rgba(180, 120, 48, 0.22)" : "rgba(180, 120, 48, 0.14)",
        stroke: isDirectInspect ? CREAM : "#5c4a35",
        strokePx: isDirectInspect ? 1.65 : 0.9,
      };
    }

    // 5. Foreign AI Annexed Territory — Tinted cleanly with occupier's sovereign color
    if (effectiveId !== countryId && nation?.color) {
      return {
        fill: hexToRgba(nation.color, isDirectInspect ? 0.28 : 0.2),
        stroke: isDirectInspect ? CREAM : hexToRgba(nation.color, 0.65),
        strokePx: isDirectInspect ? 1.7 : 1.05,
      };
    }

    // 6. Neutral Countries — Cohesive Dark Obsidian-Charcoal
    return {
      fill: isInspected ? "rgba(240, 231, 214, 0.16)" : "rgba(30, 28, 25, 0.88)",
      stroke: isDirectInspect ? CREAM : "#3a3631",
      strokePx: isDirectInspect ? 1.7 : 0.8,
    };
  }

  private renderCountries(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    const { scale, camNx, camNy } = this.getWorldMetrics();
    const viewMinNy = camNy - (this.height * 0.55) / scale;
    const viewMaxNy = camNy + (this.height * 0.55) / scale;
    const breath = 0.5 + 0.5 * Math.sin(nowMs * 0.0045);

    for (const wrap of [-1, 0, 1]) {
      const offsetX = this.width * 0.5 + (wrap * WORLD_NORM_X - camNx) * scale;
      const offsetY = this.height * 0.5 - camNy * scale;

      // Quick wrap-copy horizontal visibility check
      if (offsetX + WORLD_NORM_X * scale < -32 || offsetX > this.width + 32) continue;

      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);

      const viewMinNx = -offsetX / scale - 16;
      const viewMaxNx = (this.width - offsetX) / scale + 16;

      let inspectedEntry: CachedCountryPath | null = null;
      const allyEntries: CachedCountryPath[] = [];
      const playerEntries: CachedCountryPath[] = [];
      const hostilityEntries: CachedCountryPath[] = [];
      const warEntries: CachedCountryPath[] = [];
      const settledAnnexations: Array<{
        hostEntry: CachedCountryPath;
        hostStyle: { fill: string; stroke: string; strokePx: number };
        occupierId: NationId;
        polyPath: Path2D | null;
        flPath: Path2D | null;
      }> = [];
      const visibleNeighborPairs: Array<[NationId, NationId]> = [];
      const seenNeighborPairs = new Set<string>();

      for (const entry of this.cachedCountries) {
        if (entry.maxNy < viewMinNy || entry.minNy > viewMaxNy) continue;
        // Antimeridian countries span full width so never cull them horizontally inside active wrap
        const spansAntimeridian = entry.spanNx > WORLD_NORM_X * 0.6;
        if (!spansAntimeridian && (entry.maxNx < viewMinNx || entry.minNx > viewMaxNx)) continue;

        const cid = entry.geom.id;
        const effectiveId = hud.isLobby
          ? cid
          : this.getEffectiveSovereignId(state, cid);
        const isFullyAnnexed = !hud.isLobby && effectiveId !== cid;
        const style = this.getCountryFillAndStroke(cid, state, hud, breath);

        ctx.fillStyle = style.fill;
        ctx.fill(entry.path);

        // Smooth Chaikin Occupation Contours:
        // - Active War / Hostilities: Diagonal 45-degree occupation hatch, encircled pockets & breathing red frontline
        // - Peacetime / Settled Annexation: Deferred to settledAnnexations pass so borders cleanly adjust & fuse!
        const lobbySelId = hud.inspectedNationId || state.playerNationId;
        const occGrid = state.occupationGrids[cid];
        if (!isFullyAnnexed && occGrid && occGrid.cachedContours.length > 0) {
          let openedWarClip = false;

          for (const contour of occGrid.cachedContours) {
            const cachedPaths = this.getCachedContourPaths(contour);
            const contourAtWar = hud.isLobby
              ? (lobbySelId === cid || lobbySelId === contour.occupierId) &&
                areHostileOrAtWar(state, cid, contour.occupierId)
              : areHostileOrAtWar(state, cid, contour.occupierId);

            if (!contourAtWar) {
              settledAnnexations.push({
                hostEntry: entry,
                hostStyle: style,
                occupierId: contour.occupierId,
                polyPath: cachedPaths.polyPath,
                flPath: cachedPaths.flPath,
              });
              continue;
            }

            if (hud.mapMode === "STRATCOM") continue;

            if (!openedWarClip) {
              ctx.save();
              ctx.clip(entry.path);
              openedWarClip = true;
            }

            // Allies' land is drawn as one area, by the one who holds the most of it
            if (contour.sideLeadId && contour.sideLeadId !== contour.occupierId) continue;
            const side = contour.sideLeadId
              ? occGrid.cachedContours.filter((other) => other.sideLeadId === contour.sideLeadId)
              : [contour];

            // Plain fills and a thin front keep these two modes readable
            if (!hud.isLobby && (hud.mapMode === "RESISTANCE" || hud.mapMode === "RESOURCES")) {
              this.fillSide(ctx, contour, side, (part) => this.getHeldLandFill(state, hud, part.occupierId, cid));
              const { front } = this.getSidePaths(contour, side);
              if (front) {
                ctx.strokeStyle = CREAM;
                ctx.lineWidth = 1.2 / scale;
                ctx.stroke(front);
              }
              continue;
            }

            this.renderWarOccupation(ctx, state, hud, contour, side, scale, breath, nowMs);
          }

          if (openedWarClip) {
            ctx.restore();
          }
        }

        if (!hud.isLobby) {
          for (const nbId of entry.geom.neighbors) {
            if (nbId === cid) continue;
            const pairKey = cid < nbId ? `${cid}|${nbId}` : `${nbId}|${cid}`;
            if (!seenNeighborPairs.has(pairKey)) {
              seenNeighborPairs.add(pairKey);
              visibleNeighborPairs.push(cid < nbId ? [cid, nbId] : [nbId, cid]);
            }
          }
        }

        if (
          hud.inspectedNationId === cid &&
          (hud.isLobby || effectiveId !== state.playerNationId)
        ) {
          inspectedEntry = entry;
        } else if (
          hud.isLobby &&
          cid !== lobbySelId &&
          areHostileOrAtWar(state, lobbySelId, cid)
        ) {
          warEntries.push(entry);
        } else if (!hud.isLobby && hud.mapMode === "POLITICAL" && this.isAtWarWithPlayer(state, effectiveId)) {
          warEntries.push(entry);
        } else if (
          !hud.isLobby &&
          (hud.mapMode === "POLITICAL" || hud.mapMode === "DIPLOMATIC") &&
          this.isInHostilitiesWithPlayer(state, effectiveId)
        ) {
          hostilityEntries.push(entry);
        } else if (!hud.isLobby && effectiveId === state.playerNationId) {
          // Defer all player-controlled polygons (homeland + annexed territories!) above neutral neighbors
          // so later neutral countries in WORLD_COUNTRIES never paint dark borders over the player's outer border!
          playerEntries.push(entry);
        } else if (!hud.isLobby && hud.mapMode === "POLITICAL" && this.isAlliedWithPlayer(state, effectiveId)) {
          allyEntries.push(entry);
        } else {
          ctx.strokeStyle = style.stroke;
          ctx.lineWidth = style.strokePx / scale;
          ctx.stroke(entry.path);
        }
      }

      // Draw ally borders above neutral dark-gray countries
      for (const allyEntry of allyEntries) {
        const st = this.getCountryFillAndStroke(allyEntry.geom.id, state, hud, breath);
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = st.strokePx / scale;
        ctx.stroke(allyEntry.path);
      }

      // Draw ALL player-controlled country borders (homeland + fully annexed countries) uniformly above neutrals & allies
      for (const playerEntry of playerEntries) {
        const st = this.getCountryFillAndStroke(playerEntry.geom.id, state, hud, breath);
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = st.strokePx / scale;
        ctx.stroke(playerEntry.path);
      }

      // Settled Peacetime Annexed Regions: fill annexed region & draw new outer shifted sovereign border (`flPath`)
      for (const item of settledAnnexations) {
        const occStyle = this.getCountryFillAndStroke(item.occupierId, state, hud, breath);

        if (item.polyPath) {
          ctx.save();
          ctx.clip(item.hostEntry.path);
          ctx.clip(item.polyPath);
          ctx.fillStyle = INK;
          ctx.fill(item.polyPath);
          ctx.fillStyle =
            !hud.isLobby && hud.mapMode === "RESISTANCE"
              ? this.getHeldLandFill(state, hud, item.occupierId, item.hostEntry.geom.id)
              : occStyle.fill;
          ctx.fill(item.polyPath);
          ctx.strokeStyle = occStyle.stroke;
          ctx.lineWidth = occStyle.strokePx / scale;
          ctx.stroke(item.hostEntry.path);
          ctx.restore();
        }

        if (item.flPath) {
          ctx.save();
          ctx.clip(item.hostEntry.path);
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.strokeStyle = occStyle.stroke;
          ctx.lineWidth = occStyle.strokePx / scale;
          ctx.stroke(item.flPath);
          ctx.restore();
        }
      }

      // Draw hostilities & war enemy borders above neutral/player neighbors so contested borders stand out unmistakably
      for (const hostEntry of hostilityEntries) {
        const st = this.getCountryFillAndStroke(hostEntry.geom.id, state, hud, breath);
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = st.strokePx / scale;
        ctx.stroke(hostEntry.path);
      }

      for (const warEntry of warEntries) {
        const st = this.getCountryFillAndStroke(warEntry.geom.id, state, hud, breath);
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = st.strokePx / scale;
        ctx.stroke(warEntry.path);
      }

      // Unified Absorbed Internal Annexed Borders Pass:
      // Works across ALL combinations (full annex + gridded homeland like BLR<->UKR, full+full, partial+homeland, partial+full),
      // erasing any solid internal border wall and rendering the annexed country's original border as a crisp dashed line!
      if (!hud.isLobby && visibleNeighborPairs.length > 0) {
        const absorbedSeams = this.collectAbsorbedAnnexedSeams(state, visibleNeighborPairs, nowMs);
        for (const seam of absorbedSeams) {
          const occStyle = this.getCountryFillAndStroke(seam.sovereignId, state, hud, breath);

          ctx.save();
          ctx.lineCap = "butt";
          ctx.lineJoin = "round";
          ctx.lineWidth = (occStyle.strokePx * 2 + 2.0) / scale;
          ctx.strokeStyle = INK;
          ctx.stroke(seam.path);
          // The two sides differ in colour in this mode, so there is no shared fill to blend into
          if (hud.mapMode !== "RESISTANCE") {
            ctx.strokeStyle = occStyle.fill;
            ctx.stroke(seam.path);
          }
          ctx.restore();

          ctx.save();
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          ctx.setLineDash([6.5 / scale, 4.5 / scale]);
          ctx.lineWidth = Math.max(1.1, occStyle.strokePx * 0.82) / scale;
          ctx.strokeStyle = this.getAnnexedInternalBorderDashColor(
            seam.sovereignId,
            occStyle.stroke,
            state,
            hud,
          );
          ctx.stroke(seam.path);
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      // Draw inspected country border on top for crisp highlight
      if (inspectedEntry) {
        const st = this.getCountryFillAndStroke(inspectedEntry.geom.id, state, hud, breath);
        ctx.strokeStyle = st.stroke;
        ctx.lineWidth = st.strokePx / scale;
        ctx.stroke(inspectedEntry.path);
      }

      ctx.restore();
    }
  }

  /** The land one side holds in an enemy country: a single hatched area, coloured by who holds which part, and its front. */
  private renderWarOccupation(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    lead: OccupationContourSnapshot,
    side: readonly OccupationContourSnapshot[],
    scale: number,
    breath: number,
    nowMs: number,
  ): void {
    const { front } = this.getSidePaths(lead, side);

    // 1) Wartime occupier polygons: diagonal 45-degree hatch. The hatch runs on from one holder to the next.
    this.fillSide(
      ctx,
      lead,
      side,
      (part) => this.getOccupierColor(state, hud, part),
      (color) => this.getOccupationFill(ctx, color, scale),
    );

    // 2) Encircled pockets with pulsing crimson outline (only during active combat)
    for (const contour of side) {
      const { pocketPath } = this.getCachedContourPaths(contour);
      if (!pocketPath) continue;
      ctx.fillStyle = `rgba(255, 82, 54, ${0.14 + 0.12 * breath})`;
      ctx.fill(pocketPath);
      ctx.strokeStyle = RED;
      ctx.lineWidth = (1.6 + 0.9 * breath) / scale;
      ctx.setLineDash([5 / scale, 3 / scale]);
      ctx.stroke(pocketPath);
      ctx.setLineDash([]);
    }

    // 3) Active war: breathing glowing --red frontline + combat sparks
    if (front) {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      const intensity = Math.max(...side.map((contour) => contour.intensity));
      const heat = clamp(0.35 + intensity * 0.65, 0.35, 1);

      // Outer crimson combat glow
      ctx.strokeStyle = `rgba(255, 82, 54, ${(0.28 + 0.24 * breath) * heat})`;
      ctx.lineWidth = (6.5 + 3.5 * breath) / scale;
      ctx.stroke(front);

      // Mid crimson core
      ctx.strokeStyle = RED;
      ctx.lineWidth = (2.3 + 0.8 * breath) / scale;
      ctx.stroke(front);

      // Hot inner filament
      ctx.strokeStyle = CREAM;
      ctx.lineWidth = 0.9 / scale;
      ctx.stroke(front);

      for (const contour of side) {
        if (contour.intensity > 0.04) {
          this.renderFrontlineSparks(ctx, contour.frontlines, contour.intensity, scale, nowMs);
        }
      }
    }
  }

  /**
   * Fills the land a side holds without gaps or overlaps: the lead's color everywhere, except where others hold it.
   * `toFill` turns a color into what is painted with.
   */
  private fillSide(
    ctx: CanvasRenderingContext2D,
    lead: OccupationContourSnapshot,
    side: readonly OccupationContourSnapshot[],
    colorOf: (part: OccupationContourSnapshot) => string,
    toFill: (color: string) => CanvasPattern | string = (color) => color,
  ): void {
    const { area } = this.getSidePaths(lead, side);
    if (!area) return;
    const leadColor = colorOf(lead);
    const otherParts = new Map<string, Path2D[]>();
    for (const part of side) {
      const { polyPath } = this.getCachedContourPaths(part);
      const color = colorOf(part);
      if (polyPath && color !== leadColor) otherParts.set(color, [...(otherParts.get(color) ?? []), polyPath]);
    }

    ctx.save();
    if (otherParts.size > 0) {
      const outside = new Path2D();
      outside.rect(-WORLD_NORM_X, -WORLD_NORM_X, WORLD_NORM_X * 3, WORLD_NORM_X * 3);
      for (const parts of otherParts.values()) for (const part of parts) outside.addPath(part);
      ctx.clip(outside, "evenodd");
    }
    ctx.fillStyle = toFill(leadColor);
    ctx.fill(area);
    ctx.restore();
    if (otherParts.size === 0) return;

    ctx.save();
    ctx.clip(area);
    for (const [color, parts] of otherParts) {
      ctx.fillStyle = toFill(color);
      for (const part of parts) ctx.fill(part);
    }
    ctx.restore();
  }

  private getOccupierColor(state: GameState, hud: HudOverlayState, contour: OccupationContourSnapshot): string {
    const { occupierId } = contour;
    if (hud.isLobby) {
      if (occupierId === "RUS") return RED;
      return occupierId === "UKR" ? AMBER : contour.color;
    }
    if (occupierId === state.playerNationId) return SOVEREIGN_BLUE;
    if (this.isAtWarWithPlayer(state, occupierId)) return RED;
    if (this.isInHostilitiesWithPlayer(state, occupierId)) return "#fb923c";
    return this.isAlliedWithPlayer(state, occupierId) ? TEAL : contour.color;
  }

  private getOccupationFill(ctx: CanvasRenderingContext2D, color: string, scale: number): CanvasPattern | string {
    const pattern = this.getHatchPattern(ctx, color);
    if (!pattern) return hexToRgba(color, 0.45);
    if (typeof DOMMatrix !== "undefined") {
      pattern.setTransform(new DOMMatrix().scale(1 / scale, 1 / scale));
    }
    return pattern;
  }

  /** The outline and the front of everything a side holds, as one path each so nothing is drawn twice where parts meet. */
  private getSidePaths(
    lead: OccupationContourSnapshot,
    side: readonly OccupationContourSnapshot[],
  ): { area: Path2D | null; front: Path2D | null } {
    const own = this.getCachedContourPaths(lead);
    if (side.length === 1) return { area: own.polyPath, front: own.flPath };
    const existing = this.sidePathCache.get(lead);
    if (existing) return existing;
    const front = side.flatMap((contour) => contour.frontlines);
    const built = {
      area: this.buildNormalizedGeoPolygonsPath(lead.sidePolygons ?? lead.polygons, true),
      front: front.length > 0 ? this.buildNormalizedGeoPolygonsPath(front, false) : null,
    };
    this.sidePathCache.set(lead, built);
    return built;
  }

  private extractScalarIsolineRings(
    minLon: number,
    minLat: number,
    dLon: number,
    dLat: number,
    gw: number,
    gh: number,
    vPhi: Float64Array,
  ): GeoPoint[][] {
    const vw = gw + 2;
    const vh = gh + 2;
    const vOffset = vw * vh;

    interface IsoSeg {
      readonly startEdge: number;
      readonly endEdge: number;
      readonly p0: GeoPoint;
    }

    const segments: IsoSeg[] = [];
    const segByStart = new Map<number, IsoSeg>();
    const edgeIds = [0, 0, 0, 0];
    const edgePts: [GeoPoint, GeoPoint, GeoPoint, GeoPoint] = [
      { lon: 0, lat: 0 },
      { lon: 0, lat: 0 },
      { lon: 0, lat: 0 },
      { lon: 0, lat: 0 },
    ];

    const emit = (e0: 0 | 1 | 2 | 3, e1: 0 | 1 | 2 | 3) => {
      const seg: IsoSeg = {
        startEdge: edgeIds[e0],
        endEdge: edgeIds[e1],
        p0: edgePts[e0],
      };
      segments.push(seg);
      segByStart.set(seg.startEdge, seg);
    };

    for (let vy = 0; vy < vh - 1; vy++) {
      const r0 = vy * vw;
      const r1 = (vy + 1) * vw;
      const lat0 = clampLat(minLat + (vy - 0.5) * dLat);
      const lat1 = clampLat(minLat + (vy + 0.5) * dLat);

      for (let vx = 0; vx < vw - 1; vx++) {
        const v0 = vPhi[r0 + vx];
        const v1 = vPhi[r0 + vx + 1];
        const v2 = vPhi[r1 + vx + 1];
        const v3 = vPhi[r1 + vx];
        const mask =
          (v0 > 0 ? 1 : 0) | (v1 > 0 ? 2 : 0) | (v2 > 0 ? 4 : 0) | (v3 > 0 ? 8 : 0);
        if (mask === 0 || mask === 15) continue;

        const lon0 = clamp(minLon + (vx - 0.5) * dLon, -180, 180);
        const lon1 = clamp(minLon + (vx + 0.5) * dLon, -180, 180);

        edgeIds[0] = r0 + vx;
        edgeIds[1] = vOffset + r0 + (vx + 1);
        edgeIds[2] = r1 + vx;
        edgeIds[3] = vOffset + r0 + vx;

        if ((mask & 1) !== ((mask >> 1) & 1)) {
          const t = clamp(v0 / (v0 - v1 || 1e-12), 0, 1);
          edgePts[0] = { lon: lon0 + t * (lon1 - lon0), lat: lat0 };
        }
        if (((mask >> 1) & 1) !== ((mask >> 2) & 1)) {
          const t = clamp(v1 / (v1 - v2 || 1e-12), 0, 1);
          edgePts[1] = { lon: lon1, lat: lat0 + t * (lat1 - lat0) };
        }
        if (((mask >> 3) & 1) !== ((mask >> 2) & 1)) {
          const t = clamp(v3 / (v3 - v2 || 1e-12), 0, 1);
          edgePts[2] = { lon: lon0 + t * (lon1 - lon0), lat: lat1 };
        }
        if ((mask & 1) !== ((mask >> 3) & 1)) {
          const t = clamp(v0 / (v0 - v3 || 1e-12), 0, 1);
          edgePts[3] = { lon: lon0, lat: lat0 + t * (lat1 - lat0) };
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
          case 5:
            if (0.25 * (v0 + v1 + v2 + v3) > 0) {
              emit(0, 1);
              emit(2, 3);
            } else {
              emit(0, 3);
              emit(2, 1);
            }
            break;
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
          case 10:
            if (0.25 * (v0 + v1 + v2 + v3) > 0) {
              emit(3, 0);
              emit(1, 2);
            } else {
              emit(1, 0);
              emit(3, 2);
            }
            break;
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
        }
      }
    }

    const visited = new Set<number>();
    const rings: GeoPoint[][] = [];
    for (const startSeg of segments) {
      if (visited.has(startSeg.startEdge)) continue;
      let pts: GeoPoint[] = [];
      let cur: IsoSeg | undefined = startSeg;
      while (cur && !visited.has(cur.startEdge)) {
        visited.add(cur.startEdge);
        pts.push(cur.p0);
        cur = segByStart.get(cur.endEdge);
      }
      if (pts.length < 4) continue;
      // 2-pass Chaikin smoothing for silky geodesic capsules
      for (let pass = 0; pass < 2; pass++) {
        const n = pts.length;
        const next = new Array<GeoPoint>(n * 2);
        for (let i = 0; i < n; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % n];
          next[i * 2] = { lon: 0.75 * a.lon + 0.25 * b.lon, lat: 0.75 * a.lat + 0.25 * b.lat };
          next[i * 2 + 1] = {
            lon: 0.25 * a.lon + 0.75 * b.lon,
            lat: 0.25 * a.lat + 0.75 * b.lat,
          };
        }
        pts = next;
      }
      pts.push({ ...pts[0] });
      rings.push(pts);
    }
    return rings;
  }

  private getOrBuildHostilityZone(
    state: GameState,
    playerId: NationId,
    enemyId: NationId,
  ): {
    combatAoEPath: Path2D | null;
    groundLimitPath: Path2D | null;
    aoeLabelPos: GeoPoint | null;
    advanceLabelPos: GeoPoint | null;
  } {
    const directChains = getStaticBorderConflictChains(state, playerId, enemyId);
    const allChains: GeoPoint[][] = [...directChains];
    const playerNat = state.nations[playerId];
    if (playerNat) {
      for (const [allyId, edge] of Object.entries(playerNat.relations)) {
        if (edge.stance === "ALLY" && areHostileOrAtWar(state, allyId, enemyId)) {
          allChains.push(...getStaticBorderConflictChains(state, allyId, enemyId));
        }
      }
    }

    let chainSig = 0;
    for (let ci = 0; ci < allChains.length; ci++) {
      const ch = allChains[ci];
      const pFirst = ch[0];
      const pLast = ch[ch.length - 1];
      chainSig =
        (Math.imul(chainSig ^ ch.length, 16777619) ^
          Math.round((pFirst?.lon ?? 0) * 100) ^
          (Math.round((pLast?.lat ?? 0) * 100) << 8)) >>>
        0;
    }
    const startedDay =
      playerNat?.relations[enemyId]?.conflictStartedDay ??
      state.nations[enemyId]?.relations[playerId]?.conflictStartedDay ??
      0;
    const cacheKey = `${playerId}|${enemyId}|${startedDay}|${allChains.length}|${chainSig}`;
    const cached = this.hostilityZoneCache.get(cacheKey);
    if (cached) return cached;

    if (this.hostilityZoneCache.size > 32) {
      this.hostilityZoneCache.clear();
    }

    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;

    if (allChains.length > 0) {
      for (const ch of allChains) {
        for (const pt of ch) {
          if (pt.lon < minLon) minLon = pt.lon;
          if (pt.lon > maxLon) maxLon = pt.lon;
          if (pt.lat < minLat) minLat = pt.lat;
          if (pt.lat > maxLat) maxLat = pt.lat;
        }
      }
      for (const poly of playerNat?.relations[enemyId]?.frozenOccupiedPolygons ?? []) {
        for (const pt of poly) {
          if (pt.lon < minLon) minLon = pt.lon;
          if (pt.lon > maxLon) maxLon = pt.lon;
          if (pt.lat < minLat) minLat = pt.lat;
          if (pt.lat > maxLat) maxLat = pt.lat;
        }
      }
      for (const poly of state.nations[enemyId]?.relations[playerId]?.frozenOccupiedPolygons ?? []) {
        for (const pt of poly) {
          if (pt.lon < minLon) minLon = pt.lon;
          if (pt.lon > maxLon) maxLon = pt.lon;
          if (pt.lat < minLat) minLat = pt.lat;
          if (pt.lat > maxLat) maxLat = pt.lat;
        }
      }
    } else if (areDynamicNeighbors(state, playerId, enemyId)) {
      // Narrow maritime strait fallback across homeland + annexed islands/coasts (e.g. Taiwan Strait CHN <-> TWN)
      let minALon = Infinity;
      let minALat = Infinity;
      let maxALon = -Infinity;
      let maxALat = -Infinity;
      for (const polyCid of getEmpireTouchedPolygons(state, playerId)) {
        const g = this.cachedCountryById.get(polyCid)?.geom;
        if (!g) continue;
        minALon = Math.min(minALon, g.bbox[0]);
        minALat = Math.min(minALat, g.bbox[1]);
        maxALon = Math.max(maxALon, g.bbox[2]);
        maxALat = Math.max(maxALat, g.bbox[3]);
      }
      let minBLon = Infinity;
      let minBLat = Infinity;
      let maxBLon = -Infinity;
      let maxBLat = -Infinity;
      for (const polyCid of getEmpireTouchedPolygons(state, enemyId)) {
        const g = this.cachedCountryById.get(polyCid)?.geom;
        if (!g) continue;
        minBLon = Math.min(minBLon, g.bbox[0]);
        minBLat = Math.min(minBLat, g.bbox[1]);
        maxBLon = Math.max(maxBLon, g.bbox[2]);
        maxBLat = Math.max(maxBLat, g.bbox[3]);
      }
      if (Number.isFinite(minALon) && Number.isFinite(minBLon)) {
        minLon = Math.max(minALon, minBLon) - 2.4;
        maxLon = Math.min(maxALon, maxBLon) + 2.4;
        minLat = Math.max(minALat, minBLat) - 2.4;
        maxLat = Math.min(maxALat, maxBLat) + 2.4;
      }
    }

    if (!Number.isFinite(minLon) || maxLon < minLon || maxLat < minLat || maxLon - minLon > 150) {
      const empty = {
        combatAoEPath: null,
        groundLimitPath: null,
        aoeLabelPos: null,
        advanceLabelPos: null,
      };
      this.hostilityZoneCache.set(cacheKey, empty);
      return empty;
    }

    const midLat = 0.5 * (minLat + maxLat);
    const cosLat = Math.max(0.25, Math.cos((midLat * Math.PI) / 180));
    const padLat = BORDER_CONFLICT_AOE_KM / 110.5 + 0.85;
    const padLon = BORDER_CONFLICT_AOE_KM / (111.32 * cosLat) + 0.95;
    minLat = clampLat(minLat - padLat);
    maxLat = clampLat(maxLat + padLat);
    minLon = clamp(minLon - padLon, -179.5, 179.5);
    maxLon = clamp(maxLon + padLon, -179.5, 179.5);

    const gw = 52;
    const gh = 52;
    const vw = gw + 2;
    const vh = gh + 2;
    const dLon = (maxLon - minLon) / gw;
    const dLat = (maxLat - minLat) / gh;

    const vAoE = new Float64Array(vw * vh).fill(-40);
    const vAdvance = new Float64Array(vw * vh).fill(-40);

    for (let y = 0; y < gh; y++) {
      const lat = minLat + (y + 0.5) * dLat;
      const rowOff = (y + 1) * vw;
      for (let x = 0; x < gw; x++) {
        const lon = minLon + (x + 0.5) * dLon;
        const pt = { lon, lat };
        if (allChains.length > 0) {
          const distKm = minDistanceToChainsKm(pt, allChains);
          let aoeVal = BORDER_CONFLICT_AOE_KM - distKm;
          if (aoeVal < 0 && isInBorderConflictAoE(state, playerId, enemyId, pt, BORDER_CONFLICT_AOE_KM)) {
            aoeVal = 18;
          }
          vAoE[rowOff + (x + 1)] = aoeVal;
          vAdvance[rowOff + (x + 1)] = BORDER_SKIRMISH_MAX_DEPTH_KM - distKm;
        } else {
          vAoE[rowOff + (x + 1)] = isInBorderConflictAoE(
            state,
            playerId,
            enemyId,
            pt,
            BORDER_CONFLICT_AOE_KM,
          )
            ? 25
            : -25;
        }
      }
    }

    const aoeRings = this.extractScalarIsolineRings(minLon, minLat, dLon, dLat, gw, gh, vAoE);
    const advRings =
      allChains.length > 0
        ? this.extractScalarIsolineRings(minLon, minLat, dLon, dLat, gw, gh, vAdvance)
        : [];

    let aoeLabelPos: GeoPoint | null = null;
    let bestNorthLat = -Infinity;
    for (const r of aoeRings) {
      for (let i = 0; i < r.length; i += 3) {
        if (r[i].lat > bestNorthLat) {
          bestNorthLat = r[i].lat;
          aoeLabelPos = r[i];
        }
      }
    }

    let advanceLabelPos: GeoPoint | null = null;
    const enemyPts: GeoPoint[] = [];
    for (const r of advRings) {
      for (let i = 0; i < r.length; i += 2) {
        if (getCountryAtPoint(r[i]) === enemyId) {
          enemyPts.push(r[i]);
        }
      }
    }
    if (enemyPts.length > 0) {
      advanceLabelPos = enemyPts[Math.floor(enemyPts.length / 2)];
    }

    const built = {
      combatAoEPath:
        aoeRings.length > 0 ? this.buildNormalizedGeoPolygonsPath(aoeRings, true) : null,
      groundLimitPath:
        advRings.length > 0 ? this.buildNormalizedGeoPolygonsPath(advRings, true) : null,
      aoeLabelPos,
      advanceLabelPos,
    };
    this.hostilityZoneCache.set(cacheKey, built);
    return built;
  }

  private renderActiveHostilitiesZones(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    if (hud.mapMode === "SUPPLY" || hud.mapMode === "RESISTANCE" || hud.mapMode === "RESOURCES") return;
    const playerId = state.playerNationId;
    const hostileEnemyIds: NationId[] = [];
    for (const nat of Object.values(state.nations)) {
      if (!nat.alive || nat.id === playerId) continue;
      if (areInHostilities(state, playerId, nat.id)) {
        hostileEnemyIds.push(nat.id);
      }
    }
    if (hostileEnemyIds.length === 0) return;

    const { scale, camNx, camNy } = this.getWorldMetrics();
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.004);
    const zones = hostileEnemyIds.map((enemyId) => ({
      enemyId,
      zone: this.getOrBuildHostilityZone(state, playerId, enemyId),
    }));

    for (const wrap of [-1, 0, 1]) {
      const offsetX = this.width * 0.5 + (wrap * WORLD_NORM_X - camNx) * scale;
      const offsetY = this.height * 0.5 - camNy * scale;
      if (offsetX + WORLD_NORM_X * scale < -32 || offsetX > this.width + 32) continue;

      ctx.save();
      ctx.translate(offsetX, offsetY);
      ctx.scale(scale, scale);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      for (const { enemyId, zone } of zones) {
        // 1) Outer 215 km Combat AoE Envelope (Airplanes, Drones, SRBMs, Naval engagement boundary)
        if (zone.combatAoEPath) {
          ctx.fillStyle = "rgba(242, 139, 73, 0.052)";
          ctx.fill(zone.combatAoEPath);

          ctx.setLineDash([]);
          ctx.strokeStyle = "rgba(12, 11, 10, 0.55)";
          ctx.lineWidth = 2.8 / scale;
          ctx.stroke(zone.combatAoEPath);

          ctx.setLineDash([9 / scale, 6 / scale]);
          ctx.strokeStyle = `rgba(245, 166, 72, ${(0.68 + 0.16 * pulse).toFixed(3)})`;
          ctx.lineWidth = 1.65 / scale;
          ctx.stroke(zone.combatAoEPath);
          ctx.setLineDash([]);
        }

        // 2) Inner 115 km Max Ground Advance Battle Line (clipped strictly inside the enemy country)
        const enemyEntry = this.cachedCountryById.get(enemyId);
        if (zone.groundLimitPath && enemyEntry) {
          ctx.save();
          ctx.clip(enemyEntry.path);
          ctx.setLineDash([3.5 / scale, 4.5 / scale]);
          ctx.strokeStyle = `rgba(255, 96, 62, ${(0.66 + 0.16 * pulse).toFixed(3)})`;
          ctx.lineWidth = 1.45 / scale;
          ctx.stroke(zone.groundLimitPath);
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      ctx.restore();
    }

    // 3) Crisp screen-space tactical boundary pills so Air / Strike vs Max Ground limits are unmistakable
    if (this.zoom >= 1.35) {
      ctx.save();
      ctx.font = '700 9.5px "Sofia Sans Condensed", sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      for (const { zone } of zones) {
        if (zone.aoeLabelPos) {
          const sc = this.geoToScreen(zone.aoeLabelPos);
          if (sc && sc.visible) {
            const text = `⚡ COMBAT AOE (${BORDER_CONFLICT_AOE_KM} KM)`;
            const pw = Math.ceil(this.measureTextCached(ctx, text) + 12);
            const ph = 14;
            this.traceRoundedRect(ctx, sc.x - pw * 0.5, sc.y - ph * 0.5, pw, ph, 3);
            ctx.fillStyle = "rgba(12, 11, 10, 0.9)";
            ctx.fill();
            ctx.strokeStyle = "rgba(245, 166, 72, 0.85)";
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = "#f7c27d";
            ctx.fillText(text, sc.x, sc.y + 0.5);
          }
        }

        if (this.zoom >= 2.05 && zone.advanceLabelPos) {
          const scAdv = this.geoToScreen(zone.advanceLabelPos);
          if (scAdv && scAdv.visible) {
            const advText = `MAX GROUND LINE (${BORDER_SKIRMISH_MAX_DEPTH_KM} KM)`;
            const aw = Math.ceil(this.measureTextCached(ctx, advText) + 10);
            const ah = 13;
            this.traceRoundedRect(ctx, scAdv.x - aw * 0.5, scAdv.y - ah * 0.5, aw, ah, 3);
            ctx.fillStyle = "rgba(12, 11, 10, 0.88)";
            ctx.fill();
            ctx.strokeStyle = "rgba(255, 96, 62, 0.82)";
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = "#ffa994";
            ctx.fillText(advText, scAdv.x, scAdv.y + 0.5);
          }
        }
      }

      ctx.restore();
    }
  }

  private collectAbsorbedAnnexedSeams(
    state: GameState,
    visiblePairs: ReadonlyArray<readonly [NationId, NationId]>,
    nowMs: number,
  ): AbsorbedSeam[] {
    const out: AbsorbedSeam[] = [];
    if (this.seamState !== state) {
      this.seamState = state;
      this.seamsByPair.clear();
    }
    const startMs = performance.now();

    for (let pi = 0; pi < visiblePairs.length; pi++) {
      const [cidA, cidB] = visiblePairs[pi];
      if (areHostileOrAtWar(state, cidA, cidB)) continue;

      const gridA = state.occupationGrids[cidA];
      const gridB = state.occupationGrids[cidB];

      // Fast O(1) whole-border path when neither country has an active occupationGrid
      if (!gridA && !gridB) {
        const effA = this.getEffectiveSovereignId(state, cidA);
        const effB = this.getEffectiveSovereignId(state, cidB);
        if (effA === effB && (cidA !== effA || cidB !== effB)) {
          const cachedPath = this.getCachedMutualBorderPath(cidA, cidB);
          if (cachedPath) {
            out.push({ sovereignId: effA, path: cachedPath });
          }
        }
        continue;
      }

      // Contour-aware segment path when one or both countries have an occupationGrid
      // (e.g. annexed Belarus bordering Ukraine while Ukraine has occupationGrids.UKR in Donbas,
      //  OR partial ceasefire/peace annexation of Kursk or Northern Mexico!)
      const sovA = getBaseTerritorySovereign(state, cidA);
      const sovB = getBaseTerritorySovereign(state, cidB);
      const anyAnnexLink =
        sovA !== cidA ||
        sovB !== cidB ||
        Boolean(gridA && gridA.cachedContours.some((c) => !areHostileOrAtWar(state, cidA, c.occupierId))) ||
        Boolean(gridB && gridB.cachedContours.some((c) => !areHostileOrAtWar(state, cidB, c.occupierId)));
      if (!anyAnnexLink) continue;

      const pairKey = `${cidA}|${cidB}`;
      let known = this.seamsByPair.get(pairKey);
      const isDue = known && Math.abs(nowMs - known.foundMs) >= SEAM_REFRESH_MS;
      if (!known || (isDue && performance.now() - startMs < SEAM_BUDGET_MS)) {
        known = { seams: this.findGriddedSeams(state, cidA, cidB), foundMs: nowMs };
        this.seamsByPair.set(pairKey, known);
      }
      out.push(...known.seams);
    }

    return out;
  }

  /** Walks the pre-war border of two countries for the stretches that one side now holds both sides of. */
  private findGriddedSeams(state: GameState, cidA: NationId, cidB: NationId): AbsorbedSeam[] {
    const bySovereign = new Map<NationId, GeoPoint[][]>();
    for (const stretches of getBorderStretches(cidA, cidB, 10, true)) {
      let curSub: GeoPoint[] = [];
      let curSov: NationId | null = null;
      const flushSub = () => {
        if (curSub.length >= 2 && curSov) {
          const list = bySovereign.get(curSov);
          if (list) list.push(curSub);
          else bySovereign.set(curSov, [curSub]);
        }
        curSub = [];
        curSov = null;
      };

      for (const stretch of stretches) {
        const [h1, h2] = resolveBorderHosts(state, stretch);
        const holder = h1 ? getBaseTerritorySovereign(state, h1) : null;
        const isAbsorbed =
          holder !== null &&
          h2 !== null &&
          getBaseTerritorySovereign(state, h2) === holder &&
          (holder === cidA || !areHostileOrAtWar(state, holder, cidA)) &&
          (holder === cidB || !areHostileOrAtWar(state, holder, cidB));
        if (!isAbsorbed) {
          flushSub();
          continue;
        }
        if (curSov !== holder) flushSub();
        if (curSub.length === 0) {
          curSub.push(stretch.start);
          curSov = holder;
        }
        curSub.push(stretch.end);
      }
      flushSub();
    }

    return Array.from(bySovereign, ([sovereignId, subChains]) => ({
      sovereignId,
      path: this.buildNormalizedGeoPolygonsPath(subChains, false),
    }));
  }

  private getCachedMutualBorderPath(countryA: NationId, countryB: NationId): Path2D | null {
    const pairKey = countryA < countryB ? `${countryA}|${countryB}` : `${countryB}|${countryA}`;
    if (this.mutualBorderPathCache.has(pairKey)) {
      return this.mutualBorderPathCache.get(pairKey) ?? null;
    }
    const chains = getMutualBorderChains(countryA, countryB);
    const path = chains.length > 0 ? this.buildNormalizedGeoPolygonsPath(chains, false) : null;
    this.mutualBorderPathCache.set(pairKey, path);
    return path;
  }

  /** Colour for part of a country that someone else holds, in the resistance and resource modes. */
  private getHeldLandFill(
    state: GameState,
    hud: HudOverlayState,
    occupierId: NationId,
    hostId: NationId,
  ): string {
    if (hud.mapMode === "RESISTANCE") {
      const record = state.nations[occupierId]?.occupations[hostId];
      return resistanceColor(record?.resistance ?? 0, 0.5);
    }
    return occupierId === state.playerNationId
      ? "rgba(59, 130, 246, 0.16)"
      : "rgba(240, 231, 214, 0.1)";
  }

  private getAnnexedInternalBorderDashColor(
    sovereignId: NationId,
    occStroke: string,
    state: GameState,
    hud: HudOverlayState,
  ): string {
    if (hud.mapMode === "POLITICAL") {
      if (sovereignId === state.playerNationId) {
        return "rgba(147, 197, 253, 0.72)";
      }
      if (this.isAtWarWithPlayer(state, sovereignId)) {
        return "rgba(255, 118, 96, 0.6)";
      }
      if (this.isAlliedWithPlayer(state, sovereignId)) {
        return "rgba(99, 179, 168, 0.56)";
      }
    }
    if (occStroke.startsWith("#")) {
      return hexToRgba(occStroke, 0.56);
    }
    return "rgba(240, 231, 214, 0.42)";
  }

  private getCachedContourPaths(contour: OccupationContourSnapshot): {
    polyPath: Path2D | null;
    pocketPath: Path2D | null;
    flPath: Path2D | null;
  } {
    const existing = this.contourPathCache.get(contour);
    if (existing) return existing;
    const built = {
      polyPath:
        contour.polygons.length > 0
          ? this.buildNormalizedGeoPolygonsPath(contour.polygons, true)
          : null,
      pocketPath:
        contour.pockets.length > 0
          ? this.buildNormalizedGeoPolygonsPath(contour.pockets, true)
          : null,
      flPath:
        contour.frontlines.length > 0
          ? this.buildNormalizedGeoPolygonsPath(contour.frontlines, false)
          : null,
    };
    this.contourPathCache.set(contour, built);
    return built;
  }

  private buildNormalizedGeoPolygonsPath(curves: readonly (readonly GeoPoint[])[], close: boolean): Path2D {
    const p = new Path2D();
    for (const ring of curves) {
      if (ring.length < 2) continue;
      const segments = splitAntimeridian(ring);
      for (const seg of segments) {
        if (seg.length < 2) continue;
        p.moveTo(lonToNx(seg[0].lon), latToNy(seg[0].lat));
        for (let i = 1; i < seg.length; i++) {
          p.lineTo(lonToNx(seg[i].lon), latToNy(seg[i].lat));
        }
        if (close) p.closePath();
      }
    }
    return p;
  }

  private renderFrontlineSparks(
    ctx: CanvasRenderingContext2D,
    frontlines: readonly (readonly GeoPoint[])[],
    intensity: number,
    scale: number,
    nowMs: number,
  ): void {
    const phase = Math.floor(nowMs / 120);
    for (let c = 0; c < frontlines.length; c++) {
      const line = frontlines[c];
      const step = Math.max(2, Math.floor(6 - intensity * 3));
      for (let i = 0; i < line.length; i += step) {
        const h = ((i * 2654435761 + c * 97 + phase * 37) >>> 0) % 100;
        if (h > intensity * 52 + 8) continue;
        const pt = line[i];
        const nx = lonToNx(pt.lon);
        const ny = latToNy(pt.lat);
        const r = (1.6 + (h % 3) * 0.85) / scale;
        ctx.fillStyle = h % 2 === 0 ? AMBER : CREAM;
        ctx.beginPath();
        ctx.arc(nx, ny, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private renderSupplyNetwork(ctx: CanvasRenderingContext2D, state: GameState, nowMs: number): void {
    const cps = Object.values(state.chokepoints);
    ctx.save();
    ctx.setLineDash([7, 6]);
    ctx.lineDashOffset = -(nowMs * 0.028) % 26;
    ctx.lineWidth = 1.4;

    // Connect chokepoints along global maritime trunk & player capital to resource hubs
    for (let i = 0; i < cps.length; i++) {
      for (let j = i + 1; j < cps.length; j++) {
        const dist = haversineKm(cps[i].pos, cps[j].pos);
        if (dist > 6800) continue;
        const disrupted = Math.max(cps[i].disruption, cps[j].disruption) > 0.15;
        ctx.strokeStyle = disrupted ? hexToRgba(AMBER, 0.55) : hexToRgba(TEAL, 0.34);
        this.strokeGeodesicArc(ctx, cps[i].pos, cps[j].pos, 16);
      }
    }

    // Domestic / controlled city supply links to player capital
    const playerCities = Object.values(state.cities).filter((c) => c.controllerId === state.playerNationId);
    const cap = playerCities.find((c) => c.isCapital) ?? playerCities[0];
    if (cap) {
      for (const city of playerCities) {
        if (city.id === cap.id) continue;
        ctx.strokeStyle =
          city.supplyConnected < 0.5 ? hexToRgba(RED, 0.65) : hexToRgba(CREAM, 0.38);
        this.strokeGeodesicArc(ctx, cap.pos, city.pos, 10);
      }
    }

    ctx.restore();
  }

  private renderDiplomaticArcs(ctx: CanvasRenderingContext2D, state: GameState, hud: HudOverlayState): void {
    const refId = hud.inspectedNationId || state.playerNationId;
    const refNation = state.nations[refId];
    if (!refNation) return;

    const refCap = Object.values(state.cities).find((c) => c.countryId === refId && c.isCapital);
    if (!refCap) return;

    ctx.save();
    for (const peer of Object.values(state.nations)) {
      if (!peer.alive || peer.id === refId) continue;
      const stance =
        peer.puppetOf === refId || refNation.puppetOf === peer.id
          ? "ALLY"
          : getSymmetricStance(state, refId, peer.id);
      if (stance !== "DECLARED_WAR" && stance !== "ALLY" && stance !== "PROXY_HOSTILITY") continue;
      const peerCap = Object.values(state.cities).find((c) => c.countryId === peer.id && c.isCapital);
      if (!peerCap) continue;

      ctx.lineWidth = stance === "DECLARED_WAR" ? 1.85 : stance === "PROXY_HOSTILITY" ? 1.45 : 1.1;
      ctx.strokeStyle =
        stance === "DECLARED_WAR"
          ? hexToRgba(RED, 0.68)
          : stance === "PROXY_HOSTILITY"
            ? "rgba(255, 122, 61, 0.58)"
            : hexToRgba(TEAL, 0.38);
      ctx.setLineDash(stance === "ALLY" ? [4, 4] : stance === "PROXY_HOSTILITY" ? [6, 4] : [8, 4]);
      this.strokeGeodesicArc(ctx, refCap.pos, peerCap.pos, 20);
    }
    ctx.restore();
  }

  private isPosUnderCyberBlackout(state: GameState, ownerId: NationId, pos: GeoPoint): boolean {
    for (const eff of state.cyberEffects) {
      if (eff.expiresAtTick < state.tick || eff.ability !== "CYBER_BLACKOUT") continue;
      if (eff.actorId === ownerId) continue;
      if (fastTangentKm(eff.center.lon, eff.center.lat, pos.lon, pos.lat) <= eff.radiusKm) {
        return true;
      }
    }
    return false;
  }

  private isPosSuppressedByHostileGround(
    state: GameState,
    ownerId: NationId,
    pos: GeoPoint,
    activeGroundUnits: readonly UnitState[],
  ): boolean {
    const owner = state.nations[ownerId];
    if (!owner) return false;
    for (const u of activeGroundUnits) {
      if (u.nationId === ownerId) continue;
      if (Math.abs(pos.lat - u.pos.lat) > 1.2 || haversineKm(pos, u.pos) > 115) continue;
      if (areHostileOrAtWar(state, ownerId, u.nationId)) return true;
    }
    return false;
  }

  private areSameIadsSide(state: GameState, a: NationId, b: NationId): boolean {
    if (a === b) return true;
    const na = state.nations[a];
    const nb = state.nations[b];
    if (na?.puppetOf === b || nb?.puppetOf === a) return true;
    return (
      na?.relations[b]?.stance === "ALLY" ||
      nb?.relations[a]?.stance === "ALLY"
    );
  }

  private selectSpacedEmitterCities(
    candidates: readonly CityState[],
    minSpacingKm: number,
    maxCount: number,
  ): CityState[] {
    const picked: CityState[] = [];
    for (const city of candidates) {
      if (picked.length >= maxCount) break;
      const tooClose = picked.some(
        (p) => fastTangentKm(p.pos.lon, p.pos.lat, city.pos.lon, city.pos.lat) < minSpacingKm,
      );
      if (!tooClose) picked.push(city);
    }
    return picked;
  }

  private drawRadarSweepWedge(
    ctx: CanvasRenderingContext2D,
    centerPos: GeoPoint,
    ring: readonly GeoPoint[],
    seedKey: string,
    color: string,
    nowMs: number,
  ): void {
    const sc = this.geoToScreen(centerPos);
    if (!sc || !sc.visible || ring.length < 4) return;
    let hash = 0;
    for (let i = 0; i < seedKey.length; i++) hash = (hash * 31 + seedKey.charCodeAt(i)) >>> 0;
    const idx = Math.floor(((nowMs * 0.016 + hash) % ring.length + ring.length) % ring.length);
    const edgePt = this.geoToScreen(ring[idx]);
    const trailPt = this.geoToScreen(ring[(idx - 3 + ring.length) % ring.length]);
    if (edgePt && trailPt && Math.abs(edgePt.x - sc.x) < this.width * 0.65) {
      ctx.fillStyle = hexToRgba(color, 0.11);
      ctx.beginPath();
      ctx.moveTo(sc.x, sc.y);
      ctx.lineTo(trailPt.x, trailPt.y);
      ctx.lineTo(edgePt.x, edgePt.y);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = hexToRgba(color, 0.58);
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.moveTo(sc.x, sc.y);
      ctx.lineTo(edgePt.x, edgePt.y);
      ctx.stroke();
    }
  }

  private renderIadsNetworkAndDomes(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    selectedSet: ReadonlySet<UnitId>,
    onlyFriendlyToPlayer: boolean,
    activeGroundUnits: readonly UnitState[],
    nowMs: number,
  ): void {
    const radars: UnitState[] = [];
    const sams: UnitState[] = [];
    const ships: UnitState[] = [];

    for (const u of Object.values(state.units)) {
      if (u.hp <= 0) continue;
      if (u.type !== "OTH_RADAR" && u.type !== "SAM_ABM" && u.type !== "CARRIER_GROUP") {
        continue;
      }
      const isFriendly =
        u.nationId === state.playerNationId || this.isAlliedWithPlayer(state, u.nationId);
      const isHostile = this.isHostileOrAtWarWithPlayer(state, u.nationId);

      if (onlyFriendlyToPlayer) {
        if (!isFriendly) continue;
      } else {
        if (!isFriendly && !isHostile && u.nationId !== state.playerNationId) continue;
        if (!isFriendly && !this.isUnitVisible(u)) continue;
      }

      if (u.type === "OTH_RADAR") radars.push(u);
      else if (u.type === "SAM_ABM") sams.push(u);
      else if (u.type === "CARRIER_GROUP" && !onlyFriendlyToPlayer) ships.push(u);
    }

    const onlineRadars = radars.filter(
      (r) =>
        r.waypoints.length === 0 &&
        !this.isPosUnderCyberBlackout(state, r.nationId, r.pos),
    );

    // 1) OTH_RADAR Domes: offline tiny dashed ring when moving, 1,750 km dome + sweep when stationary
    for (const radar of radars) {
      const isMoving = radar.waypoints.length > 0;
      const isSelected = selectedSet.has(radar.id);
      const isHostile = this.isHostileOrAtWarWithPlayer(state, radar.nationId);

      if (isMoving) {
        // Offline while in transit: tiny dim dashed ring, NO 1,750 km radar sweep!
        const offlineRing = this.getCachedGeodesicCircle(radar.pos, 150, 32);
        this.drawGeodesicRing(ctx, offlineRing, {
          stroke: hexToRgba(AMBER, isSelected ? 0.62 : 0.36),
          lineWidth: isSelected ? 1.35 : 1.05,
          dashPattern: [4, 5],
        });
        continue;
      }

      const blackedOut = this.isPosUnderCyberBlackout(state, radar.nationId, radar.pos);
      const owner = state.nations[radar.nationId];
      const sensorKm = 1750 + (owner?.researchedTechs.includes("CYBER_T1") ? 350 : 0);
      const color = isHostile ? RED : TEAL;
      const ring = this.getCachedGeodesicCircle(radar.pos, sensorKm, 60);

      this.drawGeodesicRing(ctx, ring, {
        stroke: hexToRgba(color, blackedOut ? 0.24 : isSelected ? 0.64 : 0.44),
        fill: blackedOut ? undefined : hexToRgba(color, 0.036),
        lineWidth: isSelected ? 1.45 : 1.1,
        dashed: blackedOut,
      });

      if (!blackedOut) {
        this.drawRadarSweepWedge(ctx, radar.pos, ring, radar.id, color, nowMs);
      }
    }

    // 2) Dashed Cyan IADS Link Lines from stationary online OTH_RADAR to nearby friendly SAM_ABM (<= 850 km)
    const linkedSamIds = new Set<UnitId>();
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.lineDashOffset = -(nowMs * 0.022) % 18;

    for (const radar of onlineRadars) {
      const radarOwner = state.nations[radar.nationId];
      const maxLinkKm = radarOwner?.researchedTechs.includes("CYBER_T1") ? 950 : 850;
      const isHostile = this.isHostileOrAtWarWithPlayer(state, radar.nationId);

      for (const sam of sams) {
        if (!this.areSameIadsSide(state, radar.nationId, sam.nationId)) continue;
        if (fastTangentKm(radar.pos.lon, radar.pos.lat, sam.pos.lon, sam.pos.lat) > maxLinkKm * 1.15) {
          continue;
        }
        if (haversineKm(radar.pos, sam.pos) > maxLinkKm) continue;

        linkedSamIds.add(sam.id);
        const highlighted = selectedSet.has(radar.id) || selectedSet.has(sam.id);
        ctx.strokeStyle = isHostile
          ? hexToRgba(RED, highlighted ? 0.72 : 0.45)
          : hexToRgba(SOVEREIGN_SKY, highlighted ? 0.88 : 0.58);
        ctx.lineWidth = highlighted ? 1.65 : 1.25;
        this.strokeGeodesicArc(ctx, radar.pos, sam.pos, 14);
      }
    }
    ctx.restore();

    // 3) SAM_ABM Domes: 260 km standalone local shield -> expands to bright 620 km shield when linked to stationary Radar!
    for (const sam of sams) {
      const isSelected = selectedSet.has(sam.id);
      const isHostile = this.isHostileOrAtWarWithPlayer(state, sam.nationId);
      const owner = state.nations[sam.nationId];
      const isLinked = linkedSamIds.has(sam.id);
      const blackedOut = this.isPosUnderCyberBlackout(state, sam.nationId, sam.pos);
      const suppressed = this.isPosSuppressedByHostileGround(
        state,
        sam.nationId,
        sam.pos,
        activeGroundUnits,
      );
      const inactive = sam.magazine <= 0 || blackedOut || sam.emcon;

      let radiusKm = isLinked ? 620 : 260;
      if (isLinked && owner?.researchedTechs.includes("HYPERSONICS_T3")) {
        radiusKm = 1250;
      }

      const ring = this.getCachedGeodesicCircle(sam.pos, radiusKm, isLinked ? 52 : 38);

      if (suppressed) {
        let samHash = 0;
        for (let i = 0; i < sam.id.length; i++) {
          samHash = (samHash * 31 + sam.id.charCodeAt(i)) >>> 0;
        }
        const flickerRed = Math.floor((nowMs + samHash * 53) / 115) % 2 === 0;
        this.drawGeodesicRing(ctx, ring, {
          stroke: flickerRed
            ? "rgba(255, 82, 54, 0.54)"
            : "rgba(154, 145, 132, 0.36)",
          lineWidth: 1.35,
          dashPattern: [5, 6],
        });
        continue;
      }

      if (isLinked && !isHostile) {
        // Expanded 620 km Radar-cued SAM shield in bright crisp teal/cyan
        if (isSelected) {
          const localRing = this.getCachedGeodesicCircle(sam.pos, 260, 32);
          this.drawGeodesicRing(ctx, localRing, {
            stroke: hexToRgba(TEAL, 0.28),
            lineWidth: 1.0,
            dashPattern: [3, 4],
          });
        }
        this.drawGeodesicRing(ctx, ring, {
          stroke: inactive
            ? "rgba(125, 211, 252, 0.38)"
            : "rgba(103, 232, 249, 0.88)",
          fill: inactive ? undefined : "rgba(56, 189, 248, 0.092)",
          lineWidth: isSelected ? 1.9 : 1.5,
          dashed: inactive,
        });
      } else {
        const color = isHostile ? RED : TEAL;
        this.drawGeodesicRing(ctx, ring, {
          stroke: hexToRgba(color, inactive ? 0.36 : isLinked ? 0.82 : 0.65),
          fill: inactive ? undefined : hexToRgba(color, isLinked ? 0.08 : 0.052),
          lineWidth: isSelected ? 1.65 : isLinked ? 1.4 : 1.2,
          dashed: inactive,
        });
      }
    }

    // 4) CARRIER_GROUP Aegis 550 km SAM Domes in STRATCOM
    for (const ship of ships) {
      const isSelected = selectedSet.has(ship.id);
      const isHostile = this.isHostileOrAtWarWithPlayer(state, ship.nationId);
      const blackedOut = this.isPosUnderCyberBlackout(state, ship.nationId, ship.pos);
      const color = isHostile ? RED : TEAL;
      const ring = this.getCachedGeodesicCircle(ship.pos, 550, 48);
      this.drawGeodesicRing(ctx, ring, {
        stroke: hexToRgba(color, blackedOut ? 0.34 : 0.8),
        fill: blackedOut ? undefined : hexToRgba(color, 0.07),
        lineWidth: isSelected ? 1.65 : 1.35,
        dashed: blackedOut,
      });
    }
  }

  private renderStratcomDomes(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    const isStratcom = hud.mapMode === "STRATCOM";
    const selectedSet = new Set(hud.selectedUnitIds);

    ctx.save();

    const hasSelectedSamOrRadar = hud.selectedUnitIds.some((uid) => {
      const u = state.units[uid];
      return Boolean(
        u &&
          u.hp > 0 &&
          u.nationId === state.playerNationId &&
          (u.type === "SAM_ABM" || u.type === "OTH_RADAR"),
      );
    });

    // 1) Selected Auto-Strike & Naval Projection Range Rings (shown in BOTH Map and Radar modes!)
    if (selectedSet.size > 0) {
      const player = state.nations[state.playerNationId];
      for (const uid of selectedSet) {
        const unit = state.units[uid];
        if (!unit || unit.hp <= 0 || unit.nationId !== state.playerNationId) continue;

        const holding = unit.emcon || unit.magazine <= 0;
        if (unit.type === "CARRIER_GROUP") {
          const ring = this.getCachedGeodesicCircle(unit.pos, 1200, 56);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(TEAL, holding ? 0.28 : 0.48),
            fill: holding ? undefined : hexToRgba(TEAL, 0.045),
            lineWidth: 1.35,
            dashPattern: [7, 5],
          });
        } else if (unit.type === "MISSILE_SUB") {
          const ring = this.getCachedGeodesicCircle(unit.pos, 2400, 64);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(TEAL, holding ? 0.26 : 0.46),
            fill: holding ? undefined : hexToRgba(TEAL, 0.03),
            lineWidth: 1.3,
            dashPattern: [7, 5],
          });
        } else if (unit.type === "MISSILE_COMPLEX") {
          // SRBM auto-fire range ring (1,350 km)
          const ring = this.getCachedGeodesicCircle(unit.pos, 1350, 56);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(AMBER, holding ? 0.3 : 0.65),
            fill: holding ? undefined : hexToRgba(AMBER, 0.04),
            lineWidth: 1.4,
            dashPattern: [7, 5],
          });
        } else if (unit.type === "STRIKE_WING") {
          // Jet auto-fire / air-strike range ring (1,150 km; +350 km w/ DRONES_T3)
          const jetRangeKm =
            1150 + (player?.researchedTechs.includes("DRONES_T3") ? 350 : 0);
          const ring = this.getCachedGeodesicCircle(unit.pos, jetRangeKm, 56);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(AMBER, holding ? 0.3 : 0.62),
            fill: holding ? undefined : hexToRgba(AMBER, 0.036),
            lineWidth: 1.35,
            dashPattern: [7, 5],
          });
        } else if (unit.type === "DRONE_SWARM") {
          // Drone auto-fire swarm range ring (650 km)
          const ring = this.getCachedGeodesicCircle(unit.pos, 650, 48);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(AMBER, holding ? 0.3 : 0.62),
            fill: holding ? undefined : hexToRgba(AMBER, 0.038),
            lineWidth: 1.35,
            dashPattern: [6, 5],
          });
        }
      }
    }

    // Collect relevant nations: Player + Active War / Hostilities Adversaries
    const umbrellaNationIds: NationId[] = [];
    if (state.nations[state.playerNationId]?.alive) {
      umbrellaNationIds.push(state.playerNationId);
    }
    for (const nat of Object.values(state.nations)) {
      if (!nat.alive || nat.id === state.playerNationId) continue;
      if (this.isHostileOrAtWarWithPlayer(state, nat.id)) {
        umbrellaNationIds.push(nat.id);
      }
    }

    const activeGroundUnits: UnitState[] = [];
    if (umbrellaNationIds.length > 1 || isStratcom || hasSelectedSamOrRadar) {
      for (const u of Object.values(state.units)) {
        if (u.hp <= 0 || isRegionalSupportUnitType(u.type)) continue;
        if (UNIT_BLUEPRINTS[u.type].domain === "GROUND") {
          activeGroundUnits.push(u);
        }
      }
    }

    // 2) Normal Map Modes: show friendly SAM + Radar IADS network whenever any friendly SAM or Radar is selected,
    //    plus flickering/suppressed SAM domes on enemy SAM batteries currently being overrun by friendly Tanks!
    if (!isStratcom) {
      if (hasSelectedSamOrRadar) {
        this.renderIadsNetworkAndDomes(
          ctx,
          state,
          selectedSet,
          true,
          activeGroundUnits,
          nowMs,
        );
      }
      if (umbrellaNationIds.length > 1) {
        for (const u of Object.values(state.units)) {
          if (u.hp <= 0 || u.type !== "SAM_ABM") continue;
          if (
            !this.isHostileOrAtWarWithPlayer(state, u.nationId) &&
            u.nationId !== state.playerNationId
          ) {
            continue;
          }
          if (hasSelectedSamOrRadar && u.nationId === state.playerNationId) continue;
          if (!this.isPosSuppressedByHostileGround(state, u.nationId, u.pos, activeGroundUnits)) {
            continue;
          }
          let samHash = 0;
          for (let i = 0; i < u.id.length; i++) {
            samHash = (samHash * 31 + u.id.charCodeAt(i)) >>> 0;
          }
          const flickerRed = Math.floor((nowMs + samHash * 53) / 120) % 2 === 0;
          const ring = this.getCachedGeodesicCircle(u.pos, 380, 40);
          this.drawGeodesicRing(ctx, ring, {
            stroke: flickerRed
              ? "rgba(255, 82, 54, 0.38)"
              : "rgba(154, 145, 132, 0.26)",
            lineWidth: 1.25,
            dashPattern: [5, 6],
          });
        }
      }
      ctx.restore();
      return;
    }

    if (umbrellaNationIds.length === 0) {
      ctx.restore();
      return;
    }

    const allCities = Object.values(state.cities);

    // 3) Radar (STRATCOM) Mode: Regional Offensive/Air Cover Umbrellas (Planes 1,200 km & SRBMs 1,850 km)
    for (const nid of umbrellaNationIds) {
      const nat = state.nations[nid];
      if (!nat) continue;
      const regional = nat.regional ?? {
        DRONES: 0,
        PLANES: 0,
        AIR_DEFENSE: 0,
        SRBM: 0,
        srbmAutoFire: true,
      };
      const isHostile = nid !== state.playerNationId;
      const shieldColor = isHostile ? RED : TEAL;
      const srbmColor = isHostile ? RED : AMBER;

      const controlledCities = allCities.filter((c) => c.controllerId === nid);
      const foreignCities = allCities.filter((c) => c.controllerId !== nid);
      const warFoeCities = allCities.filter(
        (c) =>
          c.controllerId !== nid &&
          (nat.relations[c.controllerId]?.stance === "DECLARED_WAR" ||
            state.nations[c.controllerId]?.relations[nid]?.stance === "DECLARED_WAR"),
      );

      let minLon = Infinity;
      let maxLon = -Infinity;
      let minLat = Infinity;
      let maxLat = -Infinity;
      for (const c of controlledCities) {
        if (c.pos.lon < minLon) minLon = c.pos.lon;
        if (c.pos.lon > maxLon) maxLon = c.pos.lon;
        if (c.pos.lat < minLat) minLat = c.pos.lat;
        if (c.pos.lat > maxLat) maxLat = c.pos.lat;
      }

      const scoredCities = controlledCities
        .map((city) => {
          let minWarDist = Infinity;
          for (const fc of warFoeCities) {
            const d = fastTangentKm(city.pos.lon, city.pos.lat, fc.pos.lon, fc.pos.lat);
            if (d < minWarDist) minWarDist = d;
          }
          let minForeignDist = Infinity;
          for (const fc of foreignCities) {
            const d = fastTangentKm(city.pos.lon, city.pos.lat, fc.pos.lon, fc.pos.lat);
            if (d < minForeignDist) minForeignDist = d;
          }
          const isPerimeter =
            controlledCities.length <= 6 ||
            city.isCapital ||
            minForeignDist <= 980 ||
            Math.abs(city.pos.lon - minLon) < 2.5 ||
            Math.abs(city.pos.lon - maxLon) < 2.5 ||
            Math.abs(city.pos.lat - minLat) < 2.0 ||
            Math.abs(city.pos.lat - maxLat) < 2.0;

          const priority =
            (city.isCapital ? 500 : 0) +
            (minWarDist < 1800 ? 350 - minWarDist * 0.15 : 0) +
            (isPerimeter ? 120 : 0) +
            city.vp * 4;

          return { city, isPerimeter, priority };
        })
        .sort((a, b) => b.priority - a.priority);

      const borderCoastalCities = scoredCities
        .filter((s) => s.isPerimeter)
        .map((s) => s.city);
      const majorAndCapitalCities = scoredCities
        .filter((s) => s.city.isCapital || s.city.vp >= 7 || s.isPerimeter)
        .map((s) => s.city);

      const ships: UnitState[] = [];
      for (const u of Object.values(state.units)) {
        if (
          u.hp > 0 &&
          u.nationId === nid &&
          u.type === "CARRIER_GROUP" &&
          this.isUnitVisible(u)
        ) {
          ships.push(u);
        }
      }

      // A) Regional SRBMs (1,850 km dotted amber/red reach ring from border/coastal cities & ships)
      if (regional.SRBM > 0) {
        const srbmAlpha = !isHostile && !regional.srbmAutoFire ? 0.25 : 0.46;
        const srbmCities = this.selectSpacedEmitterCities(borderCoastalCities, 820, 6);
        for (const city of srbmCities) {
          const ring = this.getCachedGeodesicCircle(city.pos, 1850, 60);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(srbmColor, srbmAlpha),
            lineWidth: 1.15,
            dashPattern: [2.5, 5.5],
          });
        }
        for (const ship of ships) {
          const ring = this.getCachedGeodesicCircle(ship.pos, 1850, 60);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(srbmColor, srbmAlpha),
            lineWidth: 1.15,
            dashPattern: [2.5, 5.5],
          });
        }
      }

      // B) Regional Planes (1,200 km dashed air cover dome around major/capital cities & ships)
      if (regional.PLANES > 0) {
        const airCities = this.selectSpacedEmitterCities(majorAndCapitalCities, 620, 6);
        for (const city of airCities) {
          const blackedOut = this.isPosUnderCyberBlackout(state, nid, city.pos);
          const ring = this.getCachedGeodesicCircle(city.pos, 1200, 56);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(shieldColor, blackedOut ? 0.24 : 0.48),
            fill: blackedOut ? undefined : hexToRgba(shieldColor, 0.028),
            lineWidth: 1.15,
            dashPattern: [8, 5],
          });
        }
        for (const ship of ships) {
          const blackedOut = this.isPosUnderCyberBlackout(state, nid, ship.pos);
          const isSelected = selectedSet.has(ship.id);
          const ring = this.getCachedGeodesicCircle(ship.pos, 1200, 56);
          this.drawGeodesicRing(ctx, ring, {
            stroke: hexToRgba(shieldColor, blackedOut ? 0.26 : isSelected ? 0.72 : 0.5),
            fill: blackedOut ? undefined : hexToRgba(shieldColor, 0.032),
            lineWidth: isSelected ? 1.5 : 1.15,
            dashPattern: [8, 5],
          });
        }
      }
    }

    // 4) Physical Radar Stations (1,750 km + rotating sweep, offline when moving), IADS links (<= 850 km), & SAM Sites (260 km -> 620 km!)
    this.renderIadsNetworkAndDomes(
      ctx,
      state,
      selectedSet,
      false,
      activeGroundUnits,
      nowMs,
    );

    ctx.restore();
  }

  private drawGeodesicRing(
    ctx: CanvasRenderingContext2D,
    ring: readonly GeoPoint[],
    opts: {
      stroke: string;
      fill?: string;
      lineWidth: number;
      dashed?: boolean;
      dashPattern?: readonly number[];
    },
  ): void {
    const segments = splitAntimeridian(ring);
    ctx.save();
    ctx.strokeStyle = opts.stroke;
    ctx.lineWidth = opts.lineWidth;
    ctx.setLineDash(
      opts.dashPattern ? [...opts.dashPattern] : opts.dashed ? [6, 5] : [],
    );

    for (const seg of segments) {
      if (seg.length < 2) continue;
      ctx.beginPath();
      let started = false;
      for (const pt of seg) {
        const sc = this.geoToScreen(pt);
        if (!sc) continue;
        if (!started) {
          ctx.moveTo(sc.x, sc.y);
          started = true;
        } else {
          ctx.lineTo(sc.x, sc.y);
        }
      }
      if (opts.fill && segments.length === 1) {
        ctx.closePath();
        ctx.fillStyle = opts.fill;
        ctx.fill();
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  private strokeGeodesicArc(ctx: CanvasRenderingContext2D, a: GeoPoint, b: GeoPoint, steps = 20): void {
    const pts: GeoPoint[] = [];
    for (let i = 0; i <= steps; i++) {
      pts.push(slerpGeo(a, b, i / steps));
    }
    for (const seg of splitAntimeridian(pts)) {
      if (seg.length < 2) continue;
      ctx.beginPath();
      const first = this.geoToScreen(seg[0]);
      if (!first) continue;
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < seg.length; i++) {
        const sc = this.geoToScreen(seg[i]);
        if (sc) ctx.lineTo(sc.x, sc.y);
      }
      ctx.stroke();
    }
  }

  private renderChokepoints(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.006);
    const hoveredSc =
      hud.hoveredGeo &&
      !hud.strikeTargeting?.active &&
      !hud.cyberTargeting &&
      !hud.paradropUnitId
        ? this.geoToScreen(hud.hoveredGeo)
        : null;
    ctx.save();

    for (const cp of Object.values(state.chokepoints)) {
      const sc = this.geoToScreen(cp.pos);
      if (!sc) continue;

      const isSelected = hud.selectedChokepointId === cp.id;
      const hasDisruptors = Boolean(cp.disruptors && cp.disruptors.length > 0);
      const showHostilityAoE = !hud.isLobby && (cp.disruption >= 0.15 || hasDisruptors);
      const severe =
        cp.disruption >= 0.45 ||
        Boolean(cp.blockadedBy) ||
        Boolean(
          cp.disruptors?.some((nid) =>
            nid !== state.playerNationId && this.isHostileOrAtWarWithPlayer(state, nid),
          ),
        );
      const disrupted = cp.disruption >= 0.1 || Boolean(cp.blockadedBy) || hasDisruptors;
      const activeColor = severe ? RED : AMBER;

      // Render wide Maritime Disruption / Hostilities AoE ring even when center is slightly near viewport edge
      const wideVisible =
        sc.x >= -360 &&
        sc.x <= this.width + 360 &&
        sc.y >= -360 &&
        sc.y <= this.height + 360;
      if (showHostilityAoE && wideVisible) {
        const aoeRadiusKm = getChokepointAoERadiusKm(cp);
        const aoeRing = this.getCachedGeodesicCircle(cp.pos, aoeRadiusKm, 48);
        const playerInCpHostility =
          isNationDisruptingChokepoint(cp, state.playerNationId) ||
          Boolean(
            cp.disruptors?.some(
              (nid) =>
                nid !== state.playerNationId &&
                areInHostilities(state, state.playerNationId, nid),
            ),
          );
        this.drawGeodesicRing(ctx, aoeRing, {
          stroke: hexToRgba(
            activeColor,
            isSelected || playerInCpHostility ? 0.72 : 0.34 + 0.18 * pulse,
          ),
          fill: hexToRgba(activeColor, isSelected || playerInCpHostility ? 0.065 : 0.032),
          lineWidth: isSelected || playerInCpHostility ? 1.55 : 1.15,
          dashPattern: [8, 6],
        });

        if (playerInCpHostility && this.zoom >= 1.4 && aoeRing.length > 0) {
          let northPt = aoeRing[0];
          for (let ri = 1; ri < aoeRing.length; ri++) {
            if (aoeRing[ri].lat > northPt.lat) northPt = aoeRing[ri];
          }
          const rimSc = this.geoToScreen(northPt);
          if (rimSc && rimSc.visible) {
            ctx.save();
            ctx.font = '700 9.5px "Sofia Sans Condensed", sans-serif';
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            const rimTag = `⚡ COMBAT AOE (${aoeRadiusKm} KM)`;
            const rw = Math.ceil(this.measureTextCached(ctx, rimTag) + 12);
            const rh = 14;
            this.traceRoundedRect(ctx, rimSc.x - rw * 0.5, rimSc.y - rh * 0.5, rw, rh, 3);
            ctx.fillStyle = "rgba(12, 11, 10, 0.9)";
            ctx.fill();
            ctx.strokeStyle = hexToRgba(activeColor, 0.85);
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = CREAM;
            ctx.fillText(rimTag, rimSc.x, rimSc.y + 0.5);
            ctx.restore();
          }
        }
      }

      if (!sc.visible) continue;

      const isHovered = Boolean(
        hoveredSc && Math.hypot(hoveredSc.x - sc.x, hoveredSc.y - sc.y) <= 18,
      );
      const calmStroke =
        hud.mapMode === "SUPPLY"
          ? TEAL
          : isHovered
            ? CREAM
            : "rgba(99, 179, 168, 0.76)";

      if (disrupted || isSelected || hud.mapMode === "SUPPLY") {
        const ringColor = disrupted ? activeColor : TEAL;
        const ring = this.getCachedGeodesicCircle(cp.pos, cp.radiusKm, 28);
        this.drawGeodesicRing(ctx, ring, {
          stroke: hexToRgba(ringColor, disrupted ? 0.52 + 0.32 * pulse : 0.34),
          fill: disrupted ? hexToRgba(ringColor, 0.1) : undefined,
          lineWidth: isSelected ? 1.65 : 1.05,
          dashed: true,
        });
      }

      // Glowing outer diamond aura when disrupted, or subtle maritime halo when calm
      const r = isSelected
        ? 8.8
        : disrupted
          ? 7.4
          : isHovered || hud.mapMode === "SUPPLY"
            ? 6.8
            : 5.8;

      if (disrupted) {
        const glowR = r + 3.2 + 2.2 * pulse;
        ctx.strokeStyle = hexToRgba(activeColor, 0.38 + 0.32 * pulse);
        ctx.fillStyle = hexToRgba(activeColor, 0.14);
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(sc.x, sc.y - glowR);
        ctx.lineTo(sc.x + glowR, sc.y);
        ctx.lineTo(sc.x, sc.y + glowR);
        ctx.lineTo(sc.x - glowR, sc.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else if (!hud.isLobby) {
        const haloR = r + 2.4;
        ctx.strokeStyle = isHovered
          ? "rgba(240, 231, 214, 0.42)"
          : "rgba(99, 179, 168, 0.24)";
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.moveTo(sc.x, sc.y - haloR);
        ctx.lineTo(sc.x + haloR, sc.y);
        ctx.lineTo(sc.x, sc.y + haloR);
        ctx.lineTo(sc.x - haloR, sc.y);
        ctx.closePath();
        ctx.stroke();
      }

      // Rotated Maritime Diamond
      ctx.fillStyle = "#101516";
      ctx.strokeStyle = isSelected ? CREAM : disrupted ? activeColor : calmStroke;
      ctx.lineWidth = isSelected ? 2 : disrupted ? 1.7 : 1.35;
      ctx.beginPath();
      ctx.moveTo(sc.x, sc.y - r);
      ctx.lineTo(sc.x + r, sc.y);
      ctx.lineTo(sc.x, sc.y + r);
      ctx.lineTo(sc.x - r, sc.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = disrupted ? activeColor : TEAL;
      ctx.fillRect(sc.x - 1.6, sc.y - 1.6, 3.2, 3.2);

      if (isSelected) {
        this.drawSelectionBrackets(ctx, sc.x, sc.y, 13, 13, CREAM);
      }

      const showLabel =
        !hud.isLobby &&
        (hud.mapMode === "SUPPLY" ||
          disrupted ||
          isSelected ||
          isHovered ||
          this.zoom >= 2.1);
      if (showLabel) {
        ctx.font = '600 10px "Sofia Sans Condensed", sans-serif';
        ctx.textAlign = "center";
        const tag = disrupted
          ? `${cp.name.toUpperCase()} · ${Math.round(cp.disruption * 100)}%`
          : cp.name.toUpperCase();
        const w = this.measureTextCached(ctx, tag) + 8;
        ctx.fillStyle = "rgba(12, 11, 10, 0.86)";
        ctx.fillRect(sc.x - w * 0.5, sc.y + r + 3.5, w, 13);
        if (disrupted || isSelected) {
          ctx.strokeStyle = isSelected ? CREAM : hexToRgba(activeColor, 0.65);
          ctx.lineWidth = 0.85;
          ctx.strokeRect(sc.x - w * 0.5, sc.y + r + 3.5, w, 13);
        }
        ctx.fillStyle = disrupted ? activeColor : isSelected || isHovered ? CREAM : "#b8d4cf";
        ctx.fillText(tag, sc.x, sc.y + r + 13);
      }
    }

    ctx.restore();
  }

  private renderCountryLabels(ctx: CanvasRenderingContext2D, state: GameState, hud: HudOverlayState): void {
    const { scale } = this.getWorldMetrics();
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    for (const entry of this.cachedCountries) {
      const cid = entry.geom.id;
      const effectiveId = hud.isLobby
        ? cid
        : this.getEffectiveSovereignId(state, cid);
      const isAnnexed = !hud.isLobby && effectiveId !== cid;
      const nation = state.nations[cid];
      const screenSpanPx = entry.spanNx * scale;
      const isMajor = nation?.isMajor ?? entry.geom.gdpB >= 500;
      const lobbySelId = hud.inspectedNationId || state.playerNationId;
      const isWarEnemy = hud.isLobby
        ? cid !== lobbySelId && areAtFullWar(state, lobbySelId, cid)
        : this.isAtWarWithPlayer(state, effectiveId);
      const isHostileEnemy = hud.isLobby
        ? cid !== lobbySelId && !isWarEnemy && areInHostilities(state, lobbySelId, cid)
        : !isWarEnemy && this.isInHostilitiesWithPlayer(state, effectiveId);
      const isPlayer = hud.isLobby
        ? cid === lobbySelId
        : effectiveId === state.playerNationId;

      if (
        !isMajor &&
        !isWarEnemy &&
        !isHostileEnemy &&
        !isPlayer &&
        screenSpanPx < 42 &&
        hud.inspectedNationId !== cid
      ) {
        continue;
      }
      if (
        isMajor &&
        !isWarEnemy &&
        !isHostileEnemy &&
        !isPlayer &&
        screenSpanPx < 22 &&
        this.zoom < 1.35
      ) {
        continue;
      }
      if (isAnnexed && screenSpanPx < 36 && hud.inspectedNationId !== cid) continue;

      const sc = this.geoToScreen({ lon: entry.geom.labelPos[0], lat: entry.geom.labelPos[1] });
      if (!sc || !sc.visible) continue;

      const baseFontSize = Math.round(
        clamp(screenSpanPx * 0.13, isWarEnemy || isHostileEnemy ? 11 : 10, 22),
      );
      const fontSize = isAnnexed ? Math.max(9, Math.round(baseFontSize * 0.86)) : baseFontSize;
      ctx.font = `400 ${fontSize}px "League Gothic", "Arial Narrow", sans-serif`;
      const baseName = (nation?.name ?? entry.geom.name).toUpperCase();
      const label = isAnnexed ? `${baseName} (${effectiveId})` : baseName;

      ctx.fillStyle = "rgba(12, 11, 10, 0.76)";
      ctx.fillText(label, sc.x + 1, sc.y + 1);
      ctx.fillStyle =
        isWarEnemy || isHostileEnemy || hud.inspectedNationId === cid
          ? CREAM
          : isAnnexed && isPlayer
            ? "rgba(191, 219, 254, 0.5)"
            : isAnnexed
              ? "rgba(240, 231, 214, 0.34)"
              : isPlayer
                ? "#dbeafe"
                : hud.mapMode === "STRATCOM"
                  ? "rgba(99, 179, 168, 0.52)"
                  : "rgba(240, 231, 214, 0.48)";
      ctx.fillText(label, sc.x, sc.y);

      if ((isWarEnemy || isHostileEnemy) && !isAnnexed) {
        const pillText = isWarEnemy ? "⚔ WAR" : "⚡ HOSTILITIES";
        ctx.font = '700 10px "Sofia Sans Condensed", sans-serif';
        const pillW = Math.ceil(this.measureTextCached(ctx, pillText) + 12);
        const pillH = 14;
        const pillX = sc.x - pillW * 0.5;
        const pillY = sc.y + fontSize * 0.5 + 3;

        this.traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 3.5);
        ctx.fillStyle = isWarEnemy
          ? "rgba(220, 44, 26, 0.96)"
          : "rgba(217, 102, 34, 0.94)";
        ctx.fill();
        ctx.strokeStyle = INK;
        ctx.lineWidth = 1.3;
        ctx.stroke();

        ctx.fillStyle = CREAM;
        ctx.fillText(pillText, sc.x, pillY + pillH * 0.5 + 0.5);
      }
    }

    ctx.restore();
  }

  private renderCities(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.006);
    ctx.save();

    for (const city of Object.values(state.cities)) {
      const isSelected = hud.selectedCityId === city.id;
      const underSiege = city.siegeProgress > 0 || city.siegeWedgesMask > 0;
      const hasFallout = city.nuclearFalloutTicks > 0;
      const fortLv = city.fortLevel ?? 0;

      // Filter minor non-contested cities at very low zoom for visual clarity
      if (
        !city.isCapital &&
        !isSelected &&
        !underSiege &&
        !hasFallout &&
        fortLv <= 0 &&
        hud.mapMode !== "SUPPLY" &&
        this.zoom < 2.0
      ) {
        continue;
      }

      const sc = this.geoToScreen(city.pos);
      if (!sc || !sc.visible) continue;

      const occupied = city.controllerId !== city.countryId;
      const controllerColor =
        !hud.isLobby && city.controllerId === state.playerNationId
          ? SOVEREIGN_SKY
          : !hud.isLobby && this.isAtWarWithPlayer(state, city.controllerId)
            ? RED
            : !hud.isLobby && this.isInHostilitiesWithPlayer(state, city.controllerId)
              ? "#fb923c"
              : !hud.isLobby && this.isAlliedWithPlayer(state, city.controllerId)
                ? TEAL
                : "#857d73";

      // Crisp octagonal bastion/shield ring around fortified cities
      if (fortLv > 0) {
        const bastionR = city.isCapital ? 8.4 : 6.6;
        const bastionColor =
          !hud.isLobby && city.controllerId === state.playerNationId
            ? SOVEREIGN_SKY
            : !hud.isLobby && this.isAtWarWithPlayer(state, city.controllerId)
              ? RED
              : !hud.isLobby && this.isInHostilitiesWithPlayer(state, city.controllerId)
                ? "#fb923c"
                : !hud.isLobby && this.isAlliedWithPlayer(state, city.controllerId)
                  ? TEAL
                  : "#cfc5b4";
        this.drawCityBastionRing(ctx, sc.x, sc.y, bastionR, fortLv, bastionColor);
      }

      // Nuclear fallout hazard aura & icon
      if (hasFallout) {
        ctx.strokeStyle = `rgba(224, 169, 79, ${0.45 + 0.35 * pulse})`;
        ctx.fillStyle = "rgba(224, 169, 79, 0.14)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 13 + 3 * pulse, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // 6-Wedge Directional Siege Ring + Capture Progress Arc
      if (underSiege) {
        const ringR = city.isCapital ? 11 : 9;
        for (let w = 0; w < 6; w++) {
          const active = (city.siegeWedgesMask & (1 << w)) !== 0;
          const a0 = -Math.PI * 0.5 + w * (Math.PI / 3) + 0.07;
          const a1 = a0 + Math.PI / 3 - 0.14;
          ctx.strokeStyle = active ? RED : "rgba(154, 145, 132, 0.28)";
          ctx.lineWidth = active ? 2.4 : 1.2;
          ctx.beginPath();
          ctx.arc(sc.x, sc.y, ringR, a0, a1);
          ctx.stroke();
        }

        if (city.siegeProgress > 0) {
          ctx.strokeStyle = AMBER;
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(
            sc.x,
            sc.y,
            ringR + 3.2,
            -Math.PI * 0.5,
            -Math.PI * 0.5 + Math.PI * 2 * clamp(city.siegeProgress, 0, 1),
          );
          ctx.stroke();
        }
      }

      // Capital 5-point star vs Major City node
      if (city.isCapital) {
        this.drawStar(ctx, sc.x, sc.y, 5, isSelected ? 6.8 : 5.4, isSelected ? 3.1 : 2.4);
        ctx.fillStyle = hud.mapMode === "STRATCOM" ? TEAL : CREAM;
        ctx.fill();
        ctx.strokeStyle = INK;
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        const r = isSelected ? 4.5 : 3.2;
        ctx.fillStyle = occupied ? AMBER : controllerColor;
        ctx.strokeStyle = isSelected ? CREAM : INK;
        ctx.lineWidth = isSelected ? 1.8 : 1.1;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      // Resource hub tags in SUPPLY mode
      if (hud.mapMode === "SUPPLY") {
        this.renderCityResourcePips(ctx, city, sc.x, sc.y);
      }

      // Selection reticle on selected city
      if (isSelected) {
        this.drawSelectionBrackets(ctx, sc.x, sc.y, 13, 13, CREAM);
      }

      // City label scaling cleanly with zoom
      const showLabel =
        isSelected ||
        underSiege ||
        hasFallout ||
        (city.isCapital && this.zoom >= 1.65) ||
        (!city.isCapital && this.zoom >= 2.85);
      if (showLabel) {
        const fontPx = city.isCapital ? (this.zoom >= 3.5 ? 12 : 10.5) : 10;
        ctx.font = `600 ${fontPx}px "Sofia Sans Condensed", sans-serif`;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const prefix = hasFallout ? "☢ " : occupied ? "⚑ " : "";
        const text = `${prefix}${city.name.toUpperCase()}`;
        ctx.fillStyle = "rgba(12, 11, 10, 0.85)";
        ctx.fillText(text, sc.x + 8, sc.y + 1);
        ctx.fillStyle = hasFallout ? AMBER : underSiege ? RED : city.isCapital ? CREAM : "#d5cbb8";
        ctx.fillText(text, sc.x + 7, sc.y);
      }
    }

    ctx.restore();
  }

  private renderCityResourcePips(ctx: CanvasRenderingContext2D, city: CityState, x: number, y: number): void {
    const tags: Array<{ label: string; color: string }> = [];
    if (city.baseResources.CHIP >= 4) tags.push({ label: "CHIP", color: TEAL });
    if (city.baseResources.ENG >= 5) tags.push({ label: "ENG", color: AMBER });
    if (city.baseResources.MIN >= 5) tags.push({ label: "MIN", color: "#93c5fd" });
    if (tags.length === 0) return;

    ctx.font = '600 9px "Sofia Sans Condensed", sans-serif';
    ctx.textAlign = "center";
    let ox = x - ((tags.length - 1) * 20) / 2;
    for (const t of tags) {
      ctx.fillStyle = "rgba(12, 11, 10, 0.88)";
      ctx.fillRect(ox - 9, y - 16, 18, 10);
      ctx.strokeStyle = t.color;
      ctx.lineWidth = 0.8;
      ctx.strokeRect(ox - 9, y - 16, 18, 10);
      ctx.fillStyle = t.color;
      ctx.fillText(t.label, ox, y - 11);
      ox += 20;
    }
  }

  private drawCityBastionRing(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    radius: number,
    fortLevel: number,
    color: string,
  ): void {
    ctx.save();
    // Octagonal bastion perimeter
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const ang = (Math.PI / 4) * i + Math.PI / 8;
      const px = cx + Math.cos(ang) * radius;
      const py = cy + Math.sin(ang) * radius;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();

    ctx.fillStyle = "rgba(12, 11, 10, 0.58)";
    ctx.fill();
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2.6;
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = fortLevel >= 2 ? 1.55 : 1.25;
    ctx.stroke();

    // Cardinal bastion merlon ticks indicating fort level (1..3)
    const tickCount = Math.min(3, Math.max(1, Math.round(fortLevel)));
    const tickAngles =
      tickCount === 1
        ? [-Math.PI * 0.5]
        : tickCount === 2
          ? [-Math.PI * 0.5, Math.PI * 0.5]
          : [-Math.PI * 0.5, Math.PI * 0.16, Math.PI * 0.84];

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (const a of tickAngles) {
      ctx.moveTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
      ctx.lineTo(cx + Math.cos(a) * (radius + 2.4), cy + Math.sin(a) * (radius + 2.4));
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawStar(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    spikes: number,
    outerR: number,
    innerR: number,
  ): void {
    let rot = (Math.PI / 2) * 3;
    const step = Math.PI / spikes;
    ctx.beginPath();
    ctx.moveTo(cx, cy - outerR);
    for (let i = 0; i < spikes; i++) {
      ctx.lineTo(cx + Math.cos(rot) * outerR, cy + Math.sin(rot) * outerR);
      rot += step;
      ctx.lineTo(cx + Math.cos(rot) * innerR, cy + Math.sin(rot) * innerR);
      rot += step;
    }
    ctx.closePath();
  }

  private renderCyberEffects(ctx: CanvasRenderingContext2D, state: GameState, nowMs: number): void {
    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);
    ctx.save();

    for (const eff of state.cyberEffects) {
      if (eff.expiresAtTick < state.tick) continue;
      this.renderSingleCyberEffect(ctx, eff, pulse, nowMs);
    }

    ctx.restore();
  }

  private renderSingleCyberEffect(
    ctx: CanvasRenderingContext2D,
    eff: ActiveCyberEffect,
    pulse: number,
    nowMs: number,
  ): void {
    const ring = this.getCachedGeodesicCircle(eff.center, eff.radiusKm, 48);
    const sc = this.geoToScreen(eff.center);

    if (eff.ability === "SAT_RECON") {
      this.drawGeodesicRing(ctx, ring, {
        stroke: hexToRgba(TEAL, 0.8),
        fill: hexToRgba(TEAL, 0.08),
        lineWidth: 1.5,
        dashed: false,
      });
      if (sc && sc.visible) {
        const sweepOffset = ((nowMs * 0.04) % 44) - 22;
        ctx.strokeStyle = hexToRgba(TEAL, 0.65);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(sc.x - 24, sc.y + sweepOffset);
        ctx.lineTo(sc.x + 24, sc.y + sweepOffset);
        ctx.stroke();
        this.drawCanvasBadge(ctx, sc.x, sc.y - 16, "SAT RECON SWEEP", TEAL);
      }
    } else if (eff.ability === "GPS_JAM") {
      this.drawGeodesicRing(ctx, ring, {
        stroke: hexToRgba(AMBER, 0.55 + 0.35 * pulse),
        fill: hexToRgba(AMBER, 0.1),
        lineWidth: 1.6,
        dashed: true,
      });
      const innerRing = geodesicCircle(eff.center, eff.radiusKm * (0.35 + 0.55 * ((nowMs * 0.0008) % 1)), 36);
      this.drawGeodesicRing(ctx, innerRing, {
        stroke: hexToRgba(AMBER, 0.45),
        lineWidth: 1.0,
      });
      if (sc && sc.visible) {
        this.drawCanvasBadge(ctx, sc.x, sc.y - 14, "⚡ GPS / EW JAMMING", AMBER);
      }
    } else if (eff.ability === "CYBER_BLACKOUT") {
      const glitch = Math.floor(nowMs / 90) % 2 === 0;
      this.drawGeodesicRing(ctx, ring, {
        stroke: glitch ? RED : "#f43f5e",
        fill: "rgba(255, 82, 54, 0.12)",
        lineWidth: glitch ? 2.1 : 1.3,
        dashed: true,
      });
      if (sc && sc.visible) {
        this.drawCanvasBadge(ctx, sc.x, sc.y - 14, "✕ GRID & IADS BLACKOUT", RED);
      }
    } else if (eff.ability === "GHOST_SALVO") {
      this.drawGeodesicRing(ctx, ring, {
        stroke: hexToRgba(CREAM, 0.55),
        lineWidth: 1.2,
        dashed: true,
      });
      if (sc && sc.visible) {
        this.drawCanvasBadge(ctx, sc.x, sc.y - 14, "GHOST DECOY TRACKS", CREAM);
      }
    }
  }

  private renderUnits(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    this.renderedUnits = [];
    const selectedSet = new Set(hud.selectedUnitIds);
    const player = state.nations[state.playerNationId];

    // Precompute nations actively engaged in any declared war / hostilities (e.g. RUS/UKR) + player volunteer recipients
    const nationsAtWar = new Set<NationId>();
    const volunteerBackedNations = new Set<NationId>();
    const foesOfPlayerBacked = new Set<NationId>();
    for (const [nid, nat] of Object.entries(state.nations)) {
      if (!nat.alive) continue;
      if (
        player &&
        nid !== state.playerNationId &&
        ((player.relations[nid]?.advisorTier ?? 0) > 0 ||
          player.relations[nid]?.guarantee ||
          Boolean(nat.flags[`volunteers_from_${state.playerNationId}`]))
      ) {
        volunteerBackedNations.add(nid);
      }
      for (const [peerId, edge] of Object.entries(nat.relations)) {
        if (
          (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") &&
          state.nations[peerId]?.alive
        ) {
          nationsAtWar.add(nid);
          nationsAtWar.add(peerId);
        }
      }
    }
    for (const backedId of volunteerBackedNations) {
      const backedNat = state.nations[backedId];
      if (!backedNat) continue;
      for (const peer of Object.values(state.nations)) {
        if (!peer.alive || peer.id === backedId) continue;
        if (areHostileOrAtWar(state, backedId, peer.id)) {
          foesOfPlayerBacked.add(peer.id);
        }
      }
    }

    const playerHostileFoes: NationId[] = [];
    let playerHasFullWar = false;
    if (!hud.isLobby) {
      for (const peer of Object.values(state.nations)) {
        if (!peer.alive || peer.id === state.playerNationId) continue;
        if (areAtFullWar(state, state.playerNationId, peer.id)) {
          playerHasFullWar = true;
        } else if (areInHostilities(state, state.playerNationId, peer.id)) {
          playerHostileFoes.push(peer.id);
        }
      }
    }

    const { worldW, scale: worldScale, camNy } = this.getWorldMetrics();
    const allUnitsList = Object.values(state.units);

    const visibleUnits: Array<{ unit: UnitState; x: number; y: number }> = [];
    for (let ui = 0; ui < allUnitsList.length; ui++) {
      const unit = allUnitsList[ui];
      if (unit.hp <= 0) continue;
      if (isRegionalSupportUnitType(unit.type)) continue;

      // 1) Fast O(1) viewport frustum culling FIRST — skip all off-screen units immediately!
      const sc = this.geoToScreen(unit.pos);
      if (!sc || !sc.visible) continue;

      // 2) Fast relevance filter SECOND — skip peaceful uninspected third-party garrisons before fog-of-war checks
      const isOwn = unit.nationId === state.playerNationId;
      const atWarWithPlayer = !isOwn && this.isAtWarWithPlayer(state, unit.nationId);
      const inHostilitiesWithPlayer =
        !isOwn && !atWarWithPlayer && this.isInHostilitiesWithPlayer(state, unit.nationId);
      const isAlly =
        !isOwn &&
        !atWarWithPlayer &&
        !inHostilitiesWithPlayer &&
        this.isAlliedWithPlayer(state, unit.nationId);
      const isVolunteerRecipient =
        volunteerBackedNations.has(unit.nationId) ||
        unit.name.includes("Volunteer");

      if (hud.isLobby) {
        const lobbySel = hud.inspectedNationId || state.playerNationId;
        const isLobbyRelevant =
          unit.nationId === lobbySel ||
          areHostileOrAtWar(state, lobbySel, unit.nationId);
        if (!isLobbyRelevant) continue;
      } else {
        const isHostileInsurgent = Boolean(unit.isInsurgent && player?.occupations[unit.nationId]);
        const shouldShow =
          isOwn ||
          atWarWithPlayer ||
          inHostilitiesWithPlayer ||
          isHostileInsurgent ||
          isVolunteerRecipient ||
          unit.nationId === hud.inspectedNationId ||
          (this.zoom >= 1.8 && (isAlly || nationsAtWar.has(unit.nationId)));
        if (!shouldShow) continue;
      }

      // 3) Fog-of-war detection check LAST (only runs on the handful of on-screen enemy units!)
      // Friends, and other nations' wars up close, are shown openly. The player's own enemies always need detecting.
      const isPlayerEnemy = atWarWithPlayer || inHostilitiesWithPlayer;
      const isActiveWarTheaterVisible =
        !hud.isLobby && this.zoom >= 1.8 && nationsAtWar.has(unit.nationId);
      const isShownOpenly =
        !isPlayerEnemy && (isAlly || isVolunteerRecipient || isActiveWarTheaterVisible);
      if (!isOwn && !isShownOpenly && !this.isUnitVisible(unit)) {
        continue;
      }

      visibleUnits.push({ unit, x: sc.x, y: sc.y });
    }

    // Precompute visible city centers at zoom >= 2.0 so stationary garrison units nudge (+10px, -9px)
    // instead of sitting directly over the city star/dot!
    const cityCentersOnScreen: Array<{ x: number; y: number }> = [];
    if (this.zoom >= 2.0) {
      for (const city of Object.values(state.cities)) {
        const csc = this.geoToScreen(city.pos);
        if (csc && csc.visible) {
          cityCentersOnScreen.push({ x: csc.x, y: csc.y });
        }
      }
    }

    // Deterministic micro-offset for tightly stacked tokens + city-star side-by-side nudge so all remain clickable
    const cellCounts = new Map<string, number>();
    const positioned = visibleUnits.map((item) => {
      let baseX = item.x;
      let baseY = item.y;
      let nearCity: { x: number; y: number } | null = null;
      if (
        this.zoom >= 2.0 &&
        item.unit.waypoints.length === 0 &&
        UNIT_BLUEPRINTS[item.unit.type].domain !== "NAVAL"
      ) {
        for (let ci = 0; ci < cityCentersOnScreen.length; ci++) {
          const cc = cityCentersOnScreen[ci];
          if (Math.hypot(baseX - cc.x, baseY - cc.y) <= 14) {
            nearCity = cc;
            baseX += 10;
            baseY -= 9;
            break;
          }
        }
      }

      const gx = Math.round(baseX / 22);
      const gy = Math.round(baseY / 16);
      const key = `${gx}:${gy}`;
      const idx = cellCounts.get(key) ?? 0;
      cellCounts.set(key, idx + 1);
      if (idx === 0) {
        return {
          unit: item.unit,
          x: baseX,
          y: baseY,
        };
      }
      const angle = idx * 2.2;
      const rad = 9 + Math.min(idx, 4) * 4;
      let fx = baseX + Math.cos(angle) * rad;
      let fy = baseY + Math.sin(angle) * rad;
      if (nearCity) {
        const dxC = fx - nearCity.x;
        const dyC = fy - nearCity.y;
        const distC = Math.hypot(dxC, dyC);
        if (distC < 13) {
          const pushAng = distC > 0.5 ? Math.atan2(dyC, dxC) : -0.65;
          fx = nearCity.x + Math.cos(pushAng) * 14;
          fy = nearCity.y + Math.sin(pushAng) * 14;
        }
      }
      return {
        unit: item.unit,
        x: fx,
        y: fy,
      };
    });

    const positionedOffsetById = new Map<UnitId, { x: number; y: number }>();
    for (const item of positioned) {
      positionedOffsetById.set(item.unit.id, { x: item.x, y: item.y });
    }

    ctx.save();

    // 1) Movement / Attack Vector Arrows underneath tokens (CONTINUES TO RENDER EVEN WHEN UNIT IS OFF-SCREEN!)
    for (let ui = 0; ui < allUnitsList.length; ui++) {
      const unit = allUnitsList[ui];
      if (unit.hp <= 0 || unit.waypoints.length === 0) continue;
      if (isRegionalSupportUnitType(unit.type)) continue;

      const isOwn = !hud.isLobby && unit.nationId === state.playerNationId;
      const isSelected = selectedSet.has(unit.id);
      if (!isOwn && !isSelected) {
        if (hud.isLobby || this.zoom < 3.2) continue;
        const isAlly = this.isAlliedWithPlayer(state, unit.nationId);
        const isVolunteer =
          volunteerBackedNations.has(unit.nationId) || unit.name.includes("Volunteer");
        const isWarTheater = nationsAtWar.has(unit.nationId);
        if (!isAlly && !isVolunteer && !isWarTheater && unit.nationId !== hud.inspectedNationId) {
          continue;
        }
        const isShownOpenly =
          !this.isHostileOrAtWarWithPlayer(state, unit.nationId) &&
          (isAlly || isVolunteer || isWarTheater);
        if (!isShownOpenly && !this.isUnitVisible(unit)) {
          continue;
        }
      }

      // Project full polyline continuously across screen space so off-screen units' paths render cleanly!
      const posOverride = positionedOffsetById.get(unit.id);
      let curUnfoldedLon = this.centerLon + deltaLon(this.centerLon, unit.pos.lon);
      const startX =
        posOverride?.x ??
        this.width * 0.5 + ((curUnfoldedLon - this.centerLon) / 360) * worldW;
      const startY =
        posOverride?.y ??
        this.height * 0.5 + (latToNy(unit.pos.lat) - camNy) * worldScale;

      let minX = startX;
      let maxX = startX;
      let minY = startY;
      let maxY = startY;
      let prevGeoLon = unit.pos.lon;

      const screenPts: Array<{ x: number; y: number }> = [{ x: startX, y: startY }];
      for (let wi = 0; wi < unit.waypoints.length; wi++) {
        const wp = unit.waypoints[wi];
        curUnfoldedLon += deltaLon(prevGeoLon, wp.lon);
        prevGeoLon = wp.lon;
        const px = this.width * 0.5 + ((curUnfoldedLon - this.centerLon) / 360) * worldW;
        const py = this.height * 0.5 + (latToNy(wp.lat) - camNy) * worldScale;
        screenPts.push({ x: px, y: py });
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }

      // Frustum cull against the ENTIRE path bounding box (not just unit.pos!)
      if (maxX < -48 || minX > this.width + 48 || maxY < -48 || minY > this.height + 48) {
        continue;
      }

      const isAttack = unit.posture === "ATTACK" || unit.posture === "FRONTLINE";
      const isRetreat = unit.posture === "RETREAT";
      const isSeaLift = Boolean(unit.atSea);
      const stroke = isAttack
        ? RED
        : isRetreat
          ? AMBER
          : isSeaLift
            ? TEAL
            : isSelected
              ? CREAM
              : "rgba(125, 211, 252, 0.78)";

      ctx.strokeStyle = stroke;
      ctx.lineWidth = isSelected ? 1.85 : 1.35;
      ctx.setLineDash(isSeaLift ? [7, 4] : [5, 4]);
      ctx.lineDashOffset = -(nowMs * 0.025) % 18;

      ctx.beginPath();
      ctx.moveTo(screenPts[0].x, screenPts[0].y);
      for (let si = 1; si < screenPts.length; si++) {
        ctx.lineTo(screenPts[si].x, screenPts[si].y);
      }
      ctx.stroke();
      ctx.setLineDash([]);

      const lastPt = screenPts[screenPts.length - 1];
      if (
        Math.hypot(lastPt.x - screenPts[0].x, lastPt.y - screenPts[0].y) > 10 &&
        lastPt.x >= -32 &&
        lastPt.x <= this.width + 32 &&
        lastPt.y >= -32 &&
        lastPt.y <= this.height + 32
      ) {
        ctx.fillStyle = stroke;
        ctx.beginPath();
        ctx.arc(lastPt.x, lastPt.y, isAttack ? 3.5 : 2.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2) Frontline Combat Engagement Crossed-Spark / Red Flash Indicator between engaged units
    const combatPulse = 0.5 + 0.5 * Math.sin(nowMs * 0.014);
    const positionedById = new Map<UnitId, { unit: UnitState; x: number; y: number }>();
    for (const item of positioned) {
      positionedById.set(item.unit.id, item);
    }
    const drawnEngagementPairs = new Set<string>();
    const pendingCombatFlashes: Array<{ x: number; y: number }> = [];

    for (const { unit, x, y } of positioned) {
      if (!unit.engagedWithId) continue;
      const foe = state.units[unit.engagedWithId];
      if (!foe || foe.hp <= 0) continue;

      const pairKey =
        unit.id < foe.id ? `${unit.id}:${foe.id}` : `${foe.id}:${unit.id}`;
      if (drawnEngagementPairs.has(pairKey)) continue;
      drawnEngagementPairs.add(pairKey);

      const foePosItem = positionedById.get(foe.id);
      const foeSc = foePosItem
        ? { x: foePosItem.x, y: foePosItem.y, visible: true }
        : this.geoToScreen(foe.pos);
      if (!foeSc || !foeSc.visible) continue;
      if (Math.abs(foeSc.x - x) > this.width * 0.5) continue;

      ctx.strokeStyle = hexToRgba(RED, 0.55 + 0.35 * combatPulse);
      ctx.lineWidth = 1.75;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(foeSc.x, foeSc.y);
      ctx.stroke();
      ctx.setLineDash([]);

      pendingCombatFlashes.push({
        x: (x + foeSc.x) * 0.5,
        y: (y + foeSc.y) * 0.5,
      });
    }

    // 3) Unmistakable Filled Vector Silhouette Tokens (38×25px rounded 5px pill)
    const scaleMul = clamp(0.95 + (this.zoom - 1) * 0.04, 0.95, 1.2);
    const boxW = Math.round(38 * scaleMul);
    const boxH = Math.round(25 * scaleMul);
    const cornerR = 5 * scaleMul;

    const hoveredSc =
      hud.hoveredGeo &&
      !hud.strikeTargeting?.active &&
      !hud.cyberTargeting &&
      !hud.paradropUnitId
        ? this.geoToScreen(hud.hoveredGeo)
        : null;

    for (const { unit, x, y } of positioned) {
      this.renderedUnits.push({ id: unit.id, x, y, nationId: unit.nationId });

      const isOwn = !hud.isLobby && unit.nationId === state.playerNationId;
      const atWarWithPlayer = !hud.isLobby && this.isAtWarWithPlayer(state, unit.nationId);
      const inHostilitiesWithPlayer =
        !hud.isLobby && !atWarWithPlayer && this.isInHostilitiesWithPlayer(state, unit.nationId);
      const isInActiveHotZone =
        inHostilitiesWithPlayer &&
        isInConflictZoneAoE(state, state.playerNationId, unit.nationId, unit.pos);
      const isAlly = !hud.isLobby && this.isAlliedWithPlayer(state, unit.nationId);
      const isBackedByPlayer =
        !hud.isLobby &&
        (volunteerBackedNations.has(unit.nationId) ||
          player?.relations[unit.nationId]?.stance === "STRATEGIC_PARTNER" ||
          unit.name.toLowerCase().includes("volunteer"));
      const isFightingPlayerBacked =
        !hud.isLobby &&
        !isOwn &&
        !isAlly &&
        !isBackedByPlayer &&
        foesOfPlayerBacked.has(unit.nationId);
      const isHostileInsurgent = Boolean(!hud.isLobby && unit.isInsurgent && player?.occupations[unit.nationId]);
      const isSelected = selectedSet.has(unit.id);
      const isEngaged = Boolean(
        !hud.isLobby &&
          unit.engagedWithId &&
          state.units[unit.engagedWithId] &&
          state.units[unit.engagedWithId].hp > 0,
      );
      const isHovered = Boolean(
        hoveredSc && Math.hypot(hoveredSc.x - x, hoveredSc.y - y) <= Math.max(boxW, boxH) * 0.58,
      );

      let frameColor = "#686259";
      let bgFill = "rgba(22, 21, 19, 0.95)";
      let iconColor = "#cdc4b6";

      if (hud.isLobby) {
        if (unit.nationId === hud.inspectedNationId) {
          frameColor = SOVEREIGN_SKY;
          bgFill = "rgba(15, 28, 50, 0.95)";
          iconColor = "#e0f2fe";
        } else if (unit.nationId === "RUS") {
          frameColor = RED;
          bgFill = "rgba(40, 13, 12, 0.95)";
          iconColor = "#ff917d";
        } else if (unit.nationId === "UKR") {
          frameColor = AMBER;
          bgFill = "rgba(38, 28, 13, 0.95)";
          iconColor = "#f7d488";
        }
      } else if (isOwn) {
        frameColor = isSelected ? CREAM : SOVEREIGN_SKY;
        bgFill = isSelected ? "rgba(24, 48, 86, 0.97)" : "rgba(14, 26, 46, 0.95)";
        iconColor = isSelected ? CREAM : "#e0f2fe";
      } else if (atWarWithPlayer || isHostileInsurgent || isInActiveHotZone) {
        frameColor = RED;
        bgFill = "rgba(42, 12, 11, 0.96)";
        iconColor = "#ff8b75";
      } else if (inHostilitiesWithPlayer) {
        frameColor = "#fb923c";
        bgFill = "rgba(42, 21, 11, 0.96)";
        iconColor = "#fdba74";
      } else if (isAlly || isBackedByPlayer) {
        frameColor = TEAL;
        bgFill = "rgba(14, 30, 28, 0.95)";
        iconColor = "#9fe3d9";
      } else if (isFightingPlayerBacked) {
        frameColor = AMBER;
        bgFill = "rgba(38, 26, 12, 0.95)";
        iconColor = "#f7d488";
      } else if (unit.nationId === hud.inspectedNationId) {
        frameColor = "#9a9184";
        bgFill = "rgba(28, 26, 23, 0.95)";
        iconColor = CREAM;
      }

      const left = x - boxW * 0.5;
      const top = y - boxH * 0.5;

      // Pulsing combat flash halo around tokens locked in frontline combat
      if (isEngaged) {
        this.traceRoundedRect(ctx, left - 2, top - 2, boxW + 4, boxH + 4, cornerR + 1.5);
        ctx.strokeStyle = hexToRgba(RED, 0.35 + 0.42 * combatPulse);
        ctx.lineWidth = 2.2;
        ctx.stroke();
      }

      // Crisp elevation shadow
      this.traceRoundedRect(ctx, left, top + 1.5, boxW, boxH, cornerR);
      ctx.fillStyle = "rgba(0, 0, 0, 0.48)";
      ctx.fill();

      // Token body + clipped bottom 2.5px HP bar
      ctx.save();
      this.traceRoundedRect(ctx, left, top, boxW, boxH, cornerR);
      ctx.fillStyle = bgFill;
      ctx.fill();
      ctx.clip();

      const hpRatio = clamp(unit.hp / Math.max(1, unit.maxHp), 0, 1);
      const hpBarH = 2.5;
      const hpBarY = top + boxH - hpBarH;
      ctx.fillStyle = "rgba(0, 0, 0, 0.65)";
      ctx.fillRect(left, hpBarY, boxW, hpBarH);
      ctx.fillStyle = hpRatio > 0.5 ? "#4ade80" : hpRatio > 0.25 ? AMBER : RED;
      ctx.fillRect(left, hpBarY, boxW * hpRatio, hpBarH);
      ctx.restore();

      const isRadarOfflineMoving =
        unit.type === "OTH_RADAR" && unit.waypoints.length > 0;

      // Centered filled vector unit silhouette (slightly dimmed when Radar is packed up & moving)
      this.drawUnitSilhouette(
        ctx,
        unit.type,
        x,
        y - 1 * scaleMul,
        scaleMul,
        isRadarOfflineMoving ? hexToRgba(AMBER, 0.82) : iconColor,
        bgFill,
      );

      // Crisp allegiance border
      this.traceRoundedRect(ctx, left, top, boxW, boxH, cornerR);
      ctx.strokeStyle = isRadarOfflineMoving ? AMBER : frameColor;
      ctx.lineWidth = isSelected ? 2.0 : 1.5;
      ctx.stroke();

      // Top-left crossed-spark engagement pip when locked in frontline combat
      if (isEngaged) {
        this.drawCombatSparkBadge(ctx, left + 1.5, top + 1.5, combatPulse, 0.82);
      }

      // Tiny red '!' dot ONLY when encircled
      if (unit.encircled) {
        const dotX = left + boxW - 1.5;
        const dotY = top + 1.5;
        ctx.fillStyle = RED;
        ctx.strokeStyle = INK;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(dotX, dotY, 4.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = CREAM;
        ctx.font = '700 8.5px "Sofia Sans Condensed", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("!", dotX, dotY + 0.5);
      }

      // Plain-English label ONLY when selected, hovered, or zoomed in (or moving Radar / Sea-Lift / Amphibious Landing / Hostilities AoE tag!)
      const isSeaLiftTransit = Boolean(unit.atSea);
      const isAmphibPenalty = Boolean(!unit.atSea && (unit.amphibiousLandingTicks ?? 0) > 0);
      const checkRangedHostilityZone =
        !hud.isLobby &&
        unit.nationId === state.playerNationId &&
        !playerHasFullWar &&
        playerHostileFoes.length > 0 &&
        (isSelected || isHovered) &&
        (unit.type === "STRIKE_WING" ||
          unit.type === "DRONE_SWARM" ||
          unit.type === "MISSILE_COMPLEX");
      const inHostilityAoE = checkRangedHostilityZone
        ? playerHostileFoes.some((fid) =>
            isInConflictZoneAoE(state, state.playerNationId, fid, unit.pos),
          )
        : true;
      const isOutsideHostilityAoE = checkRangedHostilityZone && !inHostilityAoE;
      const isOwnExhausted = Boolean(unit.isExhausted) && unit.nationId === state.playerNationId;

      const showSpecialTag =
        (isRadarOfflineMoving ||
          isSeaLiftTransit ||
          isAmphibPenalty ||
          checkRangedHostilityZone) &&
        (isSelected || isHovered || isEngaged || this.zoom >= 2.2);
      if (showSpecialTag || isOwnExhausted || isSelected || isHovered || this.zoom >= 3.0) {
        const tierSuffix =
          (unit.upgradeTier ?? 1) > 1 ? ` Mk.${unit.upgradeTier}` : "";
        const basePlain = `${UNIT_PLAIN_LABELS[unit.type]}${tierSuffix}`;
        const label = isRadarOfflineMoving
          ? "MOVING · OFFLINE"
          : isSeaLiftTransit
            ? "⚓ SEA LIFT"
            : isAmphibPenalty
              ? "⚓ LANDING -45%"
              : isOwnExhausted
                ? "EXHAUSTED"
                : checkRangedHostilityZone
                  ? inHostilityAoE
                    ? `${basePlain} · IN AOE`
                    : `${basePlain} · OUTSIDE AOE`
                  : basePlain;
        ctx.font = '600 10px "Sofia Sans Condensed", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const lw = Math.ceil(this.measureTextCached(ctx, label) + 10);
        const lh = 13;
        const lx = x - lw * 0.5;
        const ly = top + boxH + 3;

        this.traceRoundedRect(ctx, lx, ly, lw, lh, 3);
        ctx.fillStyle = "rgba(12, 11, 10, 0.9)";
        ctx.fill();
        if (isRadarOfflineMoving || isAmphibPenalty || isOutsideHostilityAoE || isOwnExhausted) {
          ctx.strokeStyle = hexToRgba(isAmphibPenalty ? RED : AMBER, 0.8);
          ctx.lineWidth = 1;
          ctx.stroke();
        } else if (isSeaLiftTransit || (checkRangedHostilityZone && inHostilityAoE)) {
          ctx.strokeStyle = hexToRgba(TEAL, 0.78);
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        ctx.fillStyle = isAmphibPenalty
          ? "#ff9b8a"
          : isRadarOfflineMoving || isOutsideHostilityAoE || isOwnExhausted
            ? AMBER
            : isSeaLiftTransit || (checkRangedHostilityZone && inHostilityAoE)
              ? TEAL
              : isSelected
                ? CREAM
                : iconColor;
        ctx.fillText(label, x, ly + lh * 0.5 + 0.5);
      }

      // 4-Corner Selection Brackets
      if (isSelected) {
        this.drawSelectionBrackets(ctx, x, y, boxW * 0.5 + 3.5, boxH * 0.5 + 3.5, CREAM);
      }
    }

    // 4) Midpoint Crossed-Spark Combat Flashes on top of engaged pairs so combat interruption is unmistakable
    for (const flash of pendingCombatFlashes) {
      this.drawCombatSparkBadge(ctx, flash.x, flash.y, combatPulse, 1.05);
    }

    ctx.restore();
  }

  private drawCombatSparkBadge(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    pulse: number,
    scale = 1,
  ): void {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);

    // Dark high-contrast circular backing + crimson pulse ring
    ctx.fillStyle = "rgba(12, 11, 10, 0.9)";
    ctx.strokeStyle = hexToRgba(RED, 0.72 + 0.28 * pulse);
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(0, 0, 5.6 + 0.7 * pulse, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    // Crisp crossed combat blades / sparks
    const arm = 3.2 + 0.45 * pulse;
    ctx.strokeStyle = pulse > 0.5 ? CREAM : AMBER;
    ctx.lineWidth = 1.55;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-arm, -arm);
    ctx.lineTo(arm, arm);
    ctx.moveTo(arm, -arm);
    ctx.lineTo(-arm, arm);
    ctx.stroke();

    // Hot center flash dot
    ctx.fillStyle = RED;
    ctx.beginPath();
    ctx.arc(0, 0, 1.15, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  private drawUnitSilhouette(
    ctx: CanvasRenderingContext2D,
    unitType: UnitState["type"],
    cx: number,
    cy: number,
    scale: number,
    color: string,
    cutoutColor: string,
  ): void {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    ctx.fillStyle = color;
    ctx.strokeStyle = color;

    switch (unitType) {
      case "MECH_ARMOR": {
        // Bold Main Battle Tank: heavy track capsule, sloped glacis hull, low-profile turret, forward cannon + muzzle brake
        this.traceRoundedRect(ctx, -11.6, 1.8, 22.0, 4.5, 2.25);
        ctx.fill();

        ctx.beginPath();
        ctx.moveTo(-12.2, 1.8);
        ctx.lineTo(-10.4, -0.9);
        ctx.lineTo(-5.8, -0.9);
        ctx.lineTo(-4.0, -5.0);
        ctx.lineTo(2.8, -5.0);
        ctx.lineTo(4.8, -1.8);
        ctx.lineTo(4.8, -0.9);
        ctx.lineTo(9.2, -0.9);
        ctx.lineTo(11.6, 1.4);
        ctx.lineTo(11.6, 2.0);
        ctx.lineTo(-12.2, 2.0);
        ctx.closePath();
        ctx.fill();

        // Commander hatch + long cannon barrel + muzzle brake
        ctx.fillRect(-2.4, -5.9, 3.0, 1.0);
        ctx.fillRect(3.6, -3.8, 9.4, 1.65);
        ctx.fillRect(11.8, -4.3, 1.9, 2.65);

        // Crisp negative-space hull seam & 4 road wheels
        ctx.fillStyle = cutoutColor;
        ctx.fillRect(-11.0, 1.55, 20.8, 0.8);
        for (const wx of [-8.0, -3.1, 1.8, 6.7]) {
          ctx.beginPath();
          ctx.arc(wx, 4.05, 1.15, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }

      case "SPEC_OPS": {
        // Bold Infantry Tactical Shield with razor-sharp double military chevron
        ctx.beginPath();
        ctx.moveTo(0, -6.9);
        ctx.lineTo(7.2, -5.3);
        ctx.lineTo(7.2, -0.3);
        ctx.quadraticCurveTo(6.9, 4.4, 0, 7.1);
        ctx.quadraticCurveTo(-6.9, 4.4, -7.2, -0.3);
        ctx.lineTo(-7.2, -5.3);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = cutoutColor;
        ctx.lineWidth = 1.95;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(-4.2, 0.3);
        ctx.lineTo(0, -3.1);
        ctx.lineTo(4.2, 0.3);
        ctx.moveTo(-3.8, 3.5);
        ctx.lineTo(0, 0.3);
        ctx.lineTo(3.8, 3.5);
        ctx.stroke();
        break;
      }

      case "STRIKE_WING": {
        // Swept-wing Fighter Jet: pointed supersonic nose, swept delta wings, twin tail
        ctx.beginPath();
        ctx.moveTo(11.8, 0);
        ctx.lineTo(5.6, -1.5);
        ctx.lineTo(2.4, -1.9);
        ctx.lineTo(-3.6, -7.0);
        ctx.lineTo(-5.6, -7.0);
        ctx.lineTo(-4.4, -2.0);
        ctx.lineTo(-6.6, -2.0);
        ctx.lineTo(-10.2, -4.8);
        ctx.lineTo(-11.6, -4.8);
        ctx.lineTo(-9.8, -1.4);
        ctx.lineTo(-11.0, -0.7);
        ctx.lineTo(-9.6, 0);
        ctx.lineTo(-11.0, 0.7);
        ctx.lineTo(-9.8, 1.4);
        ctx.lineTo(-11.6, 4.8);
        ctx.lineTo(-10.2, 4.8);
        ctx.lineTo(-6.6, 2.0);
        ctx.lineTo(-4.4, 2.0);
        ctx.lineTo(-5.6, 7.0);
        ctx.lineTo(-3.6, 7.0);
        ctx.lineTo(2.4, 1.9);
        ctx.lineTo(5.6, 1.5);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = cutoutColor;
        ctx.beginPath();
        ctx.ellipse(4.5, 0, 2.2, 0.75, 0, 0, Math.PI * 2);
        ctx.fill();
        break;
      }

      case "DRONE_SWARM": {
        // Stealth Flying-Wing Boomerang UAV
        ctx.beginPath();
        ctx.moveTo(8.2, 0);
        ctx.lineTo(-5.4, -7.0);
        ctx.lineTo(-7.8, -5.4);
        ctx.lineTo(-2.8, -2.2);
        ctx.lineTo(-4.8, 0);
        ctx.lineTo(-2.8, 2.2);
        ctx.lineTo(-7.8, 5.4);
        ctx.lineTo(-5.4, 7.0);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = cutoutColor;
        ctx.lineWidth = 1.3;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        ctx.moveTo(0.8, -2.0);
        ctx.lineTo(3.4, 0);
        ctx.lineTo(0.8, 2.0);
        ctx.stroke();
        break;
      }

      case "CARRIER_GROUP": {
        // Crisp Warship / Carrier Group silhouette: flared bow, armored hull, island tower + radar mast, waterline
        ctx.beginPath();
        ctx.moveTo(-12.6, -0.6);
        ctx.lineTo(13.4, -0.8);
        ctx.lineTo(10.0, 3.4);
        ctx.lineTo(-11.2, 3.4);
        ctx.lineTo(-12.0, 0.9);
        ctx.closePath();
        ctx.fill();

        // Superstructure island + mast + forward VLS step
        ctx.beginPath();
        ctx.moveTo(-6.8, -0.6);
        ctx.lineTo(-5.9, -4.8);
        ctx.lineTo(-1.1, -4.8);
        ctx.lineTo(-0.4, -0.6);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(-4.1, -6.8, 1.4, 2.2);
        ctx.fillRect(3.2, -2.3, 3.4, 1.7);

        // Crisp hull deck stripe & ocean wave waterline
        ctx.fillStyle = cutoutColor;
        ctx.fillRect(-9.6, 0.8, 17.8, 0.75);

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.35;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(-11.4, 5.3);
        ctx.quadraticCurveTo(-7.6, 4.3, -3.8, 5.3);
        ctx.quadraticCurveTo(0, 6.3, 3.8, 5.3);
        ctx.quadraticCurveTo(7.6, 4.3, 11.4, 5.3);
        ctx.stroke();
        break;
      }

      case "MISSILE_SUB": {
        // Submarine cigar hull + dorsal conning tower sail + stern tail fin
        ctx.beginPath();
        ctx.moveTo(9.2, -1.0);
        ctx.arc(9.2, 1.6, 2.6, -Math.PI * 0.5, Math.PI * 0.5, false);
        ctx.lineTo(-3.5, 4.2);
        ctx.quadraticCurveTo(-8.2, 4.0, -10.6, 1.9);
        ctx.lineTo(-10.6, 1.3);
        ctx.quadraticCurveTo(-8.2, -0.8, -3.5, -1.0);
        ctx.closePath();
        ctx.fill();

        // Dorsal conning tower sail + periscope
        ctx.beginPath();
        ctx.moveTo(0.8, -0.9);
        ctx.lineTo(1.5, -4.8);
        ctx.lineTo(4.7, -4.8);
        ctx.lineTo(5.2, -0.9);
        ctx.closePath();
        ctx.fill();
        ctx.fillRect(2.7, -6.3, 1.1, 1.7);

        // Stern cruciform tail fin
        ctx.beginPath();
        ctx.moveTo(-9.2, 1.6);
        ctx.lineTo(-11.8, -1.4);
        ctx.lineTo(-10.3, -1.4);
        ctx.lineTo(-8.2, 1.1);
        ctx.lineTo(-8.2, 2.1);
        ctx.lineTo(-10.3, 4.6);
        ctx.lineTo(-11.8, 4.6);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = cutoutColor;
        for (const hx of [-5.2, -2.8, -0.4]) {
          ctx.fillRect(hx, 0.2, 1.3, 0.9);
        }
        break;
      }

      case "SAM_ABM": {
        // Mobile Base + Two Angled Interceptor Tubes pointing 45 deg skyward
        this.traceRoundedRect(ctx, -10.4, 2.6, 19.6, 3.3, 1.5);
        ctx.fill();

        ctx.beginPath();
        ctx.moveTo(4.6, 2.8);
        ctx.lineTo(4.6, 0.0);
        ctx.lineTo(7.8, 0.0);
        ctx.lineTo(9.2, 1.8);
        ctx.lineTo(9.2, 2.8);
        ctx.closePath();
        ctx.fill();

        ctx.fillRect(-7.8, 1.2, 5.2, 1.6);

        for (const [ox, oy] of [
          [-8.6, 0.6],
          [-4.8, 1.5],
        ] as const) {
          ctx.save();
          ctx.translate(ox, oy);
          ctx.rotate(-Math.PI * 0.24);
          this.traceRoundedRect(ctx, 0, -2.1, 11.4, 2.3, 0.6);
          ctx.fill();
          ctx.restore();
        }

        ctx.fillStyle = cutoutColor;
        for (const wx of [-7.4, -2.8, 6.4]) {
          ctx.beginPath();
          ctx.arc(wx, 4.3, 1.0, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }

      case "OTH_RADAR": {
        // Parabolic Dish + Two Signal Arcs
        ctx.beginPath();
        ctx.moveTo(-7.2, 5.8);
        ctx.lineTo(-3.6, 1.0);
        ctx.lineTo(-2.0, 1.0);
        ctx.lineTo(0.8, 5.8);
        ctx.closePath();
        ctx.fill();

        ctx.save();
        ctx.translate(-2.2, 0.2);
        ctx.rotate(-0.62);

        ctx.beginPath();
        ctx.arc(0, 0, 5.4, Math.PI * 0.5, Math.PI * 1.5, false);
        ctx.quadraticCurveTo(-2.2, 0, 0, 5.4);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.35;
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(-2.2, 0);
        ctx.lineTo(2.4, 0);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(2.6, 0, 1.05, 0, Math.PI * 2);
        ctx.fill();

        ctx.lineWidth = 1.55;
        ctx.beginPath();
        ctx.arc(1.2, 0, 5.2, -0.68, 0.68);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(1.2, 0, 8.4, -0.62, 0.62);
        ctx.stroke();
        ctx.restore();
        break;
      }

      case "MISSILE_COMPLEX": {
        // Upright Ballistic Rocket: pointed nosecone, cylinder body, swept tail fins
        ctx.beginPath();
        ctx.moveTo(0, -7.2);
        ctx.quadraticCurveTo(2.3, -4.6, 2.3, -2.4);
        ctx.lineTo(2.3, 1.4);
        ctx.lineTo(5.2, 4.8);
        ctx.lineTo(5.2, 6.2);
        ctx.lineTo(2.2, 5.0);
        ctx.lineTo(1.5, 6.2);
        ctx.lineTo(-1.5, 6.2);
        ctx.lineTo(-2.2, 5.0);
        ctx.lineTo(-5.2, 6.2);
        ctx.lineTo(-5.2, 4.8);
        ctx.lineTo(-2.3, 1.4);
        ctx.lineTo(-2.3, -2.4);
        ctx.quadraticCurveTo(-2.3, -4.6, 0, -7.2);
        ctx.closePath();
        ctx.fill();

        ctx.fillStyle = cutoutColor;
        ctx.fillRect(-2.4, -2.6, 4.8, 1.0);
        break;
      }
    }

    ctx.restore();
  }

  private drawSelectionBrackets(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    halfW: number,
    halfH: number,
    color: string,
  ): void {
    const arm = 5;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    // Top-left
    ctx.moveTo(cx - halfW, cy - halfH + arm);
    ctx.lineTo(cx - halfW, cy - halfH);
    ctx.lineTo(cx - halfW + arm, cy - halfH);
    // Top-right
    ctx.moveTo(cx + halfW - arm, cy - halfH);
    ctx.lineTo(cx + halfW, cy - halfH);
    ctx.lineTo(cx + halfW, cy - halfH + arm);
    // Bottom-right
    ctx.moveTo(cx + halfW, cy + halfH - arm);
    ctx.lineTo(cx + halfW, cy + halfH);
    ctx.lineTo(cx + halfW - arm, cy + halfH);
    // Bottom-left
    ctx.moveTo(cx - halfW + arm, cy + halfH);
    ctx.lineTo(cx - halfW, cy + halfH);
    ctx.lineTo(cx - halfW, cy + halfH - arm);
    ctx.stroke();
    ctx.restore();
  }

  private renderStrikesAndImpacts(ctx: CanvasRenderingContext2D, state: GameState, nowMs: number): void {
    ctx.save();

    // 1) Active Ballistic, Hypersonic, Cruise & Interceptor Trajectories
    for (const strike of Object.values(state.strikes)) {
      if (strike.detonated || strike.intercepted || strike.launchDelayTicks > 0) continue;
      this.renderSingleStrike(ctx, strike, nowMs);
    }

    // 2) Expanding Impact Shockwave Rings & Labels
    for (const impact of state.impacts) {
      if (impact.expiresAtTick < state.tick) continue;
      this.renderImpactMarker(ctx, state, impact, nowMs);
    }

    ctx.restore();
  }

  private sampleStrikePath(strike: StrikeState, t: number): GeoPoint {
    if (strike.waypoint) {
      const p = t < 0.5 ? slerpGeo(strike.origin, strike.waypoint, t * 2) : slerpGeo(strike.waypoint, strike.target, (t - 0.5) * 2);
      const alt = strike.apogeeKm > 0 ? 4 * strike.apogeeKm * t * (1 - t) : 0;
      return { lon: p.lon, lat: p.lat, altKm: alt };
    }
    return slerpGeo(strike.origin, strike.target, t, strike.apogeeKm);
  }

  private renderSingleStrike(ctx: CanvasRenderingContext2D, strike: StrikeState, nowMs: number): void {
    const isNuclear = strike.warhead === "NUCLEAR";
    const isInterceptor = strike.profile === "INTERCEPTOR";
    const isHypersonic = strike.profile === "HYPERSONIC";

    const color = isNuclear ? RED : isInterceptor ? TEAL : isHypersonic ? "#ff9e2c" : AMBER;
    const steps = isInterceptor ? 10 : 28;
    const prog = clamp(strike.progress, 0, 1);

    // Faint great-circle ground-track shadow line underneath
    if (!isInterceptor) {
      ctx.strokeStyle = isNuclear ? "rgba(255, 82, 54, 0.24)" : "rgba(240, 231, 214, 0.14)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      let startedShadow = false;
      let prevShadowX = 0;
      for (let i = 0; i <= steps; i++) {
        const gp = this.sampleStrikePath(strike, i / steps);
        const sc = this.geoToScreen(gp);
        if (!sc) continue;
        if (!startedShadow || Math.abs(sc.x - prevShadowX) > this.width * 0.55) {
          ctx.moveTo(sc.x, sc.y);
          startedShadow = true;
        } else {
          ctx.lineTo(sc.x, sc.y);
        }
        prevShadowX = sc.x;
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Predicted remaining elevated trajectory (faint dashed)
    if (!isInterceptor && prog < 0.98) {
      ctx.strokeStyle = hexToRgba(color, 0.26);
      ctx.lineWidth = 1.1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      let startedAhead = false;
      let prevX = 0;
      for (let i = Math.floor(prog * steps); i <= steps; i++) {
        const t = Math.max(prog, i / steps);
        const gp = this.sampleStrikePath(strike, t);
        const sc = this.geoToScreen(gp);
        if (!sc) continue;
        const ey = this.elevateY(sc.y, gp.altKm ?? 0);
        if (!startedAhead || Math.abs(sc.x - prevX) > this.width * 0.55) {
          ctx.moveTo(sc.x, ey);
          startedAhead = true;
        } else {
          ctx.lineTo(sc.x, ey);
        }
        prevX = sc.x;
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Active glowing elevated missile trail up to currentPos
    ctx.strokeStyle = color;
    ctx.lineWidth = isNuclear ? 2.6 : isInterceptor ? 1.5 : 1.9;
    ctx.beginPath();
    let startedTrail = false;
    let prevTrailX = 0;
    const activeSteps = Math.max(2, Math.ceil(prog * steps));
    for (let i = 0; i <= activeSteps; i++) {
      const t = (i / activeSteps) * prog;
      const gp = i === activeSteps ? strike.currentPos : this.sampleStrikePath(strike, t);
      const sc = this.geoToScreen(gp);
      if (!sc) continue;
      const alt = gp.altKm ?? (strike.apogeeKm > 0 ? 4 * strike.apogeeKm * t * (1 - t) : 0);
      const ey = this.elevateY(sc.y, alt);
      if (!startedTrail || Math.abs(sc.x - prevTrailX) > this.width * 0.55) {
        ctx.moveTo(sc.x, ey);
        startedTrail = true;
      } else {
        ctx.lineTo(sc.x, ey);
      }
      prevTrailX = sc.x;
    }
    ctx.stroke();

    // Glowing warhead tip + vertical altitude drop tether
    const headSc = this.geoToScreen(strike.currentPos);
    if (headSc && headSc.visible) {
      const tipAlt = strike.currentPos.altKm ?? (strike.apogeeKm > 0 ? 4 * strike.apogeeKm * prog * (1 - prog) : 0);
      const tipY = this.elevateY(headSc.y, tipAlt);

      if (headSc.y - tipY > 4) {
        ctx.strokeStyle = hexToRgba(color, 0.25);
        ctx.lineWidth = 0.85;
        ctx.beginPath();
        ctx.moveTo(headSc.x, headSc.y);
        ctx.lineTo(headSc.x, tipY);
        ctx.stroke();
      }

      const pulseR = isNuclear ? 5.5 + 2 * Math.sin(nowMs * 0.015) : isInterceptor ? 2.6 : 3.6;
      ctx.fillStyle = hexToRgba(color, 0.35);
      ctx.beginPath();
      ctx.arc(headSc.x, tipY, pulseR * 1.9, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = strike.isDecoy ? INK : CREAM;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(headSc.x, tipY, pulseR * 0.75, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  private renderImpactMarker(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    impact: ImpactMarker,
    nowMs: number,
  ): void {
    const sc = this.geoToScreen(impact.pos);
    if (!sc || !sc.visible) return;

    const span = Math.max(1, impact.expiresAtTick - impact.createdAtTick);
    const frac = clamp((state.tick - impact.createdAtTick + ((nowMs % 600) / 600) * 0.5) / span, 0.08, 1);
    const alpha = clamp(1.15 - frac * 0.9, 0.2, 1);

    let color = AMBER;
    let text = impact.label ?? "! HIT";
    let baseR = 20;

    switch (impact.kind) {
      case "INTERCEPT":
        color = TEAL;
        text = "✕ INTERCEPT";
        baseR = 15;
        break;
      case "CONVENTIONAL_HIT":
        color = AMBER;
        text = "! HIT";
        baseR = 22;
        break;
      case "NUCLEAR_HIT":
        color = RED;
        text = "☢ DETONATION";
        baseR = 42;
        break;
      case "CITY_CAPTURE":
        color = CREAM;
        text = "★ CAPTURED";
        baseR = 26;
        break;
    }

    if (impact.kind === "NUCLEAR_HIT" && impact.radiusKm > 0) {
      const dome = this.getCachedGeodesicCircle(impact.pos, impact.radiusKm, 36);
      this.drawGeodesicRing(ctx, dome, {
        stroke: hexToRgba(RED, alpha * 0.85),
        fill: hexToRgba(RED, alpha * 0.22),
        lineWidth: 2.2,
      });
    }

    const r = baseR * (0.4 + 0.85 * frac);
    ctx.strokeStyle = hexToRgba(color, alpha);
    ctx.lineWidth = impact.kind === "NUCLEAR_HIT" ? 2.6 : 1.7;
    ctx.beginPath();
    ctx.arc(sc.x, sc.y, r, 0, Math.PI * 2);
    ctx.stroke();

    if (impact.kind === "NUCLEAR_HIT") {
      ctx.fillStyle = hexToRgba(CREAM, alpha * 0.45);
      ctx.beginPath();
      ctx.arc(sc.x, sc.y, r * 0.35, 0, Math.PI * 2);
      ctx.fill();
    }

    this.drawCanvasBadge(ctx, sc.x, sc.y - r - 8, text, color);
  }

  private renderHudOverlays(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    nowMs: number,
  ): void {
    ctx.save();

    // 1) Left-drag Marquee Selection Box
    if (hud.marqueeRect) {
      const { x0, y0, x1, y1 } = hud.marqueeRect;
      const rx = Math.min(x0, x1);
      const ry = Math.min(y0, y1);
      const rw = Math.abs(x1 - x0);
      const rh = Math.abs(y1 - y0);

      ctx.fillStyle = "rgba(99, 179, 168, 0.14)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = TEAL;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
    }

    // 2) Right-drag Frontline-Push Spline Preview
    if (hud.frontlineDrawPoints && hud.frontlineDrawPoints.length >= 2) {
      const pts = hud.frontlineDrawPoints;
      ctx.strokeStyle = "rgba(255, 82, 54, 0.32)";
      ctx.lineWidth = 7;
      ctx.lineCap = "round";
      ctx.beginPath();
      let started = false;
      for (const gp of pts) {
        const sc = this.geoToScreen(gp);
        if (!sc) continue;
        if (!started) {
          ctx.moveTo(sc.x, sc.y);
          started = true;
        } else {
          ctx.lineTo(sc.x, sc.y);
        }
      }
      ctx.stroke();

      ctx.strokeStyle = CREAM;
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      // Show brigade deployment pips along drawn frontline
      const groundSelected = hud.selectedUnitIds.filter((id) => {
        const u = state.units[id];
        return u && u.nationId === state.playerNationId && UNIT_BLUEPRINTS[u.type].domain === "GROUND";
      });
      const count = Math.max(2, groundSelected.length);
      for (let i = 0; i < count; i++) {
        const idx = Math.min(pts.length - 1, Math.round((i / Math.max(1, count - 1)) * (pts.length - 1)));
        const sc = this.geoToScreen(pts[idx]);
        if (!sc) continue;
        ctx.fillStyle = RED;
        ctx.strokeStyle = CREAM;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 2.5) Hover Border-Spread Tactical Preview Curve + Division Slot Ticks + Badge
    if (
      !hud.isLobby &&
      (!hud.frontlineDrawPoints || hud.frontlineDrawPoints.length < 2) &&
      hud.hoveredBorderSpline &&
      hud.hoveredBorderSpline.length >= 2
    ) {
      const pts = hud.hoveredBorderSpline;
      const midGeo = pts[Math.floor(pts.length / 2)];
      let facesHostileBorder = false;
      for (const other of Object.values(state.nations)) {
        if (!other.alive || other.id === state.playerNationId) continue;
        if (
          areHostileOrAtWar(state, state.playerNationId, other.id) &&
          isInConflictZoneAoE(state, state.playerNationId, other.id, midGeo)
        ) {
          facesHostileBorder = true;
          break;
        }
      }

      const accentColor = facesHostileBorder ? AMBER : TEAL;
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.007);

      const traceSplinePath = () => {
        ctx.beginPath();
        let started = false;
        let prevX = 0;
        for (let i = 0; i < pts.length; i++) {
          const sc = this.geoToScreen(pts[i]);
          if (!sc) continue;
          if (!started || Math.abs(sc.x - prevX) > this.width * 0.55) {
            ctx.moveTo(sc.x, sc.y);
            started = true;
          } else {
            ctx.lineTo(sc.x, sc.y);
          }
          prevX = sc.x;
        }
      };

      // Outer tactical glow
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = hexToRgba(accentColor, 0.22 + 0.14 * pulse);
      ctx.lineWidth = 8;
      traceSplinePath();
      ctx.stroke();

      // Inner animated dashed frontline curve
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 2.2;
      ctx.setLineDash([7, 4]);
      ctx.lineDashOffset = -(nowMs * 0.022) % 22;
      traceSplinePath();
      ctx.stroke();
      ctx.setLineDash([]);

      // Division slot cross-ticks & markers along the border spline
      const spreadSelected = hud.selectedUnitIds.filter((id) => {
        const u = state.units[id];
        if (
          !u ||
          u.hp <= 0 ||
          u.nationId !== state.playerNationId ||
          isRegionalSupportUnitType(u.type)
        ) {
          return false;
        }
        const bp = UNIT_BLUEPRINTS[u.type];
        return bp.speedKmh > 0 && (bp.domain === "GROUND" || bp.domain === "STRATEGIC");
      });
      const slotCount = Math.max(2, spreadSelected.length);

      for (let i = 0; i < slotCount; i++) {
        const idx = Math.min(
          pts.length - 1,
          Math.round((i / Math.max(1, slotCount - 1)) * (pts.length - 1)),
        );
        const sc = this.geoToScreen(pts[idx]);
        if (!sc || !sc.visible) continue;

        const prevSc = this.geoToScreen(pts[Math.max(0, idx - 1)]);
        const nextSc = this.geoToScreen(pts[Math.min(pts.length - 1, idx + 1)]);
        if (prevSc && nextSc) {
          const tx = nextSc.x - prevSc.x;
          const ty = nextSc.y - prevSc.y;
          const tLen = Math.hypot(tx, ty);
          if (tLen > 0.5 && tLen < this.width * 0.4) {
            const nx = -ty / tLen;
            const ny = tx / tLen;
            ctx.strokeStyle = CREAM;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.moveTo(sc.x - nx * 5.5, sc.y - ny * 5.5);
            ctx.lineTo(sc.x + nx * 5.5, sc.y + ny * 5.5);
            ctx.stroke();
          }
        }

        ctx.fillStyle = INK;
        ctx.strokeStyle = CREAM;
        ctx.lineWidth = 1.35;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 3.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = accentColor;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }

      const midSc = this.geoToScreen(midGeo);
      if (midSc && midSc.visible) {
        this.drawCanvasBadge(
          ctx,
          midSc.x,
          midSc.y - 18,
          "RIGHT-CLICK · COVER BORDER",
          accentColor,
        );
      }
      ctx.restore();
    }

    // 3) Strike Targeting Reticle (T-IMPACT, Geodesic Range Check, Warhead Badge)
    if (hud.strikeTargeting?.active && hud.hoveredGeo) {
      this.renderStrikeReticle(ctx, state, hud, hud.hoveredGeo, nowMs);
    }

    // 4) Cyber Targeting Dome Preview
    if (hud.cyberTargeting && hud.hoveredGeo) {
      const spec = CYBER_ABILITIES[hud.cyberTargeting];
      const ring = geodesicCircle(hud.hoveredGeo, spec.radiusKm, 48);
      this.drawGeodesicRing(ctx, ring, {
        stroke: TEAL,
        fill: hexToRgba(TEAL, 0.11),
        lineWidth: 1.6,
        dashed: true,
      });
      const sc = this.geoToScreen(hud.hoveredGeo);
      if (sc) {
        this.drawCrosshair(ctx, sc.x, sc.y, 14, TEAL);
        this.drawCanvasBadge(ctx, sc.x, sc.y - 22, `${spec.name.toUpperCase()} (${spec.radiusKm} KM)`, TEAL);
      }
    }

    // 5) Airborne SpecOps Paradrop Reticle
    if (hud.paradropUnitId && hud.hoveredGeo) {
      const unit = state.units[hud.paradropUnitId];
      if (unit) {
        const player = state.nations[state.playerNationId];
        const maxRange = 1200 + (player?.researchedTechs.includes("LOGISTICS_T1") ? 500 : 0);
        const dist = haversineKm(unit.pos, hud.hoveredGeo);
        const inRange = dist <= maxRange;
        const color = inRange ? TEAL : RED;

        ctx.strokeStyle = hexToRgba(color, 0.75);
        ctx.lineWidth = 1.5;
        ctx.setLineDash([6, 4]);
        this.strokeGeodesicArc(ctx, unit.pos, hud.hoveredGeo, 20);
        ctx.setLineDash([]);

        const sc = this.geoToScreen(hud.hoveredGeo);
        if (sc) {
          this.drawCrosshair(ctx, sc.x, sc.y, 14, color);
          this.drawCanvasBadge(
            ctx,
            sc.x,
            sc.y - 22,
            inRange ? `PARADROP // ${Math.round(dist)} KM` : `OUT OF RANGE (${Math.round(dist)}/${maxRange} KM)`,
            color,
          );
        }
      }
    }

    // 6) Immediate Tactile Border & Terrain Move Notice Pill
    if (hud.moveNotice && nowMs < hud.moveNotice.untilMs) {
      const remaining = hud.moveNotice.untilMs - nowMs;
      const alpha = clamp(remaining / 380, 0, 1);
      const sc = this.geoToScreen(hud.moveNotice.pos);
      if (sc && sc.visible && alpha > 0.01) {
        const lower = hud.moveNotice.text.toLowerCase();
        const isCoverBorder = lower.startsWith("covering ");
        const isWarBlock =
          !isCoverBorder &&
          (lower.includes("war") || lower.includes("peace") || lower.includes("conflict zone"));
        const borderColor = isCoverBorder ? TEAL : isWarBlock ? RED : CREAM;

        ctx.save();
        ctx.globalAlpha = alpha;

        // Subtle click-spot ripple
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(sc.x, sc.y, 4.5 + (1 - alpha) * 4, 0, Math.PI * 2);
        ctx.stroke();

        // Clean minimalist pill (#0c0b0a background, 1px --red/--cream border, crisp short text)
        ctx.font = '600 11px "Sofia Sans Condensed", sans-serif';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const pillW = Math.ceil(this.measureTextCached(ctx, hud.moveNotice.text) + 20);
        const pillH = 20;
        const liftY = (1 - alpha) * 5;
        const pillX = clamp(sc.x - pillW * 0.5, 8, Math.max(8, this.width - pillW - 8));
        const pillY = Math.max(8, sc.y - 25 - liftY);

        this.traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 4);
        ctx.fillStyle = INK;
        ctx.fill();
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = isWarBlock ? "#ffd8d1" : CREAM;
        ctx.fillText(hud.moveNotice.text, pillX + pillW * 0.5, pillY + pillH * 0.5 + 0.5);

        ctx.restore();
      }
    }

    // Spawn Point Beacon & Live Spawn Placement Reticle
    const playerNation = state.nations[state.playerNationId];
    if (!hud.isLobby && playerNation?.spawnPoint) {
      const spSc = this.geoToScreen(playerNation.spawnPoint);
      if (spSc && spSc.visible) {
        const activePick = Boolean(hud.settingSpawnPoint);
        if (activePick || this.zoom >= 2.0) {
          ctx.save();
          const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.006);
          const ringR = activePick ? 11 + 2.5 * pulse : 7.5;
          ctx.strokeStyle = hexToRgba(TEAL, activePick ? 0.92 : 0.72);
          ctx.fillStyle = "rgba(12, 11, 10, 0.88)";
          ctx.lineWidth = activePick ? 1.7 : 1.2;
          ctx.beginPath();
          ctx.arc(spSc.x, spSc.y, ringR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = TEAL;
          ctx.beginPath();
          ctx.moveTo(spSc.x, spSc.y - 3.6);
          ctx.lineTo(spSc.x + 3.6, spSc.y);
          ctx.lineTo(spSc.x, spSc.y + 3.6);
          ctx.lineTo(spSc.x - 3.6, spSc.y);
          ctx.closePath();
          ctx.fill();

          if (activePick || this.zoom >= 2.6) {
            this.drawCanvasBadge(
              ctx,
              spSc.x,
              spSc.y - (ringR + 10),
              `⚑ SPAWN · ${(playerNation.spawnLabel ?? "HQ").toUpperCase()}`,
              TEAL,
            );
          }
          ctx.restore();
        }
      }
    }

    if (!hud.isLobby && hud.settingSpawnPoint && hud.hoveredGeo) {
      const hovSc = this.geoToScreen(hud.hoveredGeo);
      if (hovSc && hovSc.visible) {
        const pulseR = 13 + 2.5 * Math.sin(nowMs * 0.01);
        this.drawCrosshair(ctx, hovSc.x, hovSc.y, pulseR, TEAL);
        this.drawCanvasBadge(ctx, hovSc.x, hovSc.y - 22, "⚑ SET UNIT SPAWN", TEAL);
      }
    }

    ctx.restore();
  }

  private renderStrikeReticle(
    ctx: CanvasRenderingContext2D,
    state: GameState,
    hud: HudOverlayState,
    target: GeoPoint,
    nowMs: number,
  ): void {
    const targeting = hud.strikeTargeting!;
    const player = state.nations[state.playerNationId];
    const isNuclear = targeting.warhead === "NUCLEAR";

    const sc = this.geoToScreen(target);

    // Strategic Nuclear Command (homeland ICBM / SLBM arsenal — no map silo selection needed)
    if (isNuclear) {
      const playerCities = Object.values(state.cities).filter(
        (c) => c.controllerId === state.playerNationId,
      );
      const originCity =
        playerCities.find((c) => c.isCapital) ?? playerCities[0] ?? null;

      let distKm = 0;
      if (originCity) {
        distKm = targeting.waypoint
          ? haversineKm(originCity.pos, targeting.waypoint) +
            haversineKm(targeting.waypoint, target)
          : haversineKm(originCity.pos, target);

        ctx.strokeStyle = hexToRgba(RED, 0.78);
        ctx.lineWidth = 1.6;
        ctx.setLineDash([6, 4]);
        if (targeting.waypoint) {
          this.strokeGeodesicArc(ctx, originCity.pos, targeting.waypoint, 16);
          this.strokeGeodesicArc(ctx, targeting.waypoint, target, 16);
        } else {
          this.strokeGeodesicArc(ctx, originCity.pos, target, 24);
        }
        ctx.setLineDash([]);
      }

      if (!sc) return;

      const speedKmh = player?.researchedTechs.includes("HYPERSONICS_T2") ? 9240 : 6500;
      const flightMins = Math.max(1, Math.round((distKm / speedKmh) * 60));
      const warheads = player?.nuclearWarheads ?? 0;
      const pulseR = 16 + 3 * Math.sin(nowMs * 0.012);

      this.drawCrosshair(ctx, sc.x, sc.y, pulseR, RED);
      this.drawCanvasBadge(
        ctx,
        sc.x,
        sc.y - 26,
        `☢ NUCLEAR SALVO ×${targeting.salvoSize} // T-IMPACT ${flightMins}M`,
        RED,
      );
      this.drawCanvasBadge(
        ctx,
        sc.x,
        sc.y + 24,
        `${Math.round(distKm)} KM · ${warheads} WARHEADS READY`,
        CREAM,
      );
      return;
    }

    const launchers = hud.selectedUnitIds
      .map((id) => state.units[id])
      .filter((u): u is UnitState =>
        Boolean(
          u &&
            u.hp > 0 &&
            u.nationId === state.playerNationId &&
            UNIT_BLUEPRINTS[u.type].strikeRangeKm > 0,
        ),
      );

    let inRangeCount = 0;
    let minFlightHours = Infinity;
    let maxDistKm = 0;

    for (const u of launchers) {
      const bp = UNIT_BLUEPRINTS[u.type];
      let maxRange = bp.strikeRangeKm;
      if (u.type === "STRIKE_WING" && player?.researchedTechs.includes("DRONES_T3")) maxRange += 350;
      const dist = targeting.waypoint
        ? haversineKm(u.pos, targeting.waypoint) + haversineKm(targeting.waypoint, target)
        : haversineKm(u.pos, target);
      if (dist > maxDistKm) maxDistKm = dist;
      const ok = dist <= maxRange && u.magazine > 0;
      if (ok) {
        inRangeCount++;
        const speed =
          u.type === "MISSILE_COMPLEX" || u.type === "MISSILE_SUB"
            ? 7200
            : Math.max(950, bp.speedKmh * 1.4);
        const hrs = dist / speed;
        if (hrs < minFlightHours) minFlightHours = hrs;
      }

      ctx.strokeStyle = ok ? hexToRgba(AMBER, 0.75) : "rgba(255, 82, 54, 0.3)";
      ctx.lineWidth = ok ? 1.5 : 1;
      ctx.setLineDash([6, 4]);
      if (targeting.waypoint) {
        this.strokeGeodesicArc(ctx, u.pos, targeting.waypoint, 14);
        this.strokeGeodesicArc(ctx, targeting.waypoint, target, 14);
      } else {
        this.strokeGeodesicArc(ctx, u.pos, target, 20);
      }
      ctx.setLineDash([]);
    }

    if (targeting.waypoint) {
      const wpSc = this.geoToScreen(targeting.waypoint);
      if (wpSc) {
        this.drawCanvasBadge(ctx, wpSc.x, wpSc.y - 12, "WP-1 FLANK", AMBER);
      }
    }

    if (!sc) return;

    const valid = inRangeCount > 0;
    const reticleColor = valid ? AMBER : RED;
    const pulseR = 16 + 3 * Math.sin(nowMs * 0.01);

    this.drawCrosshair(ctx, sc.x, sc.y, pulseR, reticleColor);

    const tImpactStr = Number.isFinite(minFlightHours)
      ? `T-IMPACT ${Math.max(1, Math.round(minFlightHours * 60))}M`
      : "NO LAUNCHER IN RANGE";

    this.drawCanvasBadge(
      ctx,
      sc.x,
      sc.y - 26,
      `CONV SALVO ×${targeting.salvoSize} // ${tImpactStr}`,
      reticleColor,
    );
    this.drawCanvasBadge(
      ctx,
      sc.x,
      sc.y + 24,
      valid
        ? `${Math.round(maxDistKm)} KM · ${inRangeCount}/${launchers.length} READY`
        : `OUT OF RANGE (${Math.round(maxDistKm)} KM)`,
      valid ? CREAM : RED,
    );
  }

  private drawCrosshair(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.moveTo(x - r - 6, y);
    ctx.lineTo(x - 4, y);
    ctx.moveTo(x + 4, y);
    ctx.lineTo(x + r + 6, y);
    ctx.moveTo(x, y - r - 6);
    ctx.lineTo(x, y - 4);
    ctx.moveTo(x, y + 4);
    ctx.lineTo(x, y + r + 6);
    ctx.stroke();
    ctx.restore();
  }

  private drawCanvasBadge(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    text: string,
    color: string,
  ): void {
    ctx.save();
    ctx.font = '600 10px "Sofia Sans Condensed", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const w = this.measureTextCached(ctx, text) + 10;
    const h = 14;
    ctx.fillStyle = "rgba(12, 11, 10, 0.9)";
    ctx.fillRect(cx - w * 0.5, cy - h * 0.5, w, h);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.strokeRect(cx - w * 0.5, cy - h * 0.5, w, h);
    ctx.fillStyle = color;
    ctx.fillText(text, cx, cy + 0.5);
    ctx.restore();
  }
}
