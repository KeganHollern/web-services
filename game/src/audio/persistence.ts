// Mute + volume persistence (audio.md).
//
// Storage choice — `localStorage`, NOT `idb`, where saved games live: a click on the
// mute toggle (or a press of the M hotkey) must respond synchronously, and an
// IndexedDB transaction can stall behind a `versionchange` upgrade. Save data and
// replays still go through `idb`; only the audio mixer state lives here.
//
// Schema (single JSON blob keyed by `AUDIO_STORAGE_KEY`):
//
//   {
//     "mute":   { master, music, sfx-battle, sfx-galaxy, sfx-ui },  // booleans
//     "volume": { master, music, sfx-battle, sfx-galaxy, sfx-ui }   // floats in [0,1]
//   }
//
// Read once at audio bootstrap, write on every change, read-and-discard on shape
// mismatch (no migration scaffold — the blob is regeneratable from the UI). This
// module holds the persistence and the M hotkey; the sliders and the mute button are
// in ui/audioMixerControls.ts.

import {
  type ChannelId,
  getChannelState,
  onChannelChange,
  setChannelMuted,
  setChannelVolume,
} from './channels';

export const AUDIO_STORAGE_KEY = 'audio:state:v1';

// The hotkey is `M` (audio.md) — KeyboardEvent.code = 'KeyM'. Using
// `.code` rather than `.key` keeps the binding stable across keyboard
// layouts and shifted variants, matching the convention from
// `cameraModeHotkeys.ts`.
export const MASTER_MUTE_HOTKEY_CODE = 'KeyM';

// Canonical channel order used for both validation and snapshotting. The
// load path rejects any blob that does not have exactly these five keys
// in `mute` and `volume` (well-typed per channel); a bumped schema is a
// reset, not a migration.
const ALL_CHANNELS: readonly ChannelId[] = [
  'master',
  'music',
  'sfx-battle',
  'sfx-galaxy',
  'sfx-ui',
];

export type PersistedAudioState = {
  readonly mute: Readonly<Record<ChannelId, boolean>>;
  readonly volume: Readonly<Record<ChannelId, number>>;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidVolume(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

// Strict validation: every required channel must be present in both `mute`
// and `volume`, with the right primitive type. We do not enforce "no extra
// keys" so a future schema bump that adds a field can reject only on the
// missing-required-key path; the unused fields are silently dropped on the
// next write because `snapshotChannels()` only emits the canonical five.
function parsePersisted(raw: string): PersistedAudioState | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const { mute, volume } = value;
  if (!isObject(mute) || !isObject(volume)) return null;

  const muteOut = {} as Record<ChannelId, boolean>;
  const volumeOut = {} as Record<ChannelId, number>;
  for (const id of ALL_CHANNELS) {
    const m = mute[id];
    const v = volume[id];
    if (typeof m !== 'boolean') return null;
    if (!isValidVolume(v)) return null;
    muteOut[id] = m;
    volumeOut[id] = v;
  }
  return { mute: muteOut, volume: volumeOut };
}

// Resolve the default storage. In Node test envs `localStorage` is absent
// (and in vitest's jsdom config it can be a non-Storage stub); we return
// `null` whenever the resolved object does not expose the Storage methods
// we touch. The bootstrap then degrades cleanly — hotkey still works,
// reads return null, writes are silently dropped. Production browsers
// always provide a fully-featured Storage instance.
function resolveDefaultStorage(): Storage | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return null;
    if (typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') {
      return null;
    }
    return ls;
  } catch {
    return null;
  }
}

export function loadPersistedAudioState(storage?: Storage): PersistedAudioState | null {
  const target = storage ?? resolveDefaultStorage();
  if (!target) return null;
  let raw: string | null;
  try {
    raw = target.getItem(AUDIO_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  return parsePersisted(raw);
}

export function writePersistedAudioState(state: PersistedAudioState, storage?: Storage): void {
  const target = storage ?? resolveDefaultStorage();
  if (!target) return;
  try {
    target.setItem(AUDIO_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Storage quota or a cross-origin sandbox can throw on write — losing a
    // mute preference is acceptable; nothing else depends on the success.
  }
}

// Snapshot the current channel runtime into the wire shape. Used both by
// the bootstrap's auto-write path and as a public helper for tests that
// want to round-trip without driving the listener.
export function snapshotChannels(): PersistedAudioState {
  const mute = {} as Record<ChannelId, boolean>;
  const volume = {} as Record<ChannelId, number>;
  for (const id of ALL_CHANNELS) {
    const state = getChannelState(id);
    mute[id] = state.muted;
    volume[id] = state.volume;
  }
  return { mute, volume };
}

export type AudioPersistenceOpts = {
  // Storage seam — defaults to the global `localStorage` (audio.md).
  // Tests inject an in-memory stub; production passes nothing.
  storage?: Storage;
  // Hotkey listener target — defaults to `window` when one is present.
  // Pass `null` to opt out entirely (e.g., a headless test that only cares
  // about the read/write plumbing).
  hotkeyTarget?: Window | Document | HTMLElement | null;
  // KeyboardEvent.code for the master-mute toggle. Override is only useful
  // for tests verifying the binding wires correctly.
  hotkeyCode?: string;
};

export type AudioPersistence = {
  dispose(): void;
};

// Bootstrap audio persistence. Call once at audio init (after the channel
// module has been reset). Behavior:
//
//   1. Load the persisted blob (if any) and apply it to the channels.
//   2. Subscribe to channel changes — every subsequent edit writes a fresh
//      snapshot to storage.
//   3. Wire the master-mute hotkey ('M' by default) on the supplied target.
//
// Order matters: we apply the persisted state BEFORE subscribing so the
// initial writes-during-apply do not bounce back to storage as a redundant
// rewrite of the same blob.
export function bootstrapAudioPersistence(opts: AudioPersistenceOpts = {}): AudioPersistence {
  const storage = opts.storage ?? resolveDefaultStorage();

  const persisted = storage ? loadPersistedAudioState(storage) : null;
  if (persisted !== null) {
    for (const id of ALL_CHANNELS) {
      // Volume before mute so the registered Howls receive both calls in
      // the order channels.ts uses internally — keeps any future ordering
      // assumptions in the registry path consistent across boot vs. live.
      setChannelVolume(id, persisted.volume[id]);
      setChannelMuted(id, persisted.mute[id]);
    }
  }

  const unsubscribeChannels = onChannelChange(() => {
    if (storage) writePersistedAudioState(snapshotChannels(), storage);
  });

  const hotkeyTarget =
    opts.hotkeyTarget === null
      ? null
      : (opts.hotkeyTarget ?? (typeof window !== 'undefined' ? window : null));
  const hotkeyCode = opts.hotkeyCode ?? MASTER_MUTE_HOTKEY_CODE;

  let unsubscribeHotkey: () => void = () => {};
  if (hotkeyTarget) {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.code !== hotkeyCode) return;
      const current = getChannelState('master').muted;
      setChannelMuted('master', !current);
    };
    hotkeyTarget.addEventListener('keydown', onKeyDown as EventListener);
    unsubscribeHotkey = () => {
      hotkeyTarget.removeEventListener('keydown', onKeyDown as EventListener);
    };
  }

  return {
    dispose(): void {
      unsubscribeChannels();
      unsubscribeHotkey();
    },
  };
}
