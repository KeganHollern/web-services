// Unit tests for the music playlist engine (src/audio/music.ts).
//
// We mock `howler` at module level so the track addresses `music.ts` gets from
// `src/content/music/` resolve without pulling a real AudioContext, and so the
// production-load-path test can intercept the constructor options. The
// `MusicFactory` injection seam feeds the engine recording stubs whose
// fade / play / stop / once('end') calls we assert against; an injected `rng`
// makes the shuffle / lounge-sprinkle deterministic.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// Module-scoped registry the Howler mock pushes into on every `new Howl` —
// the production path test reads it to assert ctor options used by
// `makeChannelHowl` are forwarded correctly.
const howlInstances: Array<{
  ctorOpts: Record<string, unknown>;
  fadeCalls: Array<[number, number, number]>;
  playCalls: number;
  stopCalls: number;
}> = [];

vi.mock('howler', () => {
  class Howl {
    public ctorOpts: Record<string, unknown>;
    public fadeCalls: Array<[number, number, number]> = [];
    public playCalls = 0;
    public stopCalls = 0;
    private _volume = 1;
    private _playing = false;
    private _onPlay: (() => void) | null = null;
    constructor(opts: Record<string, unknown>) {
      this.ctorOpts = opts;
      howlInstances.push(this);
    }
    play() {
      this.playCalls += 1;
      this._playing = true;
      const handler = this._onPlay;
      this._onPlay = null;
      handler?.();
      return this;
    }
    unload() {}
    stop() {
      this.stopCalls += 1;
      this._playing = false;
      return this;
    }
    playing() {
      return this._playing;
    }
    fade(from: number, to: number, duration: number) {
      this.fadeCalls.push([from, to, duration]);
      this._volume = to;
      return this;
    }
    volume(value?: number) {
      if (value === undefined) return this._volume;
      this._volume = value;
      return this;
    }
    mute() {
      return this;
    }
    once(event: string, fn: () => void) {
      if (event === 'play') this._onPlay = fn;
      return this;
    }
  }
  return {
    Howl,
    Howler: {
      volume: () => undefined,
      mute: () => undefined,
    },
  };
});

import { MUSIC } from '@content/music';

import { resetChannels, setChannelVolume } from '../channels';
import {
  LOUNGE_TRACKS,
  MUSIC_CATALOG,
  MUSIC_CROSSFADE_MS,
  MUSIC_GAP_MS,
  MUSIC_TRACKS,
  MUSIC_TRACK_FADE_MS,
  type MusicFactory,
  type MusicHowl,
  type MusicMood,
  getCurrentMusicMood,
  getCurrentMusicScene,
  getNowPlaying,
  onMusicChange,
  playMusicTrack,
  resetMusic,
  setMusicMood,
  setMusicScene,
  skipMusicTrack,
} from '../music';

// Recording stub matching `MusicHowl`. `fireEnd()` simulates the natural end
// of a (non-looping) track so playlist-advance can be driven in tests.
type StubMusicHowl = MusicHowl & {
  fadeCalls: Array<[number, number, number]>;
  volumeCalls: number[];
  playCalls: number;
  stopCalls: number;
  isPlaying: boolean;
  currentVolume: number;
  pendingOnPlay: (() => void) | null;
  pendingOnEnd: (() => void) | null;
  fireEnd: () => void;
};

function stubMusicHowl(): StubMusicHowl {
  const fadeCalls: Array<[number, number, number]> = [];
  const volumeCalls: number[] = [];
  const stub = {
    fadeCalls,
    volumeCalls,
    playCalls: 0,
    stopCalls: 0,
    isPlaying: false,
    currentVolume: 0,
    pendingOnPlay: null,
    pendingOnEnd: null,
  } as StubMusicHowl;

  stub.play = () => {
    stub.playCalls += 1;
    stub.isPlaying = true;
    // Mirror Howler: fire the once('play') handler synchronously on play().
    // The engine relies on ordering (handler runs after _playLock clears),
    // not on a specific delay, so synchronous firing is faithful enough.
    const handler = stub.pendingOnPlay;
    stub.pendingOnPlay = null;
    handler?.();
  };
  stub.stop = () => {
    stub.stopCalls += 1;
    stub.isPlaying = false;
  };
  stub.playing = () => stub.isPlaying;
  stub.fade = (from: number, to: number, duration: number) => {
    fadeCalls.push([from, to, duration]);
    stub.currentVolume = to;
  };
  stub.volume = ((value?: number) => {
    if (value === undefined) return stub.currentVolume;
    stub.currentVolume = value;
    volumeCalls.push(value);
    return undefined;
  }) as MusicHowl['volume'];
  stub.once = (event, fn) => {
    if (event === 'play') stub.pendingOnPlay = fn;
    else if (event === 'end') stub.pendingOnEnd = fn;
  };
  stub.fireEnd = () => {
    const handler = stub.pendingOnEnd;
    stub.pendingOnEnd = null;
    handler?.();
  };

  return stub;
}

