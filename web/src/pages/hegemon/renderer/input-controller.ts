import { isRegionalSupportUnitType, UNIT_BLUEPRINTS } from "../data/scenario-2024";
import {
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  canEngageAtPoint,
  canLaunchAttackFromHost,
  findNearestBorderDistributionSpline,
  isInConflictZoneAoE,
} from "../engine/conflict";
import { clamp, haversineKm, slerpGeo } from "../engine/geo";
import {
  canLandUnitEnterPoint,
  getCountryAtPoint,
  getEffectiveLandOwnerAtPoint,
  isPointOnLand,
  snapToNearestOcean,
  snapToNearestPermittedLand,
} from "../engine/nav";
import { getTerritoryControllerAt } from "../engine/warfare";
import type {
  CityState,
  GameCommand,
  GameState,
  GeoPoint,
  HudOverlayState,
  MapMode,
  MapViewportRenderer,
  NationId,
  UnitId,
  UnitState,
} from "../engine/types";

export interface MapInputConfig {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: MapViewportRenderer;
  readonly getState: () => GameState;
  readonly getHud: () => HudOverlayState;
  readonly onHudChange: (patch: Partial<HudOverlayState>) => void;
  readonly onCommand: (command: GameCommand) => void;
  readonly onInspectNation?: (nationId: NationId) => void;
  readonly isLobby?: () => boolean;
  /** Optional shared boolean flag allowing UI toolbar to toggle marquee box-select mode for single-button / touch devices. */
  readonly isBoxSelectMode?: () => boolean;
  /** Optional strike Time-on-Target sync state from UnitActionBar. */
  readonly getSynchronizeToT?: () => boolean;
}

function resampleFrontlineSpline(raw: readonly GeoPoint[], targetCount: number): GeoPoint[] {
  if (raw.length <= 2) return [...raw];
  const cumDist: number[] = [0];
  let total = 0;
  for (let i = 1; i < raw.length; i++) {
    total += haversineKm(raw[i - 1], raw[i]);
    cumDist.push(total);
  }
  if (total < 5) return [raw[0], raw[raw.length - 1]];

  const out: GeoPoint[] = [raw[0]];
  let segIdx = 0;
  for (let k = 1; k < targetCount - 1; k++) {
    const want = (k / (targetCount - 1)) * total;
    while (segIdx < cumDist.length - 2 && cumDist[segIdx + 1] < want) {
      segIdx++;
    }
    const segLen = Math.max(0.001, cumDist[segIdx + 1] - cumDist[segIdx]);
    const t = clamp((want - cumDist[segIdx]) / segLen, 0, 1);
    out.push(slerpGeo(raw[segIdx], raw[segIdx + 1], t));
  }
  out.push(raw[raw.length - 1]);
  return out;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.closest("dialog[open]")) return true;
  return false;
}

function nowTimestampMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isAtWarWith(state: GameState, a: NationId, b: NationId): boolean {
  if (!a || !b || a === b) return false;
  return areAtFullWar(state, a, b);
}

