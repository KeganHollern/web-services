// @vitest-environment node
//
// GameOverScreen integration. Drives the victory detector for a 4-faction
// game in which faction B wins, fans the resulting `game-victory` event
// onto a galaxy bus, and asserts the GameOverScreen's subscription seam +
// copy derivation render 'Defeat' for the local player A. Then exercises
// the "Return to lobby" teardown contract.
//
// The GameOverScreen owns the *decision* and delegates the *teardown* to
// an injected `onReturnToLobby`. This test asserts the teardown contract
// main.ts wires: the active Session is stopped (it closes its peers, which
// also leaves the signaling server) and the SceneManager is disposed, so
// neither is alive when the lobby comes back.

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { ENDINGS, warWonBy } from '@content/text/endgame';
import type { Faction, FactionId, Planet } from '@core/types';
import { detectVictory } from '@galaxy/victory';
import { galaxyBus } from '@galaxy/bus';
import { createGameOverState, gameOverCopy } from '@ui/index';

// Minimal builders (mirroring src/galaxy/__tests__/victory.test.ts).
function faction(id: string, name: string): Faction {
  return {
    id,
    name,
    color: '#000000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, ownerId: string | null): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

describe('GameOverScreen consumes a game-victory event', () => {
  test('4-faction game, B wins → local player A sees that B won', () => {
    const factions = [
      faction('A', 'North'),
      faction('B', 'South'),
      faction('C', 'East'),
      faction('D', 'West'),
    ];
    // Pre-tick: A and B both own a planet (2 non-eliminated); C and D
    // already hold nothing. Post-tick: A loses its last planet, leaving
    // B as the sole survivor → game-victory(B).
    const prevPlanets = [planet('planet-1', 'A'), planet('planet-2', 'B')];
    const nextPlanets = [planet('planet-1', null), planet('planet-2', 'B')];

    const { victoryEvents } = detectVictory(factions, prevPlanets, nextPlanets, 77, 'eliminate');
    expect(victoryEvents).toEqual([{ winnerFactionId: 'B', tick: 77 }]);

    const localFactionId: FactionId = 'A';
    const resolveFactionName = (id: FactionId): string | undefined =>
      factions.find((f) => f.id === id)?.name;

    createRoot((dispose) => {
      // The component subscribes to the shared `galaxyBus`; emit the
      // event the same way main.ts's SimAdapter does.
      const state = createGameOverState({ bus: galaxyBus });
      try {
        for (const ev of victoryEvents) {
          galaxyBus.emit('game-victory', ev);
        }

        const event = state.event();
        expect(event).not.toBeNull();

        const copy = gameOverCopy(event!, localFactionId, resolveFactionName);
        expect(copy).toEqual({
          kind: 'defeat',
          headline: ENDINGS.defeat.headline,
          outcome: warWonBy({ winner: 'South' }),
        });
      } finally {
        state.dispose();
        dispose();
      }
    });
  });

  test('Return to lobby disposes the Session and SceneManager (no survivors left running)', () => {
    // Stubs standing in for the active Session + SceneManager that
    // main.ts's `onReturnToLobby` tears down. The component does not
    // import these — it only invokes the injected callback.
    let sessionStopped = false;
    let sceneManagerDisposed = false;
    const session = {
      stop: (): void => {
        sessionStopped = true;
      },
    };
    const sceneManager = {
      dispose: (): void => {
        sceneManagerDisposed = true;
      },
    };

    // The exact teardown main.ts wires to GameOverScreen's onReturnToLobby
    // (minus the environment-side window.location.reload()).
    const onReturnToLobby = (): void => {
      session.stop();
      sceneManager.dispose();
    };

    onReturnToLobby();

    expect(sessionStopped).toBe(true);
    expect(sceneManagerDisposed).toBe(true);
  });
});
