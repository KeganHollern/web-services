// @vitest-environment node
//
// CommanderAiDriver — lifecycle guards, cadence schedule, and the
// run-twice command-stream determinism gate (ai.md).

import { describe, expect, test } from 'vitest';

import { RngStream } from '@core/rng';
import type { GalaxySnapshot } from '@core/types';
import type { AiCommand, AiSubmitContext } from '@session/aiPeer';

import { createSixSystemGalaxy } from '../../__fixtures__/sixSystem';
import { CommanderAiDriver } from '../driver';
import { makeGalaxy, ships } from './helpers';

function collector(): { ctx: AiSubmitContext; commands: AiCommand[] } {
  const commands: AiCommand[] = [];
  return {
    ctx: {
      submit(cmd: AiCommand): void {
        commands.push(cmd);
      },
    },
    commands,
  };
}

function makeDriver(opts?: { cadenceK?: number; cadenceJitterTicks?: number }) {
  return new CommanderAiDriver({
    factionId: 'marshalate',
    cadenceK: opts?.cadenceK ?? 10,
    cadenceJitterTicks: opts?.cadenceJitterTicks ?? 0,
    rng: new RngStream('commander-test'),
    perfectInfo: true,
  });
}

describe('lifecycle', () => {
  test('attach twice throws', () => {
    const driver = makeDriver();
    driver.attach(collector().ctx);
    expect(() => driver.attach(collector().ctx)).toThrow(/attach called twice/);
  });

  test('onTickCommitted before attach throws', () => {
    const driver = makeDriver();
    expect(() => driver.onTickCommitted(0, createSixSystemGalaxy() as GalaxySnapshot)).toThrow(
      /not attached/,
    );
  });

  test('onTickCommitted after onClose throws', () => {
    const driver = makeDriver();
    driver.attach(collector().ctx);
    driver.onClose();
    expect(() => driver.onTickCommitted(0, createSixSystemGalaxy() as GalaxySnapshot)).toThrow(
      /not attached/,
    );
  });

  test('constructor rejects bad cadence configuration', () => {
    expect(() => makeDriver({ cadenceK: 0 })).toThrow(/cadenceK/);
    expect(() => makeDriver({ cadenceK: 10, cadenceJitterTicks: 10 })).toThrow(/cadenceJitter/);
  });
});

describe('cadence', () => {
  test('evaluates only on the cadence boundary (jitter 0)', () => {
    const driver = makeDriver({ cadenceK: 10 });
    const { ctx, commands } = collector();
    driver.attach(ctx);
    const galaxy = createSixSystemGalaxy() as GalaxySnapshot;
    for (let t = 1; t <= 9; t++) driver.onTickCommitted(t, galaxy);
    expect(commands).toHaveLength(0);
    driver.onTickCommitted(10, galaxy);
    expect(commands.length).toBeGreaterThan(0);
  });

  test('an eliminated faction issues no orders', () => {
    const galaxy = makeGalaxy({
      planets: [{ id: 'home', owner: 'charter' }],
      fleets: [{ id: 'cha', owner: 'charter', at: 'home', ships: ships('c') }],
      lanes: [],
    });
    const driver = makeDriver({ cadenceK: 1 });
    const { ctx, commands } = collector();
    driver.attach(ctx);
    driver.onTickCommitted(1, galaxy);
    expect(commands).toHaveLength(0);
  });
});

describe('determinism', () => {
  test('the same snapshot sequence emits identical commands even when collection order is reversed', () => {
    // Multi-eval run over an evolving-enough input: the static fixture is
    // fed at increasing ticks, so the cadence/jitter schedule, the mission
    // ledger carry, and the id minting all exercise across evaluations.
    const run = (reverse = false): AiCommand[] => {
      const driver = new CommanderAiDriver({
        factionId: 'marshalate',
        cadenceK: 10,
        cadenceJitterTicks: 3,
        rng: new RngStream('commander-determinism'),
        perfectInfo: true,
      });
      const { ctx, commands } = collector();
      driver.attach(ctx);
      const initial = createSixSystemGalaxy() as GalaxySnapshot;
      const galaxy = reverse
        ? {
            ...initial,
            planets: initial.planets
              .slice()
              .reverse()
              .map((p) => ({ ...p, garrison: p.garrison.slice().reverse() })),
            fleets: initial.fleets
              .slice()
              .reverse()
              .map((f) => ({ ...f, ships: f.ships.slice().reverse() })),
            hyperlanes: initial.hyperlanes.slice().reverse(),
          }
        : initial;
      for (let t = 1; t <= 120; t++) driver.onTickCommitted(t, galaxy);
      return commands;
    };
    const a = run();
    const b = run(true);
    expect(a.length).toBeGreaterThan(0);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });
});
