// Verifies the channel-aware Howl helper from `audio/howl.ts`.
//
// We mock `howler` so we don't depend on the browser AudioContext and so we
// can assert *what was passed to `new Howl(...)`* — the helper's contract is
// "drop my `channel` field, hand the rest to Howl, then auto-register the
// instance with the channel module so volume / mute changes flow to it".

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const howlInstances: Array<{
  ctorOpts: unknown;
  volumeCalls: number[];
  muteCalls: boolean[];
}> = [];

vi.mock('howler', () => {
  class Howl {
    public ctorOpts: unknown;
    public volumeCalls: number[] = [];
    public muteCalls: boolean[] = [];
    constructor(opts: unknown) {
      this.ctorOpts = opts;
      howlInstances.push(this);
    }
    volume(v: number) {
      this.volumeCalls.push(v);
      return this;
    }
    mute(m: boolean) {
      this.muteCalls.push(m);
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

import { Howler } from 'howler';

import { resetChannels, setChannelMuted, setChannelVolume } from '../channels';
import { makeChannelHowl } from '../howl';

describe('makeChannelHowl', () => {
  beforeEach(() => {
    howlInstances.length = 0;
    resetChannels();
  });

  test('forwards Howl options minus the channel field', () => {
    makeChannelHowl({
      src: ['stub.ogg'],
      channel: 'sfx-battle',
      preload: true,
    });

    expect(howlInstances).toHaveLength(1);
    const opts = howlInstances[0].ctorOpts as Record<string, unknown>;
    expect(opts.src).toEqual(['stub.ogg']);
    expect(opts.preload).toBe(true);
    expect('channel' in opts).toBe(false);
  });

  test('applies the channel state to the new Howl on registration', () => {
    setChannelVolume('sfx-galaxy', 0.4);
    setChannelMuted('sfx-galaxy', true);

    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-galaxy' });

    expect(howlInstances).toHaveLength(1);
    expect(howlInstances[0].volumeCalls.at(-1)).toBe(0.4);
    expect(howlInstances[0].muteCalls.at(-1)).toBe(true);
  });

  test('subsequent channel changes flow to the constructed Howl', () => {
    const howl = makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-ui' });
    // Reach back through the recorded instance to count calls accumulated
    // since registration.
    const recorded = howlInstances[0];
    const baselineVolumeCalls = recorded.volumeCalls.length;
    const baselineMuteCalls = recorded.muteCalls.length;

    setChannelVolume('sfx-ui', 0.2);
    setChannelMuted('sfx-ui', true);

    expect(recorded.volumeCalls.length).toBe(baselineVolumeCalls + 1);
    expect(recorded.volumeCalls.at(-1)).toBe(0.2);
    expect(recorded.muteCalls.length).toBe(baselineMuteCalls + 1);
    expect(recorded.muteCalls.at(-1)).toBe(true);
    expect(howl).toBeDefined();
  });
});

describe('the limiter behind the sound effects', () => {
  // Just enough of Web Audio to see what is connected to what.
  const param = () => ({ value: 0, setValueAtTime: vi.fn() });
  const node = (name: string) => {
    const to: string[] = [];
    return {
      name,
      to,
      connect: (next: { readonly name: string }) => {
        to.push(next.name);
        return next;
      },
      disconnect: () => void to.splice(0),
    };
  };
  const setUp = () => {
    const destination = node('speakers');
    const masterGain = node('master');
    masterGain.connect(destination);
    const limiter = {
      ...node('limiter'),
      threshold: param(),
      ratio: param(),
      knee: param(),
      attack: param(),
      release: param(),
    };
    const level = { ...node('level'), gain: param() };
    const ctx = {
      currentTime: 0,
      destination,
      createDynamicsCompressor: vi.fn(() => limiter),
      createGain: vi.fn(() => level),
    };
    Object.assign(Howler, { ctx, masterGain });
    return { ctx, masterGain, limiter, level };
  };

  beforeEach(() => resetChannels());
  afterEach(() => void Object.assign(Howler, { ctx: undefined, masterGain: undefined }));

  test('sits between the master volume and the speakers, once', () => {
    const { ctx, masterGain, limiter, level } = setUp();
    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-ui' });
    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-battle' });
    expect(masterGain.to).toEqual(['limiter']);
    expect(limiter.to).toEqual(['level']);
    expect(level.to).toEqual(['speakers']);
    expect(ctx.createDynamicsCompressor).toHaveBeenCalledTimes(1);
  });

  test('comes back when Howler starts over with a new context', () => {
    setUp();
    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-ui' });
    const { masterGain } = setUp();
    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-ui' });
    expect(masterGain.to).toEqual(['limiter']);
  });

  test('takes back what a compressor adds, so quiet sounds keep their level', () => {
    const { limiter, level } = setUp();
    makeChannelHowl({ src: ['stub.ogg'], channel: 'sfx-ui' });
    // From the Web Audio standard, for a hard knee.
    const fullRange = 10 ** ((limiter.threshold.value * (1 - 1 / limiter.ratio.value)) / 20);
    expect(limiter.knee.value).toBe(0);
    expect(level.gain.value * (1 / fullRange) ** 0.6).toBeCloseTo(1, 6);
  });
});
