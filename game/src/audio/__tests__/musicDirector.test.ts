// Unit tests for the music director (src/audio/musicDirector.ts).
//
// The director is pure policy: it reads context (encounter count, viewed
// scene, owned-planet count, victory), resolves a mood by priority, and drives
// the engine through an injected `setMood`. Tests use a recording `setMood`,
// manual signal getters, and Vitest fake timers (which also fake `Date.now`,
// the director's default `now`) to exercise the dwell / cooldown hysteresis.
//
// `howler` is mocked because importing `musicDirector` transitively imports
// `music.ts` (which imports the channel mixer + howler) at module load; we
// never call the real engine here (setMood is injected).

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('howler', () => {
  class Howl {
    play() {
      return this;
    }
    stop() {
      return this;
    }
    playing() {
      return false;
    }
    fade() {
      return this;
    }
    volume() {
      return 1;
    }
    mute() {
      return this;
    }
    once() {
      return this;
    }
  }
  return {
    Howl,
    Howler: { volume: () => undefined, mute: () => undefined },
  };
});

import type { MusicMood } from '../music';
import {
  EXPLORE_PLANET_THRESHOLD,
  MIN_DWELL_MS,
  WAR_COOLDOWN_MS,
  createMusicDirector,
  type MusicDirector,
} from '../musicDirector';

let moods: MusicMood[];
let count: number;
let viewedKind: 'galaxy' | 'battle';
let ownedPlanets: number;
let encountersCb: (() => void) | null;
let victoryCb: (() => void) | null;
let director: MusicDirector | null;