export function attachMapInput(config: MapInputConfig): () => void {
  const { canvas, renderer, getState, getHud, onHudChange, onCommand, onInspectNation, isLobby } = config;

  let activeMode: "NONE" | "PAN" | "MARQUEE" | "RIGHT_ORDER" = "NONE";
  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let movedBeyondThreshold = false;
  let spaceHeld = false;

  let frontlineTrail: GeoPoint[] = [];
  let lastClickedUnitId: UnitId | null = null;
  let lastUnitClickMs = 0;

  let pendingHoverGeo: GeoPoint | null = null;
  let hasPendingHoverGeo = false;
  let pendingBorderCheck: { x: number; y: number; unitCount: number } | null = null;
  let pendingClearBorderSpline = false;
  let hoverRafId = 0;
  let hoveredUnitId: UnitId | null = null;

  const heldPanDirs = new Set<"UP" | "DOWN" | "LEFT" | "RIGHT">();
  let keyPanFast = false;
  let keyPanRafId = 0;
  let lastKeyPanMs = 0;

  const stepKeyboardPan = (nowMs: number) => {
    if (heldPanDirs.size === 0 || typeof window === "undefined") {
      keyPanRafId = 0;
      lastKeyPanMs = 0;
      return;
    }
    const dtSec = lastKeyPanMs > 0 ? clamp((nowMs - lastKeyPanMs) / 1000, 0.001, 0.064) : 1 / 60;
    lastKeyPanMs = nowMs;

    let vx = 0;
    let vy = 0;
    if (heldPanDirs.has("UP")) vy += 1;
    if (heldPanDirs.has("DOWN")) vy -= 1;
    if (heldPanDirs.has("LEFT")) vx += 1;
    if (heldPanDirs.has("RIGHT")) vx -= 1;

    if (vx !== 0 || vy !== 0) {
      const mag = Math.hypot(vx, vy);
      const speedPxPerSec = keyPanFast ? 960 : 560;
      renderer.panByPixels((vx / mag) * speedPxPerSec * dtSec, (vy / mag) * speedPxPerSec * dtSec);
    }

    keyPanRafId = window.requestAnimationFrame(stepKeyboardPan);
  };

  const ensureKeyboardPanLoop = () => {
    if (typeof window === "undefined" || keyPanRafId !== 0 || heldPanDirs.size === 0) return;
    lastKeyPanMs = 0;
    keyPanRafId = window.requestAnimationFrame(stepKeyboardPan);
  };

  const clearKeyboardPan = () => {
    heldPanDirs.clear();
    if (keyPanRafId !== 0 && typeof window !== "undefined") {
      window.cancelAnimationFrame(keyPanRafId);
      keyPanRafId = 0;
    }
    lastKeyPanMs = 0;
  };

  const mapKeyToPanDir = (e: KeyboardEvent): "UP" | "DOWN" | "LEFT" | "RIGHT" | null => {
    if (e.code === "KeyW" || e.key === "ArrowUp") return "UP";
    if (e.code === "KeyS" || e.key === "ArrowDown") return "DOWN";
    if (e.code === "KeyA" || e.key === "ArrowLeft") return "LEFT";
    if (e.code === "KeyD" || e.key === "ArrowRight") return "RIGHT";
    return null;
  };

  const setCursor = (mode: "grab" | "grabbing" | "crosshair" | "pointer") => {
    if (mode === "grab") {
      delete canvas.dataset.cursor;
    } else {
      canvas.dataset.cursor = mode;
    }
  };

  const getLocalCoords = (e: PointerEvent | WheelEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const flushHoverUpdate = () => {
    hoverRafId = 0;
    const curHud = getHud();
    const patch: {
      hoveredGeo?: GeoPoint | null;
      hoveredBorderSpline?: readonly GeoPoint[] | null;
    } = {};
    let changed = false;

    if (hasPendingHoverGeo) {
      hasPendingHoverGeo = false;
      if (curHud.hoveredGeo !== pendingHoverGeo) {
        patch.hoveredGeo = pendingHoverGeo;
        changed = true;
      }
    }

    if (pendingBorderCheck) {
      const check = pendingBorderCheck;
      pendingBorderCheck = null;
      pendingClearBorderSpline = false;
      const curState = getState();
      const geo = renderer.screenToGeo(check.x, check.y);
      const borderSpread = geo
        ? findNearestBorderDistributionSpline(
            curState,
            curState.playerNationId,
            geo,
            check.unitCount,
            62,
          )
        : null;
      const nextSpline = borderSpread ? borderSpread.spline : null;
      if ((curHud.hoveredBorderSpline ?? null) !== nextSpline) {
        patch.hoveredBorderSpline = nextSpline;
        changed = true;
      }
    } else if (pendingClearBorderSpline) {
      pendingClearBorderSpline = false;
      if (curHud.hoveredBorderSpline != null) {
        patch.hoveredBorderSpline = null;
        changed = true;
      }
    }

    if (changed) {
      onHudChange(patch);
    }
  };

  const scheduleHoverUpdate = (opts: {
    geo?: GeoPoint | null;
    borderCheck?: { x: number; y: number; unitCount: number } | null;
    clearBorderSpline?: boolean;
  }) => {
    if ("geo" in opts) {
      pendingHoverGeo = opts.geo ?? null;
      hasPendingHoverGeo = true;
    }
    if (opts.borderCheck) {
      pendingBorderCheck = opts.borderCheck;
      pendingClearBorderSpline = false;
    } else if (opts.clearBorderSpline) {
      pendingBorderCheck = null;
      pendingClearBorderSpline = true;
    }

    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      flushHoverUpdate();
      return;
    }
    if (hoverRafId !== 0) return;
    hoverRafId = window.requestAnimationFrame(flushHoverUpdate);
  };

  const showMoveNotice = (text: string, pos: GeoPoint) => {
    onHudChange({
      moveNotice: {
        text,
        pos,
        untilMs: nowTimestampMs() + 1400,
      },
    });
  };

  const cancelActiveTargeting = (): boolean => {
    const hud = getHud();
    if (
      hud.strikeTargeting?.active ||
      hud.cyberTargeting ||
      hud.paradropUnitId ||
      hud.settingSpawnPoint
    ) {
      onHudChange({
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
        settingSpawnPoint: false,
      });
      setCursor("grab");
      return true;
    }
    return false;
  };

  const getSelectedFriendlyUnits = (state: GameState, hud: HudOverlayState): UnitId[] => {
    return hud.selectedUnitIds.filter((id) => {
      const u = state.units[id];
      return Boolean(
        u &&
          u.hp > 0 &&
          u.nationId === state.playerNationId &&
          !isRegionalSupportUnitType(u.type),
      );
    });
  };

  const getSelectedFriendlyGroundUnits = (state: GameState, hud: HudOverlayState): UnitId[] => {
    return hud.selectedUnitIds.filter((id) => {
      const u = state.units[id];
      return Boolean(
        u &&
          u.hp > 0 &&
          u.nationId === state.playerNationId &&
          !isRegionalSupportUnitType(u.type) &&
          UNIT_BLUEPRINTS[u.type].domain === "GROUND",
      );
    });
  };

  const getSelectedFriendlyBorderSpreadUnitCount = (
    state: GameState,
    hud: HudOverlayState,
  ): number => {
    const friendlyIds = getSelectedFriendlyUnits(state, hud);
    if (friendlyIds.length < 2) return 0;
    let movableCount = 0;
    for (let i = 0; i < friendlyIds.length; i++) {
      const u = state.units[friendlyIds[i]];
      if (!u) continue;
      const bp = UNIT_BLUEPRINTS[u.type];
      if (bp.speedKmh <= 0) continue;
      if (bp.domain !== "GROUND" && bp.domain !== "STRATEGIC") return 0;
      movableCount += 1;
    }
    return movableCount >= 2 ? movableCount : 0;
  };

  const findOverlappingCityAtScreen = (
    state: GameState,
    screenX: number,
    screenY: number,
    maxRadiusPx = 20,
  ): { city: CityState; distPx: number; screenX: number; screenY: number } | null => {
    let best: { city: CityState; distPx: number; screenX: number; screenY: number } | null = null;
    let bestDist = maxRadiusPx;
    for (const city of Object.values(state.cities)) {
      const sc = renderer.geoToScreen(city.pos);
      if (!sc || !sc.visible) continue;
      const d = Math.hypot(sc.x - screenX, sc.y - screenY);
      if (d <= bestDist) {
        bestDist = d;
        best = { city, distPx: d, screenX: sc.x, screenY: sc.y };
      }
    }
    return best;
  };

  const handleTargetingClick = (x: number, y: number, shiftKey: boolean): boolean => {
    const hud = getHud();
    const state = getState();
    const geo = renderer.screenToGeo(x, y);
    if (!geo) return false;

    if (hud.settingSpawnPoint) {
      const actorId = state.playerNationId;
      const checkControlled = (pt: GeoPoint): boolean => {
        if (!isPointOnLand(pt)) return false;
        const ctrl = getTerritoryControllerAt(state, pt) ?? getCountryAtPoint(pt);
        return Boolean(
          ctrl && (ctrl === actorId || state.nations[ctrl]?.puppetOf === actorId),
        );
      };

      const snapped = isPointOnLand(geo)
        ? geo
        : snapToNearestPermittedLand(state, actorId, geo, 6)?.point;
      if (!snapped || !checkControlled(snapped)) {
        showMoveNotice("Own territory only", geo);
        return true;
      }

      onCommand({ type: "SET_SPAWN_POINT", pos: snapped });
      onHudChange({ settingSpawnPoint: false });
      setCursor("grab");
      return true;
    }

    if (hud.strikeTargeting?.active) {
      if (shiftKey) {
        onHudChange({
          strikeTargeting: {
            ...hud.strikeTargeting,
            waypoint: geo,
          },
        });
        return true;
      }

      onCommand({
        type: "LAUNCH_STRIKE",
        launcherIds: [],
        target: geo,
        waypoint: hud.strikeTargeting.waypoint,
        salvoSize: hud.strikeTargeting.salvoSize,
        warhead: hud.strikeTargeting.warhead,
        synchronizeToT: config.getSynchronizeToT ? config.getSynchronizeToT() : true,
      });
      onHudChange({ strikeTargeting: null });
      setCursor("grab");
      return true;
    }

    if (hud.cyberTargeting) {
      const hit = renderer.pickAt(state, x, y);
      let targetNationId: NationId | undefined;
      if (hit?.kind === "NATION") targetNationId = hit.id;
      else if (hit?.kind === "CITY") targetNationId = state.cities[hit.id]?.controllerId;
      else if (hit?.kind === "UNIT") targetNationId = state.units[hit.id]?.nationId;

      onCommand({
        type: "CAST_CYBER",
        ability: hud.cyberTargeting,
        target: geo,
        targetNationId,
      });
      onHudChange({ cyberTargeting: null });
      setCursor("grab");
      return true;
    }

    if (hud.paradropUnitId) {
      onCommand({
        type: "PARADROP_UNIT",
        unitId: hud.paradropUnitId,
        target: geo,
      });
      onHudChange({ paradropUnitId: null });
      setCursor("grab");
      return true;
    }

    return false;
  };

  const handleLeftClickPick = (x: number, y: number, shiftKey: boolean) => {
    const state = getState();
    const hud = getHud();
    const hit = renderer.pickAt(state, x, y);

    if (isLobby?.()) {
      let pickedNation: NationId | null = null;
      if (hit?.kind === "NATION") {
        const lobbyGeo = renderer.screenToGeo(x, y);
        pickedNation = (lobbyGeo ? getCountryAtPoint(lobbyGeo) : null) ?? hit.id;
      } else if (hit?.kind === "CITY") pickedNation = state.cities[hit.id]?.countryId ?? null;
      else if (hit?.kind === "UNIT") pickedNation = state.units[hit.id]?.nationId ?? null;

      if (pickedNation && state.nations[pickedNation]) {
        onHudChange({ inspectedNationId: pickedNation });
        onInspectNation?.(pickedNation);
      }
      return;
    }

    if (!hit) {
      const fallbackCity = findOverlappingCityAtScreen(state, x, y, 18);
      if (fallbackCity && !shiftKey) {
        onHudChange({
          selectedCityId: fallbackCity.city.id,
          selectedUnitIds: [],
          selectedChokepointId: null,
          inspectedNationId: fallbackCity.city.controllerId,
          hoveredBorderSpline: null,
        });
        onInspectNation?.(fallbackCity.city.controllerId);
        return;
      }
      if (!shiftKey) {
        onHudChange({
          selectedUnitIds: [],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredBorderSpline: null,
        });
      }
      return;
    }

    if (hit.kind === "UNIT") {
      const unit = state.units[hit.id];
      if (!unit) return;

      const overlappingCity = !shiftKey ? findOverlappingCityAtScreen(state, x, y, 20) : null;
      const selectOverlappingCity = (city: CityState) => {
        lastClickedUnitId = null;
        onHudChange({
          selectedCityId: city.id,
          selectedUnitIds: [],
          selectedChokepointId: null,
          inspectedNationId: city.controllerId,
          hoveredBorderSpline: null,
        });
        onInspectNation?.(city.controllerId);
      };

      let clickedDirectlyOnExposedCityStar = false;
      if (overlappingCity) {
        const unitSc = renderer.geoToScreen(unit.pos);
        if (unitSc) {
          let tokenX = unitSc.x;
          let tokenY = unitSc.y;
          const camZoom = renderer.getCamera().zoom;
          if (
            camZoom >= 2.0 &&
            unit.waypoints.length === 0 &&
            UNIT_BLUEPRINTS[unit.type].domain !== "NAVAL" &&
            Math.hypot(unitSc.x - overlappingCity.screenX, unitSc.y - overlappingCity.screenY) <= 14
          ) {
            tokenX += 10;
            tokenY -= 9;
          }
          const tokenDist = Math.hypot(tokenX - x, tokenY - y);
          clickedDirectlyOnExposedCityStar =
            overlappingCity.distPx <= 11 && tokenDist > 11;
        }
      }

      if (unit.nationId !== state.playerNationId) {
        if (
          overlappingCity &&
          (clickedDirectlyOnExposedCityStar ||
            (hud.inspectedNationId === unit.nationId &&
              hud.selectedCityId !== overlappingCity.city.id))
        ) {
          selectOverlappingCity(overlappingCity.city);
          return;
        }
        onHudChange({
          inspectedNationId: unit.nationId,
          selectedUnitIds: [],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredBorderSpline: null,
        });
        onInspectNation?.(unit.nationId);
        return;
      }

      const now = nowTimestampMs();
      const isDoubleClick = lastClickedUnitId === unit.id && now - lastUnitClickMs < 320;
      lastClickedUnitId = unit.id;
      lastUnitClickMs = now;

      if (isDoubleClick) {
        const nearbySameType = Object.values(state.units)
          .filter(
            (u) =>
              u.hp > 0 &&
              !isRegionalSupportUnitType(u.type) &&
              u.nationId === state.playerNationId &&
              u.type === unit.type &&
              haversineKm(unit.pos, u.pos) <= 1250,
          )
          .map((u) => u.id);
        const nextIds = shiftKey
          ? Array.from(new Set([...hud.selectedUnitIds, ...nearbySameType]))
          : nearbySameType;
        onHudChange({
          selectedUnitIds: nextIds,
          selectedCityId: null,
          selectedChokepointId: null,
          ...(nextIds.length < 2 ? { hoveredBorderSpline: null } : {}),
        });
        return;
      }

      if (!shiftKey && overlappingCity) {
        const unitAlreadySelected =
          (hud.selectedUnitIds.length === 1 &&
            hud.selectedUnitIds[0] === unit.id &&
            !hud.selectedCityId) ||
          (hud.selectedCityId !== overlappingCity.city.id &&
            hud.selectedUnitIds.includes(unit.id));
        if (clickedDirectlyOnExposedCityStar || unitAlreadySelected) {
          selectOverlappingCity(overlappingCity.city);
          return;
        }
      }

      if (shiftKey) {
        const exists = hud.selectedUnitIds.includes(unit.id);
        const nextIds = exists
          ? hud.selectedUnitIds.filter((id) => id !== unit.id)
          : [...hud.selectedUnitIds, unit.id];
        onHudChange({
          selectedUnitIds: nextIds,
          selectedCityId: null,
          selectedChokepointId: null,
          ...(nextIds.length < 2 ? { hoveredBorderSpline: null } : {}),
        });
      } else {
        onHudChange({
          selectedUnitIds: [unit.id],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredBorderSpline: null,
        });
      }
      return;
    }

    if (hit.kind === "CITY") {
      const city = state.cities[hit.id];
      if (!city) return;
      onHudChange({
        selectedCityId: city.id,
        selectedUnitIds: [],
        selectedChokepointId: null,
        inspectedNationId: city.controllerId,
        hoveredBorderSpline: null,
      });
      onInspectNation?.(city.controllerId);
      return;
    }

    if (hit.kind === "CHOKEPOINT") {
      onHudChange({
        selectedChokepointId: hit.id,
        selectedUnitIds: [],
        selectedCityId: null,
        hoveredBorderSpline: null,
      });
      return;
    }

    if (hit.kind === "NATION") {
      onHudChange({
        inspectedNationId: hit.id,
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredBorderSpline: null,
      });
      onInspectNation?.(hit.id);
    }
  };

  const handleRightClickOrder = (x: number, y: number) => {
    if (isLobby?.()) return;
    if (cancelActiveTargeting()) return;

    const state = getState();
    const hud = getHud();
    const friendlyIds = getSelectedFriendlyUnits(state, hud);
    if (friendlyIds.length === 0) return;

    const geo = renderer.screenToGeo(x, y);
    if (!geo) return;

    const movableUnits = friendlyIds
      .map((id) => state.units[id])
      .filter((u): u is UnitState => Boolean(u && UNIT_BLUEPRINTS[u.type].speedKmh > 0));
    if (movableUnits.length === 0) {
      showMoveNotice("Static site", geo);
      return;
    }

    const allNaval = movableUnits.every((u) => UNIT_BLUEPRINTS[u.type].domain === "NAVAL");
    const allAir = movableUnits.every((u) => UNIT_BLUEPRINTS[u.type].domain === "AIR");
    const hasLandOrStrategic = movableUnits.some((u) => {
      const dom = UNIT_BLUEPRINTS[u.type].domain;
      return dom === "GROUND" || dom === "STRATEGIC";
    });
    const allLandOrStrategic = movableUnits.every((u) => {
      const dom = UNIT_BLUEPRINTS[u.type].domain;
      return dom === "GROUND" || dom === "STRATEGIC";
    });

    const hit = renderer.pickAt(state, x, y);
    const pickedCity = hit?.kind === "CITY" ? state.cities[hit.id] : undefined;
    const pickedUnit = hit?.kind === "UNIT" ? state.units[hit.id] : undefined;
    const targetGeo = pickedUnit?.pos ?? pickedCity?.pos ?? geo;

    // Non-Combatant Ally Sanctuary Check: block launching attacks against an enemy from an ally not in the conflict!
    const targetEnemyOwner: NationId | null = pickedUnit && pickedUnit.nationId !== state.playerNationId
      ? pickedUnit.nationId
      : pickedCity && pickedCity.controllerId !== state.playerNationId
        ? pickedCity.controllerId
        : getEffectiveLandOwnerAtPoint(state, targetGeo);

    if (
      targetEnemyOwner &&
      targetEnemyOwner !== state.playerNationId &&
      areHostileOrAtWar(state, state.playerNationId, targetEnemyOwner)
    ) {
      let nonCombatantAllyHost: NationId | null = null;
      let anyLegalAttacker = false;
      for (const u of movableUnits) {
        if (u.atSea || UNIT_BLUEPRINTS[u.type].domain === "NAVAL") {
          anyLegalAttacker = true;
          continue;
        }
        const host = getEffectiveLandOwnerAtPoint(state, u.pos);
        if (canLaunchAttackFromHost(state, state.playerNationId, host, targetEnemyOwner)) {
          anyLegalAttacker = true;
        } else if (host) {
          nonCombatantAllyHost = host;
        }
      }
      if (!anyLegalAttacker && nonCombatantAllyHost) {
        const allyName = state.nations[nonCombatantAllyHost]?.name ?? nonCombatantAllyHost;
        showMoveNotice(
          `Cannot attack from non-combatant ${allyName} — Call Ally to War`,
          targetGeo,
        );
        return;
      }
    }

    if (allLandOrStrategic && movableUnits.length >= 2 && !pickedUnit && !pickedCity) {
      const borderSpread = findNearestBorderDistributionSpline(
        state,
        state.playerNationId,
        geo,
        movableUnits.length,
        62,
      );
      if (borderSpread) {
        const borderPosture: "FRONTLINE" | "MOVE" = areHostileOrAtWar(
          state,
          state.playerNationId,
          borderSpread.neighborId,
        )
          ? "FRONTLINE"
          : "MOVE";
        onCommand({
          type: "MOVE_UNITS",
          unitIds: friendlyIds,
          waypoints: [borderSpread.spline[Math.floor(borderSpread.spline.length / 2)]],
          frontlineSpline: borderSpread.spline,
          posture: borderPosture,
        });
        showMoveNotice(
          `Covering ${state.nations[borderSpread.neighborId]?.name ?? borderSpread.neighborId} border`,
          geo,
        );
        return;
      }
    }

    const canDirectlyEngagePickedUnit = Boolean(
      pickedUnit &&
        pickedUnit.nationId !== state.playerNationId &&
        (canEngageAtPoint(state, state.playerNationId, pickedUnit.nationId, pickedUnit.pos) ||
          Boolean(
            pickedUnit.isInsurgent &&
              state.nations[state.playerNationId]?.occupations[pickedUnit.nationId],
          )),
    );

    if (allAir) {
      const destCountry = pickedCity
        ? pickedCity.countryId
        : getCountryAtPoint(targetGeo);
      if (destCountry !== null) {
        const effectiveOwner =
          getEffectiveLandOwnerAtPoint(state, targetGeo, destCountry) ?? destCountry;
        if (
          !canDirectlyEngagePickedUnit &&
          !canLandUnitEnterPoint(state, state.playerNationId, targetGeo, destCountry)
        ) {
          const inHostilities = areInHostilities(state, state.playerNationId, effectiveOwner);
          showMoveNotice(
            inHostilities
              ? "Border conflict zone only — escalate to Total War"
              : "At peace — declare war first",
            targetGeo,
          );
          return;
        }
      } else if (!isPointOnLand(targetGeo) && !canDirectlyEngagePickedUnit) {
        const nearFriendlyShip = Object.values(state.units).some(
          (u) =>
            u.hp > 0 &&
            u.type === "CARRIER_GROUP" &&
            (u.nationId === state.playerNationId ||
              state.nations[state.playerNationId]?.relations[u.nationId]?.stance === "ALLY") &&
            haversineKm(targetGeo, u.pos) <= 60,
        );
        if (!nearFriendlyShip) {
          showMoveNotice("Base on land or Ship", targetGeo);
          return;
        }
      }
    } else if (hasLandOrStrategic) {
      if (allLandOrStrategic && !pickedCity && !isPointOnLand(targetGeo)) {
        showMoveNotice("Land only", targetGeo);
        return;
      }

      const destCountry: NationId | null = pickedCity
        ? pickedCity.countryId
        : getCountryAtPoint(targetGeo);

      if (allLandOrStrategic && !destCountry && !pickedCity) {
        showMoveNotice("Land only", targetGeo);
        return;
      }

      if (
        (destCountry || pickedCity) &&
        !canLandUnitEnterPoint(state, state.playerNationId, targetGeo, destCountry)
      ) {
        const isHostileInsurgent = Boolean(
          pickedUnit?.isInsurgent &&
            state.nations[state.playerNationId]?.occupations[pickedUnit.nationId],
        );
        if (!isHostileInsurgent) {
          const checkOwner =
            destCountry ??
            getEffectiveLandOwnerAtPoint(state, targetGeo, destCountry) ??
            pickedCity?.controllerId;
          const inHostilities = Boolean(
            checkOwner && areInHostilities(state, state.playerNationId, checkOwner),
          );
          showMoveNotice(
            inHostilities
              ? "Border conflict only — Declare War to push deep"
              : "At peace — declare war first",
            targetGeo,
          );
          if (allLandOrStrategic) {
            return;
          }
        }
      }
    } else if (allNaval) {
      if (isPointOnLand(targetGeo)) {
        const offshore = snapToNearestOcean(targetGeo, 10);
        if (!offshore || haversineKm(targetGeo, offshore) > 400) {
          showMoveNotice("Ships stay at sea", targetGeo);
          return;
        }
      }
    }

    if (pickedUnit && pickedUnit.nationId !== state.playerNationId) {
      const player = state.nations[state.playerNationId];
      const hostileUnit =
        canEngageAtPoint(state, state.playerNationId, pickedUnit.nationId, pickedUnit.pos) ||
        Boolean(pickedUnit.isInsurgent && player?.occupations[pickedUnit.nationId]);
      if (!hostileUnit) {
        const inHostilities = areInHostilities(state, state.playerNationId, pickedUnit.nationId);
        showMoveNotice(
          inHostilities
            ? allLandOrStrategic
              ? "Border conflict zone only — escalate to Total War"
              : "Conflict zone only — escalate to Total War"
            : "At peace — declare war first",
          pickedUnit.pos,
        );
        return;
      }
      onCommand({
        type: "MOVE_UNITS",
        unitIds: friendlyIds,
        waypoints: [pickedUnit.pos],
        posture: "ATTACK",
        targetUnitId: pickedUnit.id,
      });
      return;
    }

    if (pickedCity && pickedCity.controllerId !== state.playerNationId) {
      const canAttackCity =
        isAtWarWith(state, state.playerNationId, pickedCity.controllerId) ||
        canEngageAtPoint(state, state.playerNationId, pickedCity.controllerId, pickedCity.pos);
      if (!canAttackCity && !allNaval) {
        const inHostilities = areInHostilities(
          state,
          state.playerNationId,
          pickedCity.controllerId,
        );
        showMoveNotice(
          inHostilities
            ? "Border conflict zone only — escalate to Total War"
            : "At peace — declare war first",
          pickedCity.pos,
        );
        return;
      }
      onCommand({
        type: "MOVE_UNITS",
        unitIds: friendlyIds,
        waypoints: [pickedCity.pos],
        posture: canAttackCity ? "ATTACK" : "MOVE",
        targetCityId: canAttackCity ? pickedCity.id : undefined,
      });
      return;
    }

    let posture: "MOVE" | "ATTACK" = "MOVE";
    const baseDestNation = hit?.kind === "NATION" ? hit.id : getCountryAtPoint(geo);
    const destNation =
      getEffectiveLandOwnerAtPoint(state, geo, baseDestNation) ?? baseDestNation;
    if (destNation && destNation !== state.playerNationId) {
      if (
        isAtWarWith(state, state.playerNationId, destNation) ||
        (areInHostilities(state, state.playerNationId, destNation) &&
          isInConflictZoneAoE(state, state.playerNationId, destNation, geo))
      ) {
        posture = "ATTACK";
      }
    }

    const finalMoveDest =
      allAir &&
      pickedUnit &&
      pickedUnit.type === "CARRIER_GROUP" &&
      pickedUnit.nationId === state.playerNationId
        ? pickedUnit.pos
        : geo;

    onCommand({
      type: "MOVE_UNITS",
      unitIds: friendlyIds,
      waypoints: [finalMoveDest],
      posture,
    });
  };

  const onPointerDown = (e: PointerEvent) => {
    if (pointerId !== null) return;
    const { x, y } = getLocalCoords(e);
    const hud = getHud();
    const state = getState();

    pointerId = e.pointerId;
    startX = x;
    startY = y;
    lastX = x;
    lastY = y;
    movedBeyondThreshold = false;

    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }

    // Middle mouse button or Space/Alt + Left always pans
    if (e.button === 1 || (e.button === 0 && (spaceHeld || e.altKey))) {
      activeMode = "PAN";
      setCursor("grabbing");
      return;
    }

    // Right button: cancel targeting, pan when 0 friendly units selected (or in lobby), or move/frontline-push
    if (e.button === 2) {
      if (
        hud.strikeTargeting?.active ||
        hud.cyberTargeting ||
        hud.paradropUnitId ||
        hud.settingSpawnPoint
      ) {
        cancelActiveTargeting();
        activeMode = "NONE";
        return;
      }

      const friendlyIds = getSelectedFriendlyUnits(state, hud);
      if (friendlyIds.length === 0 || isLobby?.()) {
        activeMode = "PAN";
        setCursor("grabbing");
        return;
      }

      activeMode = "RIGHT_ORDER";
      const startGeo = renderer.screenToGeo(x, y);
      frontlineTrail = startGeo ? [startGeo] : [];
      return;
    }

    // Left button: in campaign play, plain Left-Drag always draws marquee box-selection; in Lobby, Left-Drag pans
    if (e.button === 0) {
      if (
        hud.strikeTargeting?.active ||
        hud.cyberTargeting ||
        hud.paradropUnitId ||
        hud.settingSpawnPoint
      ) {
        activeMode = "NONE";
        return;
      }

      if (!isLobby?.()) {
        activeMode = "MARQUEE";
        return;
      }

      activeMode = "PAN";
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    const { x, y } = getLocalCoords(e);
    const hud = getHud();
    const isTargeting = Boolean(
      hud.strikeTargeting?.active ||
        hud.cyberTargeting ||
        hud.paradropUnitId ||
        hud.settingSpawnPoint,
    );

    if (isTargeting) {
      setCursor("crosshair");
      scheduleHoverUpdate({ geo: renderer.screenToGeo(x, y), clearBorderSpline: true });
    } else if (pointerId === null && activeMode === "NONE") {
      const state = getState();
      const hit = renderer.pickAt(state, x, y, false);
      const nextUnitId = hit?.kind === "UNIT" ? hit.id : null;
      setCursor(hit?.kind === "UNIT" || hit?.kind === "CITY" || hit?.kind === "CHOKEPOINT" ? "pointer" : "grab");

      const borderUnitCount =
        !isLobby?.() && hit?.kind !== "UNIT" && hit?.kind !== "CITY"
          ? getSelectedFriendlyBorderSpreadUnitCount(state, hud)
          : 0;

      if (nextUnitId !== hoveredUnitId) {
        hoveredUnitId = nextUnitId;
        const unitPos = nextUnitId ? state.units[nextUnitId]?.pos ?? null : null;
        if (borderUnitCount >= 2) {
          scheduleHoverUpdate({
            geo: unitPos,
            borderCheck: { x, y, unitCount: borderUnitCount },
          });
        } else {
          scheduleHoverUpdate({ geo: unitPos, clearBorderSpline: true });
        }
      } else if (borderUnitCount >= 2) {
        scheduleHoverUpdate({
          borderCheck: { x, y, unitCount: borderUnitCount },
        });
      } else if (hud.hoveredBorderSpline != null || pendingBorderCheck !== null) {
        scheduleHoverUpdate({ clearBorderSpline: true });
      }
    }

    if (pointerId !== e.pointerId) {
      return;
    }

    const distFromStart = Math.hypot(x - startX, y - startY);
    if (distFromStart >= 5) {
      movedBeyondThreshold = true;
    }

    if (activeMode === "PAN") {
      if (movedBeyondThreshold) {
        setCursor("grabbing");
        renderer.panByPixels(x - lastX, y - lastY);
      }
    } else if (activeMode === "MARQUEE") {
      if (movedBeyondThreshold) {
        setCursor("crosshair");
        onHudChange({ marqueeRect: { x0: startX, y0: startY, x1: x, y1: y } });
      }
    } else if (activeMode === "RIGHT_ORDER") {
      const state = getState();
      const groundIds = getSelectedFriendlyGroundUnits(state, hud);
      if (groundIds.length >= 2 && distFromStart >= 14) {
        const geo = renderer.screenToGeo(x, y);
        if (geo) {
          const prev = frontlineTrail[frontlineTrail.length - 1];
          if (!prev || haversineKm(prev, geo) >= 18) {
            frontlineTrail.push(geo);
            onHudChange({
              frontlineDrawPoints: [...frontlineTrail],
              hoveredBorderSpline: null,
            });
          }
        }
      }
    }

    lastX = x;
    lastY = y;
  };

  const onPointerUp = (e: PointerEvent) => {
    if (pointerId !== e.pointerId) return;
    const { x, y } = getLocalCoords(e);
    const state = getState();
    const hud = getHud();

    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }

    const mode = activeMode;
    const dragged = movedBeyondThreshold;
    activeMode = "NONE";
    pointerId = null;

    if (e.button === 0) {
      if (mode === "MARQUEE") {
        if (dragged) {
          const boxedIds = renderer.queryUnitsInScreenRect(state, startX, startY, x, y);
          const merged = e.shiftKey
            ? Array.from(new Set([...hud.selectedUnitIds, ...boxedIds]))
            : boxedIds;
          onHudChange({
            marqueeRect: null,
            selectedUnitIds: merged,
            selectedCityId: null,
            selectedChokepointId: null,
            ...(merged.length < 2 ? { hoveredBorderSpline: null } : {}),
          });
        } else {
          onHudChange({ marqueeRect: null });
          handleLeftClickPick(x, y, e.shiftKey);
        }
      } else if (!dragged) {
        if (!handleTargetingClick(x, y, e.shiftKey)) {
          handleLeftClickPick(x, y, e.shiftKey);
        }
      }
    } else if (e.button === 2 && mode === "RIGHT_ORDER") {
      const groundIds = getSelectedFriendlyGroundUnits(state, hud);
      if (groundIds.length >= 2 && frontlineTrail.length >= 2 && Math.hypot(x - startX, y - startY) >= 14) {
        const spline = resampleFrontlineSpline(frontlineTrail, Math.max(8, groundIds.length * 3));
        const midPt = spline[Math.floor(spline.length / 2)];
        const landPts = spline.filter((pt) => isPointOnLand(pt));
        if (landPts.length === 0) {
          showMoveNotice("Land only", midPt);
        } else if (
          landPts.every((pt) => !canLandUnitEnterPoint(state, state.playerNationId, pt))
        ) {
          const midBaseCountry = getCountryAtPoint(midPt);
          const midOwner =
            midBaseCountry ?? getEffectiveLandOwnerAtPoint(state, midPt, midBaseCountry);
          const inHostilities = Boolean(
            midOwner && areInHostilities(state, state.playerNationId, midOwner),
          );
          showMoveNotice(
            inHostilities
              ? "Border conflict only — Declare War to push deep"
              : "At peace — declare war first",
            midPt,
          );
        } else {
          onCommand({
            type: "MOVE_UNITS",
            unitIds: groundIds,
            waypoints: [midPt],
            posture: "FRONTLINE",
            frontlineSpline: spline,
          });
        }
      } else {
        handleRightClickOrder(x, y);
      }
      frontlineTrail = [];
      onHudChange({ frontlineDrawPoints: null });
    }

    const nextHud = getHud();
    setCursor(
      nextHud.strikeTargeting?.active || nextHud.cyberTargeting || nextHud.paradropUnitId
        ? "crosshair"
        : "grab",
    );
  };

  const onPointerCancel = (e: PointerEvent) => {
    if (pointerId !== e.pointerId) return;
    pointerId = null;
    activeMode = "NONE";
    frontlineTrail = [];
    onHudChange({ marqueeRect: null, frontlineDrawPoints: null });
    setCursor("grab");
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const { x, y } = getLocalCoords(e);
    const delta = clamp(e.deltaY, -180, 180);
    const factor = Math.exp(-delta * 0.00145);
    renderer.zoomBy(factor, x, y);
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isEditableElement(e.target)) return;

    if (e.code === "Space") {
      spaceHeld = true;
    }

    // WASD & Arrow Keys smooth map panning
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const panDir = mapKeyToPanDir(e);
      if (panDir) {
        const isArrow = e.key.startsWith("Arrow");
        const inCompositeWidget =
          isArrow &&
          typeof HTMLElement !== "undefined" &&
          e.target instanceof HTMLElement &&
          Boolean(
            e.target.closest(
              '[role="tablist"], [role="toolbar"], [role="radiogroup"], button, a',
            ),
          );
        if (!inCompositeWidget) {
          e.preventDefault();
          keyPanFast = e.shiftKey;
          heldPanDirs.add(panDir);
          ensureKeyboardPanLoop();
          return;
        }
      }
    }

    if (e.key === "Escape") {
      if (cancelActiveTargeting()) {
        e.preventDefault();
        return;
      }
      const hud = getHud();
      if (hud.selectedUnitIds.length > 0 || hud.selectedCityId || hud.selectedChokepointId) {
        onHudChange({
          selectedUnitIds: [],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredBorderSpline: null,
        });
        e.preventDefault();
      }
      return;
    }

    // Map modes. F5 is left alone because it reloads the page.
    const modeMap: Record<string, MapMode> = {
      F1: "POLITICAL",
      F2: "DIPLOMATIC",
      F3: "SUPPLY",
      F4: "STRATCOM",
      F6: "RESISTANCE",
      F7: "RESOURCES",
    };
    if (modeMap[e.key]) {
      e.preventDefault();
      onHudChange({ mapMode: modeMap[e.key] });
      return;
    }

    // Keyboard zoom (+ / -)
    if (e.key === "=" || e.key === "+") {
      renderer.zoomBy(1.25);
    } else if (e.key === "-" || e.key === "_") {
      renderer.zoomBy(0.8);
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (e.code === "Space") {
      spaceHeld = false;
    }
    keyPanFast = e.shiftKey;
    const panDir = mapKeyToPanDir(e);
    if (panDir) {
      heldPanDirs.delete(panDir);
      if (heldPanDirs.size === 0) {
        clearKeyboardPan();
      }
    }
  };

  const onWindowBlur = () => {
    spaceHeld = false;
    clearKeyboardPan();
  };

  const onPointerLeave = () => {
    const hud = getHud();
    if (
      hoveredUnitId !== null ||
      hud.hoveredBorderSpline != null ||
      pendingBorderCheck !== null
    ) {
      hoveredUnitId = null;
      scheduleHoverUpdate({ geo: null, clearBorderSpline: true });
    }
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("contextmenu", onContextMenu);
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
  }

  return () => {
    if (hoverRafId !== 0 && typeof window !== "undefined") {
      window.cancelAnimationFrame(hoverRafId);
    }
    clearKeyboardPan();
    canvas.removeEventListener("pointerdown", onPointerDown);
    canvas.removeEventListener("pointermove", onPointerMove);
    canvas.removeEventListener("pointerup", onPointerUp);
    canvas.removeEventListener("pointercancel", onPointerCancel);
    canvas.removeEventListener("pointerleave", onPointerLeave);
    canvas.removeEventListener("wheel", onWheel);
    canvas.removeEventListener("contextmenu", onContextMenu);
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    }
  };
}