// Factory that records every (mood, trackUrl) load in order and hands back a
// stub the test can drive.
function recordingFactory(): {
  factory: MusicFactory;
  loads: Array<{ mood: MusicMood; trackUrl: string; howl: StubMusicHowl }>;
} {
  const loads: Array<{
    mood: MusicMood;
    trackUrl: string;
    howl: StubMusicHowl;
  }> = [];
  return {
    loads,
    factory: {
      load(mood, trackUrl) {
        const howl = stubMusicHowl();
        loads.push({ mood, trackUrl, howl });
        return howl;
      },
    },
  };
}

beforeEach(() => {
  howlInstances.length = 0;
  resetChannels();
});

afterEach(() => {
  vi.useRealTimers();
  resetMusic();
});

describe('music — content folders populate the per-mood track lists', () => {
  test('every playlist mood + the lounge pool has tracks', () => {
    expect(MUSIC_TRACKS.exploration.length).toBeGreaterThan(0);
    expect(MUSIC_TRACKS.peaceful.length).toBeGreaterThan(0);
    expect(MUSIC_TRACKS.tension.length).toBeGreaterThan(0);
    expect(MUSIC_TRACKS.war.length).toBeGreaterThan(0);
    expect(MUSIC_TRACKS.battle.length).toBeGreaterThan(0);
    expect(MUSIC_TRACKS.victory.length).toBeGreaterThan(0);
    expect(LOUNGE_TRACKS.length).toBeGreaterThan(0);
    // The lobby's rare track is not in the list.
    expect(MUSIC_TRACKS.lobby).toEqual(
      MUSIC.lobby.tracks.filter((t) => t.rare !== true).map((t) => t.file),
    );
    expect(MUSIC_TRACKS.lobby.length).toBeGreaterThan(0);
  });
});

describe('music — production load path uses the documented Howl options', () => {
  test('lobby loops; playlist moods do not; html5 + preload + single src', () => {
    // No factory injection — exercise `makeChannelHowl` and the Howler mock.
    resetMusic();

    setMusicMood('lobby');
    setMusicMood('peaceful');
    setMusicMood('battle');

    expect(howlInstances).toHaveLength(3);
    const [lobby, peaceful, battle] = howlInstances;

    for (const inst of howlInstances) {
      expect(inst.ctorOpts.html5).toBe(true);
      expect(inst.ctorOpts.preload).toBe(true);
      // makeChannelHowl strips `channel` before forwarding to `new Howl`.
      expect('channel' in inst.ctorOpts).toBe(false);
      // One streamed track at a time — `src` is a single resolved URL.
      expect(Array.isArray(inst.ctorOpts.src)).toBe(true);
      expect((inst.ctorOpts.src as unknown[]).length).toBe(1);
    }

    // Lobby is a sustained menu loop; playlist moods advance on `end`.
    expect(lobby!.ctorOpts.loop).toBe(true);
    expect(peaceful!.ctorOpts.loop).toBe(false);
    expect(battle!.ctorOpts.loop).toBe(false);
  });
});

describe('music — factory injection seam', () => {
  test('load fires per mood change; same-mood no-op; returning reloads fresh', () => {
    const { factory, loads } = recordingFactory();
    // rng 0.5 > LOUNGE_SPRINKLE_CHANCE (0.17) and > easter-egg prob, so picks
    // are the plain mood tracks.
    resetMusic({ factory, rng: () => 0.5 });

    expect(loads).toHaveLength(0);

    setMusicMood('lobby');
    expect(loads.map((l) => l.mood)).toEqual(['lobby']);

    // Same mood is a no-op — no extra load.
    setMusicMood('lobby');
    expect(loads).toHaveLength(1);

    setMusicMood('peaceful');
    expect(loads.map((l) => l.mood)).toEqual(['lobby', 'peaceful']);

    // Moods do not cache a Howl — returning to lobby picks a fresh track.
    setMusicMood('lobby');
    expect(loads.map((l) => l.mood)).toEqual(['lobby', 'peaceful', 'lobby']);
  });
});

