// Five-channel audio mixer per docs/audio.md.
//
// Howler does not natively expose a bus graph, so a "channel" here is a
// virtual grouping: each channel owns (volume, muted) state, plus a registry
// of `Howl` instances tagged with that channel. Setting a channel's volume
// or mute walks its registry and applies the change to every member Howl.
// The master channel is special — it is applied globally via
// `Howler.volume()` / `Howler.mute()`, which Howler internally multiplies
// against every per-Howl volume.
//
// Why a registry rather than computing effective volume per `play()`:
//   - A user dragging the music slider needs already-playing music to fade
//     in real time, not at the next playback. The registry lets us reach
//     into live `Howl` instances.
//   - Per audio.md we never allocate per-shot; one `Howl` is reused across
//     many plays. Registering once at construction is the correct point of
//     attachment.
//
// Determinism:
//   This module is render-side. The sim never imports it (the import-graph
//   test in __tests__/ enforces). Channel state is mutable on purpose —
//   user mute / slider input is the only writer.

import { Howler } from 'howler';

import { whenAudioUnlocked } from './unlock';

// Five channels per audio.md. `master` is global gain; the other four are
// per-Howl groups. Splitting the type lets `registerChannelHowl` reject
// `'master'` at compile time — there is no Howl pool on the master bus.
export type SfxChannelId = 'music' | 'sfx-battle' | 'sfx-galaxy' | 'sfx-ui';
export type ChannelId = 'master' | SfxChannelId;

export type ChannelState = {
  readonly volume: number;
  readonly muted: boolean;
};

// Defaults from audio.md table.
export const CHANNEL_DEFAULTS: Readonly<Record<ChannelId, ChannelState>> = {
  master: { volume: 1.0, muted: false },
  music: { volume: 0.6, muted: false },
  'sfx-battle': { volume: 0.8, muted: false },
  'sfx-galaxy': { volume: 0.8, muted: false },
  'sfx-ui': { volume: 0.7, muted: false },
};

// Structural subset of `Howl` we need to apply channel state. Declared as an
// interface so tests can register lightweight stubs without instantiating a
// real Howl (which would try to load asset bytes). The real `Howl` class
// satisfies this shape — `volume(v)` and `mute(m)` are both on its prototype.
export interface ChannelHowl {
  volume(value: number): unknown;
  mute(muted: boolean): unknown;
}

// Indirection over the global `Howler.volume()` / `Howler.mute()` calls so
// tests can verify master changes without coupling to the live Howler global.
// Production binds the default that hits Howler directly.
export interface MasterController {
  setVolume(volume: number): void;
  setMuted(muted: boolean): void;
}

// Subscribe to channel state changes. persistence.ts uses this to mirror
// every mute/volume edit into `localStorage` (audio.md). The listener fires
// after the new state is applied to the Howl registry, so a subscriber
// reading `getChannelState(id)` from inside the callback sees the new value.
//
// Listeners are owned by the runtime and dropped on `resetChannels()`. That
// keeps test isolation simple: a `beforeEach(resetChannels)` wipes any
// stale subscriptions left behind by the previous test.
export type ChannelChangeListener = (id: ChannelId, state: ChannelState) => void;

// Calls to `Howler.volume()` / `Howler.mute()` trigger Howler's
// `setupAudioContext()` on first invocation, which creates the WebAudio
// `AudioContext`. Browsers refuse to start an AudioContext outside of a
// user gesture and emit a "The AudioContext was not allowed to start"
// warning when one is constructed too early. `bootRuntime()` runs at
// module load (well before any user gesture), so we route the master
// calls through `whenAudioUnlocked` — they queue until the first click /
// keydown / pointerdown and run synchronously thereafter. Pre-gesture
// slider edits replay in order on unlock; the final write wins, which is
// the observable behaviour anyway.
const defaultMasterController: MasterController = {
  setVolume: (volume) => {
    whenAudioUnlocked(() => {
      Howler.volume(volume);
    });
  },
  setMuted: (muted) => {
    whenAudioUnlocked(() => {
      Howler.mute(muted);
    });
  },
};

