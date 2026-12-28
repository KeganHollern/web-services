// @vitest-environment jsdom
//
// Mute + volume persistence (audio.md).
//
// jsdom is required so the hotkey listener can attach to `window` and
// dispatch on real `KeyboardEvent` instances. Vitest's jsdom config in
// this repo does NOT expose a working `Storage` on `window.localStorage`
// (the `--localstorage-file` warning at startup), so every test that
// exercises persistence injects an in-memory `MemoryStorage` either via
// the `storage` opt or by stubbing `globalThis.localStorage` directly.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  CHANNEL_DEFAULTS,
  getChannelState,
  resetChannels,
  setChannelMuted,
  setChannelVolume,
} from '../channels';
import {
  AUDIO_STORAGE_KEY,
  MASTER_MUTE_HOTKEY_CODE,
  type AudioPersistence,
  type PersistedAudioState,
  bootstrapAudioPersistence,
  loadPersistedAudioState,
  snapshotChannels,
  writePersistedAudioState,
} from '../persistence';

// In-memory `Storage` stub. Implements only the subset the persistence
// module touches (`getItem`, `setItem`, `removeItem`, `clear`); `length`
// and `key()` are present to satisfy the structural Storage type.
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const VALID_BLOB: PersistedAudioState = {
  mute: {
    master: true,
    music: false,
    'sfx-battle': false,
    'sfx-galaxy': true,
    'sfx-ui': false,
  },
  volume: {
    master: 0.25,
    music: 0.5,
    'sfx-battle': 0.4,
    'sfx-galaxy': 0.3,
    'sfx-ui': 0.2,
  },
};

let active: AudioPersistence | null;

beforeEach(() => {
  resetChannels();
  active = null;
});

