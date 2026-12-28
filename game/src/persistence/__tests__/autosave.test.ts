// @vitest-environment node
//
// Autosave subscriber (persistence.md). Drives a real `mitt` bus and an
// injected timer seam so the trailing-edge debounce runs synchronously in
// Node: each significant event schedules a save, a burst within the window
// collapses to one save reading the LATEST state, and `dispose()` detaches the
// listeners + cancels any pending write.

import mitt, { type Emitter } from 'mitt';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { FactionId, GalaxyState } from '@core/types';
import type { GalaxyEvents } from '@galaxy/bus';

import { AUTOSAVE_DEBOUNCE_MS, createAutosaveSubscriber, type AutosaveWrite } from '../autosave';
import { RESERVED_AUTOSAVE_SLOT } from '../types';

// -----------------------------------------------------------------------------
// Test doubles
// -----------------------------------------------------------------------------

// A controllable timer seam. Each `setTimeoutFn` records the callback + delay
// and returns a handle; `clearTimeoutFn` drops it. `flush()` fires whatever is
// still pending — modelling the debounce, where `schedule()` clears the prior
// handle before arming a new one, so at most one timer is ever live.
function createFakeTimers() {
  let nextHandle = 1;
  const timers = new Map<number, { readonly fn: () => void; readonly ms: number }>();
  return {
    setTimeoutFn: (fn: () => void, ms: number): unknown => {
      const handle = nextHandle++;
      timers.set(handle, { fn, ms });
      return handle;
    },
    clearTimeoutFn: (handle: unknown): void => {
      timers.delete(handle as number);
    },
    flush(): void {
      const pending = [...timers.values()];
      timers.clear();
      for (const { fn } of pending) fn();
    },
    pendingCount(): number {
      return timers.size;
    },
    lastDelay(): number | undefined {
      const all = [...timers.values()];
      return all[all.length - 1]?.ms;
    },
  };
}

// Distinct opaque GalaxyState markers — the subscriber treats state as a
// pass-through, so a tagged cast is enough to assert "latest state wins".
function galaxyAt(tick: number): GalaxyState {
  return { tick } as unknown as GalaxyState;
}

const HOST: FactionId = 'charter';

type Harness = {
  readonly bus: Emitter<GalaxyEvents>;
  readonly timers: ReturnType<typeof createFakeTimers>;
  readonly saveGame: ReturnType<typeof vi.fn> & AutosaveWrite;
  readonly setGalaxy: (g: GalaxyState) => void;
};

