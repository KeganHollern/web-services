import { UNIT_BLUEPRINTS } from "../data/scenario-2024";
import { areHostileOrAtWar } from "./conflict";
import type { GameState, NationId, NationState, ResourceKey, UnitState } from "./types";

type ResourceAmounts = Record<ResourceKey, number>;

const RESOURCE_KEYS: readonly ResourceKey[] = ["ENG", "MIN", "CHIP"];

/** Civilian use per $1B of GDP in a large economy. */
const CIVIL_RATE: Readonly<ResourceAmounts> = { ENG: 0.0095, MIN: 0.0085, CHIP: 0.0048 };
/** An economy this size ($B) uses half the full rate. Small ones run mostly on local trade. */
const CIVIL_HALF_RATE_GDP_B = 1200;

/** Daily use of one unit on the move in a very large army, as a multiple of its fuel use or build cost. */
const ARMY_FUEL_RATE = 8;
const ARMY_PARTS_RATE = { MIN: 1.8, CHIP: 0.45 } as const;
/** An army this size runs at half the full rate: a few garrisons cost next to nothing, a big army a lot. */
const ARMY_HALF_RATE_SIZE = 12;

const ACTIVITY_IDLE = 0.5;
const ACTIVITY_MOVING = 1;
const ACTIVITY_FIGHTING = 1.5;

/** Each level of arms aid covers this share of a warring country's army use, and the donors pay it. */
const AID_SHARE_PER_TIER = 0.06;
const MAX_AID_SHARE = 0.8;

function noAmounts(): ResourceAmounts {
  return { ENG: 0, MIN: 0, CHIP: 0 };
}

export function getCivilianUse(gdpB: number): ResourceAmounts {
  const scale = gdpB * (gdpB / (gdpB + CIVIL_HALF_RATE_GDP_B));
  return { ENG: scale * CIVIL_RATE.ENG, MIN: scale * CIVIL_RATE.MIN, CHIP: scale * CIVIL_RATE.CHIP };
}

function getActivity(unit: UnitState): number {
  if (unit.engagedWithId) return ACTIVITY_FIGHTING;
  return unit.waypoints.length > 0 ? ACTIVITY_MOVING : ACTIVITY_IDLE;
}

function isFighting(state: GameState, nation: NationState): boolean {
  return Object.keys(nation.relations).some(
    (peerId) => state.nations[peerId]?.alive && areHostileOrAtWar(state, nation.id, peerId),
  );
}

/** Moves part of a warring country's army use onto the countries arming it, split by size and commitment. */
function shareWithDonors(state: GameState, use: Record<NationId, ResourceAmounts>): void {
  const donorsByNation = new Map<NationId, Array<{ id: NationId; tier: number; weight: number }>>();
  for (const donor of Object.values(state.nations)) {
    if (!donor.alive) continue;
    for (const [peerId, edge] of Object.entries(donor.relations)) {
      if (edge.advisorTier <= 0 || !state.nations[peerId]?.alive) continue;
      const list = donorsByNation.get(peerId) ?? [];
      list.push({ id: donor.id, tier: edge.advisorTier, weight: edge.advisorTier * donor.gdpB });
      donorsByNation.set(peerId, list);
    }
  }
  const moved: Array<readonly [NationId, ResourceKey, number]> = [];
  for (const [nationId, donors] of donorsByNation) {
    if (!isFighting(state, state.nations[nationId])) continue;
    const tiers = donors.reduce((sum, d) => sum + d.tier, 0);
    const weights = donors.reduce((sum, d) => sum + d.weight, 0);
    const share = Math.min(MAX_AID_SHARE, tiers * AID_SHARE_PER_TIER);
    for (const key of RESOURCE_KEYS) {
      const covered = use[nationId][key] * share;
      moved.push([nationId, key, -covered]);
      for (const donor of donors) moved.push([donor.id, key, (covered * donor.weight) / Math.max(0.01, weights)]);
    }
  }
  for (const [nationId, key, amount] of moved) use[nationId][key] += amount;
}

/** Oil, minerals and chips every army uses today, by the size of the army and how hard it is working. */
export function computeArmyUse(state: GameState): Record<NationId, ResourceAmounts> {
  const use: Record<NationId, ResourceAmounts> = {};
  const size: Record<NationId, number> = {};
  for (const nation of Object.values(state.nations)) {
    use[nation.id] = noAmounts();
    size[nation.id] = 0;
    const reg = nation.regional;
    if (reg) {
      size[nation.id] = reg.DRONES + reg.PLANES + reg.AIR_DEFENSE + reg.SRBM;
      use[nation.id].ENG =
        (0.12 * reg.DRONES + 0.35 * reg.PLANES + 0.1 * reg.AIR_DEFENSE + 0.15 * reg.SRBM) * ARMY_FUEL_RATE;
    }
  }
  for (const unit of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[unit.type];
    const nationUse = use[unit.nationId];
    if (!bp || !nationUse || unit.isInsurgent) continue;
    const activity = getActivity(unit);
    size[unit.nationId] += 1;
    nationUse.ENG += bp.fuelUse * ARMY_FUEL_RATE * activity;
    nationUse.MIN += bp.resourceCost.MIN * ARMY_PARTS_RATE.MIN * activity;
    nationUse.CHIP += bp.resourceCost.CHIP * ARMY_PARTS_RATE.CHIP * activity;
  }
  for (const [nationId, amounts] of Object.entries(use)) {
    const strain = size[nationId] / (size[nationId] + ARMY_HALF_RATE_SIZE);
    for (const key of RESOURCE_KEYS) amounts[key] *= strain;
  }
  shareWithDonors(state, use);
  return use;
}
