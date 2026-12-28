// HUD signal state. createHudState owns the per-faction signal map and
// the bulk-update helper that the host (main.ts) feeds from its
// render-loop callback. The test verifies:
//
//  1. Faction rows are sorted by id (matching battle/scene.ts's
//     participantFactionIds emission order — keeps HUD row order stable
//     across reloads of the same scenario).
//  2. applyFactionCounts only writes to signals whose value changed —
//     unchanged rows must not trigger Solid effects.
//  3. Missing factions in the input map zero out (a wiped faction still
//     keeps its row at 0 per battle.md).
//  4. Unknown factions in the input map are ignored — the participant
//     set is fixed at HUD construction; mid-battle joiners aren't a
//     thing in v1.

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { applyFactionCounts, createHudState } from '../state';

describe('createHudState', () => {
  test('factions are sorted by id', () => {
    createRoot((dispose) => {
      const state = createHudState({
        seed: 0xdeadbeef,
        factionIds: ['marshalate', 'charter'],
      });
      expect(state.factions.map((f) => f.id)).toEqual(['charter', 'marshalate']);
      expect(state.seed).toBe(0xdeadbeef);
      dispose();
    });
  });

  test('initial signal values are zero', () => {
    createRoot((dispose) => {
      const state = createHudState({ seed: 0, factionIds: ['charter'] });
      expect(state.tick()).toBe(0);
      expect(state.simFps()).toBe(0);
      expect(state.renderFps()).toBe(0);
      expect(state.factions[0]!.count()).toBe(0);
      dispose();
    });
  });

  test('applyFactionCounts only writes when value changes', () => {
    createRoot((dispose) => {
      const state = createHudState({
        seed: 0,
        factionIds: ['charter', 'marshalate'],
      });
      let charterWrites = 0;
      const charter = state.factions.find((f) => f.id === 'charter')!;
      const original = charter.setCount;
      // Wrap the setter to count physical writes — confirms the helper
      // skips no-op assignments. The HudFactionCount struct marks
      // `setCount` readonly at the type level (it's a stable handle from
      // createSignal), but the runtime is a plain object literal, so the
      // monkey-patch is safe behind a structural cast.
      (charter as { setCount: typeof charter.setCount }).setCount = ((
        v: number | ((prev: number) => number),
      ) => {
        charterWrites++;
        return original(v as number);
      }) as typeof charter.setCount;

      applyFactionCounts(state, new Map([['charter', 6]]));
      expect(charter.count()).toBe(6);
      expect(charterWrites).toBe(1);

      // Same value — must not re-write.
      applyFactionCounts(state, new Map([['charter', 6]]));
      expect(charterWrites).toBe(1);

      // Changed value — re-writes once.
      applyFactionCounts(state, new Map([['charter', 5]]));
      expect(charterWrites).toBe(2);

      dispose();
    });
  });

  test('omitted factions zero out', () => {
    createRoot((dispose) => {
      const state = createHudState({
        seed: 0,
        factionIds: ['charter', 'marshalate'],
      });
      applyFactionCounts(
        state,
        new Map([
          ['charter', 6],
          ['marshalate', 6],
        ]),
      );
      // Marshalate wiped; charter still alive.
      applyFactionCounts(state, new Map([['charter', 4]]));
      const marshalate = state.factions.find((f) => f.id === 'marshalate')!;
      const charter = state.factions.find((f) => f.id === 'charter')!;
      expect(marshalate.count()).toBe(0);
      expect(charter.count()).toBe(4);
      dispose();
    });
  });

  test('unknown factions in input map are ignored', () => {
    createRoot((dispose) => {
      const state = createHudState({ seed: 0, factionIds: ['charter'] });
      applyFactionCounts(
        state,
        new Map([
          ['charter', 3],
          ['unknown', 99],
        ]),
      );
      expect(state.factions).toHaveLength(1);
      expect(state.factions[0]!.count()).toBe(3);
      dispose();
    });
  });
});
