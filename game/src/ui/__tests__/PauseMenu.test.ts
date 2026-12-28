// @vitest-environment node
//
// PauseMenu coverage. Like the other `src/ui/**` suites (see
// GameOverScreen.test.ts header), the `solid-js/html` *rendering* is not
// exercised: under Vitest `html` resolves to the SSR-only stub, so the view
// is verified by manual `?scene=galaxy` smoke (docs/deployment.md — `src/ui/**` is
// coverage-exempt). What this suite pins, Node-side, are the two seams the
// view is built on:
//
//   - `createPauseMenuState`: open / close / toggle, the SP soft-pause hook
//     (setPaused(true) on open, false on close), the MP overlay-only gate
//     (setPaused never called), and the panel open / close audio cues.
//   - `createMixerSnapshot` + the default mixer binding: the Settings sliders
//     mutate the SAME `audio/channels` store, and the mute toggle reflects
//     that store back (audio.md — no duplicated state).

import mitt, { type Emitter } from 'mitt';
import { createRoot } from 'solid-js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { audioBus, type AudioEvents } from '@audio/bus';
import { getChannelState, resetChannels, setChannelMuted, setChannelVolume } from '@audio/channels';

import {
  createMixerSnapshot,
  createPauseMenuState,
  defaultMixerBinding,
  PAUSE_MENU_MP_NOTE,
  PAUSE_MENU_PANEL_ID,
  PAUSE_MENU_VOLUME_CHANNELS,
} from '../PauseMenu';

beforeEach(() => {
  resetChannels();
  audioBus.all.clear();
});
afterEach(() => {
  audioBus.all.clear();
});

describe('createPauseMenuState — open / close / toggle', () => {
  test('starts closed; openMenu / closeMenu / toggle flip the signal', () => {
    createRoot((dispose) => {
      const state = createPauseMenuState({ bus: mitt<AudioEvents>() });
      expect(state.open()).toBe(false);

      state.openMenu();
      expect(state.open()).toBe(true);

      state.closeMenu();
      expect(state.open()).toBe(false);

      state.toggle();
      expect(state.open()).toBe(true);
      state.toggle();
      expect(state.open()).toBe(false);
      dispose();
    });
  });

  test('openMenu / closeMenu are idempotent (no double-fire)', () => {
    createRoot((dispose) => {
      const setPaused = vi.fn();
      const state = createPauseMenuState({
        multiplayer: false,
        setPaused,
        bus: mitt<AudioEvents>(),
      });
      state.openMenu();
      state.openMenu();
      state.openMenu();
      expect(setPaused).toHaveBeenCalledTimes(1);
      expect(setPaused).toHaveBeenLastCalledWith(true);

      state.closeMenu();
      state.closeMenu();
      expect(setPaused).toHaveBeenCalledTimes(2);
      expect(setPaused).toHaveBeenLastCalledWith(false);
      dispose();
    });
  });
});

describe('createPauseMenuState — SP soft-pause vs MP overlay-only', () => {
  test('SP: open engages soft-pause, close releases it', () => {
    createRoot((dispose) => {
      const setPaused = vi.fn();
      const state = createPauseMenuState({
        multiplayer: false,
        setPaused,
        bus: mitt<AudioEvents>(),
      });
      state.openMenu();
      expect(setPaused).toHaveBeenCalledWith(true);
      state.closeMenu();
      expect(setPaused).toHaveBeenCalledWith(false);
      dispose();
    });
  });

  test('MP: setPaused is NEVER called (overlay-only — sim keeps ticking)', () => {
    createRoot((dispose) => {
      const setPaused = vi.fn();
      const state = createPauseMenuState({
        multiplayer: true,
        setPaused,
        bus: mitt<AudioEvents>(),
      });
      state.openMenu();
      state.closeMenu();
      state.toggle();
      state.toggle();
      expect(setPaused).not.toHaveBeenCalled();
      dispose();
    });
  });
});

describe('createPauseMenuState — audio cues', () => {
  test('emits ui.panel.open on open and ui.panel.close on close', () => {
    createRoot((dispose) => {
      const bus: Emitter<AudioEvents> = mitt<AudioEvents>();
      const opens: string[] = [];
      const closes: string[] = [];
      bus.on('ui.panel.open', (e) => opens.push(e.panelId));
      bus.on('ui.panel.close', (e) => closes.push(e.panelId));

      const state = createPauseMenuState({ bus });
      state.openMenu();
      state.closeMenu();

      expect(opens).toEqual([PAUSE_MENU_PANEL_ID]);
      expect(closes).toEqual([PAUSE_MENU_PANEL_ID]);
      dispose();
    });
  });
});

describe('PauseMenu MP note', () => {
  test('the note for online games is exported', () => {
    expect(PAUSE_MENU_MP_NOTE).toBe('The game keeps running while this menu is open.');
  });
});

describe('createMixerSnapshot — bound to the audio/channels store', () => {
  test('reflects the initial channel state for every channel', () => {
    createRoot((dispose) => {
      const snap = createMixerSnapshot(defaultMixerBinding);
      for (const { id } of PAUSE_MENU_VOLUME_CHANNELS) {
        expect(snap.state()[id]).toEqual(getChannelState(id));
      }
      snap.dispose();
      dispose();
    });
  });

  test('slider write (setChannelVolume) mutates the store and the snapshot reflects it', () => {
    createRoot((dispose) => {
      const snap = createMixerSnapshot(defaultMixerBinding);
      // The slider's onInput calls mixer.setChannelVolume — i.e. the real
      // channels store. Verify it writes through AND the reactive snapshot
      // the slider's `value` reads from updates.
      defaultMixerBinding.setChannelVolume('music', 0.25);
      expect(getChannelState('music').volume).toBe(0.25);
      expect(snap.state().music.volume).toBe(0.25);
      snap.dispose();
      dispose();
    });
  });

  test('mute toggle reflects the store (master mute round-trips)', () => {
    createRoot((dispose) => {
      const snap = createMixerSnapshot(defaultMixerBinding);
      expect(snap.state().master.muted).toBe(false);

      // An external mute edit (e.g. the M hotkey) must reflect in the
      // snapshot the toggle reads its pressed-state from.
      setChannelMuted('master', true);
      expect(snap.state().master.muted).toBe(true);

      setChannelMuted('master', false);
      expect(snap.state().master.muted).toBe(false);
      snap.dispose();
      dispose();
    });
  });

  test('dispose detaches the subscription — later store edits are ignored', () => {
    createRoot((dispose) => {
      const snap = createMixerSnapshot(defaultMixerBinding);
      snap.dispose();
      setChannelVolume('sfx-ui', 0.1);
      // Snapshot frozen at the pre-dispose value (default 0.7).
      expect(snap.state()['sfx-ui'].volume).toBe(0.7);
      dispose();
    });
  });

  test('default binding targets the audio/channels module functions', () => {
    expect(defaultMixerBinding.setChannelVolume).toBe(setChannelVolume);
    expect(defaultMixerBinding.setChannelMuted).toBe(setChannelMuted);
    expect(defaultMixerBinding.getChannelState).toBe(getChannelState);
  });
});
