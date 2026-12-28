// Music player widget — a slim holographic pill in the top-right corner of
// the in-game HUD (the one corner strip both galaxy and battle views leave
// free: GalaxyHud/battle-HUD own top-left, the time bar + net pill own
// top-center, FleetPanel/PlanetPanel start at top:60 on the right).
//
// Kept to what this game needs: now-playing title + a skip button on
// the pill; expanding it drops a mood-grouped track list. Selecting a track
// plays it immediately as a MANUAL OVERRIDE — it holds against the music
// director's mood changes until it completes naturally, then the rotation
// resumes (engine contract in audio/music.ts `playMusicTrack`). Skip is the
// escape hatch: it cancels an override and hands the deck back to the
// rotation. No pause/prev/playlists — the mixer's volume slider and the
// director cover the rest.
//
// All state lives in the music engine; this widget is a thin reactive view
// over `getNowPlaying()` + `onMusicChange` and calls `skipMusicTrack` /
// `playMusicTrack`. It owns nothing the engine doesn't already know.
//
// Why `solid-js/html` (not JSX): same as the rest of `src/ui/**`; rendering
// is real-browser smoke per docs/deployment.md's coverage exemption (NO
// interpolation-only templates — parseTemplate browser bug). The engine-side
// behavior (skip, override, catalog, now-playing) is unit-tested in
// src/audio/__tests__/music.test.ts.

import type { JSX } from 'solid-js';
import { createSignal, onCleanup } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { ACCENT, ACCENT_WARM, PANEL_RADIUS, PANEL_SHADOW, panelChrome } from './theme';

import { audioBus } from '@audio/bus';
import {
  getNowPlaying,
  MUSIC_CATALOG,
  MUSIC_GROUPS,
  onMusicChange,
  playMusicTrack,
  skipMusicTrack,
  type MusicCatalogEntry,
  type NowPlayingInfo,
} from '@audio/music';

export const MUSIC_PLAYER_TESTID = 'music-player';
export const MUSIC_PLAYER_TITLE_TESTID = 'music-player-title';
export const MUSIC_PLAYER_SKIP_TESTID = 'music-player-skip';
export const MUSIC_PLAYER_TOGGLE_TESTID = 'music-player-toggle';
export const MUSIC_PLAYER_LIST_TESTID = 'music-player-list';
// Per-track row test id: prefix + catalog id with '/' → '-' (e.g.
// `music-player-track-war-war-01`).
export const MUSIC_PLAYER_TRACK_TESTID_PREFIX = 'music-player-track-';

export const MUSIC_PLAYER_SILENCE_LABEL = '—';

const PILL_STYLE = [
  'position: absolute',
  'top: 12px',
  'right: 12px',
  // Above the side panels (≤ marquee z 50) so the dropdown overlays
  // FleetPanel while open; far below the pause menu (900) / banner (1100).
  'z-index: 120',
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'pointer-events: auto',
  'max-width: 280px',
].join('; ');

const BAR_STYLE = [
  'display: flex',
  'align-items: center',
  'gap: 8px',
  'padding: 6px 10px',
  'font-size: 12px',
  ...panelChrome(),
].join('; ');

const TITLE_STYLE = [
  'flex: 1 1 auto',
  'overflow: hidden',
  'text-overflow: ellipsis',
  'white-space: nowrap',
  'min-width: 0',
  'letter-spacing: 0.02em',
].join('; ');

const NOTE_STYLE = ['flex: 0 0 auto', `color: ${ACCENT}`, 'opacity: 0.9'].join('; ');

function iconButtonStyle(): string {
  return [
    'flex: 0 0 auto',
    'padding: 2px 6px',
    'font-size: 12px',
    'font-family: inherit',
    'color: rgba(234, 246, 255, 0.85)',
    'background: transparent',
    'border: 1px solid rgba(95, 230, 255, 0.25)',
    `border-radius: ${PANEL_RADIUS}`,
    'cursor: pointer',
  ].join('; ');
}

function listStyle(open: boolean): string {
  return [
    `display: ${open ? 'block' : 'none'}`,
    'margin-top: 6px',
    'padding: 8px 0',
    // Screen-true cap under the HUD's zoom (see ui/uiScale.ts) — the list is
    // tall (30+ tracks) and must scroll, not run off the bottom.
    'max-height: calc(100vh / var(--ui-scale, 1) - 120px)',
    'overflow-y: auto',
    `box-shadow: ${PANEL_SHADOW}`,
    ...panelChrome(),
  ].join('; ');
}

const GROUP_HEADER_STYLE = [
  'padding: 6px 12px 2px',
  'font-size: 10px',
  'letter-spacing: 0.16em',
  'text-transform: uppercase',
  'color: rgba(95, 230, 255, 0.65)',
].join('; ');

