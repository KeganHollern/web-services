// @vitest-environment node
//
// "Battles in progress" panel. Same Vitest-Node constraint as
// `timeControlBar.test.ts` / `PlanetPanel.test.ts`: exercising the
// Solid view from Node hits `solid-js/web`'s server stub ("Client-only
// API called on the server side"). `src/ui/**` is coverage-exempt for
// this reason (Solid components are checked by hand). This suite stays
// inside that boundary by pinning the **pure helpers + reactive state
// seam** the panel re-uses:
//
//   - `elapsedTicksFor` — the per-row elapsed readout (`currentTick -
//     encounter.startedAtTick`).
//   - `createBattlesListState` — host-facing reactive seam (mirror of
//     `createTimeControlBarState` / `createPlanetPanelState`).
//   - `applyBattlesListEntries` — change-only-on-diff writer so a
//     per-frame sample with an unchanged battle set doesn't dirty the
//     Solid signal (same shape as `applyFactionCounts` in HUD state).
//   - The exported test-id constants the manual smoke + jsdom-based
//     follow-ons would grep for — pinning them here means a rename
//     surfaces as a typecheck failure on this suite, not as a silent
//     manual-smoke regression.
//
// The render-side behaviour (click → onView dispatch, "Back to galaxy"
// only visible mid-battle-view, row highlight on the viewed encounter)
// is covered by hand in `?scene=galaxy` and indirectly by the fact that
// the panel's only inputs are the signals + helpers this suite already
// pins. The host's `switchView` wiring in `main.ts` is the integration
// seam; its keymap-swap + camera-controller swap is covered by the
// existing `cameraModeHotkeys` / `galaxyKeymap` unit suites.

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import type { EncounterId } from '@core/types';

import {
  applyBattlesListEntries,
  BATTLES_LIST_BACK_BUTTON_TESTID,
  BATTLES_LIST_PANEL_TESTID,
  BATTLES_LIST_VIEW_BUTTON_TESTID_PREFIX,
  createBattlesListState,
  elapsedTicksFor,
  type BattleListEntry,
} from '../BattlesListPanel';

describe('BattlesListPanel — exported test-id constants', () => {
  test('BATTLES_LIST_PANEL_TESTID is the panel container id', () => {
    // Manual smoke + jsdom follow-ons grep for these — pin them so
    // a rename surfaces as a CI failure here, not a silent docs
    // drift.
    expect(BATTLES_LIST_PANEL_TESTID).toBe('battles-list-panel');
  });

  test('BATTLES_LIST_BACK_BUTTON_TESTID is the back-to-galaxy button id', () => {
    expect(BATTLES_LIST_BACK_BUTTON_TESTID).toBe('battles-list-back');
  });

  test('BATTLES_LIST_VIEW_BUTTON_TESTID_PREFIX namespaces per-row View buttons', () => {
    // Per-row view buttons append the EncounterId to the prefix so
    // each row is independently queryable.
    expect(BATTLES_LIST_VIEW_BUTTON_TESTID_PREFIX).toBe('battles-list-view-');
  });
});

describe('elapsedTicksFor', () => {
  test('returns currentTick - startedAtTick when current >= started', () => {
    expect(elapsedTicksFor(500, 500)).toBe(0);
    expect(elapsedTicksFor(501, 500)).toBe(1);
    expect(elapsedTicksFor(600, 480)).toBe(120);
  });

  test('clamps to 0 when sampled before the encounter spawned', () => {
    // Defensive: the HUD samples `galaxy.tick` once per render frame;
    // a sample taken in the same frame the encounter spawned but
    // before the SimAdapter.onTick wrote the new tick can race below
    // `startedAtTick`. Showing a negative elapsed in the panel would
    // look broken; clamp at 0 instead.
    expect(elapsedTicksFor(100, 200)).toBe(0);
    expect(elapsedTicksFor(0, 1)).toBe(0);
  });
});

