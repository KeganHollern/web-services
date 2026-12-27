// Update banner — tells a running client that a newer deploy has shipped so
// the player can save and reload at a moment of THEIR choosing (an RTS
// mid-battle is the worst possible time to force-refresh, so we never reload
// for them; MP especially — a surprise reload is a dropped peer).
//
// Mechanism: the bundle carries its own build id (`__BUILD_ID__`, a Vite
// `define` from vite.config.ts — the commit it was built from), and every deploy
// also serves that id at `/version.json` (emitted by the same config's
// versionJsonPlugin). The checker polls version.json — every POLL_INTERVAL_MS
// and on every tab-refocus (visibilitychange is the moment a player who
// alt-tabbed away comes back, and the cheapest "deploy probably happened
// while I was gone" signal) — with `cache: 'no-store'` so the browser cache
// can't pin the old blob. First fetched id that differs from the baked one →
// update detected, polling stops (a deploy can't un-happen), banner shows.
//
// False-positive posture: any failure means NO banner — a 404 (dev server,
// preview weirdness), a network error, malformed JSON, or an 'unknown' build
// id on either side (gitless local build). The banner nagging when no update
// exists costs trust; missing one poll cycle costs nothing.
//
// Presentation-only: lives entirely in the UI layer, never touches the sim —
// wall-clock timers are fine here (the determinism contract scopes to
// src/galaxy, src/battle, src/core).
//
// Why `solid-js/html` (not JSX): same as the rest of `src/ui/**`; rendering is
// manual smoke per docs/deployment.md's coverage exemption. The Node-testable surface
// is `createUpdateChecker` (detection, tolerance, stop-on-detect, dispose),
// covered in `__tests__/updateBanner.test.ts`.

import type { JSX } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { publicUrl } from '@assets/url';

import { ACCENT_WARM, FONT_BODY, PANEL_RADIUS, PANEL_SHADOW, TEXT } from './theme';

export const UPDATE_BANNER_TESTID = 'update-banner';
export const UPDATE_BANNER_RELOAD_TESTID = 'update-banner-reload';
export const UPDATE_BANNER_DISMISS_TESTID = 'update-banner-dismiss';

export const VERSION_JSON_PATH = publicUrl('version.json');
// 5 minutes. Frequent enough that an active player hears about a deploy
// quickly; the refocus check covers the alt-tabbed majority instantly.
export const POLL_INTERVAL_MS = 5 * 60 * 1000;

// -----------------------------------------------------------------------------
// Checker seam — Node-testable: every browser dependency is injectable.
// -----------------------------------------------------------------------------

export type UpdateCheckerOptions = {
  // The id baked into THIS bundle (`__BUILD_ID__`). 'unknown' disables the
  // checker (a gitless build can't meaningfully compare ids).
  readonly currentBuildId: string;
  // Fired exactly once, on the first check that sees a different id.
  readonly onUpdate: () => void;
  // fetch seam — defaults to the global. Tests inject a stub.
  readonly fetchFn?: typeof fetch;
  // Timer seams — default to the globals. Tests inject fakes.
  readonly setIntervalFn?: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  // Document seam for the visibilitychange refocus check; null (e.g. Node)
  // skips that wiring. Defaults to the global document when present.
  readonly documentRef?: Document | null;
  readonly intervalMs?: number;
};

export type UpdateChecker = {
  // One poll of version.json. Resolves true iff the update was detected
  // (now or on an earlier check). Never rejects.
  checkNow(): Promise<boolean>;
  // Start the interval + refocus listeners. Idempotent.
  start(): void;
  // Stop polling and detach listeners. Safe to call repeatedly.
  dispose(): void;
};

export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
  const fetchFn = options.fetchFn ?? fetch;
  const setIntervalFn = options.setIntervalFn ?? setInterval;
  const clearIntervalFn = options.clearIntervalFn ?? clearInterval;
  const doc =
    options.documentRef !== undefined
      ? options.documentRef
      : ((globalThis as { document?: Document }).document ?? null);
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  const enabled = options.currentBuildId !== '' && options.currentBuildId !== 'unknown';

  let detected = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let onVisibility: (() => void) | null = null;

  const stopPolling = (): void => {
    if (timer !== null) {
      clearIntervalFn(timer);
      timer = null;
    }
    if (onVisibility !== null) {
      doc?.removeEventListener('visibilitychange', onVisibility);
      onVisibility = null;
    }
  };

  const checkNow = async (): Promise<boolean> => {
    if (detected) return true;
    if (!enabled) return false;
    try {
      // no-store: the whole point is to see PAST every cache layer the
      // browser controls; a cached version.json would echo our own id back.
      const res = await fetchFn(VERSION_JSON_PATH, { cache: 'no-store' });
      if (!res.ok) return false;
      const body = (await res.json()) as { buildId?: unknown };
      const remote = typeof body.buildId === 'string' ? body.buildId : null;
      if (remote === null || remote === '' || remote === 'unknown') return false;
      if (remote === options.currentBuildId) return false;
    } catch {
      // Network blip / malformed body — silently try again next cycle.
      return false;
    }
    detected = true;
    stopPolling();
    options.onUpdate();
    return true;
  };

  return {
    checkNow,
    start: (): void => {
      if (!enabled || detected || timer !== null) return;
      timer = setIntervalFn(() => void checkNow(), intervalMs);
      if (doc !== null && onVisibility === null) {
        onVisibility = (): void => {
          if (doc.visibilityState === 'visible') void checkNow();
        };
        doc.addEventListener('visibilitychange', onVisibility);
      }
    },
    dispose: stopPolling,
  };
}

