// Tests for the audio unlock gate (see `audio/unlock.ts`).
//
// We mock `howler` so the unlock module's defensive `Howler.ctx?.resume()`
// has a deterministic surface to interact with — the test asserts the
// resume() side effect on the next-best signal (a recorded call) rather
// than trying to drive a real AudioContext.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const resumeMock = vi.fn();

vi.mock('howler', () => ({
  Howler: {
    get ctx() {
      return {
        state: 'suspended',
        resume: resumeMock,
      };
    },
    volume: () => undefined,
    mute: () => undefined,
  },
}));

import {
  installAudioUnlockListener,
  isAudioUnlocked,
  resetAudioUnlock,
  unlockAudio,
  whenAudioUnlocked,
} from '../unlock';

// Minimal EventTarget stub — we don't need a real DOM here, just the
// addEventListener / removeEventListener surface the unlock module
// touches. A second listener install on the same target is asserted to
// no-op, which requires the stub to track current registrations.
class StubTarget implements EventTarget {
  public listeners = new Map<string, Set<EventListener>>();
  addEventListener(type: string, listener: EventListener | null): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: EventListener | null): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: Event): boolean {
    const set = this.listeners.get(event.type);
    if (!set) return true;
    for (const fn of set) fn(event);
    return true;
  }
  registered(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

beforeEach(() => {
  resetAudioUnlock();
  resumeMock.mockClear();
});

afterEach(() => {
  resetAudioUnlock();
});

describe('whenAudioUnlocked', () => {
  test('queues callbacks while locked, drains in order on unlock', () => {
    const order: string[] = [];
    whenAudioUnlocked(() => order.push('a'));
    whenAudioUnlocked(() => order.push('b'));
    whenAudioUnlocked(() => order.push('c'));

    expect(order).toEqual([]);
    expect(isAudioUnlocked()).toBe(false);

    unlockAudio();

    expect(order).toEqual(['a', 'b', 'c']);
    expect(isAudioUnlocked()).toBe(true);
  });

  test('runs callbacks synchronously after unlock', () => {
    unlockAudio();
    let ran = false;
    whenAudioUnlocked(() => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  test('callback errors do not block the rest of the queue', () => {
    const log: string[] = [];
    whenAudioUnlocked(() => {
      throw new Error('boom');
    });
    whenAudioUnlocked(() => log.push('survived'));

    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    unlockAudio();
    consoleErr.mockRestore();

    expect(log).toEqual(['survived']);
  });

  test('unlockAudio is idempotent', () => {
    unlockAudio();
    unlockAudio();
    unlockAudio();
    expect(isAudioUnlocked()).toBe(true);
    // Resume is only attempted on the first unlock.
    expect(resumeMock).toHaveBeenCalledTimes(1);
  });
});

describe('installAudioUnlockListener', () => {
  test('first qualifying event drains the queue and removes listeners', () => {
    const target = new StubTarget();
    const log: string[] = [];

    whenAudioUnlocked(() => log.push('drained'));
    installAudioUnlockListener(target);

    expect(target.registered('click')).toBe(1);
    expect(target.registered('keydown')).toBe(1);
    expect(target.registered('pointerdown')).toBe(1);

    target.dispatchEvent(new Event('click'));

    expect(log).toEqual(['drained']);
    expect(isAudioUnlocked()).toBe(true);
    expect(target.registered('click')).toBe(0);
    expect(target.registered('keydown')).toBe(0);
    expect(target.registered('pointerdown')).toBe(0);
  });

  test('a second install on top of the first is a no-op', () => {
    const target = new StubTarget();
    installAudioUnlockListener(target);
    installAudioUnlockListener(target);
    expect(target.registered('click')).toBe(1);
  });

  test('install after unlock does nothing', () => {
    const target = new StubTarget();
    unlockAudio();
    installAudioUnlockListener(target);
    expect(target.registered('click')).toBe(0);
  });

  test('keydown also unlocks', () => {
    const target = new StubTarget();
    installAudioUnlockListener(target);
    target.dispatchEvent(new Event('keydown'));
    expect(isAudioUnlocked()).toBe(true);
  });
});
