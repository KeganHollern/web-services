// @vitest-environment node
//
// `time-control` reducer coverage. Each rule from
// docs/galaxy-commands.md has its own test below:
//   - host (peerId === hostPeerId) submission applies; the result's
//     `appliedMultiplier` matches the mode's clock multiplier.
//   - non-host submission is dropped with a `'not-host'` trace entry;
//     `appliedMultiplier` stays `null` so the host's
//     `clock.setMultiplier` does not run on a forged command.
//   - `null` `hostPeerId` (pre-bootstrap fixture) drops every command
//     fail-closed.
//   - last-applied-wins: two host commands in the same flattened list
//     resolve to the **second**'s multiplier.
//   - empty command list returns `appliedMultiplier: null` and an
//     empty trace.
//   - the four `TimeControlMode` values map onto their canonical
//     `SpeedMultiplier` table — the player-facing
//     `pause / 1× / 2× / 4×` set, with no `0.2×` debug step in scope.

import { describe, expect, test } from 'vitest';

import type { IssuedGalaxyCommand, TimeControlMode } from '../../commands';
import { applyTimeControlCommands } from '../timeControl';

const HOST: string = 'host-peer';
const GUEST: string = 'guest-peer';

function timeControl(
  peerId: string,
  factionId: string,
  mode: TimeControlMode,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: { type: 'time-control', payload: { mode } },
  };
}

describe('applyTimeControlCommands — host-only auth', () => {
  test('host submission applies and surfaces the new multiplier', () => {
    const result = applyTimeControlCommands([timeControl(HOST, 'charter', '2x')], HOST);
    expect(result.appliedMultiplier).toBe(2);
    expect(result.trace).toEqual([
      { factionId: 'charter', type: 'time-control', outcome: 'applied' },
    ]);
  });

  test('non-host submission is dropped with a "not-host" trace entry', () => {
    // The reducer drops any time-control command whose peerId !==
    // hostPeerId and writes a trace entry (galaxy-commands.md, Who may
    // do what). This is the gate-locally backstop for a forked / buggy
    // non-host client that bypasses the UI's disabled state and submits
    // anyway.
    const result = applyTimeControlCommands([timeControl(GUEST, 'marshalate', '4x')], HOST);
    expect(result.appliedMultiplier).toBeNull();
    expect(result.trace).toEqual([
      {
        factionId: 'marshalate',
        type: 'time-control',
        outcome: 'no-op',
        reason: 'not-host',
      },
    ]);
  });

  test('null hostPeerId drops every time-control command (fail-closed)', () => {
    // Pre-bootstrap fixtures and tests that don't pin a host should not
    // accidentally let any peer's time-control through. Passing `null`
    // is the explicit "no host bound yet" signal; it must NOT default
    // to "first peer wins" or "any peer is allowed".
    const result = applyTimeControlCommands(
      [timeControl(HOST, 'charter', '2x'), timeControl(GUEST, 'marshalate', '4x')],
      null,
    );
    expect(result.appliedMultiplier).toBeNull();
    expect(result.trace.length).toBe(2);
    for (const entry of result.trace) {
      expect(entry.outcome).toBe('no-op');
      expect(entry.reason).toBe('not-host');
    }
  });
});

describe('applyTimeControlCommands — composition', () => {
  test('empty command list yields appliedMultiplier=null and empty trace', () => {
    const result = applyTimeControlCommands([], HOST);
    expect(result.appliedMultiplier).toBeNull();
    expect(result.trace).toEqual([]);
  });

  test('non-time-control commands in the list are silently skipped', () => {
    // Mixed-type input is the common case — the galaxy reducer pass
    // hands the FULL flattened command list to every per-type reducer,
    // each filtering its own type. timeControl must not produce trace
    // entries for foreign commands.
    const mixed: IssuedGalaxyCommand[] = [
      {
        factionId: 'charter',
        peerId: HOST,
        command: {
          type: 'queue-build',
          payload: {
            planetId: 'planet-A',
            shipTemplateId: 'frigate',
            quantity: 1,
            newOrderIds: ['O-0'],
          },
        },
      },
      timeControl(HOST, 'charter', '4x'),
    ];
    const result = applyTimeControlCommands(mixed, HOST);
    expect(result.appliedMultiplier).toBe(4);
    // Only one trace entry — for the time-control command. The build
    // reducer is responsible for its own trace.
    expect(result.trace.length).toBe(1);
    expect(result.trace[0]!.type).toBe('time-control');
  });

  test('last-applied-wins: two host commands resolve to the second mode', () => {
    // Two time-control commands in the same packet resolve
    // last-applied-wins. The reducer walks the flattened list in input
    // order and the last successful application is what surfaces on
    // appliedMultiplier.
    const result = applyTimeControlCommands(
      [timeControl(HOST, 'charter', '2x'), timeControl(HOST, 'charter', 'pause')],
      HOST,
    );
    expect(result.appliedMultiplier).toBe(0);
    expect(result.trace.length).toBe(2);
    expect(result.trace[0]!.outcome).toBe('applied');
    expect(result.trace[1]!.outcome).toBe('applied');
  });

  test('host applied + non-host dropped: only the host command surfaces', () => {
    // The dropped non-host command must NOT clobber the host's earlier
    // valid multiplier — `appliedMultiplier` only tracks successful
    // applications.
    const result = applyTimeControlCommands(
      [timeControl(HOST, 'charter', '4x'), timeControl(GUEST, 'marshalate', 'pause')],
      HOST,
    );
    expect(result.appliedMultiplier).toBe(4);
    expect(result.trace[0]!.outcome).toBe('applied');
    expect(result.trace[1]!.outcome).toBe('no-op');
    expect(result.trace[1]!.reason).toBe('not-host');
  });
});

describe('applyTimeControlCommands — mode mapping', () => {
  // The four player-facing `TimeControlMode` values must map onto the
  // canonical `SpeedMultiplier` table. This pins the exact mapping —
  // a future widening (e.g. accidentally adding the `0.2×` debug step)
  // would fail this test before it reached the wire.
  const expectedMappings: ReadonlyArray<readonly [TimeControlMode, number]> = [
    ['pause', 0],
    ['1x', 1],
    ['2x', 2],
    ['4x', 4],
  ];
  for (const [mode, expectedMultiplier] of expectedMappings) {
    test(`mode "${mode}" maps to multiplier ${expectedMultiplier}`, () => {
      const result = applyTimeControlCommands([timeControl(HOST, 'charter', mode)], HOST);
      expect(result.appliedMultiplier).toBe(expectedMultiplier);
    });
  }
});
