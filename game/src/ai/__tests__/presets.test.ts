// Every difficulty shares commander tactics, with distinct seeded reaction speeds.
import { describe, expect, test } from 'vitest';
import { SIDES } from '@content/text/sides';
import { startingCredits } from '@core/balance';
import { RngStream } from '@core/rng';
import type { Faction } from '@core/types';
import { decodePacket } from '@session/encoding';
import type { AiCommand } from '@session/aiPeer';
import {
  CommanderAiDriver,
  createCommanderAiPeer,
  applyAiStartingCreditsBonus,
  DEFAULT_AI_DIFFICULTY,
  aiDifficultyPresets,
  type AiDifficultyPresetName,
} from '../index';
import { createSixSystemGalaxy } from '../__fixtures__/sixSystem';
import { makeGalaxy, ships } from '../commander/__tests__/helpers';

const MARSHALATE = 'marshalate';
const CHARTER = 'charter';
const difficulties = ['easy', 'normal', 'hard'] as const;

describe('commander difficulty presets', () => {
  test('preserves the existing timing and opening-credit curve', () => {
    expect(aiDifficultyPresets).toEqual({
      easy: {
        cadenceK: 200,
        cadenceJitterTicks: 30,
        startingCreditsBonus: -100,
        perfectInfo: true,
      },
      normal: { cadenceK: 60, cadenceJitterTicks: 20, startingCreditsBonus: 75, perfectInfo: true },
      hard: { cadenceK: 20, cadenceJitterTicks: 3, startingCreditsBonus: 600, perfectInfo: true },
    });
    expect(DEFAULT_AI_DIFFICULTY).toBe('normal');
  });

  test.each(difficulties)(
    '%s coordinates multiple fleets through the production peer factory',
    async (name) => {
      // Three fleets must combine to defend home. Each alone is too weak;
      // this exercises the commander's global assignment through its public factory.
      const galaxy = makeGalaxy({
        planets: [
          { id: 'home', owner: MARSHALATE, capturingFaction: CHARTER, captureProgress: 0.2 },
          { id: 'a', owner: MARSHALATE },
          { id: 'b', owner: MARSHALATE },
        ],
        fleets: [
          { id: 'enemy', owner: CHARTER, at: 'home', ships: ships('dd') },
          { id: 'r1', owner: MARSHALATE, at: 'a', ships: ships('cccc') },
          { id: 'r2', owner: MARSHALATE, at: 'b', ships: ships('cccc') },
          { id: 'r3', owner: MARSHALATE, at: 'b', ships: ships('cccc') },
        ],
        lanes: [
          ['home', 'a'],
          ['home', 'b'],
        ],
      });
      const peer = createCommanderAiPeer({
        ...aiDifficultyPresets[name],
        peerId: 'ai',
        factionId: MARSHALATE,
        rng: new RngStream('preset-factory'),
      });
      const commands: AiCommand[] = [];
      peer.onMessage((bytes) => commands.push(...decodePacket(bytes).commands));
      try {
        peer.notifyTickCommitted(0, galaxy);
        await Promise.resolve();
        expect(commands).toContainEqual(
          expect.objectContaining({
            type: 'route-fleet',
            payload: { fleetIds: ['r1', 'r2', 'r3'], destinationPlanetId: 'planet-home' },
          }),
        );
      } finally {
        peer.close();
      }
    },
  );

  function reactionTicks(name: AiDifficultyPresetName): number[] {
    const driver = new CommanderAiDriver({
      ...aiDifficultyPresets[name],
      factionId: MARSHALATE,
      rng: new RngStream('preset-reactions'),
    });
    // A static, solvent snapshot has build work at every evaluation, making
    // command-emission ticks observable without adding test hooks to the driver.
    const snapshot = createSixSystemGalaxy();
    const ticks = new Set<number>();
    let tick = 0;
    driver.attach({ submit: () => ticks.add(tick) });
    for (; tick < 1800; tick++) driver.onTickCommitted(tick, snapshot);
    driver.onClose();
    return [...ticks];
  }

  test.each(difficulties)(
    '%s reactions respect the preset and repeat from the same seed',
    (name) => {
      const ticks = reactionTicks(name);
      const { cadenceK, cadenceJitterTicks } = aiDifficultyPresets[name];
      expect(ticks[0]).toBe(0);
      expect(ticks.length).toBeGreaterThan(1);
      for (let i = 1; i < ticks.length; i++) {
        const gap = ticks[i]! - ticks[i - 1]!;
        expect(gap).toBeGreaterThanOrEqual(cadenceK - cadenceJitterTicks);
        expect(gap).toBeLessThanOrEqual(cadenceK + cadenceJitterTicks);
      }
      expect(reactionTicks(name)).toEqual(ticks);
    },
  );

  test('higher difficulties react more frequently', () => {
    const counts = difficulties.map((name) => reactionTicks(name).length);
    expect(counts[0]).toBeLessThan(counts[1]!);
    expect(counts[1]).toBeLessThan(counts[2]!);
  });
});