afterEach(() => {
  active?.dispose();
  active = null;
  // Tests that stub `globalThis.localStorage` restore it themselves; this
  // is just belt-and-braces in case a test bails before its cleanup.
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe('snapshotChannels — mirrors current channel state', () => {
  test('reports defaults out of the gate', () => {
    expect(snapshotChannels()).toEqual({
      mute: {
        master: false,
        music: false,
        'sfx-battle': false,
        'sfx-galaxy': false,
        'sfx-ui': false,
      },
      volume: {
        master: CHANNEL_DEFAULTS.master.volume,
        music: CHANNEL_DEFAULTS.music.volume,
        'sfx-battle': CHANNEL_DEFAULTS['sfx-battle'].volume,
        'sfx-galaxy': CHANNEL_DEFAULTS['sfx-galaxy'].volume,
        'sfx-ui': CHANNEL_DEFAULTS['sfx-ui'].volume,
      },
    });
  });

  test('captures user edits to mute and volume', () => {
    setChannelVolume('master', 0.42);
    setChannelMuted('music', true);
    setChannelVolume('sfx-battle', 0.1);

    const snap = snapshotChannels();
    expect(snap.volume.master).toBe(0.42);
    expect(snap.mute.music).toBe(true);
    expect(snap.volume['sfx-battle']).toBe(0.1);
  });
});

describe('write → load round-trip', () => {
  test('writing then loading returns the same state', () => {
    const storage = new MemoryStorage();

    setChannelVolume('master', 0.25);
    setChannelMuted('music', true);
    setChannelVolume('sfx-galaxy', 0.42);
    setChannelMuted('sfx-ui', true);

    const before = snapshotChannels();
    writePersistedAudioState(before, storage);
    const after = loadPersistedAudioState(storage);

    expect(after).toEqual(before);
  });

  test('reload via fresh runtime restores the persisted values', () => {
    // What a page reload does: write a state, reset the channel runtime to
    // defaults, then bootstrap from the same storage and confirm the
    // channels come back to the persisted values.
    const storage = new MemoryStorage();
    writePersistedAudioState(VALID_BLOB, storage);

    resetChannels();
    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    expect(getChannelState('master')).toEqual({
      volume: VALID_BLOB.volume.master,
      muted: VALID_BLOB.mute.master,
    });
    expect(getChannelState('music')).toEqual({
      volume: VALID_BLOB.volume.music,
      muted: VALID_BLOB.mute.music,
    });
    expect(getChannelState('sfx-galaxy').muted).toBe(true);
    expect(getChannelState('sfx-ui').volume).toBe(VALID_BLOB.volume['sfx-ui']);
  });
});

describe('shape validation — corrupted blobs reset to defaults silently', () => {
  test('non-JSON returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, '{not json');
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('top-level non-object returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, '"a string"');
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('missing mute branch returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, JSON.stringify({ volume: VALID_BLOB.volume }));
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('missing volume branch returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, JSON.stringify({ mute: VALID_BLOB.mute }));
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('missing channel key returns null', () => {
    const storage = new MemoryStorage();
    const partial = {
      mute: { ...VALID_BLOB.mute },
      volume: { ...VALID_BLOB.volume },
    };
    delete (partial.mute as Partial<typeof partial.mute>)['sfx-ui'];
    storage.setItem(AUDIO_STORAGE_KEY, JSON.stringify(partial));
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('wrong type for mute returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      AUDIO_STORAGE_KEY,
      JSON.stringify({
        mute: { ...VALID_BLOB.mute, master: 'nope' },
        volume: VALID_BLOB.volume,
      }),
    );
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('out-of-range volume returns null', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      AUDIO_STORAGE_KEY,
      JSON.stringify({
        mute: VALID_BLOB.mute,
        volume: { ...VALID_BLOB.volume, music: 1.5 },
      }),
    );
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('NaN volume returns null', () => {
    const storage = new MemoryStorage();
    // JSON.stringify converts NaN to null; bypass it directly.
    storage.setItem(
      AUDIO_STORAGE_KEY,
      `{"mute":${JSON.stringify(VALID_BLOB.mute)},"volume":{"master":1,"music":NaN,"sfx-battle":0.8,"sfx-galaxy":0.8,"sfx-ui":0.7}}`,
    );
    expect(loadPersistedAudioState(storage)).toBeNull();
  });

  test('bootstrap with corrupt blob silently falls back to defaults', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, '{{{ garbage');

    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    expect(getChannelState('master')).toEqual(CHANNEL_DEFAULTS.master);
    expect(getChannelState('music')).toEqual(CHANNEL_DEFAULTS.music);
    expect(getChannelState('sfx-battle')).toEqual(CHANNEL_DEFAULTS['sfx-battle']);
  });

  test('absent blob leaves channels at defaults and writes nothing on its own', () => {
    const storage = new MemoryStorage();

    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    expect(getChannelState('master')).toEqual(CHANNEL_DEFAULTS.master);
    expect(storage.getItem(AUDIO_STORAGE_KEY)).toBeNull();
  });
});

describe('bootstrap — auto-writes on every change', () => {
  test('volume edits land in storage immediately', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    setChannelVolume('music', 0.42);
    const after1 = JSON.parse(storage.getItem(AUDIO_STORAGE_KEY)!) as PersistedAudioState;
    expect(after1.volume.music).toBe(0.42);

    setChannelMuted('master', true);
    const after2 = JSON.parse(storage.getItem(AUDIO_STORAGE_KEY)!) as PersistedAudioState;
    expect(after2.mute.master).toBe(true);
    expect(after2.volume.music).toBe(0.42);
  });

  test('subscriber detaches on dispose — no further writes', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    setChannelVolume('music', 0.4);
    expect(storage.getItem(AUDIO_STORAGE_KEY)).not.toBeNull();

    active.dispose();
    active = null;
    storage.removeItem(AUDIO_STORAGE_KEY);

    setChannelVolume('music', 0.9);
    expect(storage.getItem(AUDIO_STORAGE_KEY)).toBeNull();
  });

  test('apply-on-bootstrap does not redundantly rewrite the blob', () => {
    // We register the listener AFTER applying persisted state, so the apply
    // pass should NOT touch storage. This test pins that ordering.
    const storage = new MemoryStorage();
    writePersistedAudioState(VALID_BLOB, storage);

    let writes = 0;
    const tracking: Storage = {
      get length() {
        return storage.length;
      },
      clear: () => storage.clear(),
      getItem: (k) => storage.getItem(k),
      key: (i) => storage.key(i),
      removeItem: (k) => storage.removeItem(k),
      setItem: (k, v) => {
        writes += 1;
        storage.setItem(k, v);
      },
    };

    active = bootstrapAudioPersistence({ storage: tracking, hotkeyTarget: null });

    expect(writes).toBe(0);
  });
});

describe('M hotkey — toggles master mute and is wired to the supplied target', () => {
  test('keydown KeyM flips master mute', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage });

    expect(getChannelState('master').muted).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));
    expect(getChannelState('master').muted).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));
    expect(getChannelState('master').muted).toBe(false);
  });

  test('hotkey toggle persists alongside ordinary edits', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage });

    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));

    const written = JSON.parse(storage.getItem(AUDIO_STORAGE_KEY)!) as PersistedAudioState;
    expect(written.mute.master).toBe(true);
  });

  test('non-matching key is ignored', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage });

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit1' }));

    expect(getChannelState('master').muted).toBe(false);
  });

  test('dispose detaches the hotkey', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage });
    active.dispose();
    active = null;

    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));
    expect(getChannelState('master').muted).toBe(false);
  });

  test('hotkeyTarget: null opts out entirely', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({ storage, hotkeyTarget: null });

    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));
    expect(getChannelState('master').muted).toBe(false);
  });

  test('custom hotkeyCode binds a different key', () => {
    const storage = new MemoryStorage();
    active = bootstrapAudioPersistence({
      storage,
      hotkeyCode: 'KeyN',
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { code: MASTER_MUTE_HOTKEY_CODE }));
    expect(getChannelState('master').muted).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyN' }));
    expect(getChannelState('master').muted).toBe(true);
  });
});

