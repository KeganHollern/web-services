// @vitest-environment node
//
// GameOverScreen coverage. Like the other `src/ui/**` suites (see
// `timeControlBar.test.ts` header), the `solid-js/html` *rendering* is
// not exercised here: under Vitest the `html` template resolves to the
// SSR-only stub, so the view is checked by hand in `?scene=galaxy`. What
// this suite pins, Node-side:
//
//   - `gameOverCopy` produces the correct headline + kind for each of the
//     three outcome states (Victory / Defeat / Draw), from the local
//     player's perspective. This IS the copy the modal renders — the test
//     stands in for "renders correct copy for each state".
//   - `createGameOverState` subscribes to `game-victory` on the supplied
//     mitt bus, mirrors the latest payload onto its signal, and detaches
//     on `dispose()`.

import mitt, { type Emitter } from 'mitt';
import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { ENDINGS, warWonBy } from '@content/text/endgame';
import { SIDES } from '@content/text/sides';
import type { FactionId } from '@core/types';
import type { GalaxyEvents } from '@galaxy/bus';
import type { GameVictoryEvent } from '@galaxy/victory';

import { createGameOverState, gameOverCopy } from '../GameOverScreen';

// Stand-in roster: the active game's `GalaxyState.factions` is the
// canonical name source at runtime; here a plain map suffices.
const FACTION_NAMES: Record<string, string> = {
  charter: SIDES.charter.name,
  marshalate: SIDES.marshalate.name,
};
const resolveName = (id: FactionId): string | undefined => FACTION_NAMES[id];

function victory(winnerFactionId: FactionId | null): GameVictoryEvent {
  return { winnerFactionId, tick: 42 };
}

describe('gameOverCopy — three outcome states', () => {
  test('winner === local faction → Victory', () => {
    expect(gameOverCopy(victory('charter'), 'charter', resolveName)).toEqual({
      kind: 'victory',
      headline: 'Victory',
      outcome: 'The Charter has won the war.',
    });
  });

  test('winner is another faction → Defeat, naming the winner', () => {
    expect(gameOverCopy(victory('marshalate'), 'charter', resolveName)).toEqual({
      kind: 'defeat',
      headline: 'Defeat',
      outcome: 'The Marshalate has won the war.',
    });
  });

  test('winner === null → Draw', () => {
    expect(gameOverCopy(victory(null), 'charter', resolveName)).toEqual({
      kind: 'draw',
      headline: 'Draw',
      outcome: ENDINGS.draw.outcome,
    });
  });

  test('a side the texts don’t know: its roster name, then its id', () => {
    const named = gameOverCopy(victory('ghost'), 'ghost', () => 'Ghosts');
    expect(named.outcome).toBe(warWonBy({ winner: 'Ghosts' }));
    expect(gameOverCopy(victory('ghost'), 'charter', resolveName).outcome).toBe(
      warWonBy({ winner: 'ghost' }),
    );
  });

  test('a won tutorial is no won war; a lost one is a defeat like any other', () => {
    expect(gameOverCopy(victory('charter'), 'charter', resolveName, true)).toEqual({
      kind: 'victory',
      headline: ENDINGS.tutorial.headline,
      outcome: ENDINGS.tutorial.outcome,
    });
    expect(gameOverCopy(victory('marshalate'), 'charter', resolveName, true).kind).toBe('defeat');
  });
});

describe('createGameOverState — bus subscription seam', () => {
  test('event() is null until a game-victory fires', () => {
    createRoot((dispose) => {
      const bus: Emitter<GalaxyEvents> = mitt<GalaxyEvents>();
      const state = createGameOverState({ bus });
      expect(state.event()).toBeNull();
      state.dispose();
      dispose();
    });
  });

  test('event() mirrors the latest game-victory payload', () => {
    createRoot((dispose) => {
      const bus: Emitter<GalaxyEvents> = mitt<GalaxyEvents>();
      const state = createGameOverState({ bus });
      const payload = victory('marshalate');
      bus.emit('game-victory', payload);
      expect(state.event()).toEqual(payload);
      state.dispose();
      dispose();
    });
  });

  test('dispose() detaches the subscription — later events are ignored', () => {
    createRoot((dispose) => {
      const bus: Emitter<GalaxyEvents> = mitt<GalaxyEvents>();
      const state = createGameOverState({ bus });
      state.dispose();
      bus.emit('game-victory', victory('charter'));
      expect(state.event()).toBeNull();
      dispose();
    });
  });
});