describe('applyAiStartingCreditsBonus (ai.md)', () => {
  function twoFactionGalaxy(): {
    readonly factions: readonly Faction[];
  } {
    return {
      factions: [
        {
          id: CHARTER,
          name: SIDES.charter.name,
          color: SIDES.charter.color,
          credits: startingCredits,
          bankruptcy: { status: 'solvent', counter: 0 },
        },
        {
          id: MARSHALATE,
          name: SIDES.marshalate.name,
          color: SIDES.marshalate.color,
          credits: startingCredits,
          bankruptcy: { status: 'solvent', counter: 0 },
        },
      ],
    };
  }

  test('positive bonus lands on AI faction only; human untouched', () => {
    const galaxy = twoFactionGalaxy();
    const next = applyAiStartingCreditsBonus(galaxy, MARSHALATE, 200);
    const charter = next.factions.find((f) => f.id === CHARTER)!;
    const marshalate = next.factions.find((f) => f.id === MARSHALATE)!;
    expect(charter.credits).toBe(startingCredits); // unchanged
    expect(marshalate.credits).toBe(startingCredits + 200);
  });

  test('negative bonus subtracts from AI faction', () => {
    const galaxy = twoFactionGalaxy();
    const next = applyAiStartingCreditsBonus(galaxy, MARSHALATE, -100);
    const marshalate = next.factions.find((f) => f.id === MARSHALATE)!;
    expect(marshalate.credits).toBe(startingCredits - 100);
  });

  test('bonus floors at 0 (cannot start the AI in bankruptcy)', () => {
    const galaxy = twoFactionGalaxy();
    // A -10_000 bonus against startingCredits=500 should clamp to 0, not
    // produce a negative balance that would trip the bankruptcy state
    // machine immediately (economy.md).
    const next = applyAiStartingCreditsBonus(galaxy, MARSHALATE, -10_000);
    const marshalate = next.factions.find((f) => f.id === MARSHALATE)!;
    expect(marshalate.credits).toBe(0);
  });

  test('bonus = 0 returns the same galaxy reference (no-op fast path)', () => {
    // An explicit bonus=0 must not produce a pointless GalaxyState copy.
    // Reference identity proves the no-op branch fired. (The `normal` preset
    // now carries a +75 bonus, but the no-op fast path is still reachable for
    // any future preset/scenario that pins bonus=0.)
    const galaxy = twoFactionGalaxy();
    const next = applyAiStartingCreditsBonus(galaxy, MARSHALATE, 0);
    expect(next).toBe(galaxy);
  });

  test('unknown AI faction id is a no-op on credits (defensive)', () => {
    // Passing a faction id that doesn't exist in the galaxy is a bootstrap
    // bug worth not silently crashing on — the helper returns a galaxy
    // whose factions match the input untouched. (Loud failure would be a
    // reasonable alternative; we'd revisit if the SP wiring ever drifts.)
    const galaxy = twoFactionGalaxy();
    const next = applyAiStartingCreditsBonus(galaxy, 'no-such-faction', 200);
    for (const f of next.factions) {
      expect(f.credits).toBe(startingCredits);
    }
  });
});