describe('default storage path — uses globalThis.localStorage when unspecified', () => {
  // The repo's vitest jsdom config doesn't ship a usable `localStorage`
  // (see file header). We stub `globalThis.localStorage` with our
  // `MemoryStorage` and confirm the persistence module picks it up via
  // `resolveDefaultStorage()`. Production browsers expose a real Storage
  // instance the same way, so this test pins the correct lookup path.

  test('without `storage` opt, writes hit globalThis.localStorage', () => {
    const storage = new MemoryStorage();
    (globalThis as { localStorage?: Storage }).localStorage = storage;

    active = bootstrapAudioPersistence({ hotkeyTarget: null });
    setChannelVolume('music', 0.33);

    const raw = storage.getItem(AUDIO_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as PersistedAudioState;
    expect(parsed.volume.music).toBe(0.33);
  });

  test('without `storage` opt, reads pull from globalThis.localStorage', () => {
    const storage = new MemoryStorage();
    storage.setItem(AUDIO_STORAGE_KEY, JSON.stringify(VALID_BLOB));
    (globalThis as { localStorage?: Storage }).localStorage = storage;

    expect(loadPersistedAudioState()).toEqual(VALID_BLOB);
  });

  test('without `storage` opt and no usable localStorage, persistence no-ops', () => {
    // Default-storage resolution should reject a stub that lacks Storage
    // methods (matches the jsdom case in this project's vitest setup).
    (globalThis as { localStorage?: unknown }).localStorage = {} as Storage;

    active = bootstrapAudioPersistence({ hotkeyTarget: null });

    // Channels at defaults (no read happened); subsequent edits don't
    // throw despite the broken `localStorage`.
    expect(getChannelState('master')).toEqual(CHANNEL_DEFAULTS.master);
    expect(() => setChannelVolume('music', 0.5)).not.toThrow();
  });
});
