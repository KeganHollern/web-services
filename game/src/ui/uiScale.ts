// UI scale — a user-adjustable magnification for the DOM overlay UI (HUD
// panels, menus, lobby), for readability on high-DPI / 2K / 4K displays where
// the px-sized HUD text reads too small.
//
// Mechanism: CSS `zoom` on the overlay roots (`#hud`, the lobby host).
// `zoom` (standardized 2024; Chrome forever, Firefox 126+, Safari) scales
// layout AND rendering of the subtree, so panels grow, hit-targets stay
// aligned, and `getBoundingClientRect` keeps returning real viewport
// coordinates. The WebGL canvas, the CSS2D system labels (`#app`), and the
// marquee-selection overlay (pointer-coordinate-positioned, on `document.body`)
// are deliberately OUTSIDE the scaled roots and render 1:1.
//
// Two compensations the rest of `src/ui/**` makes, keyed off the `--ui-scale`
// custom property this module sets alongside `zoom`:
//   - Viewport-unit styles (`max-height: calc(100vh - 80px)` etc.) divide by
//     `var(--ui-scale, 1)` — under `zoom`, viewport units are scaled like any
//     other length, so an uncompensated `100vh` panel would overflow the
//     screen at scale > 1.
//   - `TutorialCoachCard` divides measured spotlight boxes by the scale,
//     mapping real viewport coordinates back into the zoomed subtree's
//     coordinate space.
//
// Persistence: a single number in `localStorage` (read once at module init,
// written on every change), same posture as the audio mixer state
// (audio.md): synchronous, regeneratable from the UI, read-and-discard on
// garbage.
//
// Like `audio/channels`, the store is a plain module singleton with a
// listener set — both settings surfaces (PauseMenu, lobby SettingsScreen)
// mount the same `UiScaleControl` fragment bound to it, so a scale set in
// the lobby is the scale in-game and vice versa.
//
// Why `solid-js/html` (not JSX): same as the other `src/ui/**` components.
// Per docs/deployment.md `src/ui/**` is coverage-exempt; the Node-testable surface is
// the pure store (`clampUiScale`, `createUiScaleStore`) covered in
// `__tests__/uiScale.test.ts`, rendering is manual smoke.

import type { JSX } from 'solid-js';
import { createSignal, onCleanup } from 'solid-js';
import html from 'solid-js/html';

export const UI_SCALE_STORAGE_KEY = 'ui:scale:v1';

// 100% = the hand-tuned px design. Range covers "20–40% bigger" (the 2K/4K
// readability ask) with headroom, plus a modest shrink for small laptops.
export const UI_SCALE_MIN = 0.75;
export const UI_SCALE_MAX = 1.5;
export const UI_SCALE_STEP = 0.05;
export const UI_SCALE_DEFAULT = 1;

// Test ids — exported so manual smoke + any future harness can grep the exact
// selectors (mirrors MIXER_SLIDER_TESTID_PREFIX et al.).
export const UI_SCALE_SLIDER_TESTID = 'ui-scale-slider';
export const UI_SCALE_VALUE_TESTID = 'ui-scale-value';

// Snap to the slider's 5% step and clamp into range; anything non-finite
// (absent / corrupt storage) falls back to the default. Exported pure for
// tests.
export function clampUiScale(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : UI_SCALE_DEFAULT;
  // Snap in integer-percent space so the result is an exact hundredth
  // (0.05-step arithmetic in float space yields 1.2000000000000002-style
  // values, which would leak into the persisted string and the % label).
  const pct = Math.round((n * 100) / (UI_SCALE_STEP * 100)) * (UI_SCALE_STEP * 100);
  return Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, pct / 100));
}

// Storage seam — defaults to the global `localStorage`; absent in Node test
// envs (and possibly throwing under strict privacy modes), so resolution is
// guarded. Mirrors `audio/persistence.ts`.
export type UiScaleStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): UiScaleStorage | null {
  try {
    return (globalThis as { localStorage?: Storage }).localStorage ?? null;
  } catch {
    return null;
  }
}

export type UiScaleStore = {
  get(): number;
  // Clamps + snaps, persists, and notifies listeners (only on actual change).
  set(raw: number): void;
  onChange(listener: (scale: number) => void): () => void;
};

