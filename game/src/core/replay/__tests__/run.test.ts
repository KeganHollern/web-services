// Unit tests for the replay-runner orchestration layer
// (`runReplay`, `findFirstDivergence`, `formatDivergence`). The
// Node-side canary at `tests/replay.canary.test.ts` only ever drives
// the happy path through a real BattleScene host — these tests pin
// the validation throws, the dispose-on-throw contract, and the diff
// helpers directly using a stub host so the deterministic-foundation
// coverage floor (80% per vite.config.ts) is met by unit tests.

import { describe, expect, test } from 'vitest';

import type { ReplayFixture } from '../fixture';
import { FIXTURE_SCHEMA_VERSION } from '../fixture';
import type { TickHash } from '../hash';
import { findFirstDivergence, formatDivergence, runReplay, type ReplayHost } from '../run';

// Minimal valid fixture body with the right schema version. The
// runner doesn't read the inner battle/command shape on the happy
// path (the host owns that), so we keep this skeletal.
function baseFixture(overrides: Partial<ReplayFixture> = {}): ReplayFixture {
  return {
    schemaVersion: FIXTURE_SCHEMA_VERSION,
    name: 'unit-fixture',
    rngSeed: 1,
    era: 'armistice',
    battle: {
      encounterId: 'enc',
      battleSeed: 1,
      participants: ['charter', 'marshalate'],
      spawn: { kind: 'explicit', ships: [] },
    },
    commandStream: [],
    ticks: 3,
    ...overrides,
  };
}

// Stub host that records dispose() calls and lets the test pin the
// per-tick hashAfterTick output (or its tick-stamp) and tickOne
// behaviour. Everything lives in this file — no production seam was
// added solely for testability.
type StubHostOptions = {
  // Override the tick the host stamps onto its TickHash. Default:
  // mirrors the runner's index (correct behaviour).
  readonly stampTick?: (canaryIndex: number) => number;
  // Throw inside tickOne on this 0-based call (tests dispose-on-throw).
  readonly throwOnTickOneAt?: number;
};

type StubHost = ReplayHost & {
  readonly disposeCount: () => number;
  readonly tickOneCalls: () => number;
};

function makeStubHost(opts: StubHostOptions = {}): StubHost {
  let disposeCount = 0;
  let tickOneCalls = 0;
  return {
    async tickOne(): Promise<void> {
      const callIndex = tickOneCalls;
      tickOneCalls += 1;
      if (opts.throwOnTickOneAt === callIndex) {
        throw new Error(`stub host: forced throw at tickOne call ${callIndex}`);
      }
    },
    hashAfterTick(tick: number): TickHash {
      const stamped = opts.stampTick?.(tick) ?? tick;
      return {
        tick: stamped,
        hash: `hash-${tick}`.padEnd(16, '0').slice(0, 16),
        canonical: `canonical-state-tick-${tick}`,
      };
    },
    dispose(): void {
      disposeCount += 1;
    },
    disposeCount: () => disposeCount,
    tickOneCalls: () => tickOneCalls,
  };
}

describe('runReplay — fixture validation', () => {
  test('throws when fixture.schemaVersion does not match the runner', async () => {
    // Cast through unknown so the test can construct a deliberately
    // invalid schemaVersion without TypeScript rejecting it (the
    // runtime guard is the contract under test).
    const fixture = {
      ...baseFixture(),
      schemaVersion: 999,
    } as unknown as ReplayFixture;
    await expect(runReplay(fixture, async () => makeStubHost())).rejects.toThrow(
      /schemaVersion=999/,
    );
  });

  test('throws when fixture.ticks is zero', async () => {
    const fixture = baseFixture({ ticks: 0 });
    await expect(runReplay(fixture, async () => makeStubHost())).rejects.toThrow(/invalid ticks=0/);
  });

  test('throws when fixture.ticks is negative', async () => {
    const fixture = baseFixture({ ticks: -1 });
    await expect(runReplay(fixture, async () => makeStubHost())).rejects.toThrow(
      /invalid ticks=-1/,
    );
  });

  test('throws when fixture.ticks is non-integer', async () => {
    const fixture = baseFixture({ ticks: 1.5 });
    await expect(runReplay(fixture, async () => makeStubHost())).rejects.toThrow(
      /invalid ticks=1\.5/,
    );
  });
});

describe('runReplay — host contract', () => {
  test('throws when the host stamps the wrong tick onto its TickHash', async () => {
    const fixture = baseFixture({ ticks: 3 });
    // Stamp every tick as canary index + 1 — guaranteed mismatch.
    const host = makeStubHost({ stampTick: (i) => i + 1 });
    await expect(runReplay(fixture, async () => host)).rejects.toThrow(
      /host emitted tick=1 for canary index 0/,
    );
    // The host was created and the loop entered before the throw —
    // dispose must still have fired exactly once.
    expect(host.disposeCount()).toBe(1);
  });

  test('calls host.dispose() exactly once even when the loop throws', async () => {
    const fixture = baseFixture({ ticks: 5 });
    const host = makeStubHost({ throwOnTickOneAt: 2 });
    await expect(runReplay(fixture, async () => host)).rejects.toThrow(
      /forced throw at tickOne call 2/,
    );
    expect(host.disposeCount()).toBe(1);
    expect(host.tickOneCalls()).toBe(3);
  });

  test('happy path returns fixture.ticks entries with .tick === i', async () => {
    const fixture = baseFixture({ ticks: 4 });
    const host = makeStubHost();
    const hashes = await runReplay(fixture, async () => host);
    expect(hashes).toHaveLength(4);
    hashes.forEach((entry, i) => {
      expect(entry.tick).toBe(i);
    });
    expect(host.disposeCount()).toBe(1);
    expect(host.tickOneCalls()).toBe(4);
  });

  test('forwards the fixture to the host factory', async () => {
    const fixture = baseFixture({ name: 'forwarded', ticks: 1 });
    let observed: ReplayFixture | null = null;
    const host = makeStubHost();
    await runReplay(fixture, async (f) => {
      observed = f;
      return host;
    });
    expect(observed).toBe(fixture);
  });
});