function trackRowStyle(playing: boolean): string {
  return [
    'display: flex',
    'align-items: center',
    'gap: 8px',
    'width: 100%',
    'padding: 4px 12px',
    'font-size: 12px',
    'font-family: inherit',
    'text-align: left',
    `color: ${playing ? ACCENT : 'rgba(234, 246, 255, 0.85)'}`,
    `background: ${playing ? 'rgba(95, 230, 255, 0.1)' : 'transparent'}`,
    'border: none',
    'cursor: pointer',
  ].join('; ');
}

export type MusicPlayerBinding = {
  getNowPlaying(): NowPlayingInfo | null;
  onMusicChange(listener: () => void): () => void;
  skipMusicTrack(): void;
  playMusicTrack(id: string): void;
  readonly catalog: readonly MusicCatalogEntry[];
};

// Production binds the engine singleton; the manual harness/tests can inject.
export const defaultMusicBinding: MusicPlayerBinding = {
  getNowPlaying,
  onMusicChange,
  skipMusicTrack,
  playMusicTrack,
  catalog: MUSIC_CATALOG,
};

export type MusicPlayerProps = {
  readonly binding?: MusicPlayerBinding;
};

export function MusicPlayerView(props: MusicPlayerProps = {}): JSX.Element {
  const binding = props.binding ?? defaultMusicBinding;
  const [now, setNow] = createSignal<NowPlayingInfo | null>(binding.getNowPlaying());
  const [open, setOpen] = createSignal(false);
  onCleanup(binding.onMusicChange(() => setNow(binding.getNowPlaying())));

  const onSkip = (): void => {
    audioBus.emit('ui.button', {});
    binding.skipMusicTrack();
  };
  const onToggle = (): void => {
    audioBus.emit('ui.button', {});
    setOpen(!open());
  };
  const onPick = (id: string): void => {
    audioBus.emit('ui.button', {});
    binding.playMusicTrack(id);
  };

  const trackRow = (entry: MusicCatalogEntry): JSX.Element =>
    html`
      <button
        type="button"
        style=${(): string => trackRowStyle(now()?.id === entry.id)}
        data-testid=${`${MUSIC_PLAYER_TRACK_TESTID_PREFIX}${entry.id.replace('/', '-')}`}
        onClick=${(): void => onPick(entry.id)}
      >
        <span style="flex: 0 0 12px;">${(): string => (now()?.id === entry.id ? '♪' : '')}</span>
        <span>${entry.title}</span>
      </button>
    ` as unknown as JSX.Element;

  return html`
    <div style=${PILL_STYLE} data-testid=${MUSIC_PLAYER_TESTID}>
      <div style=${BAR_STYLE}>
        <span style=${NOTE_STYLE}>♪</span>
        <span
          style=${TITLE_STYLE}
          data-testid=${MUSIC_PLAYER_TITLE_TESTID}
          title=${(): string => now()?.title ?? MUSIC_PLAYER_SILENCE_LABEL}
        >
          ${(): string => now()?.title ?? MUSIC_PLAYER_SILENCE_LABEL}
        </span>
        ${(): JSX.Element | null =>
          now()?.manual === true
            ? (html`<span
                style=${'flex: 0 0 auto; font-size: 10px; color: ' + ACCENT_WARM + ';'}
                title="You picked this track"
                >●</span
              >` as unknown as JSX.Element)
            : null}
        <button
          type="button"
          style=${iconButtonStyle()}
          data-testid=${MUSIC_PLAYER_SKIP_TESTID}
          aria-label="Next track"
          title="Next track"
          onClick=${onSkip}
        >
          ⏭
        </button>
        <button
          type="button"
          style=${iconButtonStyle()}
          data-testid=${MUSIC_PLAYER_TOGGLE_TESTID}
          aria-label="Track list"
          title="Track list"
          onClick=${onToggle}
        >
          ${(): string => (open() ? '▴' : '▾')}
        </button>
      </div>
      <div style=${(): string => listStyle(open())} data-testid=${MUSIC_PLAYER_LIST_TESTID}>
        ${MUSIC_GROUPS.map(({ group, label }) => {
          const entries = binding.catalog.filter((e) => e.group === group);
          if (entries.length === 0) return null;
          return html`
            <div style=${GROUP_HEADER_STYLE}>${label}</div>
            ${entries.map((e) => trackRow(e))}
          ` as unknown as JSX.Element;
        })}
      </div>
    </div>
  ` as unknown as JSX.Element;
}

export type MountedMusicPlayer = { dispose(): void };

export function mountMusicPlayer(
  root: HTMLElement,
  props: MusicPlayerProps = {},
): MountedMusicPlayer {
  const disposeFn = render(() => MusicPlayerView(props), root);
  return { dispose: disposeFn };
}
