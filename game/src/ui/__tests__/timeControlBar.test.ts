// @vitest-environment node
//
// Player-facing time-control bar. The view layer is a Solid component
// that calls `solid-js/web`'s `render` — exercising it from Vitest's
// Node environment hits `solid-js/html`'s SSR-only `notSup` stub (the
// package's exports route Node imports to the server bundle, and
// Vitest's resolver doesn't override that without a heavier setup).
// `src/ui/**` is coverage-exempt for exactly this reason, so the
// rendering is checked by hand in `?scene=galaxy`.
//
// What this suite *does* pin (Node-side, no DOM, no `solid-js/web`):
//   - `TIME_CONTROL_MULTIPLIERS` is the four-mode `[0, 1, 2, 4]` set in
//     display order. The constant is load-bearing — `main.ts`'s
//     `toTimeControlMultiplier` narrowing plus the bar's render loop
//     both depend on it.
//   - `createTimeControlBarState` seeds with the supplied multiplier
//     (default 1×), and the setter mutates the signal so the host can
//     drive the bar's active-state highlight from outside (e.g. a
//     hotkey path that calls `state.setMultiplier(...)` after applying
//     the multiplier on the clock).

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import {
  TIME_CONTROL_MULTIPLIERS,
  createTimeControlBarState,
  type TimeControlMultiplier,
} from '../timeControlBar';

describe('TimeControlBar', () => {
  test('TIME_CONTROL_MULTIPLIERS is the player-facing four-mode set', () => {
    // Display order: pause → 1× → 2× → 4×. This mirrors
    // galaxy-commands.md and is the order the bar renders. The 0.2×
    // slow-motion debug step (clock.ts header) is intentionally absent
    // — that's a developer-only multiplier exposed by lil-gui, not a
    // player-facing speed.
    expect(TIME_CONTROL_MULTIPLIERS).toEqual([0, 1, 2, 4]);
  });

  test('TIME_CONTROL_MULTIPLIERS is type-narrowed to TimeControlMultiplier', () => {
    // Compile-time assertion: every element is assignable to the
    // bar's exported `TimeControlMultiplier` union. If a future commit
    // widens the constant (e.g. accidentally re-adds 0.2), this assignment
    // fails to typecheck and the test file fails the typecheck CI job.
    const narrowed: readonly TimeControlMultiplier[] = TIME_CONTROL_MULTIPLIERS;
    expect(narrowed.length).toBe(4);
  });

  test('createTimeControlBarState defaults to 1× when no initial supplied', () => {
    createRoot((dispose) => {
      const state = createTimeControlBarState();
      expect(state.multiplier()).toBe(1);
      dispose();
    });
  });

  test('createTimeControlBarState seeds with the supplied initial multiplier', () => {
    for (const initial of TIME_CONTROL_MULTIPLIERS) {
      createRoot((dispose) => {
        const state = createTimeControlBarState({ initialMultiplier: initial });
        expect(state.multiplier()).toBe(initial);
        dispose();
      });
    }
  });

  test('setMultiplier updates the signal so subscribers re-read', () => {
    createRoot((dispose) => {
      const state = createTimeControlBarState({ initialMultiplier: 1 });
      state.setMultiplier(2);
      expect(state.multiplier()).toBe(2);
      state.setMultiplier(0);
      expect(state.multiplier()).toBe(0);
      state.setMultiplier(4);
      expect(state.multiplier()).toBe(4);
      dispose();
    });
  });
});