describe('findFirstDivergence', () => {
  function tickHash(tick: number, hash: string, canonical = `state-${tick}`): TickHash {
    return { tick, hash, canonical };
  }

  test('returns null when both lists are empty', () => {
    expect(findFirstDivergence([], [])).toBeNull();
  });

  test('returns null for two equal-content lists', () => {
    const a = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb'), tickHash(2, 'cccc')];
    const b = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb'), tickHash(2, 'cccc')];
    expect(findFirstDivergence(a, b)).toBeNull();
  });

  test('returns the index of the first content divergence', () => {
    const a = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb'), tickHash(2, 'cccc')];
    const b = [tickHash(0, 'aaaa'), tickHash(1, 'XXXX'), tickHash(2, 'cccc')];
    expect(findFirstDivergence(a, b)).toBe(1);
  });

  test('returns min(a.length, b.length) on length divergence (a shorter)', () => {
    const a = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb')];
    const b = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb'), tickHash(2, 'cccc')];
    expect(findFirstDivergence(a, b)).toBe(2);
  });

  test('returns min(a.length, b.length) on length divergence (b shorter)', () => {
    const a = [tickHash(0, 'aaaa'), tickHash(1, 'bbbb'), tickHash(2, 'cccc')];
    const b = [tickHash(0, 'aaaa')];
    expect(findFirstDivergence(a, b)).toBe(1);
  });
});

describe('formatDivergence', () => {
  function tickHash(tick: number, hash: string, canonical: string): TickHash {
    return { tick, hash, canonical };
  }

  test('produces header + hash lines + canonical-state blocks when both sides are present', () => {
    const a = [tickHash(0, 'aaaa', 'A-state-0'), tickHash(1, 'aaaa1', 'A-state-1')];
    const b = [tickHash(0, 'aaaa', 'A-state-0'), tickHash(1, 'bbbb1', 'B-state-1')];
    const out = formatDivergence(a, b, 1, { a: 'run-A', b: 'run-B' });
    const lines = out.split('\n');

    expect(lines[0]).toBe('Replay canary diverged at tick index 1.');
    expect(lines[1]).toBe('  run-A: hash=aaaa1');
    expect(lines[2]).toBe('  run-B: hash=bbbb1');
    expect(lines).toContain('Canonical state at tick 1 (run-A):');
    expect(lines).toContain('A-state-1');
    expect(lines).toContain('Canonical state at tick 1 (run-B):');
    expect(lines).toContain('B-state-1');
    // No length-mismatch trailer when lengths agree.
    expect(out).not.toMatch(/Hash list lengths differ/);
  });

  test('appends a length-mismatch trailer when the two lists have different lengths', () => {
    const a = [tickHash(0, 'aaaa', 'A-state-0'), tickHash(1, 'aaaa1', 'A-state-1')];
    const b = [tickHash(0, 'aaaa', 'A-state-0')];
    const out = formatDivergence(a, b, 1, { a: 'run-A', b: 'run-B' });

    // i=1 is in-range for `a` but out-of-range for `b` — the
    // both-present branch is skipped (b[1] is undefined) and the
    // length trailer is appended.
    expect(out).toContain('  run-A: hash=aaaa1');
    expect(out).toContain('  run-B: hash=<missing>');
    expect(out).toContain('Hash list lengths differ: run-A=2, run-B=1.');
  });

  test('uses <missing> fallback when the index is out of range on both sides', () => {
    const a = [tickHash(0, 'aaaa', 'A-state-0')];
    const b = [tickHash(0, 'aaaa', 'A-state-0')];
    // i=5 is out-of-range for both sides — exercises the fallback
    // path on lines 145-146 and skips the both-present block.
    const out = formatDivergence(a, b, 5);
    expect(out).toContain('Replay canary diverged at tick index 5.');
    expect(out).toContain('A: hash=<missing>');
    expect(out).toContain('B: hash=<missing>');
    expect(out).not.toContain('Canonical state at tick 5');
    // Lengths are equal here, so no length trailer is appended.
    expect(out).not.toContain('Hash list lengths differ');
  });

  test('defaults the labels to "A" and "B" when not provided', () => {
    const a = [tickHash(0, 'aaaa', 'A-state-0')];
    const b = [tickHash(0, 'bbbb', 'B-state-0')];
    const out = formatDivergence(a, b, 0);
    expect(out).toContain('  A: hash=aaaa');
    expect(out).toContain('  B: hash=bbbb');
    expect(out).toContain('Canonical state at tick 0 (A):');
    expect(out).toContain('Canonical state at tick 0 (B):');
  });
});
