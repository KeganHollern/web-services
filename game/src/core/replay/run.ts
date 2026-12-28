// Replay runner — orchestration layer for the determinism canary
// (docs/determinism.md, The replay tests).
//
// Architectural shape:
//   - This module owns the *orchestration*: load fixture → bootstrap
//     host → drive ticks → record `TickHash` per tick → return list.
//   - The host shape (`ReplayHost`) is an interface; the concrete
//     BattleScene-driven implementation lives in `@battle/replay/host`
//     so this module stays free of `@battle/` runtime imports. `core/`
//     runs in Node without a browser, so the tests can call it directly.
//
// The runner is intentionally minimal. Diff/divergence reporting is the
// caller's concern: `runReplay` returns the full `TickHash[]`; the
// canary tests compare and emit the diff. Keeping the runner pure makes
// it reusable for future analysis tools (e.g. "compare hash list
// against a committed golden", "find first divergent tick across two
// runs", "fingerprint a save-file load").
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { ReplayFixture } from './fixture';
import { FIXTURE_SCHEMA_VERSION } from './fixture';
import type { TickHash } from './hash';

/**
 * A replay host runs one fixture and exposes per-tick hashing. Concrete
 * hosts (currently only `@battle/replay/host`'s BattleScene-based one)
 * encapsulate sim wiring, peer setup, and canonical-state extraction.
 */
export type ReplayHost = {
  /**
   * Drive one Session-committed tick. Returns once the tick has been
   * gated through (loopback microtasks drained, `SimAdapter.onTick`
   * returned). Implementations should fail loudly if the gate fails
   * to open — a stalled gate is exactly the kind of bug this canary
   * exists to catch.
   */
  tickOne(): Promise<void>;

  /**
   * Compute the canonical state hash for the tick that JUST committed.
   * Called after `tickOne()` resolves. The `tick` argument is the
   * 0-based index in the fixture's tick stream — implementations stamp
   * it onto the returned `TickHash` for diagnostic correlation but do
   * not use it for state lookup (the state is whatever the sim produced
   * on the most recent tick).
   */
  hashAfterTick(tick: number): TickHash;

  /**
   * Tear down sim wiring. Idempotent. Hosts MUST `dispose` regardless
   * of whether `runReplay` returns normally or throws — the runner
   * always calls this in its `finally` block.
   */
  dispose(): void;
};

export type ReplayHostFactory = (fixture: ReplayFixture) => Promise<ReplayHost>;

/**
 * Drive `fixture.ticks` ticks through `host` and return the per-tick
 * hash list. The list has exactly `fixture.ticks` entries; the i-th
 * entry's `.tick` field equals `i`.
 *
 * Validates the fixture's schema version up front — a fixture authored
 * against a newer schema would silently produce wrong hashes against
 * an older runner, which would defeat the canary's purpose.
 */
export async function runReplay(
  fixture: ReplayFixture,
  hostFactory: ReplayHostFactory,
): Promise<readonly TickHash[]> {
  if (fixture.schemaVersion !== FIXTURE_SCHEMA_VERSION) {
    throw new Error(
      `runReplay: fixture "${fixture.name}" has schemaVersion=${fixture.schemaVersion}, ` +
        `runner expects ${FIXTURE_SCHEMA_VERSION}. ` +
        `If this fixture is newer, update src/core/replay/fixture.ts. ` +
        `If older, regenerate the fixture or pin a compatible runner.`,
    );
  }
  if (!Number.isInteger(fixture.ticks) || fixture.ticks <= 0) {
    throw new Error(
      `runReplay: fixture "${fixture.name}" has invalid ticks=${fixture.ticks} (must be a positive integer)`,
    );
  }

  const host = await hostFactory(fixture);
  try {
    const hashes: TickHash[] = [];
    for (let t = 0; t < fixture.ticks; t++) {
      await host.tickOne();
      const tickHash = host.hashAfterTick(t);
      if (tickHash.tick !== t) {
        throw new Error(
          `runReplay: host emitted tick=${tickHash.tick} for canary index ${t}; ` +
            `host must stamp the canary index, not the sim's internal tick counter.`,
        );
      }
      hashes.push(tickHash);
    }
    return hashes;
  } finally {
    host.dispose();
  }
}

/**
 * Find the first index where two hash lists diverge, or `null` if they
 * match in length and content. Used by the canary tests to produce an
 * actionable failure message — naming the diverging tick + dumping the
 * canonical state at that tick is what makes a failure usable.
 */
export function findFirstDivergence(a: readonly TickHash[], b: readonly TickHash[]): number | null {
  if (a.length !== b.length) {
    // Length mismatch is itself a divergence at min(lengths) — the run
    // that ended early stalled on the gate. Report that index so the
    // canary message names the stall point rather than "lengths differ".
    return Math.min(a.length, b.length);
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.hash !== b[i]!.hash) return i;
  }
  return null;
}

/**
 * Build a multi-line diff string describing the divergence at index `i`.
 * Used by the canary tests' failure messages. The runner exposes this so
 * Node-side and browser-side canaries produce identical diff formatting.
 */
export function formatDivergence(
  a: readonly TickHash[],
  b: readonly TickHash[],
  i: number,
  labels: { readonly a: string; readonly b: string } = { a: 'A', b: 'B' },
): string {
  const lines: string[] = [];
  lines.push(`Replay canary diverged at tick index ${i}.`);
  lines.push(`  ${labels.a}: hash=${a[i]?.hash ?? '<missing>'}`);
  lines.push(`  ${labels.b}: hash=${b[i]?.hash ?? '<missing>'}`);
  if (a[i] !== undefined && b[i] !== undefined) {
    lines.push('');
    lines.push(`Canonical state at tick ${i} (${labels.a}):`);
    lines.push(a[i]!.canonical);
    lines.push('');
    lines.push(`Canonical state at tick ${i} (${labels.b}):`);
    lines.push(b[i]!.canonical);
  }
  if (a.length !== b.length) {
    lines.push('');
    lines.push(`(Hash list lengths differ: ${labels.a}=${a.length}, ${labels.b}=${b.length}.)`);
  }
  return lines.join('\n');
}