describe('music — setMusicMood crossfade behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  test('first mood from idle: plays from 0 and fades up to channel volume', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('battle');
    const battle = loads[0]!.howl;

    expect(battle.playCalls).toBe(1);
    expect(battle.isPlaying).toBe(true);
    // volume() setter resets to 0 before the deferred fade-in.
    expect(battle.volumeCalls).toEqual([0]);
    expect(battle.fadeCalls).toEqual([[0, 0.6, MUSIC_CROSSFADE_MS]]);
    expect(getCurrentMusicMood()).toBe('battle');
  });

  test('mood change: old fades out + scheduled stop, new fades in', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('peaceful');
    const peaceful = loads[0]!.howl;
    // The synchronous stub fade pinned currentVolume to 0.6.
    expect(peaceful.currentVolume).toBe(0.6);

    setMusicMood('war');
    const war = loads[1]!.howl;

    expect(peaceful.fadeCalls.at(-1)).toEqual([0.6, 0, MUSIC_CROSSFADE_MS]);
    // Stop is pending, not immediate.
    expect(peaceful.isPlaying).toBe(true);
    expect(peaceful.stopCalls).toBe(0);

    expect(war.playCalls).toBe(1);
    expect(war.fadeCalls).toEqual([[0, 0.6, MUSIC_CROSSFADE_MS]]);

    vi.advanceTimersByTime(MUSIC_CROSSFADE_MS);
    expect(peaceful.stopCalls).toBe(1);
    expect(peaceful.isPlaying).toBe(false);
    expect(getCurrentMusicMood()).toBe('war');
  });

  test('a track is let go of once it has faded out or ended', () => {
    const { factory, loads } = recordingFactory();
    const unload = vi.fn();
    resetMusic({ factory: { ...factory, unload }, rng: () => 0.5 });
    setMusicMood('peaceful');
    setMusicMood('war');
    expect(unload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(MUSIC_CROSSFADE_MS);
    expect(unload.mock.calls).toEqual([[loads[0]!.howl]]);
    loads[1]!.howl.fireEnd();
    vi.advanceTimersByTime(MUSIC_GAP_MS);
    expect(unload.mock.calls).toEqual([[loads[0]!.howl], [loads[1]!.howl]]);
  });

  test('same-mood call is a no-op (no extra play / fade / load)', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('war');
    const war = loads[0]!.howl;
    const plays = war.playCalls;
    const fades = war.fadeCalls.length;

    setMusicMood('war');

    expect(loads).toHaveLength(1);
    expect(war.playCalls).toBe(plays);
    expect(war.fadeCalls.length).toBe(fades);
  });

  test('setMusicMood(null): current fades out, nothing new plays', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('war');
    setMusicMood(null);
    const war = loads[0]!.howl;

    expect(war.fadeCalls.at(-1)).toEqual([0.6, 0, MUSIC_CROSSFADE_MS]);
    expect(getCurrentMusicMood()).toBeNull();
    expect(loads).toHaveLength(1);

    vi.advanceTimersByTime(MUSIC_CROSSFADE_MS);
    expect(war.stopCalls).toBe(1);
  });

  test('rapid switching: every superseded track stops on schedule, last stays active', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('peaceful');
    setMusicMood('war');
    setMusicMood('battle');
    const [peaceful, war, battle] = loads.map((l) => l.howl);

    expect(getCurrentMusicMood()).toBe('battle');

    vi.advanceTimersByTime(MUSIC_CROSSFADE_MS);
    expect(peaceful!.stopCalls).toBe(1);
    expect(war!.stopCalls).toBe(1);
    expect(battle!.stopCalls).toBe(0);
    expect(battle!.isPlaying).toBe(true);
  });

  test('fade target tracks the music channel volume at call time', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });

    setChannelVolume('music', 0.3);
    setMusicMood('peaceful');
    expect(loads[0]!.howl.fadeCalls.at(-1)).toEqual([0, 0.3, MUSIC_CROSSFADE_MS]);

    setChannelVolume('music', 0.9);
    setMusicMood('war');
    expect(loads[1]!.howl.fadeCalls.at(-1)).toEqual([0, 0.9, MUSIC_CROSSFADE_MS]);
  });
});

