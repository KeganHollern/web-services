// @vitest-environment node
//
// New Game flow picker coverage. Like the other `src/ui/**` suites (see
// LobbyRoot's lobby.test.ts header), the `solid-js/html` *rendering* is not
// exercised: under Vitest the `html` template resolves to the SSR stub, so the
// view is verified by manual smoke (docs/deployment.md — `src/ui/**` is coverage-exempt).
// What this suite pins, Node-side, is the pure logic each component renders
// from:
//
//   - FactionPicker: `initialFactionSelection` honors a valid `defaultFactionId`
//     and falls back to none-selected otherwise.
//   - ModePicker / NewGameFlow: `newGameModeTransition` forks SP→difficulty step
//     vs MP→navigate(mp/host-wait) and computes the guest faction;
//     `newGameDifficultyResult` assembles the terminal SP result.

import { describe, expect, test } from 'vitest';

import { findEra, type EraDefinition } from '@core/eras';

import { initialFactionSelection } from '../FactionPicker';
import { newGameDifficultyResult, newGameModeTransition } from '../NewGameFlow';

describe('FactionPicker — defaultFactionId honored', () => {
  const armistice = findEra('armistice') as EraDefinition;

  test('a valid default pre-selects that faction', () => {
    expect(initialFactionSelection(armistice, 'marshalate')).toBe('marshalate');
  });

  test('no default ⇒ none-selected (player must pick)', () => {
    expect(initialFactionSelection(armistice)).toBeNull();
  });

  test('a default that is not a faction of this era is ignored', () => {
    expect(initialFactionSelection(armistice, 'unknown')).toBeNull();
  });
});

describe('newGameModeTransition — mode picker emits the right transition', () => {
  test('SP navigates to the difficulty step (deferring the resolve)', () => {
    const t = newGameModeTransition('armistice', 'charter', 'sp');
    expect(t.kind).toBe('navigate');
    if (t.kind === 'navigate') {
      expect(t.route).toEqual({
        kind: 'new-game/difficulty',
        eraId: 'armistice',
        hostFactionId: 'charter',
      });
    }
  });

  test('MP navigates to mp/host-wait carrying the LobbyResult', () => {
    const t = newGameModeTransition('armistice', 'marshalate', 'mp');
    expect(t.kind).toBe('navigate');
    if (t.kind === 'navigate') {
      expect(t.route.kind).toBe('mp/host-wait');
      if (t.route.kind === 'mp/host-wait') {
        expect(t.route.result).toEqual({
          kind: 'new-game',
          era: 'armistice',
          hostFactionId: 'marshalate',
          guestFactionId: 'charter',
          mode: 'mp',
        });
      }
    }
  });

  test('throws on an unknown era (defensive — flow only reaches mode after valid picks)', () => {
    // Cast through unknown: the union forbids this at the type level, but the
    // runtime guard still protects against a malformed route frame.
    expect(() =>
      newGameModeTransition('not-an-era' as unknown as 'armistice', 'charter', 'sp'),
    ).toThrow();
  });
});

describe('newGameDifficultyResult — terminal SP step', () => {
  test('assembles an SP new-game result with auto-assigned guest + chosen difficulty', () => {
    const result = newGameDifficultyResult('armistice', 'charter', 'hard');
    expect(result).toEqual({
      kind: 'new-game',
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
      mode: 'sp',
      spDifficulty: 'hard',
    });
  });

  test('carries each difficulty preset name through verbatim', () => {
    for (const name of ['easy', 'normal', 'hard'] as const) {
      const result = newGameDifficultyResult('armistice', 'charter', name);
      expect(result.kind).toBe('new-game');
      if (result.kind === 'new-game') {
        expect(result.spDifficulty).toBe(name);
      }
    }
  });

  test('throws on an unknown era (defensive — same preconditions as the mode transition)', () => {
    expect(() =>
      newGameDifficultyResult('not-an-era' as unknown as 'armistice', 'charter', 'normal'),
    ).toThrow();
  });
});
