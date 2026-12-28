import { X } from "lucide-react";

import {
  isRegionalSupportUnitType,
  UNIT_BLUEPRINTS,
} from "../data/scenario-2024";
import {
  countWarshipsInChokepointAoE,
  getChokepointAoERadiusKm,
  isNationDisruptingChokepoint,
} from "../engine/conflict";
import { getSiteResistance, isOccupiedSite } from "../engine/occupation";
import type {
  CityId,
  GameCommand,
  GameState,
  GeoPoint,
  HudOverlayState,
  NationId,
  UnitId,
  UnitState,
  UnitType,
} from "../engine/types";
import { UnitGlyph } from "./unit-glyph";

export interface UnitActionBarProps {
  readonly state: GameState;
  readonly hud: HudOverlayState;
  readonly deployCityId?: CityId | null;
  readonly onDeployCityChange?: (cityId: CityId | null) => void;
  readonly synchronizeToT?: boolean;
  readonly onSynchronizeToTChange?: (sync: boolean) => void;
  readonly onHudChange: (patch: Partial<HudOverlayState>) => void;
  readonly onCommand: (command: GameCommand) => void;
  readonly onInspectNation?: (nationId: NationId) => void;
  readonly estimateInterceptPct?: (
    state: GameState,
    target: GeoPoint | null,
    salvoSize: number,
    launcherIds: readonly UnitId[],
  ) => number;
}

const SELECTION_DISPLAY_NAME: Readonly<Record<UnitType, string>> = {
  MECH_ARMOR: "Tank",
  SPEC_OPS: "Infantry",
  CARRIER_GROUP: "Ship",
  MISSILE_SUB: "Sub",
  STRIKE_WING: "Jet",
  DRONE_SWARM: "Drone",
  MISSILE_COMPLEX: "SRBM",
  SAM_ABM: "SAM Site",
  OTH_RADAR: "Radar",
};

function isAutoFireUnitType(type: UnitType): boolean {
  return (
    type === "MISSILE_COMPLEX" ||
    type === "DRONE_SWARM" ||
    type === "STRIKE_WING" ||
    type === "SAM_ABM"
  );
}

function groupUnitsByType(units: readonly UnitState[]): Array<[UnitType, UnitState[]]> {
  const counts = new Map<UnitType, UnitState[]>();
  for (const u of units) {
    const list = counts.get(u.type);
    if (list) list.push(u);
    else counts.set(u.type, [u]);
  }
  return Array.from(counts.entries());
}

