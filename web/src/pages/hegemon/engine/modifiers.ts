import { clamp } from "./geo";
import type {
  GameState,
  NationModifierStat,
  NationState,
  ResourceKey,
} from "./types";

export const INCOME_STAT: Readonly<Record<ResourceKey, NationModifierStat>> = {
  ENG: "ENG_INCOME",
  MIN: "MIN_INCOME",
  CHIP: "CHIP_INCOME",
};

const PRICE_SHOCK_DAILY_KEEP = 0.97;

/** Adds a lasting effect. Leave `days` out to make it permanent. */
export function addNationModifier(
  state: GameState,
  nation: NationState,
  stat: NationModifierStat,
  value: number,
  days?: number,
): void {
  if (value === 0) return;
  nation.modifiers ??= [];
  nation.modifiers.push(
    days === undefined ? { stat, value } : { stat, value, untilDay: state.day + days },
  );
}

export function sumNationModifiers(
  nation: NationState,
  stat: NationModifierStat,
  day: number,
): number {
  let total = 0;
  for (const m of nation.modifiers ?? []) {
    if (m.stat === stat && (m.untilDay === undefined || day < m.untilDay)) total += m.value;
  }
  return total;
}

export function pruneNationModifiers(nation: NationState, day: number): void {
  if (!nation.modifiers) return;
  nation.modifiers = nation.modifiers.filter((m) => m.untilDay === undefined || day < m.untilDay);
}

/** Moves a world price now and keeps it moved for a while, fading over the following weeks. */
export function shockSpotPrice(state: GameState, resource: ResourceKey, factor: number): void {
  state.priceShocks ??= {};
  state.priceShocks[resource] = clamp((state.priceShocks[resource] ?? 1) * factor, 0.4, 3);
  state.spotPrices[resource] = Math.max(10, Math.round(state.spotPrices[resource] * factor * 10) / 10);
}

export function fadePriceShocks(state: GameState): void {
  const shocks = state.priceShocks;
  if (!shocks) return;
  for (const key of ["ENG", "MIN", "CHIP"] as const) {
    const shock = shocks[key];
    if (shock === undefined) continue;
    const next = 1 + (shock - 1) * PRICE_SHOCK_DAILY_KEEP;
    if (Math.abs(next - 1) < 0.01) delete shocks[key];
    else shocks[key] = next;
  }
}
