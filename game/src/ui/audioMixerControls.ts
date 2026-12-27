// Shared audio mixer controls — the slider-per-channel + master-mute fragment
// bound DIRECTLY to the `audio/channels` mixer store (audio.md five channels
// + master gain; mute + volume persist in localStorage). This module owns
// no audio state of its own: every slider writes through `setChannelVolume`, the
// mute toggle through `setChannelMuted`, and the controls read back from the
// live channel state via `onChannelChange`. The M-key master-mute hotkey
// (audio/persistence.ts) drives the same store, so the controls stay in lockstep
// with it and with every other surface that mounts this fragment.
//
// Two surfaces mount it: the in-game `PauseMenu` and the lobby `SettingsScreen`
// (pre-game audio adjustment). Extracting it here keeps a single source of truth
// for the markup and avoids the lobby importing an in-game component. The mixer
// *state* was already a singleton in `@audio/channels`; this just shares the
// reactive binding + view.
//
// Why `solid-js/html` (not JSX): same as the other `src/ui/**` components — the
// project has no `vite-plugin-solid` / JSX tsconfig, so components use the
// `solid-js/html` template API. Per docs/deployment.md `src/ui/**` is coverage-exempt
// (under Vitest `html` resolves to the SSR stub, so the *rendering* is verified
// by manual smoke); the Node-testable surface is the pure `createMixerSnapshot`
// seam, covered in `__tests__/PauseMenu.test.ts`.

import type { Accessor, JSX } from 'solid-js';
import { createSignal, onCleanup } from 'solid-js';
import html from 'solid-js/html';
import type { Emitter } from 'mitt';

import { audioBus, type AudioEvents } from '@audio/bus';
import {
  type ChannelChangeListener,
  type ChannelId,
  type ChannelState,
  getChannelState,
  onChannelChange,
  setChannelMuted,
  setChannelVolume,
} from '@audio/channels';

// The mixer channels surfaced as sliders, in render order. The AA mixer
// (audio.md) carries FOUR non-master channels (`music`, `sfx-battle`,
// `sfx-galaxy`, `sfx-ui`); we render a slider per real channel rather than
// invent a combined "sfx" control (inventing one would duplicate mixer state).
// `master` leads as the headline volume; the other four are the per-channel
// rows.
export const MIXER_CHANNELS: readonly {
  readonly id: ChannelId;
  readonly label: string;
}[] = [
  { id: 'master', label: 'Master' },
  { id: 'music', label: 'Music' },
  { id: 'sfx-battle', label: 'Battle SFX' },
  { id: 'sfx-galaxy', label: 'Galaxy SFX' },
  { id: 'sfx-ui', label: 'UI' },
];

const ALL_CHANNEL_IDS: readonly ChannelId[] = [
  'master',
  'music',
  'sfx-battle',
  'sfx-galaxy',
  'sfx-ui',
];

// Default per-channel slider test id prefix: prefix + channel id (e.g.
// `mixer-vol-master`). Surfaces can override via `AudioMixerControlsProps` to
// keep their own selector namespace (the PauseMenu passes `pause-menu-vol-`).
export const MIXER_SLIDER_TESTID_PREFIX = 'mixer-vol-';
export const MIXER_MUTE_TESTID = 'mixer-mute';

// -----------------------------------------------------------------------------
// Mixer binding seam — the SAME store every surface binds to.
// -----------------------------------------------------------------------------

// Structural seam over `audio/channels` so a test can inject a fake without a
// Howler context, and production binds the module singleton (the one and only
// mixer — there is no separate per-surface mixer state). This is the literal
// realization of "binds directly to the same store".
export type MixerBinding = {
  getChannelState(id: ChannelId): ChannelState;
  setChannelVolume(id: ChannelId, volume: number): void;
  setChannelMuted(id: ChannelId, muted: boolean): void;
  onChannelChange(listener: ChannelChangeListener): () => void;
};

export const defaultMixerBinding: MixerBinding = {
  getChannelState,
  setChannelVolume,
  setChannelMuted,
  onChannelChange,
};

export type MixerSnapshot = {
  // Reactive snapshot of every channel's (volume, muted). The sliders read
  // `state()[id].volume`; the mute toggle reads `state().master.muted`.
  // Updated on every `onChannelChange` so an external edit (the M hotkey,
  // a persisted-state load, a slider on another surface) reflects here.
  readonly state: Accessor<Record<ChannelId, ChannelState>>;
  // Detach the `onChannelChange` subscription.
  readonly dispose: () => void;
};

