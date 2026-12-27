// Live perf HUD (stats.js). Panel exposes FPS / ms-per-frame / MB; click the
// panel to cycle. Mounted top-left.
//
// This is a dev tool: the dev server shows it, a build doesn't (see
// __PRODUCTION_DEPLOY__ in vite.config.ts). The `?stats` query param overrides
// either way — `?stats=0` force-off, `?stats=1` force-on (handy for a one-off
// profile against the live site).
//
// stats.js is a render-side dev tool — it reads wall clock internally but
// never feeds the sim, so the determinism contract (determinism.md) is
// unaffected. begin()/end() wrap the render-loop body only.

import Stats from 'stats.js';

export type PerfHud = {
  dom: HTMLElement;
  begin(): void;
  end(): void;
  dispose(): void;
};

export function createStats(search: string = window.location.search): PerfHud | null {
  const param = new URLSearchParams(search).get('stats');
  // Explicit query-param override wins in both directions.
  if (param === '0') return null;
  // Otherwise only the dev server has it. `?stats=1` force-enables it anywhere.
  if (param !== '1' && __PRODUCTION_DEPLOY__) return null;

  const stats = new Stats();
  stats.showPanel(0);
  stats.dom.style.zIndex = '10000';

  return {
    dom: stats.dom,
    begin: () => stats.begin(),
    end: () => {
      stats.end();
    },
    dispose: () => {
      stats.dom.parentNode?.removeChild(stats.dom);
    },
  };
}
