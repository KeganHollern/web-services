// HUD reactive state.
//
// Each metric is a Solid signal so DOM updates are O(changed): when the
// host calls `setTick(n)` only the tick text-node re-renders, not the
// entire HUD subtree. That avoids a VDOM diff on per-frame updates.
//
// Per-faction ship counts live in a keyed `Record<FactionId, Signal>`
// rather than a single `factionCounts` signal so a count change for one
// faction doesn't dirty the row for another. The set of factions is fixed
// for the lifetime of a HUD (a battle's participants); new ones can't
// appear mid-fight in v1.

import { createSignal, type Accessor, type Setter } from 'solid-js';

import type { FactionId } from '@core/types';

export type HudFactionCount = {
  readonly id: FactionId;
  readonly count: Accessor<number>;
  readonly setCount: Setter<number>;
  // Credits are rendered alongside fleet count on the galaxy HUD.
  // Battle scene leaves this at 0; the HUD view hides credits whose
  // accessor returns 0 to avoid a noisy "0c" row in battle mode.
  readonly credits: Accessor<number>;
  readonly setCredits: Setter<number>;
};

export type HudState = {
  readonly tick: Accessor<number>;
  readonly setTick: Setter<number>;
  readonly simFps: Accessor<number>;
  readonly setSimFps: Setter<number>;
  readonly renderFps: Accessor<number>;
  readonly setRenderFps: Setter<number>;
  // Echo of the BattleConfig.seed; never mutated after construction.
  readonly seed: number;
  // Stable, sorted list. Sorted ascending by id so HUD row order is
  // deterministic across reloads (matches the materialise/emission order
  // battle/scene.ts uses for participantFactionIds).
  readonly factions: readonly HudFactionCount[];
};

export type HudStateInit = {
  readonly seed: number;
  readonly factionIds: readonly FactionId[];
};

export function createHudState(init: HudStateInit): HudState {
  const [tick, setTick] = createSignal(0);
  const [simFps, setSimFps] = createSignal(0);
  const [renderFps, setRenderFps] = createSignal(0);

  const sortedIds = [...init.factionIds].sort();
  const factions: HudFactionCount[] = sortedIds.map((id) => {
    const [count, setCount] = createSignal(0);
    const [credits, setCredits] = createSignal(0);
    return { id, count, setCount, credits, setCredits };
  });

  return {
    tick,
    setTick,
    simFps,
    setSimFps,
    renderFps,
    setRenderFps,
    seed: init.seed,
    factions,
  };
}

// Update faction counts in bulk from a render-loop sample. Only the
// signals whose value actually changed get written, so unchanged rows
// don't trigger Solid effects. `counts` may omit factions not currently
// present (they zero out) and may include unknown factions (ignored —
// the participant set is fixed at HUD construction).
export function applyFactionCounts(state: HudState, counts: ReadonlyMap<FactionId, number>): void {
  for (const f of state.factions) {
    const next = counts.get(f.id) ?? 0;
    if (f.count() !== next) f.setCount(next);
  }
}

// Galaxy-only — update per-faction credits. Same change-only-on-diff
// shape as `applyFactionCounts`. `credits` may omit factions whose
// signal then keeps its current value (the battle HUD never calls
// this, so its rows render with credits=0 and the view hides them).
export function applyFactionCredits(
  state: HudState,
  credits: ReadonlyMap<FactionId, number>,
): void {
  for (const f of state.factions) {
    const next = credits.get(f.id);
    if (next === undefined) continue;
    if (f.credits() !== next) f.setCredits(next);
  }
}
