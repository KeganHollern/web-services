// Galaxy bankruptcy state machine.
//
// Per economy.md, Bankruptcy: each faction's `BankruptcyState` (`{ status,
// counter }`) advances per tick following an active-edge predicate that
// depends on the current `status`:
//
//   - Solvent: counter increments on every tick where `credits < 0`;
//     resets to 0 on any tick where `credits >= 0`. When counter reaches
//     `bankruptcyOnsetSeconds * tickHz`, status flips to `'bankrupt'` and
//     counter resets to 0.
//   - Bankrupt: counter increments on every tick where
//     `credits >= bankruptcyRecoverThreshold`; resets to 0 on any tick
//     where `credits < bankruptcyRecoverThreshold`. When counter reaches
//     `bankruptcyRecoverySeconds * tickHz`, status flips to `'solvent'`
//     and counter resets to 0.
//
// **Hysteresis**: recovery requires a positive credits buffer (default
// `bankruptcyRecoverThreshold = 50`), NOT bare break-even. A faction
// hovering near zero would otherwise flicker the status flag every income
// tick — exactly when randomized combat performance is the last thing the
// player needs. The threshold makes recovery a deliberate accomplishment,
// not a side-effect of income arithmetic.
//
// **Per-tick cadence, not 1 Hz.** Income/maintenance fires at 1 Hz —
// credits only move on tick % 30 === 0 — but the state machine itself runs
// every tick so the counter integer arithmetic stays trivial (no "what
// fraction of a second has passed since the last economy fire?" math). On
// the 29-of-30 ticks between economy fires, the active-edge predicate
// either stays true (incrementing counter steadily) or stays false
// (counter pinned at 0), so the per-tick run is correct without any
// cadence carve-out.
//
// **Determinism** (determinism.md):
//   - Counter increments and threshold comparisons are integer.
//   - Factions are walked in id-sorted ascending order; output preserves
//     that order.
//   - Reference-equal no-op when nothing changes for any faction (so the
//     per-tick state hash stays stable on long stretches of solvent +
//     positive-credit gameplay).
//   - Multiplier application is the WeaponSystem's job at fire time
//     (battle.md). This module owns only the state transitions; the
//     `bankruptcy.status` field is read by the battle reducer once per
//     fire via the `factionStatus` lookup BattleScene injects.

import {
  bankruptcyOnsetSeconds,
  bankruptcyRecoverThreshold,
  bankruptcyRecoverySeconds,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { Faction } from '@core/types';

// Threshold ticks for each transition. Computed once at module load so the
// per-tick reducer does not multiply on every fire.
const ONSET_THRESHOLD_TICKS = bankruptcyOnsetSeconds * SIM_TICK_HZ;
const RECOVERY_THRESHOLD_TICKS = bankruptcyRecoverySeconds * SIM_TICK_HZ;

/**
 * Advance the bankruptcy state machine for every faction by one tick.
 * Pure: does not mutate `factions`. Returns the same reference when no
 * faction's `BankruptcyState` changed this tick (so a downstream
 * `{...galaxy, factions: next}` spread does not churn the canonical state
 * hash on long runs of stable solvent/positive-credit play).
 *
 * Operates on factions in id-sorted ascending order; the returned array
 * preserves that order. Each faction's `credits` is read verbatim — the
 * caller is responsible for having applied `applyEconomyStep` first if
 * the income/maintenance phase is intended to feed into this tick's
 * predicate evaluation.
 */
export function applyBankruptcyStep(factions: readonly Faction[]): readonly Faction[] {
  const sortedFactions = [...factions].sort(compareById);

  let mutated = false;
  const next: Faction[] = sortedFactions.map((faction) => {
    const stepped = stepFaction(faction);
    if (stepped !== faction) mutated = true;
    return stepped;
  });

  if (!mutated) return factions;
  return next;
}

function stepFaction(faction: Faction): Faction {
  const { status, counter } = faction.bankruptcy;
  const credits = faction.credits;

  // Active-edge predicate per the current status (economy.md):
  //   Solvent  → predicate true  iff credits < 0
  //   Bankrupt → predicate true  iff credits >= bankruptcyRecoverThreshold
  const predicateHolds = status === 'solvent' ? credits < 0 : credits >= bankruptcyRecoverThreshold;

  if (!predicateHolds) {
    // Streak broken — reset counter to 0. If already 0 + same status, the
    // faction is unchanged (return same ref so the caller can preserve
    // identity for the no-op fast path).
    if (counter === 0) return faction;
    return {
      ...faction,
      bankruptcy: { status, counter: 0 },
    };
  }

  // Predicate held — advance the counter. If we hit the configured
  // threshold, transition to the opposite status and reset counter to 0.
  const nextCounter = counter + 1;
  const threshold = status === 'solvent' ? ONSET_THRESHOLD_TICKS : RECOVERY_THRESHOLD_TICKS;

  if (nextCounter >= threshold) {
    return {
      ...faction,
      bankruptcy: {
        status: status === 'solvent' ? 'bankrupt' : 'solvent',
        counter: 0,
      },
    };
  }

  return {
    ...faction,
    bankruptcy: { status, counter: nextCounter },
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