describe('music — playlist advance within a mood', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  test('track end advances to the next track after a gap, fading in shorter', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('battle');
    const first = loads[0]!.howl;
    expect(loads).toHaveLength(1);

    // Track ends — nothing happens until the inter-track gap elapses.
    first.fireEnd();
    expect(loads).toHaveLength(1);

    vi.advanceTimersByTime(MUSIC_GAP_MS);
    expect(loads).toHaveLength(2);
    expect(loads[1]!.mood).toBe('battle');
    // Distinct track (battle has multiple), short intra-mood fade.
    expect(loads[1]!.trackUrl).not.toBe(loads[0]!.trackUrl);
    expect(loads[1]!.howl.fadeCalls).toEqual([[0, 0.6, MUSIC_TRACK_FADE_MS]]);
    // The ended track is cleaned up.
    expect(first.stopCalls).toBe(1);
  });

  test('reshuffle avoids repeating the last track across the cycle boundary', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    const n = MUSIC_TRACKS.war.length;
    expect(n).toBeGreaterThan(1);

    setMusicMood('war');
    for (let i = 0; i < n; i++) {
      loads.at(-1)!.howl.fireEnd();
      vi.advanceTimersByTime(MUSIC_GAP_MS);
    }

    const served = loads.map((l) => l.trackUrl);
    // First full cycle is a permutation of the war tracks.
    expect(new Set(served.slice(0, n))).toEqual(new Set(MUSIC_TRACKS.war));
    // First track of the next cycle differs from the last of the previous.
    expect(served[n]).not.toBe(served[n - 1]);
  });

  test('peaceful rotation sprinkles lounge tracks, never back-to-back', () => {
    const { factory, loads } = recordingFactory();
    // rng 0 < LOUNGE_SPRINKLE_CHANCE, so the sprinkle fires whenever allowed.
    resetMusic({ factory, rng: () => 0 });
    setChannelVolume('music', 0.6);

    setMusicMood('peaceful');
    // First pick: sprinkle allowed → a lounge track (mood still 'peaceful').
    expect(loads[0]!.mood).toBe('peaceful');
    expect(LOUNGE_TRACKS).toContain(loads[0]!.trackUrl);

    // Next: lastWasLounge forces a peaceful track.
    loads.at(-1)!.howl.fireEnd();
    vi.advanceTimersByTime(MUSIC_GAP_MS);
    expect(MUSIC_TRACKS.peaceful).toContain(loads[1]!.trackUrl);

    // Then sprinkle is allowed again → lounge.
    loads.at(-1)!.howl.fireEnd();
    vi.advanceTimersByTime(MUSIC_GAP_MS);
    expect(LOUNGE_TRACKS).toContain(loads[2]!.trackUrl);
  });
});

