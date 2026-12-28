// FNV-1a 64-bit hash primitive for the replay-hash determinism canary
// (docs/determinism.md, The hash).
//
// Why FNV-1a 64-bit:
//   - No native bindings — pure BigInt arithmetic, identical in Node,
//     Chromium, and Firefox. The harness from `tests/determinism/` already
//     verified BigInt behaves identically across browsers (BigInt is
//     ECMAScript-specified, unlike `Math.cos`).
//   - Wide enough that birthday-collision risk is negligible for the
//     ~600-tick canary fixture and any future v1 fixtures.
//   - Trivial to implement; no dependency adds.
//
// What this module owns:
//   - The byte-level FNV-1a 64 primitive (`Fnv1a64`) and the
//     stable-byte serializers `f64ToBytes` / `i32ToBytes` it consumes.
//   - The standalone `fnv1a64Hex(string)` convenience for hashing a
//     pre-canonicalized string.
//
// What this module does NOT own:
//   - The canonical iteration order over a battle world or galaxy state.
//     Those live in `@battle/replay/canonicalize` and
//     `@galaxy/replay/canonicalize`. Splitting hash primitive from
//     domain-specific canonicalizers keeps the layering clean: `core/`
//     stays free of `battle/` imports.
//
// Determinism contract:
//   - BigInt arithmetic is ECMAScript-specified; the multiply-and-mask
//     loop produces identical bytes on every conformant engine.
//   - `DataView.setFloat64(..., false)` pins big-endian byte order so the
//     hex representation is host-endianness-independent.
//   - Number → bytes serialization rounds nothing — IEEE-754 floats are
//     copied bit-for-bit into the hash.

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

// f64 → 8 bytes (big-endian). The hash treats numbers as their IEEE-754
// representation; the canonicalizer exposes raw `number`s and we convert
// here. NaN payloads aren't normalized — sim code is required to produce
// identical NaNs (or no NaNs) per the determinism contract, and the
// canary will fail with a divergence report if it doesn't.
function f64ToBytes(n: number): Uint8Array {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, n, false);
  return new Uint8Array(buf);
}

// Signed 32-bit int → 4 bytes (big-endian). `n | 0` truncates to int32 in
// the same way every JS engine does.
function i32ToBytes(n: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setInt32(0, n | 0, false);
  return new Uint8Array(buf);
}

/**
 * Streaming FNV-1a 64-bit hasher. Construct, call `update*` in canonical
 * order, then `digestHex()`. Once `digestHex` is called the instance is
 * finalized; further `update*` calls throw so the canonicalizer cannot
 * accidentally hash post-finalization state.
 */
export class Fnv1a64 {
  private h: bigint = FNV_OFFSET_BASIS_64;
  private finalized = false;

  /** Mix in raw bytes. */
  updateBytes(bytes: Uint8Array): void {
    if (this.finalized) {
      throw new Error('Fnv1a64.updateBytes: already finalized');
    }
    let h = this.h;
    for (let i = 0; i < bytes.length; i++) {
      h ^= BigInt(bytes[i]!);
      h = (h * FNV_PRIME_64) & MASK_64;
    }
    this.h = h;
  }

  /** Mix in a UTF-16 string by code unit. */
  updateString(s: string): void {
    if (this.finalized) {
      throw new Error('Fnv1a64.updateString: already finalized');
    }
    let h = this.h;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      // Two bytes per code unit, big-endian. Hashing both bytes (rather
      // than `c & 0xff`) keeps non-ASCII inputs unique.
      h ^= BigInt((c >> 8) & 0xff);
      h = (h * FNV_PRIME_64) & MASK_64;
      h ^= BigInt(c & 0xff);
      h = (h * FNV_PRIME_64) & MASK_64;
    }
    this.h = h;
  }

  /** Mix in an IEEE-754 double (8 bytes, big-endian). */
  updateNumber(n: number): void {
    this.updateBytes(f64ToBytes(n));
  }

  /** Mix in an int32 (4 bytes, big-endian). */
  updateInt(n: number): void {
    this.updateBytes(i32ToBytes(n));
  }

  /** Mix in an unsigned byte. */
  updateByte(b: number): void {
    if (this.finalized) {
      throw new Error('Fnv1a64.updateByte: already finalized');
    }
    let h = this.h;
    h ^= BigInt(b & 0xff);
    h = (h * FNV_PRIME_64) & MASK_64;
    this.h = h;
  }

  /** Finalize and return the 16-char hex digest. */
  digestHex(): string {
    this.finalized = true;
    return this.h.toString(16).padStart(16, '0');
  }
}

/**
 * Convenience: FNV-1a 64-bit over a single string. Equivalent to
 * `new Fnv1a64().updateString(s).digestHex()` but reads better at call
 * sites that already have a fully-built canonical string.
 */
export function fnv1a64Hex(s: string): string {
  const h = new Fnv1a64();
  h.updateString(s);
  return h.digestHex();
}

/**
 * Per-tick fingerprint emitted by replay runners. The `tick` is the
 * Session-committed tick that produced this state; `hash` is the 16-char
 * hex digest. `canonical` is the human-readable canonical state string —
 * carried alongside the hash so a divergence report can diff component
 * fields without re-running the replay.
 */
export type TickHash = {
  readonly tick: number;
  readonly hash: string;
  readonly canonical: string;
};
