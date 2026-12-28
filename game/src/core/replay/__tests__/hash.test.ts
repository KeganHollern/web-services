// Unit tests for the FNV-1a 64-bit hash primitive used by the replay
// canary. Coverage gap closed: the Node-side canary
// (`tests/replay.canary.test.ts`) only ever drives the happy path —
// these tests pin the finalize guards, the standalone convenience
// helper, and the byte-stable serializers (updateNumber / updateInt)
// directly so the deterministic-foundation coverage floor (80% per
// vite.config.ts) is met by unit tests rather than the integration
// canary alone.

import { describe, expect, test } from 'vitest';

import { Fnv1a64, fnv1a64Hex } from '../hash';

// FNV-1a 64-bit offset basis (RFC-style). With no bytes mixed in,
// digestHex() must return exactly this — pinning it here verifies the
// initial-state contract of the hasher and the 16-char zero-padding.
const FNV_OFFSET_BASIS_HEX = 'cbf29ce484222325';

describe('Fnv1a64 — finalize guards', () => {
  test('updateBytes throws once the hasher has been finalized', () => {
    const h = new Fnv1a64();
    h.digestHex();
    expect(() => h.updateBytes(new Uint8Array([1, 2, 3]))).toThrow(
      /Fnv1a64\.updateBytes: already finalized/,
    );
  });

  test('updateString throws once the hasher has been finalized', () => {
    const h = new Fnv1a64();
    h.digestHex();
    expect(() => h.updateString('hello')).toThrow(/Fnv1a64\.updateString: already finalized/);
  });

  test('updateByte throws once the hasher has been finalized', () => {
    const h = new Fnv1a64();
    h.digestHex();
    expect(() => h.updateByte(0x42)).toThrow(/Fnv1a64\.updateByte: already finalized/);
  });

  test('updateNumber throws once the hasher has been finalized (delegates to updateBytes)', () => {
    const h = new Fnv1a64();
    h.digestHex();
    expect(() => h.updateNumber(3.14)).toThrow(/Fnv1a64\.updateBytes: already finalized/);
  });

  test('updateInt throws once the hasher has been finalized (delegates to updateBytes)', () => {
    const h = new Fnv1a64();
    h.digestHex();
    expect(() => h.updateInt(42)).toThrow(/Fnv1a64\.updateBytes: already finalized/);
  });
});

describe('Fnv1a64 — digest contract', () => {
  test('digestHex on a fresh hasher is the FNV-1a 64-bit offset basis', () => {
    const h = new Fnv1a64();
    expect(h.digestHex()).toBe(FNV_OFFSET_BASIS_HEX);
  });

  test('digestHex is idempotent — calling twice returns the same digest', () => {
    const h = new Fnv1a64();
    h.updateString('the-long-armistice');
    h.updateNumber(1.5);
    h.updateInt(7);
    const first = h.digestHex();
    const second = h.digestHex();
    expect(first).toBe(second);
    expect(first).toHaveLength(16);
  });

  test('digestHex always produces a 16-char zero-padded hex string', () => {
    // No reliable way to force a small numeric digest without knowing
    // a colliding input, so we just verify the format invariant on a
    // representative input. The padStart(16, '0') guard in hash.ts is
    // load-bearing for cross-engine string equality.
    const h = new Fnv1a64();
    h.updateByte(0);
    const hex = h.digestHex();
    expect(hex).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('fnv1a64Hex — standalone convenience', () => {
  test('matches new Fnv1a64().updateString(s).digestHex() for ASCII input', () => {
    const s = 'replay-canary';
    const viaClass = (() => {
      const h = new Fnv1a64();
      h.updateString(s);
      return h.digestHex();
    })();
    expect(fnv1a64Hex(s)).toBe(viaClass);
  });

  test('matches the class for a multi-byte code unit (high-byte path)', () => {
    // U+2603 SNOWMAN — charCode 0x2603. The high byte (0x26) is
    // non-zero, so this exercises the `(c >> 8) & 0xff` mix step in
    // updateString that ASCII-only inputs leave at zero.
    const s = '☃';
    const viaClass = (() => {
      const h = new Fnv1a64();
      h.updateString(s);
      return h.digestHex();
    })();
    expect(fnv1a64Hex(s)).toBe(viaClass);
    // Also: a non-ASCII input must not collide with the empty-input
    // basis — confirms the high-byte mix actually contributes.
    expect(fnv1a64Hex(s)).not.toBe(FNV_OFFSET_BASIS_HEX);
  });

  test('produces a different digest for inputs that differ only in their high byte', () => {
    // 0x0061 ('a') vs 0x2061 (an obscure char). The low byte is
    // identical (0x61); only the high byte differs. If the hasher
    // were silently dropping the high byte the two digests would
    // collide.
    const lowOnly = fnv1a64Hex('a');
    const highMixed = fnv1a64Hex('⁡');
    expect(lowOnly).not.toBe(highMixed);
  });

  test('empty string produces the offset basis', () => {
    expect(fnv1a64Hex('')).toBe(FNV_OFFSET_BASIS_HEX);
  });
});

describe('Fnv1a64 — numeric serializers are stable', () => {
  test('updateNumber produces a stable digest for representative IEEE-754 values', () => {
    const inputs = [0, -0, 1, -1, Math.PI, Number.MAX_SAFE_INTEGER];
    const digestOf = (n: number): string => {
      const h = new Fnv1a64();
      h.updateNumber(n);
      return h.digestHex();
    };
    // Two runs of the same input must agree.
    for (const n of inputs) {
      expect(digestOf(n)).toBe(digestOf(n));
    }
    // Distinct inputs (excluding 0/-0 which have different bit
    // patterns under IEEE-754 setFloat64) must produce distinct
    // digests — a sanity floor that the f64 byte path is wired in.
    const digests = inputs.map(digestOf);
    expect(new Set(digests).size).toBe(inputs.length);
  });

  test('updateInt produces a stable digest for representative int32 values', () => {
    const inputs = [0, 1, -1, 2 ** 31 - 1, -(2 ** 31)];
    const digestOf = (n: number): string => {
      const h = new Fnv1a64();
      h.updateInt(n);
      return h.digestHex();
    };
    for (const n of inputs) {
      expect(digestOf(n)).toBe(digestOf(n));
    }
    const digests = inputs.map(digestOf);
    expect(new Set(digests).size).toBe(inputs.length);
  });

  test('updateInt truncates non-int32 inputs via | 0 (matches every JS engine)', () => {
    // 2^32 + 5 truncates to 5 under `n | 0`. The digest must equal
    // updateInt(5) — pins the i32ToBytes contract that core/replay
    // documents in the source.
    const a = (() => {
      const h = new Fnv1a64();
      h.updateInt(2 ** 32 + 5);
      return h.digestHex();
    })();
    const b = (() => {
      const h = new Fnv1a64();
      h.updateInt(5);
      return h.digestHex();
    })();
    expect(a).toBe(b);
  });

  test('updateBytes mixes raw bytes in order (sequence-sensitive)', () => {
    const ab = (() => {
      const h = new Fnv1a64();
      h.updateBytes(new Uint8Array([0xa, 0xb]));
      return h.digestHex();
    })();
    const ba = (() => {
      const h = new Fnv1a64();
      h.updateBytes(new Uint8Array([0xb, 0xa]));
      return h.digestHex();
    })();
    expect(ab).not.toBe(ba);
  });
});
