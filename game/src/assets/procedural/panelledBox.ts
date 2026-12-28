// Subdivided box for frigate-class hull silhouettes. Subdivisions give a
// textured material somewhere to anchor panel-line work without inflating
// the vertex budget the way per-panel inset extrusions would.

import { BoxGeometry, type BufferGeometry } from 'three';

export type PanelledBoxOpts = {
  width?: number;
  height?: number;
  depth?: number;
  panels?: number;
};

const DEFAULTS: Required<PanelledBoxOpts> = {
  width: 1,
  height: 1,
  depth: 2,
  panels: 2,
};

export function panelledBox(opts: PanelledBoxOpts = {}): BufferGeometry {
  const o = { ...DEFAULTS, ...opts };
  return new BoxGeometry(o.width, o.height, o.depth, o.panels, o.panels, o.panels);
}
