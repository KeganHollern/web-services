// Victory / elimination detection.
//
// Pure function of `(factions, prevPlanets, nextPlanets, currentTick,
// victoryRule)` → `{ eliminationEvents, victoryEvents }`. Same input
// ⇒ identical output on every peer per sessions.md. The galaxy tick
// reducer (`tick.ts`) calls this AFTER the capture step has flipped any
// `Planet.ownerId` this tick, so the post-tick `nextPlanets` already
// reflects this tick's ownership changes — `prevPlanets` is the pre-tick
// `galaxy.planets` passed straight through, and the transition is `(pre,
// post)` per-faction.
//
// Source-of-truth docs:
//   - galaxy.md, Winning. A faction is eliminated when it owns zero
//     planets. The last faction with at least one owned planet wins. If
//     all factions hit zero at the same time, it is a draw.
//   - economy.md. Defeat is purely territorial; bankruptcy applies
//     pressure but does not itself eliminate. Capture is the only
//     owner-flip channel — the elimination predicate is the downstream
//     observer.
//   - persistence.md — `faction.eliminated` payload `{ factionId }`,
//     emitted by the galaxy reducer on the >0→0 transition tick.
//
// **Transition rules**:
//   - `faction-eliminated` (per faction): pre > 0 AND post == 0. Emitted
//     once per transition tick, in factionId-ascending order. Idempotent:
//     once a faction is at 0, it stops being "in transition" until it
//     re-acquires a planet and loses it again.
//   - `game-victory(winner)`: pre-tick non-eliminated count > 1 AND
//     post-tick non-eliminated count == 1. `winnerFactionId` is the
//     surviving faction.
//   - `game-victory(null)` (draw): pre-tick non-eliminated count > 1
//     AND post-tick non-eliminated count == 0. Every previously-alive
//     faction lost its last planet on the same tick — the all-zero
//     draw of galaxy.md.
//   - No victory event when post-tick non-eliminated count > 1
//     (multiple survivors remain) or pre-tick was already ≤ 1
//     (game was already over — idempotent, no double-fire).
//
// **`victoryRule` honoured**: v1 ships only `'eliminate'`. The
// `'core-control'` variant is plumbed as a `VictoryRule` enum but its
// detection logic doesn't exist. `'core-control'` is treated as
// `'eliminate'` (TODO marker below) — players opting into the variant
// before its implementation lands get the eliminate behaviour rather than
// a silent never-fires.
//
// **Determinism notes**:
//   - Iteration over `factions` and `planets` is id-sorted ascending
//     before any per-faction tally — defensive against a future
//     direct caller that forgets to sort. The galaxy tick caller
//     already sorts both lists upstream.
//   - No `Math.random`, no wall-clock reads, no transcendentals. Pure
//     integer counting + comparisons.
//   - Single `Map<FactionId, number>` used for owned-count tally; reads
//     happen only via direct `.get(factionId)`, never iteration, so
//     no `Map`-iteration-order-leaks-into-state risk.

import type { Faction, FactionId, Planet, VictoryRule } from '@core/types';

export type FactionEliminatedEvent = {
  readonly factionId: FactionId;
};

export type GameVictoryEvent = {
  readonly winnerFactionId: FactionId | null;
  readonly tick: number;
};

export type VictoryStepResult = {
  readonly eliminationEvents: readonly FactionEliminatedEvent[];
  readonly victoryEvents: readonly GameVictoryEvent[];
};

/**
 * Detect faction eliminations and overall victory by comparing pre-tick
 * and post-tick planet ownership. Pure function — does not mutate any
 * input. Returns events for the host to fan onto `galaxyBus`.
 *
 * `currentTick` is the tick at which the post-tick state was produced
 * (i.e., `galaxy.tick + 1` from the caller's perspective). It's stamped
 * into `GameVictoryEvent.tick`.
 *
 * `victoryRule` selects the rule variant. v1 implements `'eliminate'`;
 * `'core-control'` falls through to the eliminate rule with a TODO
 * marker.
 */
export function detectVictory(
  factions: readonly Faction[],
  prevPlanets: readonly Planet[],
  nextPlanets: readonly Planet[],
  currentTick: number,
  victoryRule: VictoryRule,
): VictoryStepResult {
  // TODO: core-control variant. It counts as eliminate until it has a
  // detection of its own — the `VictoryRule` enum is already typed so
  // opting in is a one-line scenario change.
  void victoryRule;

  const prevOwned = countOwnedByFaction(factions, prevPlanets);
  const nextOwned = countOwnedByFaction(factions, nextPlanets);

  // Walk factions in id-ascending order so the simultaneous-elimination
  // case emits `faction-eliminated` events in (factionId asc) order
  // every peer (sessions.md).
  const sortedFactions = [...factions].sort(compareById);

  const eliminationEvents: FactionEliminatedEvent[] = [];
  let prevNonEliminatedCount = 0;
  let nextNonEliminatedCount = 0;
  let nextSurvivor: FactionId | null = null;
  for (const f of sortedFactions) {
    const pre = prevOwned.get(f.id) ?? 0;
    const post = nextOwned.get(f.id) ?? 0;
    if (pre > 0) prevNonEliminatedCount++;
    if (post > 0) {
      nextNonEliminatedCount++;
      // Sorted iteration → the last `post > 0` faction wins the slot.
      // Safe to overwrite; the slot is only consumed when post-count
      // is exactly 1 (single-survivor branch below), at which point
      // there's only one assignment anyway.
      nextSurvivor = f.id;
    }
    if (pre > 0 && post === 0) {
      eliminationEvents.push({ factionId: f.id });
    }
  }

  const victoryEvents: GameVictoryEvent[] = [];
  if (prevNonEliminatedCount > 1) {
    if (nextNonEliminatedCount === 1) {
      victoryEvents.push({
        winnerFactionId: nextSurvivor,
        tick: currentTick,
      });
    } else if (nextNonEliminatedCount === 0) {
      // All previously-alive factions lost their last planet on the
      // same tick — the pathological all-zero draw of galaxy.md.
      victoryEvents.push({
        winnerFactionId: null,
        tick: currentTick,
      });
    }
  }

  return { eliminationEvents, victoryEvents };
}

function countOwnedByFaction(
  factions: readonly Faction[],
  planets: readonly Planet[],
): Map<FactionId, number> {
  const counts = new Map<FactionId, number>();
  // Pre-seed every known faction with 0 so the lookup branch below
  // never needs a fallback for a faction that owns nothing this tick.
  for (const f of factions) counts.set(f.id, 0);
  // Planets iterated in id-ascending order is a defensive invariant —
  // the upstream `galaxyTick` already sorts, and the tally itself is
  // order-agnostic (commutative addition), but a future direct caller
  // that forgets to sort will still produce identical counts.
  const sortedPlanets = [...planets].sort(compareById);
  for (const p of sortedPlanets) {
    if (p.ownerId === null) continue;
    counts.set(p.ownerId, (counts.get(p.ownerId) ?? 0) + 1);
  }
  return counts;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