export function UnitActionBar({
  state,
  hud,
  onHudChange,
  onCommand,
}: UnitActionBarProps) {
  const player = state.nations[state.playerNationId];

  const friendlyUnits = hud.selectedUnitIds
    .map((id) => state.units[id])
    .filter((u): u is UnitState =>
      Boolean(
        u &&
          u.hp > 0 &&
          u.nationId === player?.id &&
          !isRegionalSupportUnitType(u.type),
      ),
    );

  const groupedUnits = groupUnitsByType(friendlyUnits);

  const selectedCity = hud.selectedCityId ? state.cities[hud.selectedCityId] : null;
  const selectedChokepoint = hud.selectedChokepointId
    ? state.chokepoints[hud.selectedChokepointId]
    : null;
  const hasActiveTargeting = Boolean(
    hud.strikeTargeting?.active ||
      hud.cyberTargeting ||
      hud.paradropUnitId ||
      hud.settingSpawnPoint,
  );

  if (!player) return null;

  const hasBorderSplineHint = Boolean(
    hud.hoveredBorderSpline && hud.hoveredBorderSpline.length >= 2,
  );

  if (
    friendlyUnits.length === 0 &&
    !selectedCity &&
    !selectedChokepoint &&
    !hasActiveTargeting
  ) {
    return (
      <div className="heg-idle-hint" aria-hidden="true">
        {hasBorderSplineHint
          ? "Right-click highlighted border to spread selected units along it"
          : "Drag select · Right-click push · Right-drag / WASD pan"}
      </div>
    );
  }

  const clearSelection = () => {
    onHudChange({
      selectedUnitIds: [],
      selectedCityId: null,
      selectedChokepointId: null,
      strikeTargeting: null,
      cyberTargeting: null,
      paradropUnitId: null,
      settingSpawnPoint: false,
    });
  };

  const autoFireUnits = friendlyUnits.filter((u) => isAutoFireUnitType(u.type));
  const isHoldingFire =
    autoFireUnits.length > 0 && autoFireUnits.every((u) => u.emcon);

  const allRadar =
    friendlyUnits.length > 0 && friendlyUnits.every((u) => u.type === "OTH_RADAR");
  const allSam =
    friendlyUnits.length > 0 && friendlyUnits.every((u) => u.type === "SAM_ABM");
  const allAutoStrike =
    friendlyUnits.length > 0 &&
    friendlyUnits.every(
      (u) =>
        u.type === "MISSILE_COMPLEX" ||
        u.type === "STRIKE_WING" ||
        u.type === "DRONE_SWARM",
    );
  const allNaval =
    friendlyUnits.length > 0 &&
    friendlyUnits.every((u) => UNIT_BLUEPRINTS[u.type].domain === "NAVAL");

  const statusHint = hasBorderSplineHint
    ? "Right-click highlighted border to spread selected units along it"
    : friendlyUnits.some((u) => u.isExhausted)
      ? "Exhausted · Needs rest away from the enemy · Follows your orders"
      : allRadar
        ? "Crawls slowly · Offline while moving · Boosts SAMs when parked"
        : allSam
          ? "Short 260km radar · Pair with Radar dish for 620km defense"
          : allAutoStrike
            ? "Auto-fires on detected enemies in range"
            : allNaval
              ? "Right-click ocean · Auto-fires & projects defense in range"
              : "Drag select · Right-click push · Right-drag frontline";

  const targetingCaption = hud.settingSpawnPoint
    ? "⚑ Click your territory on the map to set Unit Spawn Point · Esc cancel"
    : hud.strikeTargeting?.warhead === "NUCLEAR"
      ? "☢ Click nuclear target on map · Esc cancel"
      : hud.cyberTargeting === "SAT_RECON"
        ? "⚡ Click sector for Orbital Recon · Esc cancel"
        : hud.cyberTargeting === "GPS_JAM"
          ? "⚡ Click war enemy sector to Jam GPS · Esc cancel"
          : hud.cyberTargeting === "CYBER_BLACKOUT"
            ? "⚡ Click war enemy sector for Grid Blackout · Esc cancel"
            : "Click target on map · Esc cancel";

  // Strictly require cash in Funds — disable city upgrades whenever treasuryB < costB!
  const cannotAfford = (costB: number) => player.treasuryB < costB;

  return (
    <aside className="heg-action-bar" aria-label="Selection controls">
      {hasActiveTargeting ? (
        <div className="heg-action-row">
          <span className="heg-action-caption">{targetingCaption}</span>
          <button
            type="button"
            className="heg-btn"
            onClick={() =>
              onHudChange({
                strikeTargeting: null,
                cyberTargeting: null,
                paradropUnitId: null,
                settingSpawnPoint: false,
              })
            }
          >
            Cancel
          </button>
        </div>
      ) : friendlyUnits.length > 0 ? (
        <div className="heg-action-row">
          <div className="heg-roster-strip">
            {groupedUnits.map(([type, list]) => (
              <button
                key={type}
                type="button"
                className="heg-unit-chip"
                title={
                  groupedUnits.length > 1
                    ? `Keep only ${SELECTION_DISPLAY_NAME[type]}s`
                    : `${list.length}× ${SELECTION_DISPLAY_NAME[type]} selected`
                }
                onClick={() =>
                  onHudChange({
                    selectedUnitIds: list.map((u) => u.id),
                  })
                }
              >
                <UnitGlyph type={type} size={17} />
                <span>
                  {list.length}× {SELECTION_DISPLAY_NAME[type]}
                </span>
              </button>
            ))}
          </div>

          <div className="heg-strike-controls">
            {autoFireUnits.length > 0 && (
              <button
                type="button"
                className="heg-btn heg-autofire-pill"
                data-mode={isHoldingFire ? "hold" : "auto"}
                aria-label={
                  isHoldingFire
                    ? "Hold Fire active — switch to Auto-Fire"
                    : "Auto-Fire active — switch to Hold Fire"
                }
                onClick={() =>
                  onCommand({
                    type: "TOGGLE_UNIT_MODE",
                    unitIds: autoFireUnits.map((u) => u.id),
                    emcon: !isHoldingFire,
                  })
                }
              >
                {isHoldingFire ? "Hold Fire" : "Auto-Fire"}
              </button>
            )}

            <span
              className="heg-action-caption"
              data-highlight={hasBorderSplineHint || undefined}
            >
              {statusHint}
            </span>

            <button
              type="button"
              className="heg-btn heg-icon-close"
              aria-label="Clear selection"
              onClick={clearSelection}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : selectedCity ? (
        <div className="heg-action-row">
          <div className="heg-city-summary">
            <strong className="heg-city-title">{selectedCity.name}</strong>
            <span className="heg-city-owner">
              {state.nations[selectedCity.controllerId]?.name ?? selectedCity.controllerId}
            </span>
            <span className="heg-city-dot" aria-hidden="true">
              ·
            </span>
            <span className="heg-city-stat">VP {selectedCity.vp}</span>
            <span className="heg-city-dot" aria-hidden="true">
              ·
            </span>
            <span className="heg-city-stat">
              GDP ${(selectedCity.baseGdpB * selectedCity.infraLevel).toFixed(0)}B
            </span>
            {selectedCity.baseResources.ENG > 0 && (
              <span className="heg-badge" data-tone="warning">
                Oil {Math.round(selectedCity.baseResources.ENG)}
              </span>
            )}
            {selectedCity.baseResources.CHIP > 0 && (
              <span className="heg-badge" data-tone="teal">
                Chips {Math.round(selectedCity.baseResources.CHIP)}
              </span>
            )}
            {isOccupiedSite(state, selectedCity) && (
              <span className="heg-badge" data-tone="warning">
                Resistance {Math.round(getSiteResistance(state, selectedCity))}%
              </span>
            )}
            {(selectedCity.fortLevel ?? 0) > 0 && (
              <span className="heg-badge" data-tone="positive">
                Fort Lv.{selectedCity.fortLevel}
              </span>
            )}
          </div>

          <div className="heg-strike-controls">
            {selectedCity.controllerId === player.id && (
              <>
                <button
                  type="button"
                  className="heg-btn"
                  aria-disabled={
                    selectedCity.infraLevel >= 2.4 || cannotAfford(20) || undefined
                  }
                  onClick={() => {
                    if (selectedCity.infraLevel >= 2.4 || cannotAfford(20)) return;
                    onCommand({
                      type: "BUILD_CITY_INFRA",
                      cityId: selectedCity.id,
                      kind: "INFRA",
                    });
                  }}
                >
                  + Industry ($20B)
                </button>

                <button
                  type="button"
                  className="heg-btn"
                  aria-disabled={cannotAfford(18) || undefined}
                  onClick={() => {
                    if (cannotAfford(18)) return;
                    onCommand({
                      type: "BUILD_CITY_INFRA",
                      cityId: selectedCity.id,
                      kind: "ENERGY_HUB",
                    });
                  }}
                >
                  + Oil Hub ($18B)
                </button>

                <button
                  type="button"
                  className="heg-btn"
                  aria-disabled={cannotAfford(30) || undefined}
                  onClick={() => {
                    if (cannotAfford(30)) return;
                    onCommand({
                      type: "BUILD_CITY_INFRA",
                      cityId: selectedCity.id,
                      kind: "CHIP_FAB",
                    });
                  }}
                >
                  + Chip Fab ($30B)
                </button>

                <button
                  type="button"
                  className="heg-btn"
                  aria-disabled={
                    (selectedCity.fortLevel ?? 0) >= 3 || cannotAfford(15) || undefined
                  }
                  onClick={() => {
                    if ((selectedCity.fortLevel ?? 0) >= 3 || cannotAfford(15)) return;
                    onCommand({
                      type: "BUILD_CITY_INFRA",
                      cityId: selectedCity.id,
                      kind: "FORTIFY",
                    });
                  }}
                >
                  + Fortify ($15B)
                </button>
              </>
            )}

            <button
              type="button"
              className="heg-btn heg-icon-close"
              aria-label="Close city bar"
              onClick={clearSelection}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : selectedChokepoint ? (
        (() => {
          const isDisrupting = isNationDisruptingChokepoint(selectedChokepoint, player.id);
          const aoeKm = getChokepointAoERadiusKm(selectedChokepoint);
          const myShipsInAoE = countWarshipsInChokepointAoE(
            state,
            selectedChokepoint,
            player.id,
          );
          const rawDisruptors =
            selectedChokepoint.disruptors && selectedChokepoint.disruptors.length > 0
              ? selectedChokepoint.disruptors
              : selectedChokepoint.blockadedBy
                ? [selectedChokepoint.blockadedBy]
                : [];
          const disruptorNames = rawDisruptors.map(
            (id) => state.nations[id]?.name ?? id,
          );

          const disPct = Math.round(selectedChokepoint.disruption * 100);
          const disTone =
            selectedChokepoint.disruption >= 0.45
              ? "negative"
              : selectedChokepoint.disruption >= 0.1 || rawDisruptors.length > 0
                ? "warning"
                : "teal";

          return (
            <div className="heg-action-row">
              <div className="heg-city-summary">
                <strong className="heg-city-title">{selectedChokepoint.name}</strong>
                <span className="heg-city-stat">
                  Oil {Math.round(selectedChokepoint.globalEngShare * 100)}% · Chips{" "}
                  {Math.round(selectedChokepoint.globalChipShare * 100)}%
                </span>
                <span className="heg-badge" data-tone={disTone}>
                  Disruption {disPct}%
                </span>
                <span
                  className="heg-badge"
                  data-tone={myShipsInAoE > 0 ? "teal" : "neutral"}
                  title={`Your Ships & Subs inside ${aoeKm} km AoE`}
                >
                  Warships ({aoeKm} km): {myShipsInAoE}
                </span>
                {disruptorNames.length > 0 && (
                  <span className="heg-badge" data-tone="negative">
                    By:{" "}
                    {disruptorNames.length <= 2
                      ? disruptorNames.join(", ")
                      : `${disruptorNames[0]} +${disruptorNames.length - 1}`}
                  </span>
                )}
              </div>

              <div className="heg-strike-controls">
                <span className="heg-action-caption">
                  Station Ships/Subs inside AoE to raise disruption
                </span>

                <button
                  type="button"
                  className={
                    isDisrupting ? "heg-btn heg-btn-teal" : "heg-btn heg-btn-danger"
                  }
                  aria-pressed={isDisrupting}
                  title={
                    isDisrupting
                      ? `Stop disrupting maritime trade at ${selectedChokepoint.name}`
                      : `Order warships in ${aoeKm} km AoE to disrupt maritime trade at ${selectedChokepoint.name}`
                  }
                  onClick={() =>
                    onCommand({
                      type: "TOGGLE_CHOKEPOINT_DISRUPTION",
                      chokepointId: selectedChokepoint.id,
                    })
                  }
                >
                  {isDisrupting ? "Stop Disrupting" : "Disrupt Trade"}
                </button>

                <button
                  type="button"
                  className="heg-btn heg-icon-close"
                  aria-label="Close chokepoint bar"
                  onClick={clearSelection}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })()
      ) : null}
    </aside>
  );
}