function readAllChannels(mixer: MixerBinding): Record<ChannelId, ChannelState> {
  const out = {} as Record<ChannelId, ChannelState>;
  for (const id of ALL_CHANNEL_IDS) out[id] = mixer.getChannelState(id);
  return out;
}

// Build the reactive mixer snapshot. Pure (no DOM); Node-testable inside a
// `createRoot`.
export function createMixerSnapshot(mixer: MixerBinding = defaultMixerBinding): MixerSnapshot {
  const [state, setState] = createSignal<Record<ChannelId, ChannelState>>(readAllChannels(mixer));
  const unsubscribe = mixer.onChannelChange(() => {
    setState(readAllChannels(mixer));
  });
  return { state, dispose: unsubscribe };
}

// -----------------------------------------------------------------------------
// Shared styles — the slider rows + mute button. Surfaces supply their own
// card / title chrome around this fragment.
// -----------------------------------------------------------------------------

const ROW_STYLE = ['display: flex', 'align-items: center', 'gap: 10px', 'font-size: 13px'].join(
  '; ',
);

const ROW_LABEL_STYLE = ['width: 90px', 'flex: 0 0 auto'].join('; ');
const SLIDER_STYLE = ['flex: 1 1 auto', 'cursor: pointer'].join('; ');
const VALUE_STYLE = [
  'width: 34px',
  'flex: 0 0 auto',
  'text-align: right',
  'opacity: 0.7',
  'font-variant-numeric: tabular-nums',
].join('; ');

const MUTE_BUTTON_STYLE = [
  'padding: 9px 16px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

// -----------------------------------------------------------------------------
// The fragment.
// -----------------------------------------------------------------------------

export type AudioMixerControlsProps = {
  // Mixer store binding. Defaults to the `audio/channels` module singleton.
  readonly mixer?: MixerBinding;
  // Audio bus for the mute-toggle button cue. Defaults to `audioBus`.
  readonly bus?: Emitter<AudioEvents>;
  // Per-channel slider test id prefix. Defaults to `mixer-vol-`.
  readonly sliderTestidPrefix?: string;
  // Master mute toggle test id. Defaults to `mixer-mute`.
  readonly muteTestid?: string;
};

// Five volume sliders + a master mute toggle, all bound to the live mixer store.
// Owns its own reactive snapshot (cleaned up via `onCleanup`), so it is dropped
// into any parent Solid component as `${AudioMixerControls({ ... })}`.
export function AudioMixerControls(props: AudioMixerControlsProps): JSX.Element {
  const mixer = props.mixer ?? defaultMixerBinding;
  const bus = props.bus ?? audioBus;
  const sliderPrefix = props.sliderTestidPrefix ?? MIXER_SLIDER_TESTID_PREFIX;
  const muteTestid = props.muteTestid ?? MIXER_MUTE_TESTID;

  const snapshot = createMixerSnapshot(mixer);
  onCleanup(snapshot.dispose);

  const onVolumeInput = (id: ChannelId, e: Event): void => {
    const value = Number((e.currentTarget as HTMLInputElement).value);
    mixer.setChannelVolume(id, value);
  };

  const onToggleMute = (): void => {
    bus.emit('ui.button', {});
    mixer.setChannelMuted('master', !snapshot.state().master.muted);
  };

  return html`
    ${MIXER_CHANNELS.map(
      (channel) => html`
        <div style=${ROW_STYLE}>
          <span style=${ROW_LABEL_STYLE}>${channel.label}</span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.01"
            data-testid=${`${sliderPrefix}${channel.id}`}
            aria-label=${`${channel.label} volume`}
            value=${(): string => String(snapshot.state()[channel.id].volume)}
            onInput=${(e: Event): void => onVolumeInput(channel.id, e)}
            style=${SLIDER_STYLE}
          />
          <span style=${VALUE_STYLE}
            >${(): string => snapshot.state()[channel.id].volume.toFixed(2)}</span
          >
        </div>
      `,
    )}

    <div style=${ROW_STYLE}>
      <button
        type="button"
        data-testid=${muteTestid}
        aria-pressed=${(): string => (snapshot.state().master.muted ? 'true' : 'false')}
        onClick=${onToggleMute}
        style=${MUTE_BUTTON_STYLE}
      >
        ${(): string => (snapshot.state().master.muted ? 'Unmute all' : 'Mute all')}
      </button>
    </div>
  ` as unknown as JSX.Element;
}