describe('music — fade-in deferred to the play event (Howler html5 _playLock fix)', () => {
  test('fresh play does NOT fade until the play event fires', () => {
    const stub = stubMusicHowl();
    const swallowingFactory: MusicFactory = {
      load() {
        // Drop every once() handler — simulates the _playLock window where a
        // queued fade is silently lost.
        stub.once = () => {
          /* swallow */
        };
        return stub;
      },
    };
    resetMusic({ factory: swallowingFactory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('battle');

    expect(stub.playCalls).toBe(1);
    expect(stub.fadeCalls).toEqual([]);
  });

  test('fresh play fades only after the play event handler runs', () => {
    const stub = stubMusicHowl();
    const pending: { handler: (() => void) | null } = { handler: null };
    stub.once = (event, fn) => {
      if (event === 'play') pending.handler = fn;
    };
    stub.play = () => {
      stub.playCalls += 1;
      stub.isPlaying = true;
      // Do not fire the handler — emulate _playLock being held.
    };
    const lateFactory: MusicFactory = { load: () => stub };
    resetMusic({ factory: lateFactory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('battle');
    expect(stub.fadeCalls).toEqual([]);

    // Fire the deferred handler — fade-in runs with the latest channel volume.
    setChannelVolume('music', 0.42);
    pending.handler?.();
    expect(stub.fadeCalls).toEqual([[0, 0.42, MUSIC_CROSSFADE_MS]]);
  });

  test('stale play handler after a mood switch does not fade in', () => {
    const lobby = stubMusicHowl();
    const peaceful = stubMusicHowl();
    const pending: { handler: (() => void) | null } = { handler: null };
    lobby.once = (event, fn) => {
      if (event === 'play') pending.handler = fn;
    };
    lobby.play = () => {
      lobby.playCalls += 1;
      lobby.isPlaying = true;
    };
    const factory: MusicFactory = {
      load: (mood) => (mood === 'lobby' ? lobby : peaceful),
    };
    resetMusic({ factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('lobby');
    setMusicMood('peaceful');

    // Lobby's play resolves only now — its stale fade-in handler must no-op.
    pending.handler?.();
    expect(lobby.fadeCalls.find((f) => f[1] > 0)).toBeUndefined();
  });
});

describe('music — resetMusic tears everything down', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  test('stops the active player and cancels a pending advance', () => {
    const first = recordingFactory();
    resetMusic({ factory: first.factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('battle');
    const howl = first.loads[0]!.howl;

    // Schedule an advance, then reset before the gap elapses.
    howl.fireEnd();
    resetMusic();

    expect(howl.stopCalls).toBe(1);
    expect(getCurrentMusicMood()).toBeNull();

    const loadsBefore = first.loads.length;
    vi.advanceTimersByTime(MUSIC_GAP_MS * 2 + MUSIC_CROSSFADE_MS);
    // The cancelled advance timer must not fire after reset.
    expect(first.loads.length).toBe(loadsBefore);
  });

  test('stops every live player, no stray stop after reset', () => {
    const first = recordingFactory();
    resetMusic({ factory: first.factory, rng: () => 0.5 });
    setChannelVolume('music', 0.6);

    setMusicMood('peaceful');
    setMusicMood('war');
    const peaceful = first.loads[0]!.howl;
    const war = first.loads[1]!.howl;
    expect(war.isPlaying).toBe(true);

    resetMusic();
    expect(peaceful.stopCalls).toBe(1);
    expect(war.stopCalls).toBe(1);
    expect(getCurrentMusicMood()).toBeNull();

    const warStops = war.stopCalls;
    vi.advanceTimersByTime(MUSIC_CROSSFADE_MS * 2);
    expect(war.stopCalls).toBe(warStops);
  });
});

describe('music — backward-compat scene facade', () => {
  test('setMusicScene maps scenes → moods; getCurrentMusicScene reverse-maps', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });

    setMusicScene('lobby');
    expect(loads.at(-1)!.mood).toBe('lobby');
    expect(getCurrentMusicScene()).toBe('lobby');

    setMusicScene('galaxy');
    expect(loads.at(-1)!.mood).toBe('peaceful');
    expect(getCurrentMusicScene()).toBe('galaxy');

    setMusicScene('battle');
    expect(loads.at(-1)!.mood).toBe('battle');
    expect(getCurrentMusicScene()).toBe('battle');

    setMusicScene(null);
    expect(getCurrentMusicScene()).toBeNull();
  });
});

// -----------------------------------------------------------------------------
// Music player surface — catalog, now-playing, skip, manual override.
// -----------------------------------------------------------------------------

describe('music — track catalog', () => {
  test('covers every listed track with a curated title; lobby excluded; ids unique', () => {
    const expectedCount =
      MUSIC_TRACKS.exploration.length +
      MUSIC_TRACKS.peaceful.length +
      MUSIC_TRACKS.tension.length +
      MUSIC_TRACKS.war.length +
      MUSIC_TRACKS.battle.length +
      MUSIC_TRACKS.victory.length +
      LOUNGE_TRACKS.length;
    expect(MUSIC_CATALOG).toHaveLength(expectedCount);
    expect(MUSIC_CATALOG.some((e) => e.group === ('lobby' as never))).toBe(false);
    expect(new Set(MUSIC_CATALOG.map((e) => e.id)).size).toBe(expectedCount);
    // Curated titles, not the file name ("War 01").
    for (const e of MUSIC_CATALOG) {
      expect(e.title).not.toMatch(/^[A-Z][a-z]+ \d+$/);
    }
    const war = MUSIC.war.tracks[0]!;
    expect(MUSIC_CATALOG.find((e) => e.id === `war/${war.id}`)?.title).toBe(war.title);
  });
});

describe('music — now-playing + change notification', () => {
  test('silent → null; rotation track reports id/title/group with manual=false', () => {
    const { factory } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });

    expect(getNowPlaying()).toBeNull();

    setMusicMood('war');
    const now = getNowPlaying();
    expect(now).not.toBeNull();
    expect(now!.manual).toBe(false);
    expect(now!.group).toBe('war');
    expect(MUSIC_CATALOG.some((e) => e.id === now!.id)).toBe(true);
  });

  test('lobby loop reports the theme title with a null catalog id', () => {
    const { factory } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('lobby');
    const now = getNowPlaying();
    expect(now!.id).toBeNull();
    expect(now!.group).toBe('lobby');
    expect(now!.title.length).toBeGreaterThan(0);
  });

  test('listeners fire on track start and fade-to-silence; unsubscribe detaches', () => {
    const { factory } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });

    let fires = 0;
    const off = onMusicChange(() => {
      fires += 1;
    });
    setMusicMood('peaceful');
    expect(fires).toBe(1);
    setMusicMood(null);
    expect(fires).toBe(2);
    off();
    setMusicMood('war');
    expect(fires).toBe(2);
  });
});