function setup(opts?: {
  readonly saveGame?: AutosaveWrite;
  readonly getActiveBattles?: () => readonly never[];
  readonly debounceMs?: number;
}): Harness & { readonly dispose: () => void; readonly flushNow: () => void } {
  const bus = mitt<GalaxyEvents>();
  const timers = createFakeTimers();
  let galaxy = galaxyAt(0);
  const saveGame = vi.fn<AutosaveWrite>(() => Promise.resolve()) as ReturnType<typeof vi.fn> &
    AutosaveWrite;
  const sub = createAutosaveSubscriber({
    bus,
    getGalaxy: () => galaxy,
    hostFactionId: HOST,
    getActiveBattles: opts?.getActiveBattles,
    saveGame: opts?.saveGame ?? saveGame,
    debounceMs: opts?.debounceMs,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  return {
    bus,
    timers,
    saveGame,
    setGalaxy: (g) => {
      galaxy = g;
    },
    dispose: sub.dispose,
    flushNow: sub.flushNow,
  };
}

// -----------------------------------------------------------------------------

describe('createAutosaveSubscriber', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    ['era-started', { era: 'armistice', hostFactionId: HOST }],
    ['battle-ended', { encounterId: 'e1', outcome: 'side-wiped', durationTicks: 42 }],
    ['faction-eliminated', { factionId: 'marshalate' }],
  ] as const)('%s triggers one debounced write to the reserved slot', (event, payload) => {
    const h = setup();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    h.bus.emit(event, payload as any);
    // Nothing written until the debounce elapses.
    expect(h.saveGame).not.toHaveBeenCalled();
    expect(h.timers.pendingCount()).toBe(1);

    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    expect(h.saveGame).toHaveBeenCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(0), [], HOST);
    h.dispose();
  });

  test('a burst within the window collapses to one save reading the latest state', () => {
    const h = setup();
    h.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    h.setGalaxy(galaxyAt(10));
    h.bus.emit('battle-ended', { encounterId: 'e1', outcome: 'retreat', durationTicks: 3 });
    h.setGalaxy(galaxyAt(20));
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });

    // Three triggers, but the debounce keeps a single live timer.
    expect(h.timers.pendingCount()).toBe(1);

    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    // Latest state at flush time wins — earlier triggers are dropped.
    expect(h.saveGame).toHaveBeenCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(20), [], HOST);
    h.dispose();
  });

  test('separate bursts each produce their own save', () => {
    const h = setup();
    h.bus.emit('battle-ended', { encounterId: 'e1', outcome: 'side-wiped', durationTicks: 1 });
    h.timers.flush();
    h.setGalaxy(galaxyAt(99));
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    h.timers.flush();

    expect(h.saveGame).toHaveBeenCalledTimes(2);
    expect(h.saveGame).toHaveBeenLastCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(99), [], HOST);
    h.dispose();
  });

  test('dispose cancels a pending save and detaches the listeners', () => {
    const h = setup();
    h.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    expect(h.timers.pendingCount()).toBe(1);

    h.dispose();
    // Pending timer cancelled …
    expect(h.timers.pendingCount()).toBe(0);
    h.timers.flush();
    expect(h.saveGame).not.toHaveBeenCalled();

    // … and further events are ignored.
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    expect(h.timers.pendingCount()).toBe(0);
    h.timers.flush();
    expect(h.saveGame).not.toHaveBeenCalled();
  });

  test('game-victory cancels the save armed by the same-tick faction-eliminated', () => {
    // The winning tick fans `faction-eliminated` (loser's last planet) THEN
    // `game-victory` onto the bus (main.ts). The elimination arms a debounced
    // save; victory must cancel it so the slot never captures the won galaxy.
    const h = setup();
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    expect(h.timers.pendingCount()).toBe(1);

    h.bus.emit('game-victory', { winnerFactionId: 'charter', tick: 100 });
    // Pending save dropped — flushing fires nothing.
    expect(h.timers.pendingCount()).toBe(0);
    h.timers.flush();
    expect(h.saveGame).not.toHaveBeenCalled();
    h.dispose();
  });

  test('a draw (winnerFactionId: null) halts autosave too', () => {
    const h = setup();
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    h.bus.emit('game-victory', { winnerFactionId: null, tick: 100 });
    h.timers.flush();
    expect(h.saveGame).not.toHaveBeenCalled();
    h.dispose();
  });

  test('every trigger after game-victory is ignored for the rest of the session', () => {
    const h = setup();
    h.bus.emit('game-victory', { winnerFactionId: 'charter', tick: 100 });

    // Defensive: a late faction-eliminated / battle-ended / era-started must
    // not resurrect autosaving once the game is decided.
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    h.bus.emit('battle-ended', { encounterId: 'e1', outcome: 'side-wiped', durationTicks: 1 });
    h.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    expect(h.timers.pendingCount()).toBe(0);
    h.timers.flush();
    expect(h.saveGame).not.toHaveBeenCalled();
    h.dispose();
  });

  test('a pre-win save that already flushed is kept; only post-win saves are suppressed', () => {
    // A battle earlier in the game produces (and flushes) its autosave …
    const h = setup();
    h.bus.emit('battle-ended', { encounterId: 'e1', outcome: 'side-wiped', durationTicks: 5 });
    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    expect(h.saveGame).toHaveBeenLastCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(0), [], HOST);

    // … then the game is won. No further save is written, so the slot still
    // holds the pre-win snapshot — the last autosave predates the win.
    h.setGalaxy(galaxyAt(100));
    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    h.bus.emit('game-victory', { winnerFactionId: 'charter', tick: 100 });
    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  test('game-victory listener is detached on dispose', () => {
    const h = setup();
    h.dispose();
    // After teardown the latch handler is gone — emitting on a disposed
    // subscriber is inert and never touches the timer seam.
    expect(() => h.bus.emit('game-victory', { winnerFactionId: 'charter', tick: 1 })).not.toThrow();
    expect(h.timers.pendingCount()).toBe(0);
  });

  test('dispose is idempotent', () => {
    const h = setup();
    h.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    h.dispose();
    expect(() => h.dispose()).not.toThrow();
  });

  test('passes through active battle snapshots when a getter is supplied', () => {
    const battles = [{ encounterId: 'e1', battleSeed: 7, currentTick: 5, entities: [] }];
    const h = setup({ getActiveBattles: () => battles as never[] });
    h.bus.emit('battle-ended', { encounterId: 'e1', outcome: 'side-wiped', durationTicks: 2 });
    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(0), battles, HOST);
    h.dispose();
  });

  test('a write rejection is swallowed and logged, never thrown', async () => {
    const err = new Error('idb quota exceeded');
    const failing: AutosaveWrite = () => Promise.reject(err);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = setup({ saveGame: failing });

    h.bus.emit('faction-eliminated', { factionId: 'marshalate' });
    expect(() => h.timers.flush()).not.toThrow();
    // The rejection is handled on a microtask — let it settle.
    await Promise.resolve();
    await Promise.resolve();
    expect(consoleError).toHaveBeenCalledWith('[autosave] write to reserved slot failed', err);
    h.dispose();
  });

  test('uses the configured debounce window (default = AUTOSAVE_DEBOUNCE_MS)', () => {
    const def = setup();
    def.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    expect(def.timers.lastDelay()).toBe(AUTOSAVE_DEBOUNCE_MS);
    def.dispose();

    const custom = setup({ debounceMs: 250 });
    custom.bus.emit('era-started', { era: 'armistice', hostFactionId: HOST });
    expect(custom.timers.lastDelay()).toBe(250);
    custom.dispose();
  });
});