// Factory over an injectable storage so the store is Node-testable; production
// uses the module singleton below.
export function createUiScaleStore(
  storage: UiScaleStorage | null = defaultStorage(),
): UiScaleStore {
  let current = UI_SCALE_DEFAULT;
  try {
    const stored = storage?.getItem(UI_SCALE_STORAGE_KEY);
    if (stored !== null && stored !== undefined) current = clampUiScale(Number(stored));
  } catch {
    // Unreadable storage — keep the default.
  }
  const listeners = new Set<(scale: number) => void>();
  return {
    get: () => current,
    set: (raw: number): void => {
      const next = clampUiScale(raw);
      if (next === current) return;
      current = next;
      try {
        storage?.setItem(UI_SCALE_STORAGE_KEY, String(next));
      } catch {
        // Quota / privacy-mode write failure — the in-session scale still applies.
      }
      for (const l of listeners) l(next);
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

// The one production store. Every surface — the binder on the overlay roots,
// both settings sliders, the coach-card compensation — reads this singleton.
const store = createUiScaleStore();

export function getUiScale(): number {
  return store.get();
}

export function setUiScale(raw: number): void {
  store.set(raw);
}

export function onUiScaleChange(listener: (scale: number) => void): () => void {
  return store.onChange(listener);
}

// Apply the current scale to an overlay root and keep it applied on changes.
// Sets both the `zoom` (the actual magnification) and `--ui-scale` (for the
// viewport-unit compensations described in the header). Returns the
// unsubscribe; page-lifetime roots (`#hud`) may ignore it.
export function bindUiScaleTarget(el: HTMLElement): () => void {
  const apply = (scale: number): void => {
    el.style.setProperty('zoom', String(scale));
    el.style.setProperty('--ui-scale', String(scale));
  };
  apply(store.get());
  return store.onChange(apply);
}

// -----------------------------------------------------------------------------
// The settings fragment — one slider row, styled to sit alongside
// AudioMixerControls' rows (same row/label/value metrics).
// -----------------------------------------------------------------------------

const ROW_STYLE = ['display: flex', 'align-items: center', 'gap: 10px', 'font-size: 13px'].join(
  '; ',
);
const ROW_LABEL_STYLE = ['width: 90px', 'flex: 0 0 auto'].join('; ');
const SLIDER_STYLE = ['flex: 1 1 auto', 'cursor: pointer'].join('; ');
const VALUE_STYLE = [
  'width: 40px',
  'flex: 0 0 auto',
  'text-align: right',
  'opacity: 0.7',
  'font-variant-numeric: tabular-nums',
].join('; ');

export type UiScaleControlProps = {
  // Store binding — defaults to the module singleton.
  readonly store?: UiScaleStore;
};

// "UI scale" slider (75%–150%, 5% steps) bound to the live store. The change
// applies immediately (the binder rescales the very menu the slider sits in),
// so the slider is its own preview.
export function UiScaleControl(props: UiScaleControlProps = {}): JSX.Element {
  const s = props.store ?? store;
  const [scale, setScale] = createSignal(s.get());
  onCleanup(s.onChange(setScale));

  const pct = (): number => Math.round(scale() * 100);
  const onInput = (e: Event): void => {
    s.set(Number((e.currentTarget as HTMLInputElement).value) / 100);
  };

  return html`
    <div style=${ROW_STYLE}>
      <span style=${ROW_LABEL_STYLE}>UI scale</span>
      <input
        type="range"
        min=${String(Math.round(UI_SCALE_MIN * 100))}
        max=${String(Math.round(UI_SCALE_MAX * 100))}
        step=${String(Math.round(UI_SCALE_STEP * 100))}
        data-testid=${UI_SCALE_SLIDER_TESTID}
        aria-label="UI scale"
        value=${(): string => String(pct())}
        onInput=${onInput}
        style=${SLIDER_STYLE}
      />
      <span style=${VALUE_STYLE} data-testid=${UI_SCALE_VALUE_TESTID}
        >${(): string => `${pct()}%`}</span
      >
    </div>
  ` as unknown as JSX.Element;
}
