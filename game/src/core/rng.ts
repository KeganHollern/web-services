// Deterministic, seeded RNG wrapper around `seedrandom`.
//
// The determinism contract (determinism.md) requires every random number
// consumed by sim code to flow through here — direct Math.random would break
// replay determinism, AI lookahead, and the lockstep gate.
//
// `fork(label)` derives an independent child stream from a snapshot of the
// parent's *current* state plus the label, without advancing the parent. That
// is how a per-encounter battle stream stays isolated from the galaxy stream:
// every peer at the same galaxy tick with the same encounter id derives
// bit-identical battle randomness.

import seedrandom from 'seedrandom';

export type RngSeed = number | string;

export class RngStream {
  readonly #prng: seedrandom.StatefulPRNG<seedrandom.State.Arc4>;

  constructor(seed: RngSeed) {
    this.#prng = seedrandom(String(seed), { state: true });
  }

  next(): number {
    return this.#prng();
  }

  int(min: number, max: number): number {
    if (!Number.isInteger(min) || !Number.isInteger(max)) {
      throw new Error(`RngStream.int: min and max must be integers (got ${min}, ${max})`);
    }
    if (max < min) {
      throw new Error(`RngStream.int: max (${max}) must be >= min (${min})`);
    }
    return min + Math.floor(this.#prng() * (max - min + 1));
  }

  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) {
      throw new Error('RngStream.pick: cannot pick from empty array');
    }
    return arr[this.int(0, arr.length - 1)] as T;
  }

  fork(label: string): RngStream {
    const snapshot = this.#prng.state();
    return new RngStream(`${label}::${JSON.stringify(snapshot)}`);
  }
}
