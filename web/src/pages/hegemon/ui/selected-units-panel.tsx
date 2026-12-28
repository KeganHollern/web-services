import { X } from "lucide-react";

import { isRegionalSupportUnitType } from "../data/scenario-2024";
import { clamp, haversineKm } from "../engine/geo";
import type {
  CityState,
  GameState,
  HudOverlayState,
  UnitState,
  UnitType,
} from "../engine/types";
import { UnitGlyph } from "./unit-glyph";

export interface SelectedUnitsPanelProps {
  readonly state: GameState;
  readonly hud: HudOverlayState;
  readonly onHudChange: (patch: Partial<HudOverlayState>) => void;
}

const UNIT_TYPE_ORDER: readonly UnitType[] = [
  "MECH_ARMOR",
  "SPEC_OPS",
  "STRIKE_WING",
  "DRONE_SWARM",
  "CARRIER_GROUP",
  "MISSILE_SUB",
  "MISSILE_COMPLEX",
  "SAM_ABM",
  "OTH_RADAR",
];

const UNIT_TYPE_LABEL: Readonly<Record<UnitType, string>> = {
  MECH_ARMOR: "Tank",
  SPEC_OPS: "Infantry",
  STRIKE_WING: "Jet",
  DRONE_SWARM: "Drone",
  CARRIER_GROUP: "Ship",
  MISSILE_SUB: "Sub",
  MISSILE_COMPLEX: "SRBM",
  SAM_ABM: "SAM",
  OTH_RADAR: "Radar",
};

const UNIT_TYPE_PLURAL: Readonly<Record<UnitType, string>> = {
  MECH_ARMOR: "Tanks",
  SPEC_OPS: "Infantry",
  STRIKE_WING: "Jets",
  DRONE_SWARM: "Drones",
  CARRIER_GROUP: "Ships",
  MISSILE_SUB: "Subs",
  MISSILE_COMPLEX: "SRBMs",
  SAM_ABM: "SAMs",
  OTH_RADAR: "Radars",
};

const REGIONAL_SELECT_RADIUS_KM = 1600;
const GARRISON_CITY_RADIUS_KM = 45;

interface UnitGroup {
  readonly type: UnitType;
  readonly list: UnitState[];
  readonly avgHpPct: number;
}

function groupUnitsByType(units: readonly UnitState[]): UnitGroup[] {
  const byType = new Map<UnitType, UnitState[]>();
  for (const u of units) {
    const bucket = byType.get(u.type);
    if (bucket) bucket.push(u);
    else byType.set(u.type, [u]);
  }
  return UNIT_TYPE_ORDER.filter((t) => byType.has(t)).map((type) => {
    const list = byType.get(type)!;
    const sumPct = list.reduce(
      (acc, u) => acc + clamp((u.hp / Math.max(1, u.maxHp)) * 100, 1, 100),
      0,
    );
    return {
      type,
      list,
      avgHpPct: Math.round(sumPct / list.length),
    };
  });
}

/** The wider selection offered when every selected unit is the same type: those nearby first, then all of them. */
function findMoreOfType(state: GameState, { type, list }: UnitGroup) {
  const allOfType = Object.values(state.units).filter(
    (u) =>
      u.hp > 0 &&
      u.nationId === state.playerNationId &&
      u.type === type &&
      !u.isInsurgent &&
      !isRegionalSupportUnitType(u.type),
  );
  const nearbyOfType = allOfType.filter((cand) =>
    list.some((sel) => haversineKm(sel.pos, cand.pos) <= REGIONAL_SELECT_RADIUS_KM),
  );
  const targetPool =
    nearbyOfType.length > list.length ? nearbyOfType : allOfType;
  const isRegionalStep =
    nearbyOfType.length > list.length && nearbyOfType.length < allOfType.length;

  return {
    type,
    targetPool,
    allCount: allOfType.length,
    canExpand: targetPool.length > list.length,
    scopeHint: isRegionalStep ? "within 1,600 km" : "nationwide",
  };
}

function findGarrisonCity(state: GameState, units: readonly UnitState[]): CityState | null {
  let bestCity: CityState | null = null;
  let bestDist = GARRISON_CITY_RADIUS_KM;
  for (const city of Object.values(state.cities)) {
    if (city.controllerId !== state.playerNationId) continue;
    for (const u of units) {
      const dist = haversineKm(u.pos, city.pos);
      if (dist <= bestDist) {
        bestDist = dist;
        bestCity = city;
      }
    }
  }
  return bestCity;
}

