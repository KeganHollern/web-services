// MP connection-quality indicator — a small holographic status readout that
// surfaces the lockstep gate's health (`Session.getNetStats()`) so a stalled
// gate reads as "waiting for the other player" instead of "the game froze".
//
// Styled as a comm readout, not a web toast: the shared angular
// panel chrome (theme.ts `panelChrome`), Orbitron uppercase lettering, and a
// pulsing status diamond in the theme's state colours — `ACCENT_DANGER`
// (magenta) while the link is stalled, `ACCENT_WARM` (amber) while the
// post-stall backlog synchronizes. The pulse is driven from `update()`
// (called once per render frame) rather than a CSS keyframe so the module
// stays stylesheet-free like the rest of the HUD; the UI layer may read
// wall-clock (fps.ts precedent — presentation only, outside the determinism
// boundary).
//
// Plain DOM on purpose (like the stats.js mount in main.ts): it updates at
// most once per render frame with a handful of style writes, and keeping it
// off solid-js/html avoids the template-compile browser gap for something
// this small. It never touches the sim, the Session, or the determinism
// boundary; it converts the Session's fire/tick counts to wall-clock
// thresholds using the tick rate.
//
// States (checked in order):
//   - stalled  (stalledFires ≥ ~0.5 s of fires): the gate has not committed
//     for half a second; the remote's packets are not arriving.
//   - catching up (lagTicks ≥ 2): the packets are flowing again and the
//     catch-up loop is draining the backlog.
//   - healthy: hidden entirely.

import { LINK } from '@content/text/connection';
import { SIM_TICK_HZ } from '@core/clock';
import type { SessionNetStats } from '@session/session';

import { ACCENT_DANGER, ACCENT_WARM, FONT_DISPLAY, TEXT, panelChrome } from './theme';

export type NetIndicatorOptions = {
  /** Poll the Session's gate health. Called once per `update()`. */
  readonly getStats: () => SessionNetStats;
  /** Mount point. Default: `document.body`. */
  readonly parent?: HTMLElement;
  /** Sim tick rate — converts fire counts to seconds. Default SIM_TICK_HZ. */
  readonly tickHz?: number;
  /** Wall-clock source for the pulse animation. Tests inject a fake. */
  readonly now?: () => number;
};

export type NetIndicator = {
  /** Re-read the stats and reconcile the DOM. Call once per render frame. */
  update(): void;
  /** Remove the element. Idempotent. */
  dispose(): void;
  /** The mounted root, exposed for tests. */
  readonly element: HTMLElement;
};

// Show "awaiting peer" after this much wall-clock with zero commits. Half a
// second is long enough that ordinary jitter (absorbed by the inputDelay
// window) never flashes the readout, short enough that a real stall is
// acknowledged before the player starts clicking around.
export const STALL_THRESHOLD_SECONDS = 0.5;

// The "synchronizing" trigger compares `lagTicks` against the SESSION's own
// multiplier-scaled threshold (`stats.lagThresholdTicks`) so the pill and
// the heartbeat slew never disagree about what "lagging" means.
//
// Display hysteresis is a LEAKY SCORE, not consecutive-frame counting: an
// unhealthy frame adds 1 (capped), a healthy frame drains 1. The pill
// shows once the score reaches SHOW_SCORE_FRAMES (sustained badness) and
// hides only when it drains to zero. Field lesson behind the design: lag
// spikes arrive SPARSELY (a frame or two per second riding on a healthy
// baseline), so any "N consecutive healthy frames" hide rule gets reset by
// every spike and pins the pill on forever, while the same spikes never
// accumulate 30 in a row to legitimately show it. The leaky score makes
// sparse spikes net-drain (pill stays hidden / clears) and sustained
// problems net-accumulate (pill shows steadily).
export const SHOW_SCORE_FRAMES = 30; // ~0.5 s of net badness to show
export const SCORE_CAP_FRAMES = 120; // bounds time-to-hide after recovery (~2 s)

// Status-diamond pulse period (wall-clock; presentation only).
const PULSE_PERIOD_MS = 1200;

type IndicatorState = 'hidden' | 'stalled' | 'catching-up';

const STATE_LABEL: Record<Exclude<IndicatorState, 'hidden'>, string> = {
  stalled: LINK.stalled,
  'catching-up': LINK.catchingUp,
};

const STATE_COLOR: Record<Exclude<IndicatorState, 'hidden'>, string> = {
  stalled: ACCENT_DANGER,
  'catching-up': ACCENT_WARM,
};