describe('music — skipMusicTrack', () => {
  test('fades the active track out and starts the next rotation track', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });

    setMusicMood('war');
    const first = loads[0]!.howl;

    skipMusicTrack();
    expect(loads).toHaveLength(2);
    expect(loads[1]!.mood).toBe('war');
    // Old player fades to zero; the new one fades in over the short
    // track-advance window (a user skip, not a mood crossfade).
    expect(first.fadeCalls.at(-1)![1]).toBe(0);
    expect(loads[1]!.howl.fadeCalls.at(-1)![2]).toBe(MUSIC_TRACK_FADE_MS);
    expect(getNowPlaying()!.manual).toBe(false);
  });

  test('no-op when the music is fully silenced', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    skipMusicTrack();
    expect(loads).toHaveLength(0);
  });
});

describe('music — manual override (playMusicTrack)', () => {
  test('plays the exact catalog track and reports manual=true', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('peaceful');

    const entry = MUSIC_CATALOG.find((e) => e.group === 'battle')!;
    playMusicTrack(entry.id);

    expect(loads).toHaveLength(2);
    expect(loads[1]!.trackUrl).toBe(entry.url);
    expect(loads[1]!.mood).toBe('battle');
    const now = getNowPlaying();
    expect(now!.id).toBe(entry.id);
    expect(now!.manual).toBe(true);
  });

  test('lounge selections load under the peaceful (non-looping) mood', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    const entry = MUSIC_CATALOG.find((e) => e.group === 'lounge')!;
    playMusicTrack(entry.id);
    expect(loads[0]!.mood).toBe('peaceful');
    expect(getNowPlaying()!.group).toBe('lounge');
  });

  test('unknown id is ignored', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('peaceful');
    playMusicTrack('nope/nope-99');
    expect(loads).toHaveLength(1);
    expect(getNowPlaying()!.manual).toBe(false);
  });

  test('holds the deck through mood changes, then resumes the RECORDED mood on natural end', () => {
    vi.useFakeTimers();
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('peaceful');

    const entry = MUSIC_CATALOG.find((e) => e.group === 'lounge')!;
    playMusicTrack(entry.id);
    expect(loads).toHaveLength(2);
    const manualHowl = loads[1]!.howl;

    // Director escalates to war mid-song — recorded, NOT acted on.
    setMusicMood('war');
    expect(loads).toHaveLength(2);
    expect(manualHowl.stopCalls).toBe(0);
    expect(getNowPlaying()!.id).toBe(entry.id);
    expect(getCurrentMusicMood()).toBe('war');

    // Song completes → after the gap, the rotation resumes from WAR.
    manualHowl.fireEnd();
    vi.advanceTimersByTime(MUSIC_GAP_MS);
    expect(loads).toHaveLength(3);
    expect(loads[2]!.mood).toBe('war');
    expect(getNowPlaying()!.manual).toBe(false);
  });

  test('selecting another track replaces the override; skip cancels back to rotation', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('peaceful');

    const a = MUSIC_CATALOG.find((e) => e.group === 'war')!;
    const b = MUSIC_CATALOG.find((e) => e.group === 'victory')!;
    playMusicTrack(a.id);
    playMusicTrack(b.id);
    expect(getNowPlaying()!.id).toBe(b.id);
    expect(loads[1]!.howl.fadeCalls.at(-1)![1]).toBe(0); // a fading out

    skipMusicTrack();
    expect(getNowPlaying()!.manual).toBe(false);
    expect(loads.at(-1)!.mood).toBe('peaceful');
  });

  test('setMusicMood(null) silences an active override', () => {
    const { factory, loads } = recordingFactory();
    resetMusic({ factory, rng: () => 0.5 });
    setMusicMood('peaceful');
    playMusicTrack(MUSIC_CATALOG[0]!.id);

    setMusicMood(null);
    expect(getNowPlaying()).toBeNull();
    expect(loads.at(-1)!.howl.fadeCalls.at(-1)![1]).toBe(0);
  });
});