export function SelectedUnitsPanel({
  state,
  hud,
  onHudChange,
}: SelectedUnitsPanelProps) {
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

  const singleTypeExpansion =
    groupedUnits.length === 1 ? findMoreOfType(state, groupedUnits[0]) : null;

  const garrisonCity = findGarrisonCity(state, friendlyUnits);

  if (!player || friendlyUnits.length === 0) return null;

  const multiTypes = groupedUnits.length >= 2;

  const handleExpandSingleType = () => {
    if (!singleTypeExpansion || !singleTypeExpansion.canExpand) return;
    onHudChange({
      selectedUnitIds: singleTypeExpansion.targetPool.map((u) => u.id),
      selectedCityId: null,
      selectedChokepointId: null,
    });
  };

  return (
    <aside className="heg-selected-panel" aria-label="Selected forces">
      <div className="heg-sel-head">
        <span className="heg-sel-title">{friendlyUnits.length} Selected</span>
        <div className="heg-sel-head-actions">
          {singleTypeExpansion?.canExpand && (
            <button
              type="button"
              className="heg-sel-all-btn"
              title={`Select all ${UNIT_TYPE_PLURAL[singleTypeExpansion.type]} (${singleTypeExpansion.targetPool.length} ${singleTypeExpansion.scopeHint})`}
              onClick={handleExpandSingleType}
            >
              All {UNIT_TYPE_PLURAL[singleTypeExpansion.type]}
            </button>
          )}
          <button
            type="button"
            className="heg-queue-cancel"
            aria-label="Clear selected forces"
            title="Clear selection"
            onClick={() => onHudChange({ selectedUnitIds: [] })}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="heg-sel-list" role="group" aria-label="Filter selected unit types">
        {groupedUnits.map(({ type, list, avgHpPct }) => {
          const label = UNIT_TYPE_LABEL[type];
          const plural = UNIT_TYPE_PLURAL[type];
          const canSelectMoreOfSingle = Boolean(
            !multiTypes && singleTypeExpansion?.canExpand,
          );
          const hpTone =
            avgHpPct < 45 ? "red" : avgHpPct < 75 ? "amber" : undefined;

          return (
            <div key={type} className="heg-sel-row">
              <button
                type="button"
                className="heg-sel-type-btn"
                aria-disabled={(!multiTypes && !canSelectMoreOfSingle) || undefined}
                title={
                  multiTypes
                    ? `Keep only ${plural}`
                    : canSelectMoreOfSingle && singleTypeExpansion
                      ? `Select All ${plural} (${singleTypeExpansion.targetPool.length} ${singleTypeExpansion.scopeHint})`
                      : `${list.length} ${list.length === 1 ? label : plural} selected`
                }
                onClick={() => {
                  if (multiTypes) {
                    onHudChange({
                      selectedUnitIds: list.map((u) => u.id),
                    });
                    return;
                  }
                  if (canSelectMoreOfSingle) {
                    handleExpandSingleType();
                  }
                }}
              >
                <UnitGlyph type={type} size={15} />
                <span className="heg-sel-type-name">
                  {list.length}× {label}
                </span>
                <span className="heg-sel-hp" data-tone={hpTone}>
                  {avgHpPct}%
                </span>
              </button>

              {multiTypes && (
                <button
                  type="button"
                  className="heg-sel-remove-btn"
                  aria-label={`Remove ${plural} from selection`}
                  title={`Remove ${plural}`}
                  onClick={() => {
                    const dropIds = new Set(list.map((u) => u.id));
                    onHudChange({
                      selectedUnitIds: friendlyUnits
                        .filter((u) => !dropIds.has(u.id))
                        .map((u) => u.id),
                    });
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}

        {!multiTypes && singleTypeExpansion?.canExpand && (
          <button
            type="button"
            className="heg-sel-expand-btn"
            title={`Select all ${UNIT_TYPE_PLURAL[singleTypeExpansion.type]} ${singleTypeExpansion.scopeHint}`}
            onClick={handleExpandSingleType}
          >
            Select All {UNIT_TYPE_PLURAL[singleTypeExpansion.type]} (
            {singleTypeExpansion.targetPool.length})
          </button>
        )}
      </div>

      {garrisonCity && (
        <button
          type="button"
          className="heg-sel-city-btn"
          title={`Switch selection to ${garrisonCity.name} to build city upgrades`}
          onClick={() =>
            onHudChange({
              selectedCityId: garrisonCity.id,
              selectedUnitIds: [],
              selectedChokepointId: null,
            })
          }
        >
          <span aria-hidden="true">🏙</span>
          <span className="heg-sel-city-text">Select {garrisonCity.name}</span>
        </button>
      )}
    </aside>
  );
}