// theme.ts palette entries are hex; the chrome tints below need them at
// panel-ish alphas (border / bloom / text glow).
function withAlpha(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function createNetIndicator(opts: NetIndicatorOptions): NetIndicator {
  const getStats = opts.getStats;
  const tickHz = opts.tickHz ?? SIM_TICK_HZ;
  const now = opts.now ?? ((): number => performance.now());
  const stallFireThreshold = Math.max(1, Math.round(STALL_THRESHOLD_SECONDS * tickHz));

  const el = document.createElement('div');
  el.dataset.testid = 'net-indicator';
  el.style.cssText = [
    ...panelChrome(),
    'position: fixed',
    // Below the time-control bar (timeControlBar.ts: top 12px, ~40px tall,
    // same horizontal centering) so the readout never covers the speed
    // buttons.
    'top: 64px',
    'left: 50%',
    'transform: translateX(-50%)',
    'display: none',
    'align-items: center',
    'gap: 9px',
    'padding: 6px 14px',
    'pointer-events: none',
    'user-select: none',
    'z-index: 1050', // above the HUD, below the connection-lost modal (1100)
  ].join('; ');

  // Status diamond — a rotated square in the state colour, pulsed from
  // update(). Reads as a comm-status light rather than a toast icon.
  const dot = document.createElement('span');
  dot.style.cssText = ['width: 7px', 'height: 7px', 'transform: rotate(45deg)', 'flex: none'].join(
    '; ',
  );

  const label = document.createElement('span');
  label.style.cssText = [
    `font-family: ${FONT_DISPLAY}`,
    'font-size: 11px',
    'font-weight: 600',
    'letter-spacing: 0.12em',
    'text-transform: uppercase',
    `color: ${TEXT}`,
    'white-space: nowrap',
  ].join('; ');

  el.appendChild(dot);
  el.appendChild(label);
  (opts.parent ?? document.body).appendChild(el);

  let shown: IndicatorState = 'hidden';
  // Leaky badness score (see SHOW_SCORE_FRAMES) + the most recent
  // unhealthy flavor, which picks the label while the pill is up.
  let badScore = 0;
  let lastBad: Exclude<IndicatorState, 'hidden'> = 'catching-up';
  let disposed = false;

  const apply = (state: IndicatorState): void => {
    if (state === shown) return;
    shown = state;
    if (state === 'hidden') {
      el.style.display = 'none';
      return;
    }
    const color = STATE_COLOR[state];
    el.style.display = 'flex';
    // Tint the panel chrome toward the state colour: border, outer bloom,
    // diamond, and a soft text glow — the same lit-hologram treatment the
    // theme's panels use, just keyed to link health.
    el.style.borderColor = withAlpha(color, 0.45);
    el.style.boxShadow = [
      `inset 0 0 0 1px ${withAlpha(color, 0.08)}`,
      '0 6px 22px rgba(0, 0, 0, 0.5)',
      `0 0 18px ${withAlpha(color, 0.22)}`,
    ].join(', ');
    dot.style.background = color;
    dot.style.boxShadow = `0 0 8px ${withAlpha(color, 0.8)}`;
    label.textContent = STATE_LABEL[state];
    label.style.textShadow = `0 0 8px ${withAlpha(color, 0.5)}`;
  };

  return {
    element: el,

    update(): void {
      if (disposed) return;
      const stats = getStats();
      const raw: IndicatorState =
        stats.stalledFires >= stallFireThreshold
          ? 'stalled'
          : stats.lagTicks >= stats.lagThresholdTicks
            ? 'catching-up'
            : 'hidden';

      // Leaky-score hysteresis (see SHOW_SCORE_FRAMES): sparse spikes
      // drain away; sustained badness accumulates and shows steadily.
      if (raw === 'hidden') {
        badScore = Math.max(0, badScore - 1);
      } else {
        badScore = Math.min(SCORE_CAP_FRAMES, badScore + 1);
        lastBad = raw;
      }
      if (shown === 'hidden') {
        if (badScore >= SHOW_SCORE_FRAMES) apply(lastBad);
      } else if (badScore === 0) {
        apply('hidden');
      } else if (shown !== lastBad) {
        // Visible flavor follows the most recent problem (a stall that
        // resolves into a draining backlog relabels immediately).
        apply(lastBad);
      }

      if (shown !== 'hidden') {
        // Sinusoidal pulse on the status diamond — alive, not alarming.
        const phase = (now() % PULSE_PERIOD_MS) / PULSE_PERIOD_MS;
        const pulse = 0.55 + 0.45 * Math.sin(phase * Math.PI * 2);
        dot.style.opacity = pulse.toFixed(3);
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      el.remove();
    },
  };
}