// -----------------------------------------------------------------------------
// The banner — fixed top-center, above every overlay (GameOverScreen is
// z 1000; a pending update should be visible even on the end screen).
// -----------------------------------------------------------------------------

// The banner div is ALWAYS mounted; visibility toggles via the display rule
// (same pattern as PauseMenu's overlayStyle). An interpolation-only
// `html`...`` template — the obvious "return null until needed" shape — hits
// solid-js/html's parseTemplate browser bug (leading-`.` codegen, invisible
// to Vitest's SSR stub; see the project's solid-js/html gap notes), and at
// module boot it would take the whole app down with it.
function bannerStyle(visible: boolean): string {
  return [
    'position: fixed',
    'top: 52px', // below the top-center time-control bar
    'left: 50%',
    'transform: translateX(-50%)',
    'z-index: 1100',
    `display: ${visible ? 'flex' : 'none'}`,
    'align-items: center',
    'gap: 12px',
    'padding: 10px 14px',
    'pointer-events: auto',
    `font-family: ${FONT_BODY}`,
    'font-size: 13px',
    `color: ${TEXT}`,
    'background: rgba(38, 28, 8, 0.92)',
    `border: 1px solid ${ACCENT_WARM}`,
    `border-radius: ${PANEL_RADIUS}`,
    `box-shadow: ${PANEL_SHADOW}`,
  ].join('; ');
}

const RELOAD_BUTTON_STYLE = [
  'padding: 6px 14px',
  'font-size: 13px',
  'font-family: inherit',
  'font-weight: 700',
  'color: #1a1206',
  `background: ${ACCENT_WARM}`,
  'border: none',
  `border-radius: ${PANEL_RADIUS}`,
  'cursor: pointer',
].join('; ');

const DISMISS_BUTTON_STYLE = [
  'padding: 6px 8px',
  'font-size: 13px',
  'font-family: inherit',
  'color: rgba(234, 246, 255, 0.7)',
  'background: transparent',
  'border: none',
  'cursor: pointer',
].join('; ');

export const UPDATE_BANNER_TEXT = 'A new version is available. Save your game, then reload.';

export type MountUpdateBannerOptions = {
  readonly currentBuildId: string;
  // Reload seam — defaults to a full location.reload(). Injectable for smoke.
  readonly reload?: () => void;
  // Checker override for tests; production builds its own from the build id.
  readonly checker?: UpdateChecker;
};

export type UpdateBannerHandle = {
  readonly checker: UpdateChecker;
  dispose(): void;
};

// Mount on a dedicated body-level host (NOT `#hud` — the banner must survive
// scene teardowns and show over the lobby too). The host should be bound to
// the UI scale (main.ts does this) so the banner text obeys the user's scale.
export function mountUpdateBanner(
  host: HTMLElement,
  options: MountUpdateBannerOptions,
): UpdateBannerHandle {
  const [updateAvailable, setUpdateAvailable] = createSignal(false);
  const [dismissed, setDismissed] = createSignal(false);

  const checker =
    options.checker ??
    createUpdateChecker({
      currentBuildId: options.currentBuildId,
      onUpdate: () => setUpdateAvailable(true),
    });
  checker.start();

  const reload = options.reload ?? ((): void => window.location.reload());

  const BannerView = (): JSX.Element =>
    html`
      <div
        style=${(): string => bannerStyle(updateAvailable() && !dismissed())}
        data-testid=${UPDATE_BANNER_TESTID}
        role="status"
      >
        <span>${UPDATE_BANNER_TEXT}</span>
        <button
          type="button"
          style=${RELOAD_BUTTON_STYLE}
          data-testid=${UPDATE_BANNER_RELOAD_TESTID}
          onClick=${reload}
        >
          Reload
        </button>
        <button
          type="button"
          style=${DISMISS_BUTTON_STYLE}
          data-testid=${UPDATE_BANNER_DISMISS_TESTID}
          aria-label="Dismiss update notice"
          title="Dismiss"
          onClick=${(): void => {
            setDismissed(true);
          }}
        >
          ✕
        </button>
      </div>
    ` as unknown as JSX.Element;

  const disposeRender = render(() => BannerView(), host);
  return {
    checker,
    dispose: (): void => {
      checker.dispose();
      disposeRender();
    },
  };
}
