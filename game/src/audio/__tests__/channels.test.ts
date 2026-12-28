// Channel tests (audio.md).
//
// The *routing* describe block sends one test sound through each non-music
// channel: a fake Howl (matching the structural `ChannelHowl` interface) is
// registered with each SFX channel, then volume + mute changes on that
// channel are asserted to reach only the right Howl.

import { beforeEach, describe, expect, test, vi } from 'vitest';

import {
  CHANNEL_DEFAULTS,
  type ChannelHowl,
  type MasterController,
  type SfxChannelId,
  getChannelState,
  listSfxChannels,
  registerChannelHowl,
  resetChannels,
  setChannelMuted,
  setChannelVolume,
  unregisterChannelHowl,
} from '../channels';

function stubHowl(): ChannelHowl & {
  volumeCalls: number[];
  muteCalls: boolean[];
} {
  const volumeCalls: number[] = [];
  const muteCalls: boolean[] = [];
  return {
    volume(v: number) {
      volumeCalls.push(v);
    },
    mute(m: boolean) {
      muteCalls.push(m);
    },
    volumeCalls,
    muteCalls,
  };
}

function stubMaster(): MasterController & {
  volumeCalls: number[];
  muteCalls: boolean[];
} {
  const volumeCalls: number[] = [];
  const muteCalls: boolean[] = [];
  return {
    setVolume(v) {
      volumeCalls.push(v);
    },
    setMuted(m) {
      muteCalls.push(m);
    },
    volumeCalls,
    muteCalls,
  };
}

describe('channels — defaults match audio.md', () => {
  beforeEach(() => {
    resetChannels({ master: stubMaster() });
  });

  test('all five channels initialise to documented defaults', () => {
    expect(getChannelState('master')).toEqual(CHANNEL_DEFAULTS.master);
    expect(getChannelState('music')).toEqual(CHANNEL_DEFAULTS.music);
    expect(getChannelState('sfx-battle')).toEqual(CHANNEL_DEFAULTS['sfx-battle']);
    expect(getChannelState('sfx-galaxy')).toEqual(CHANNEL_DEFAULTS['sfx-galaxy']);
    expect(getChannelState('sfx-ui')).toEqual(CHANNEL_DEFAULTS['sfx-ui']);
  });

  test('listSfxChannels returns the four non-master channels', () => {
    expect(listSfxChannels()).toEqual(['music', 'sfx-battle', 'sfx-galaxy', 'sfx-ui']);
  });
});

describe('channels — master gain delegates to the master controller', () => {
  test('init applies master defaults to the controller', () => {
    const master = stubMaster();
    resetChannels({ master });
    expect(master.volumeCalls).toEqual([CHANNEL_DEFAULTS.master.volume]);
    expect(master.muteCalls).toEqual([CHANNEL_DEFAULTS.master.muted]);
  });

  test('setChannelVolume("master") routes only to the master controller', () => {
    const master = stubMaster();
    resetChannels({ master });
    const sfx = stubHowl();
    registerChannelHowl('sfx-battle', sfx);
    sfx.volumeCalls.length = 0;
    sfx.muteCalls.length = 0;

    setChannelVolume('master', 0.25);

    expect(getChannelState('master').volume).toBe(0.25);
    expect(master.volumeCalls.at(-1)).toBe(0.25);
    expect(sfx.volumeCalls).toEqual([]);
  });

  test('setChannelMuted("master") routes only to the master controller', () => {
    const master = stubMaster();
    resetChannels({ master });
    const sfx = stubHowl();
    registerChannelHowl('sfx-ui', sfx);
    sfx.muteCalls.length = 0;
    sfx.volumeCalls.length = 0;

    setChannelMuted('master', true);

    expect(getChannelState('master').muted).toBe(true);
    expect(master.muteCalls.at(-1)).toBe(true);
    expect(sfx.muteCalls).toEqual([]);
  });
});

describe('channels — non-master volume / mute routes to registered Howls only', () => {
  beforeEach(() => {
    resetChannels({ master: stubMaster() });
  });

  // Run the same shape of test for every SFX channel to prove routing is
  // independent — a change on one channel must not bleed into another.
  const sfxOnly: readonly SfxChannelId[] = ['sfx-battle', 'sfx-galaxy', 'sfx-ui'];

  for (const target of sfxOnly) {
    test(`volume/mute on ${target} reaches only ${target} Howls`, () => {
      const targetHowl = stubHowl();
      registerChannelHowl(target, targetHowl);
      // Track + clear the implicit volume/mute applied at registration so the
      // assertions below only see the explicit slider movement.
      targetHowl.volumeCalls.length = 0;
      targetHowl.muteCalls.length = 0;

      const otherHowls = listSfxChannels()
        .filter((c) => c !== target)
        .map((channel) => {
          const howl = stubHowl();
          registerChannelHowl(channel, howl);
          howl.volumeCalls.length = 0;
          howl.muteCalls.length = 0;
          return howl;
        });

      setChannelVolume(target, 0.42);
      setChannelMuted(target, true);

      expect(targetHowl.volumeCalls).toEqual([0.42]);
      expect(targetHowl.muteCalls).toEqual([true]);
      for (const other of otherHowls) {
        expect(other.volumeCalls).toEqual([]);
        expect(other.muteCalls).toEqual([]);
      }
      expect(getChannelState(target)).toEqual({ volume: 0.42, muted: true });
    });
  }

  test('registerChannelHowl applies the channel state immediately', () => {
    setChannelVolume('music', 0.3);
    setChannelMuted('music', true);

    const late = stubHowl();
    registerChannelHowl('music', late);

    expect(late.volumeCalls).toEqual([0.3]);
    expect(late.muteCalls).toEqual([true]);
  });

  test('unregisterChannelHowl detaches a Howl from future updates', () => {
    const howl = stubHowl();
    registerChannelHowl('sfx-battle', howl);
    unregisterChannelHowl('sfx-battle', howl);
    howl.volumeCalls.length = 0;
    howl.muteCalls.length = 0;

    setChannelVolume('sfx-battle', 0.1);
    setChannelMuted('sfx-battle', true);

    expect(howl.volumeCalls).toEqual([]);
    expect(howl.muteCalls).toEqual([]);
  });

  test('volume out of [0, 1] is rejected', () => {
    expect(() => setChannelVolume('sfx-ui', -0.01)).toThrow(RangeError);
    expect(() => setChannelVolume('sfx-ui', 1.5)).toThrow(RangeError);
    expect(() => setChannelVolume('sfx-ui', Number.NaN)).toThrow(RangeError);
    // Boundary values are valid.
    expect(() => setChannelVolume('sfx-ui', 0)).not.toThrow();
    expect(() => setChannelVolume('sfx-ui', 1)).not.toThrow();
  });
});

describe('channels — default master controller binds to the real Howler global', () => {
  // Smoke check that resetChannels() with no deps does not throw under the
  // Node test environment. Howler degrades to a no-op mixer when no
  // AudioContext is present, so this is safe to call here.
  test('resetChannels() without deps does not throw', () => {
    const fn = vi.fn(() => resetChannels());
    expect(fn).not.toThrow();
  });
});