const SFX_CHANNELS: readonly SfxChannelId[] = ['music', 'sfx-battle', 'sfx-galaxy', 'sfx-ui'];

type ChannelRuntime = {
  state: Record<ChannelId, ChannelState>;
  registries: Record<SfxChannelId, Set<ChannelHowl>>;
  master: MasterController;
  listeners: Set<ChannelChangeListener>;
};

const cloneDefaults = (): Record<ChannelId, ChannelState> => ({
  master: { ...CHANNEL_DEFAULTS.master },
  music: { ...CHANNEL_DEFAULTS.music },
  'sfx-battle': { ...CHANNEL_DEFAULTS['sfx-battle'] },
  'sfx-galaxy': { ...CHANNEL_DEFAULTS['sfx-galaxy'] },
  'sfx-ui': { ...CHANNEL_DEFAULTS['sfx-ui'] },
});

const emptyRegistries = (): Record<SfxChannelId, Set<ChannelHowl>> => ({
  music: new Set(),
  'sfx-battle': new Set(),
  'sfx-galaxy': new Set(),
  'sfx-ui': new Set(),
});

let runtime: ChannelRuntime = bootRuntime();

function bootRuntime(master: MasterController = defaultMasterController): ChannelRuntime {
  const state = cloneDefaults();
  master.setVolume(state.master.volume);
  master.setMuted(state.master.muted);
  return {
    state,
    registries: emptyRegistries(),
    master,
    listeners: new Set(),
  };
}

function emitChange(id: ChannelId): void {
  const next = runtime.state[id];
  for (const listener of runtime.listeners) {
    listener(id, next);
  }
}

// Reset the channel module to defaults. Tests call this in `beforeEach`.
export function resetChannels(deps?: { master?: MasterController }): void {
  runtime = bootRuntime(deps?.master ?? defaultMasterController);
}

export function getChannelState(id: ChannelId): ChannelState {
  return runtime.state[id];
}

export function setChannelVolume(id: ChannelId, volume: number): void {
  if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new RangeError(`Channel volume must be a finite number in [0, 1]; got ${String(volume)}`);
  }
  runtime.state[id] = { ...runtime.state[id], volume };
  if (id === 'master') {
    runtime.master.setVolume(volume);
  } else {
    for (const howl of runtime.registries[id]) {
      howl.volume(volume);
    }
  }
  emitChange(id);
}

export function setChannelMuted(id: ChannelId, muted: boolean): void {
  runtime.state[id] = { ...runtime.state[id], muted };
  if (id === 'master') {
    runtime.master.setMuted(muted);
  } else {
    for (const howl of runtime.registries[id]) {
      howl.mute(muted);
    }
  }
  emitChange(id);
}

// Register a listener for mute/volume changes. Returns an unsubscribe.
// `resetChannels()` drops the runtime including its listener set, so
// stale unsubscribes after a reset are no-ops on a Set that no longer
// holds the listener — safe by construction.
export function onChannelChange(listener: ChannelChangeListener): () => void {
  runtime.listeners.add(listener);
  return () => {
    runtime.listeners.delete(listener);
  };
}

// Attach a Howl to a channel so subsequent volume / mute changes flow to it.
// Applies the channel's current state to the Howl immediately, so a Howl
// constructed after the user has already moved a slider doesn't ignore the
// adjustment.
export function registerChannelHowl(id: SfxChannelId, howl: ChannelHowl): void {
  runtime.registries[id].add(howl);
  const channel = runtime.state[id];
  howl.volume(channel.volume);
  howl.mute(channel.muted);
}

export function unregisterChannelHowl(id: SfxChannelId, howl: ChannelHowl): void {
  runtime.registries[id].delete(howl);
}

export function listSfxChannels(): readonly SfxChannelId[] {
  return SFX_CHANNELS;
}
