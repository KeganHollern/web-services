// Live debug HUD (Solid).
//
// Why Solid (and not JSX/React) for this surface:
//   - Per-frame HUD updates need fine-grained reactivity, not VDOM
//     diffing. Each interpolation in the `html` template literal below
//     resolves to a single text-node binding; updating `setTick(n)`
//     re-renders the tick number only.
//   - This module uses `solid-js/html` (tagged-template-literal API)
//     rather than JSX. Reason: vite-plugin-solid is not installed and
//     adding a JSX pipeline costs a Vite plugin + a tsconfig `jsx`
//     flag for one HUD. The `html` API ships with solid-js core, the
//     reactive primitives are identical, and `.ts` files keep ESLint /
//     Prettier / tsc flowing without per-extension exemptions.
//
// What this module renders:
//   - tick number (sim tick from `clock.getTick()`).
//   - sim FPS — averaged ticks/sec measured against wall clock.
//   - render FPS — averaged frames/sec measured against wall clock.
//   - one row per participant faction with the live ship count.
//   - the BattleConfig seed echo (immutable after construction).
//
// What this module does NOT do:
//   - It does not own the signals — those live in `./state.ts`. The host
//     constructs a `HudState`, passes it in, then drives setters from
//     the render-loop callback. This keeps the component tree pure
//     (props in, DOM out) and means tests can drive setters without a
//     real renderer.
//   - It does not poll the world. `applyFactionCounts(state, counts)`
//     is the host's job each render frame.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import type { HudState } from './state';
import { headerChrome, panelChrome } from './theme';

// Top-left, offset below the stats.js panel (which is ~48px tall and pinned
// to the corner). lil-gui owns top-right by convention, so keeping the HUD
// on the left avoids the two debug overlays stacking on the same corner.
const HUD_STYLE = [
  'position: absolute',
  'top: 60px',
  'left: 12px',
  'min-width: 220px',
  'padding: 10px 12px',
  'font-size: 12px',
  'line-height: 1.55',
  'pointer-events: none',
  'user-select: none',
  ...panelChrome(),
].join('; ');

const ROW_STYLE = 'display: flex; justify-content: space-between; gap: 16px;';
const LABEL_STYLE = 'color: rgba(180, 200, 230, 0.7);';
const VALUE_STYLE = 'color: #e6f0ff; font-variant-numeric: tabular-nums;';
const HEADER_STYLE = ['margin: 0 0 6px 0', 'font-size: 11px', ...headerChrome()].join('; ');
const SECTION_STYLE = 'margin-top: 8px;';

function fmtFps(v: number): string {
  // One decimal until the readout settles around an integer, mirroring
  // how stats.js displays its FPS panel.
  return v.toFixed(1);
}

// Each `${ () => state.x() }` accessor is what makes this fine-grained.
// solid-js/html sees a function in an interpolation slot and wraps it in
// an effect — so the surrounding text node updates when the signal
// changes, and nothing else does.
function HudView(props: { state: HudState }): JSX.Element {
  const s = props.state;
  // solid-js/html returns `Node | Node[]`, which `render` accepts as a
  // JSX.Element child. The cast keeps the strict-mode tsc clean without
  // pulling in the JSX runtime (we avoid JSX so vite-plugin-solid is not
  // a build dependency — see header).
  return html`
    <div style=${HUD_STYLE}>
      <div style=${HEADER_STYLE}>Battle HUD</div>
      <div style=${ROW_STYLE}>
        <span style=${LABEL_STYLE}>tick</span>
        <span style=${VALUE_STYLE}>${(): number => s.tick()}</span>
      </div>
      <div style=${ROW_STYLE}>
        <span style=${LABEL_STYLE}>sim fps</span>
        <span style=${VALUE_STYLE}>${(): string => fmtFps(s.simFps())}</span>
      </div>
      <div style=${ROW_STYLE}>
        <span style=${LABEL_STYLE}>render fps</span>
        <span style=${VALUE_STYLE}>${(): string => fmtFps(s.renderFps())}</span>
      </div>
      <div style=${ROW_STYLE}>
        <span style=${LABEL_STYLE}>seed</span>
        <span style=${VALUE_STYLE}>${formatSeed(s.seed)}</span>
      </div>
      <div style=${SECTION_STYLE}>
        <div style=${HEADER_STYLE}>Entities</div>
        ${s.factions.map(
          (f) => html`
            <div style=${ROW_STYLE}>
              <span style=${LABEL_STYLE}>${f.id}</span>
              <span style=${VALUE_STYLE}>
                ${(): string => {
                  const fleets = f.count();
                  const credits = f.credits();
                  // Battle HUD doesn't track credits — host never
                  // calls applyFactionCredits, so credits stays 0.
                  // Hide the "· Nc" suffix in that case.
                  return credits === 0 ? `${fleets}` : `${fleets} · ${credits}c`;
                }}
              </span>
            </div>
          `,
        )}
      </div>
    </div>
  ` as unknown as JSX.Element;
}

// Hex echo so 0xdeadbeef-style seeds in BattleConfig stay readable.
function formatSeed(seed: number): string {
  if (!Number.isFinite(seed)) return String(seed);
  if (Number.isInteger(seed) && seed >= 0) {
    return `0x${seed.toString(16)}`;
  }
  return String(seed);
}

export type MountedHud = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountHud(root: HTMLElement, state: HudState): MountedHud {
  const disposeFn = render(() => HudView({ state }), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