function makeDirector(): MusicDirector {
  return createMusicDirector({
    setMood: (m) => moods.push(m),
    getEncounterCount: () => count,
    subscribeEncounters: (cb) => {
      encountersCb = cb;
      return () => {
        encountersCb = null;
      };
    },
    subscribeVictory: (cb) => {
      victoryCb = cb;
      return () => {
        victoryCb = null;
      };
    },
    getViewedKind: () => viewedKind,
    getOwnedPlanetCount: () => ownedPlanets,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  moods = [];
  count = 0;
  viewedKind = 'galaxy';
  ownedPlanets = 99; // well past the exploration threshold by default
  encountersCb = null;
  victoryCb = null;
  director = null;
});

afterEach(() => {
  director?.dispose();
  vi.useRealTimers();
});

describe('musicDirector — combat drives war / tension', () => {
  test('combat onset → war immediately (upgrade bypasses dwell)', () => {
    director = makeDirector();
    director.notifyViewChanged(); // galaxy, calm → peaceful
    expect(moods.at(-1)).toBe('peaceful');

    count = 1;
    encountersCb!();
    expect(moods.at(-1)).toBe('war');
    expect(director.getMood()).toBe('war');
  });

  test('combat end → tension wind-down, then peaceful after WAR_COOLDOWN_MS', () => {
    director = makeDirector();
    count = 1;
    encountersCb!(); // war at t0
    expect(moods.at(-1)).toBe('war');

    // Hold past the dwell window so the downgrade is allowed.
    vi.advanceTimersByTime(MIN_DWELL_MS);
    count = 0;
    encountersCb!();
    expect(moods.at(-1)).toBe('tension');

    // Still tension just before the cooldown boundary.
    vi.advanceTimersByTime(WAR_COOLDOWN_MS - 1);
    expect(director.getMood()).toBe('tension');

    // Crossing the boundary fires the scheduled recheck → peaceful.
    vi.advanceTimersByTime(2);
    expect(director.getMood()).toBe('peaceful');
  });

  test('brief combat lull does not thrash (flicker 1→0→1 stays war)', () => {
    director = makeDirector();
    count = 1;
    encountersCb!(); // war
    vi.advanceTimersByTime(MIN_DWELL_MS + 1000);

    count = 0;
    encountersCb!(); // → tension
    expect(moods.at(-1)).toBe('tension');

    // Combat reignites within the cooldown — jump straight back to war.
    vi.advanceTimersByTime(1000);
    count = 1;
    encountersCb!();
    expect(moods.at(-1)).toBe('war');

    // The old cooldown recheck must not later drop us to peaceful.
    vi.advanceTimersByTime(WAR_COOLDOWN_MS * 2);
    expect(director.getMood()).toBe('war');
  });

  test('a downgrade requested within MIN_DWELL_MS is deferred to the boundary', () => {
    director = makeDirector();
    count = 1;
    encountersCb!(); // war at t0
    vi.advanceTimersByTime(1000); // less than the dwell

    count = 0;
    encountersCb!(); // wants tension, but dwell not satisfied
    expect(director.getMood()).toBe('war');

    // At the dwell boundary the deferred re-check commits tension.
    vi.advanceTimersByTime(MIN_DWELL_MS - 1000);
    expect(director.getMood()).toBe('tension');
  });
});

describe('musicDirector — viewed scene + exploration', () => {
  test('viewing a battle forces battle mood; returning to a calm galaxy → peaceful', () => {
    director = makeDirector();
    director.notifyViewChanged(); // peaceful
    expect(moods.at(-1)).toBe('peaceful');

    viewedKind = 'battle';
    director.notifyViewChanged();
    expect(moods.at(-1)).toBe('battle');

    vi.advanceTimersByTime(MIN_DWELL_MS + 1);
    viewedKind = 'galaxy';
    director.notifyViewChanged();
    expect(moods.at(-1)).toBe('peaceful');
  });

  test('early game (no combat, few planets) → exploration; graduates to peaceful', () => {
    ownedPlanets = EXPLORE_PLANET_THRESHOLD; // still expanding
    director = makeDirector();
    director.notifyViewChanged();
    expect(moods.at(-1)).toBe('exploration');

    // Expand past the threshold — the host re-fires the encounters/ownership
    // subscription on owned-count change.
    vi.advanceTimersByTime(MIN_DWELL_MS + 1);
    ownedPlanets = EXPLORE_PLANET_THRESHOLD + 1;
    encountersCb!();
    expect(moods.at(-1)).toBe('peaceful');
  });

  test('exploration never triggers when owned-planet count is unavailable', () => {
    director = createMusicDirector({
      setMood: (m) => moods.push(m),
      getEncounterCount: () => count,
      subscribeEncounters: (cb) => {
        encountersCb = cb;
        return () => {
          encountersCb = null;
        };
      },
      subscribeVictory: (cb) => {
        victoryCb = cb;
        return () => {
          victoryCb = null;
        };
      },
      getViewedKind: () => viewedKind,
      // no getOwnedPlanetCount
    });
    director.notifyViewChanged();
    expect(moods.at(-1)).toBe('peaceful');
  });
});

describe('musicDirector — victory + dispose', () => {
  test('game-victory latches victory over everything, including later combat', () => {
    director = makeDirector();
    count = 5;
    encountersCb!(); // war
    expect(moods.at(-1)).toBe('war');

    victoryCb!();
    expect(moods.at(-1)).toBe('victory');

    // Later combat / view changes cannot leave victory.
    count = 0;
    encountersCb!();
    viewedKind = 'battle';
    director.notifyViewChanged();
    expect(director.getMood()).toBe('victory');
  });

  test('dispose unsubscribes and cancels pending rechecks', () => {
    director = makeDirector();
    count = 1;
    encountersCb!();
    vi.advanceTimersByTime(MIN_DWELL_MS + 1);
    count = 0;
    encountersCb!(); // tension + a scheduled cooldown recheck

    const moodsLen = moods.length;
    director.dispose();
    expect(encountersCb).toBeNull(); // unsubscribed

    // The cancelled recheck must not fire a peaceful transition after dispose.
    vi.advanceTimersByTime(WAR_COOLDOWN_MS * 2);
    expect(moods.length).toBe(moodsLen);
  });
});