describe('createBattlesListState', () => {
  test('defaults: galaxy view, tick 0, no entries', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      expect(state.viewedTarget()).toBe('galaxy');
      expect(state.currentTick()).toBe(0);
      expect(state.entries()).toEqual([]);
      dispose();
    });
  });

  test('initial options seed each signal', () => {
    createRoot((dispose) => {
      const seed: readonly BattleListEntry[] = [
        {
          id: 'enc-1' as EncounterId,
          systemId: 'system-03',
          systemName: 'Giria',
          startedAtTick: 12,
        },
      ];
      const state = createBattlesListState({
        initialViewedTarget: 'enc-1' as EncounterId,
        initialCurrentTick: 42,
        initialEntries: seed,
      });
      expect(state.viewedTarget()).toBe('enc-1');
      expect(state.currentTick()).toBe(42);
      expect(state.entries()).toEqual(seed);
      dispose();
    });
  });

  test('setViewedTarget toggles between galaxy and an encounter id', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      state.setViewedTarget('enc-99' as EncounterId);
      expect(state.viewedTarget()).toBe('enc-99');
      state.setViewedTarget('galaxy');
      expect(state.viewedTarget()).toBe('galaxy');
      dispose();
    });
  });

  test('setCurrentTick updates the signal so the elapsed readouts re-evaluate', () => {
    createRoot((dispose) => {
      const state = createBattlesListState({ initialCurrentTick: 0 });
      state.setCurrentTick(30);
      expect(state.currentTick()).toBe(30);
      // Cross-check the helper consumers will compose: elapsed for a
      // battle started at tick 5 with currentTick now 30 should read 25.
      expect(elapsedTicksFor(state.currentTick(), 5)).toBe(25);
      dispose();
    });
  });
});

describe('applyBattlesListEntries', () => {
  // Wrap setEntries with a counter so we can prove the helper skips
  // writes when the previous frame's join is structurally identical
  // — this is needed to keep the panel quiet on the 60 Hz render loop's
  // 30 Hz sim when nothing changed.
  function instrument(state: ReturnType<typeof createBattlesListState>): { writes: number } {
    const writes = { value: 0 };
    const original = state.setEntries;
    (state as { setEntries: typeof state.setEntries }).setEntries = ((
      v:
        | readonly BattleListEntry[]
        | ((prev: readonly BattleListEntry[]) => readonly BattleListEntry[]),
    ) => {
      writes.value += 1;
      return original(v as readonly BattleListEntry[]);
    }) as typeof state.setEntries;
    return {
      get writes() {
        return writes.value;
      },
    };
  }

  test('first call with a non-empty list writes', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      const next: readonly BattleListEntry[] = [
        {
          id: 'enc-a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
      ];
      applyBattlesListEntries(state, next);
      expect(state.entries()).toEqual(next);
      expect(counter.writes).toBe(1);
      dispose();
    });
  });

  test('a structurally-identical re-sample does NOT re-write', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      const first: readonly BattleListEntry[] = [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
        {
          id: 'b' as EncounterId,
          systemId: 'system-02',
          systemName: 'Hanki',
          startedAtTick: 11,
        },
      ];
      applyBattlesListEntries(state, first);
      // Build a fresh array with the same shape — reference inequality
      // alone would dirty the Solid signal; the helper must compare
      // structurally and short-circuit.
      const echo: readonly BattleListEntry[] = [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
        {
          id: 'b' as EncounterId,
          systemId: 'system-02',
          systemName: 'Hanki',
          startedAtTick: 11,
        },
      ];
      applyBattlesListEntries(state, echo);
      expect(counter.writes).toBe(1);
      dispose();
    });
  });

  test('a length change writes', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      applyBattlesListEntries(state, [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
      ]);
      applyBattlesListEntries(state, [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
        {
          id: 'b' as EncounterId,
          systemId: 'system-02',
          systemName: 'Hanki',
          startedAtTick: 12,
        },
      ]);
      expect(counter.writes).toBe(2);
      expect(state.entries()).toHaveLength(2);
      dispose();
    });
  });

  test('a per-row diff (changed startedAtTick) writes', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      applyBattlesListEntries(state, [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
      ]);
      // Same id + systemId, different startedAtTick — should write so the
      // panel re-renders the elapsed-ticks readout against the new base.
      applyBattlesListEntries(state, [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 20,
        },
      ]);
      expect(counter.writes).toBe(2);
      expect(state.entries()[0]!.startedAtTick).toBe(20);
      dispose();
    });
  });

  test('an empty → empty re-sample is a no-op', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      applyBattlesListEntries(state, []);
      applyBattlesListEntries(state, []);
      // The first apply was an empty → empty too (default state.entries()
      // is []); helper short-circuits both.
      expect(counter.writes).toBe(0);
      dispose();
    });
  });

  test('a non-empty → empty transition writes (last battle resolved)', () => {
    createRoot((dispose) => {
      const state = createBattlesListState();
      const counter = instrument(state);
      applyBattlesListEntries(state, [
        {
          id: 'a' as EncounterId,
          systemId: 'system-01',
          systemName: 'Rukham',
          startedAtTick: 10,
        },
      ]);
      applyBattlesListEntries(state, []);
      expect(counter.writes).toBe(2);
      expect(state.entries()).toEqual([]);
      dispose();
    });
  });
});
