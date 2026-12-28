// JSON wire codec for command packets (galaxy-commands.md). `Peer.send` takes
// `Uint8Array` and never raw objects (sessions.md); this module is the single
// seam where command lists become bytes and back.
//
// Non-serializable detection. JSON.stringify silently drops functions and
// loses class-prototype information, which would let bugs hide until an
// online game. The `assertSerializable` walker rejects:
//   - functions, symbols, bigints (no JSON representation)
//   - class instances (anything whose prototype is neither Object.prototype
//     nor null nor Array.prototype) — this catches Three.js Vector3, Map,
//     Set, Date, custom classes, mutable miniplex world refs, etc.
// Encoding such a payload throws synchronously, so the bug surfaces at the
// call site that submitted the bad command rather than at the receiver where
// the type information is already lost.
//
// `decodeCommands` is intentionally trusting (no schema validation): payloads
// are typed as `unknown` at the Command level, and per-command sub-reducers
// own validation. A future schema-validation layer would slot in here.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.
// `TextEncoder` / `TextDecoder` are Node 18+ globals.

import type { Command, Packet } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeCommands(commands: readonly Command[]): Uint8Array {
  for (let i = 0; i < commands.length; i++) {
    assertSerializable(commands[i], `commands[${i}]`);
  }
  return encoder.encode(JSON.stringify(commands));
}

export function decodeCommands(bytes: Uint8Array): Command[] {
  const text = decoder.decode(bytes);
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error(`decodeCommands: expected JSON array at top level, got ${typeof parsed}`);
  }
  return parsed as Command[];
}

// Per-tick packet codec (galaxy-commands.md).
//
// Packets are the unit the lockstep gate buffers — every peer.send call from
// a Session emits exactly one encoded `Packet` per tick. `encodePacket`
// reuses the same `assertSerializable` walker as `encodeCommands` so a bad
// command payload trips at the call site that constructed the packet, not
// at the receiver where the type information is already lost.
//
// `decodePacket` validates the top-level envelope shape (`{ tick: number,
// commands: array }`) but does not narrow per-command payloads — the
// per-command sub-reducer owns that, same as `decodeCommands`.
export function encodePacket(packet: Packet): Uint8Array {
  for (let i = 0; i < packet.commands.length; i++) {
    assertSerializable(packet.commands[i], `commands[${i}]`);
  }
  return encoder.encode(JSON.stringify(packet));
}

export function decodePacket(bytes: Uint8Array): Packet {
  const text = decoder.decode(bytes);
  const parsed = JSON.parse(text) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `decodePacket: expected JSON object at top level, got ${
        Array.isArray(parsed) ? 'array' : typeof parsed
      }`,
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.tick !== 'number' || !Number.isFinite(obj.tick)) {
    throw new Error('decodePacket: missing or non-numeric `tick` field');
  }
  if (!Array.isArray(obj.commands)) {
    throw new Error('decodePacket: missing or non-array `commands` field');
  }
  return parsed as Packet;
}

// Walks `value` and throws on any node that cannot survive JSON round-trip
// without silent data loss. `path` is the dotted breadcrumb shown in errors.
function assertSerializable(value: unknown, path: string): void {
  if (value === null || value === undefined) return;

  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return;

  if (t === 'function') {
    throw new TypeError(`encodeCommands: non-serializable value at ${path} (function)`);
  }
  if (t === 'symbol' || t === 'bigint') {
    throw new TypeError(`encodeCommands: non-serializable value at ${path} (${t})`);
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertSerializable(value[i], `${path}[${i}]`);
    }
    return;
  }

  // Plain objects only. A class instance (THREE.Vector3, Map, Set, Date, the
  // user's own class) would JSON.stringify as a flat object and lose its
  // prototype on the wire. Reject up front so the call site fixes it rather
  // than discovering the loss during a desync investigation.
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const ctor = (value as { constructor?: { name?: string } }).constructor;
    const name = ctor?.name ?? 'unknown';
    throw new TypeError(
      `encodeCommands: non-serializable value at ${path} (class instance: ${name})`,
    );
  }

  for (const key of Object.keys(value as object)) {
    assertSerializable((value as Record<string, unknown>)[key], `${path}.${key}`);
  }
}
