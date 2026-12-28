// Update checker — the Node-testable surface of ui/updateBanner.ts (the
// banner rendering is manual smoke per docs/deployment.md's src/ui/** exemption):
//   - detection: differing remote build id fires onUpdate exactly once and
//     stops the polling loop.
//   - tolerance: 404s, network errors, malformed bodies, matching ids, and
//     'unknown' ids on either side never fire.
//   - lifecycle: start is idempotent; dispose detaches the interval and the
//     visibilitychange listener.

import { describe, expect, test } from 'vitest';

import { createUpdateChecker, VERSION_JSON_PATH } from '../updateBanner';

type FetchResult = { ok: boolean; body?: unknown; throws?: boolean };

function fakeFetch(results: FetchResult[]): { fn: typeof fetch; calls: () => number } {
  let calls = 0;
  const fn = (async (input: unknown, init?: RequestInit) => {
    expect(input).toBe(VERSION_JSON_PATH);
    expect(init?.cache).toBe('no-store');
    const r = results[Math.min(calls, results.length - 1)];
    calls += 1;
    if (r.throws === true) throw new Error('network down');
    return {
      ok: r.ok,
      json: async () => r.body,
    };
  }) as unknown as typeof fetch;
  return { fn, calls: () => calls };
}

function fakeTimers(): {
  setIntervalFn: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn: (id: ReturnType<typeof setInterval>) => void;
  fire: () => void;
  active: () => number;
} {
  let nextId = 1;
  const handlers = new Map<number, () => void>();
  return {
    setIntervalFn: (handler) => {
      const id = nextId;
      nextId += 1;
      handlers.set(id, handler);
      return id as unknown as ReturnType<typeof setInterval>;
    },
    clearIntervalFn: (id) => {
      handlers.delete(id as unknown as number);
    },
    fire: () => {
      for (const h of [...handlers.values()]) h();
    },
    active: () => handlers.size,
  };
}

describe('updateBanner — createUpdateChecker', () => {
  test('differing remote id fires onUpdate once and reports true', async () => {
    let fired = 0;
    const { fn } = fakeFetch([{ ok: true, body: { buildId: 'bbb' } }]);
    const checker = createUpdateChecker({
      currentBuildId: 'aaa',
      onUpdate: () => {
        fired += 1;
      },
      fetchFn: fn,
      documentRef: null,
    });
    expect(await checker.checkNow()).toBe(true);
    // Already detected — short-circuits without another fetch or re-fire.
    expect(await checker.checkNow()).toBe(true);
    expect(fired).toBe(1);
  });

  test('matching id does not fire', async () => {
    let fired = 0;
    const { fn, calls } = fakeFetch([{ ok: true, body: { buildId: 'aaa' } }]);
    const checker = createUpdateChecker({
      currentBuildId: 'aaa',
      onUpdate: () => {
        fired += 1;
      },
      fetchFn: fn,
      documentRef: null,
    });
    expect(await checker.checkNow()).toBe(false);
    expect(fired).toBe(0);
    expect(calls()).toBe(1);
  });

  test.each([
    ['404', { ok: false }],
    ['network error', { ok: true, throws: true }],
    ['malformed body', { ok: true, body: { nope: 1 } }],
    ['non-string id', { ok: true, body: { buildId: 7 } }],
    ['unknown remote id', { ok: true, body: { buildId: 'unknown' } }],
    ['empty remote id', { ok: true, body: { buildId: '' } }],
  ] as [string, FetchResult][])('%s never fires', async (_name, result) => {
    let fired = 0;
    const { fn } = fakeFetch([result]);
    const checker = createUpdateChecker({
      currentBuildId: 'aaa',
      onUpdate: () => {
        fired += 1;
      },
      fetchFn: fn,
      documentRef: null,
    });
    expect(await checker.checkNow()).toBe(false);
    expect(fired).toBe(0);
  });

  test("'unknown' local build id disables the checker entirely", async () => {
    const { fn, calls } = fakeFetch([{ ok: true, body: { buildId: 'bbb' } }]);
    const timers = fakeTimers();
    const checker = createUpdateChecker({
      currentBuildId: 'unknown',
      onUpdate: () => {
        throw new Error('must not fire');
      },
      fetchFn: fn,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      documentRef: null,
    });
    checker.start();
    expect(await checker.checkNow()).toBe(false);
    expect(calls()).toBe(0);
    expect(timers.active()).toBe(0);
  });

  test('polling: a transient failure recovers on a later tick; detection stops the loop', async () => {
    let fired = 0;
    const { fn, calls } = fakeFetch([
      { ok: true, throws: true },
      { ok: true, body: { buildId: 'aaa' } },
      { ok: true, body: { buildId: 'bbb' } },
    ]);
    const timers = fakeTimers();
    const checker = createUpdateChecker({
      currentBuildId: 'aaa',
      onUpdate: () => {
        fired += 1;
      },
      fetchFn: fn,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      documentRef: null,
      intervalMs: 1000,
    });
    checker.start();
    checker.start(); // idempotent — still one interval
    expect(timers.active()).toBe(1);
    expect(await checker.checkNow()).toBe(false); // network error
    expect(await checker.checkNow()).toBe(false); // same id
    expect(await checker.checkNow()).toBe(true); // new id
    expect(fired).toBe(1);
    expect(timers.active()).toBe(0); // detection cleared the interval
    expect(calls()).toBe(3);
  });

  test('dispose clears the interval without firing', async () => {
    const { fn } = fakeFetch([{ ok: true, body: { buildId: 'bbb' } }]);
    const timers = fakeTimers();
    const checker = createUpdateChecker({
      currentBuildId: 'aaa',
      onUpdate: () => {
        throw new Error('must not fire');
      },
      fetchFn: fn,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
      documentRef: null,
    });
    checker.start();
    expect(timers.active()).toBe(1);
    checker.dispose();
    expect(timers.active()).toBe(0);
  });
});
