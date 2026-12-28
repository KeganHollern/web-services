import { describe, expect, test } from 'vitest';
import { decodeCommands, decodePacket, encodeCommands, encodePacket } from '../encoding';
import type { Command, Packet } from '../types';

describe('encoding', () => {
  test('encode → decode round-trips a galaxy-scoped command', () => {
    const cmds: Command[] = [
      {
        scope: { kind: 'galaxy' },
        type: 'route-fleet',
        payload: { fleetIds: ['F1', 'F17'], destinationPlanetId: 'P5' },
        issuedAtTick: 1244,
        targetTick: 1247,
      },
    ];
    const decoded = decodeCommands(encodeCommands(cmds));
    expect(decoded).toEqual(cmds);
  });

  test('encode → decode preserves a battle-scoped CommandScope (encounterId)', () => {
    // The discriminated union must survive JSON: tag + payload field both
    // present after round-trip, no field aliasing or coercion.
    const cmds: Command[] = [
      {
        scope: { kind: 'battle', encounterId: 'enc-7' },
        type: 'noop',
        payload: {},
        issuedAtTick: 100,
        targetTick: 102,
      },
    ];
    const decoded = decodeCommands(encodeCommands(cmds));
    expect(decoded).toEqual(cmds);
    // Narrow the tag so a future payload-shape regression is caught.
    expect(decoded[0]!.scope.kind).toBe('battle');
    if (decoded[0]!.scope.kind === 'battle') {
      expect(decoded[0]!.scope.encounterId).toBe('enc-7');
    }
  });

  test('encode → decode round-trips a mixed packet of multiple commands', () => {
    const cmds: Command[] = [
      {
        scope: { kind: 'galaxy' },
        type: 'queue-build',
        payload: {
          planetId: 'P3',
          shipTemplateId: 'frigate',
          quantity: 1,
          newOrderIds: ['O892'],
        },
        issuedAtTick: 1244,
        targetTick: 1247,
      },
      {
        scope: { kind: 'battle', encounterId: 'enc-1' },
        type: 'noop',
        payload: { value: 42 },
        issuedAtTick: 1244,
        targetTick: 1247,
      },
    ];
    expect(decodeCommands(encodeCommands(cmds))).toEqual(cmds);
  });

  test('encode of empty packet yields a non-empty Uint8Array (the JSON `[]`)', () => {
    // sessions.md / galaxy-commands.md — an empty packet is still a gate
    // ack; it must encode to bytes, not collapse to an empty buffer.
    const bytes = encodeCommands([]);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(decodeCommands(bytes)).toEqual([]);
  });

  test('encode rejects a payload containing a function', () => {
    const cmds = [
      {
        scope: { kind: 'galaxy' as const },
        type: 'noop',
        payload: { cb: () => 1 },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];
    expect(() => encodeCommands(cmds as readonly Command[])).toThrow(/non-serializable.*function/i);
  });

  test('encode rejects a payload containing a Three.js-style class instance', () => {
    // Standing in for THREE.Vector3 without importing three (session/ stays
    // browser-free). The detection key is "prototype is not Object.prototype":
    // any class instance — Vector3, Map, Set, Date, miniplex world ref —
    // trips the same guard.
    class Vector3 {
      x: number;
      y: number;
      z: number;
      constructor(x: number, y: number, z: number) {
        this.x = x;
        this.y = y;
        this.z = z;
      }
      length(): number {
        return Math.sqrt(this.x * this.x + this.y * this.y + this.z * this.z);
      }
    }
    const cmds = [
      {
        scope: { kind: 'galaxy' as const },
        type: 'noop',
        payload: { position: new Vector3(1, 2, 3) },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];
    expect(() => encodeCommands(cmds as readonly Command[])).toThrow(/non-serializable.*Vector3/);
  });

  test('encode rejects a Map nested inside payload', () => {
    const cmds = [
      {
        scope: { kind: 'galaxy' as const },
        type: 'noop',
        payload: { lookup: new Map([['a', 1]]) },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];
    expect(() => encodeCommands(cmds as readonly Command[])).toThrow(/non-serializable/);
  });

  test('encode rejects a bigint in payload', () => {
    const cmds = [
      {
        scope: { kind: 'galaxy' as const },
        type: 'noop',
        payload: { big: 10n },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];
    expect(() => encodeCommands(cmds as readonly Command[])).toThrow(/non-serializable.*bigint/i);
  });

  test('encode accepts a deeply nested plain-object payload', () => {
    const cmds: Command[] = [
      {
        scope: { kind: 'galaxy' },
        type: 'noop',
        payload: {
          a: { b: { c: [1, 2, { d: null }] } },
        },
        issuedAtTick: 0,
        targetTick: 0,
      },
    ];
    expect(() => encodeCommands(cmds)).not.toThrow();
  });

  test('decode rejects a non-array top-level JSON value', () => {
    const bytes = new TextEncoder().encode('{"not":"array"}');
    expect(() => decodeCommands(bytes)).toThrow(/array/);
  });
});

describe('packet codec', () => {
  test('encodePacket → decodePacket round-trips a populated packet', () => {
    const packet: Packet = {
      tick: 1247,
      commands: [
        {
          scope: { kind: 'galaxy' },
          type: 'route-fleet',
          payload: { fleetIds: ['F12'], destinationPlanetId: 'P5' },
          issuedAtTick: 1244,
          targetTick: 1247,
        },
        {
          scope: { kind: 'battle', encounterId: 'enc-1' },
          type: 'noop',
          payload: { value: 42 },
          issuedAtTick: 1244,
          targetTick: 1247,
        },
      ],
    };
    expect(decodePacket(encodePacket(packet))).toEqual(packet);
  });

  test('encodePacket → decodePacket round-trips an empty (gate-ack) packet', () => {
    // sessions.md — an empty packet IS the explicit "no input this tick"
    // gate ack. It must encode to non-empty bytes so a transport that
    // rejects zero-length frames still sees it.
    const packet: Packet = { tick: 0, commands: [] };
    const bytes = encodePacket(packet);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(decodePacket(bytes)).toEqual(packet);
  });

  test('encodePacket runs the same non-serializable check as encodeCommands', () => {
    const packet = {
      tick: 5,
      commands: [
        {
          scope: { kind: 'galaxy' as const },
          type: 'noop',
          payload: { fn: () => 1 },
          issuedAtTick: 5,
          targetTick: 5,
        },
      ],
    };
    expect(() => encodePacket(packet as Packet)).toThrow(/non-serializable.*function/i);
  });

  test('decodePacket rejects a top-level array (commands-only legacy shape)', () => {
    const bytes = new TextEncoder().encode('[]');
    expect(() => decodePacket(bytes)).toThrow(/object/);
  });

  test('decodePacket rejects a missing or non-numeric tick field', () => {
    expect(() => decodePacket(new TextEncoder().encode('{"commands":[]}'))).toThrow(/tick/);
    expect(() => decodePacket(new TextEncoder().encode('{"tick":"oops","commands":[]}'))).toThrow(
      /tick/,
    );
  });

  test('decodePacket rejects a missing or non-array commands field', () => {
    expect(() => decodePacket(new TextEncoder().encode('{"tick":3}'))).toThrow(/commands/);
    expect(() => decodePacket(new TextEncoder().encode('{"tick":3,"commands":"oops"}'))).toThrow(
      /commands/,
    );
  });
});