// -----------------------------------------------------------------------------
// flushNow — the MP connection-lost path: write immediately, no debounce.
// -----------------------------------------------------------------------------

describe('createAutosaveSubscriber — flushNow', () => {
  test('writes the latest state immediately, with no timer involved', () => {
    const h = setup();
    h.setGalaxy(galaxyAt(77));
    h.flushNow();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    expect(h.saveGame).toHaveBeenCalledWith(RESERVED_AUTOSAVE_SLOT, galaxyAt(77), [], HOST);
    expect(h.timers.pendingCount()).toBe(0);
    h.dispose();
  });

  test('cancels an in-flight debounced save so the drop produces exactly one write', () => {
    const h = setup();
    h.bus.emit('battle-ended', {
      encounterId: 'e1',
      outcome: 'side-wiped',
      durationTicks: 42,
    });
    expect(h.timers.pendingCount()).toBe(1);
    h.flushNow();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    expect(h.timers.pendingCount()).toBe(0);
    // The cancelled timer firing later (defensively) would be a no-op — it
    // was cleared, so the fake timer set is empty.
    h.timers.flush();
    expect(h.saveGame).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  test('respects the game-over latch — a post-win drop must not overwrite the pre-win slot', () => {
    const h = setup();
    h.bus.emit('game-victory', { winnerFactionId: HOST, tick: 100 });
    h.flushNow();
    expect(h.saveGame).not.toHaveBeenCalled();
    h.dispose();
  });
});
