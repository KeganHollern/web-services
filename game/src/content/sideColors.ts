// The colors of the two sides in the 3D scenes, as 0xRRGGBB. The names and the
// colors in menus and panels are in `text/sides.ts`.

import type { SideId } from './text/sides';

type SideColors = Readonly<Record<SideId, number>>;

/** Ship models and fleet markers. Multiplied with the model's own paint, so it stays near white. */
export const MODEL_TINT: SideColors = { charter: 0xc8d7ed, marshalate: 0xe6e0d8 };

/** Hull of the simple ship that stands in for a missing model. Near-black would sink into space. */
export const SIMPLE_HULL_COLOR: SideColors = { charter: 0xb4c0d2, marshalate: 0x6c788e };

/** Simple fleet marker, in the side's screen color. The map paints it with the same one. */
export const SIMPLE_MARKER_COLOR: SideColors = { charter: 0x4fa3ff, marshalate: 0xe0a030 };

/** Planets in their owner's color. Only `?scene=gallery` shows these; the map draws an owner's ring. */
export const PLANET_COLOR: SideColors & { readonly unowned: number } = {
  charter: 0x46658c,
  marshalate: 0x9c7a3e,
  unowned: 0x5b5f66,
};

/** What burns in a side's engines and guns, from the inside out. */
export type EngineLight = {
  readonly core: number;
  readonly glow: number;
  readonly edge: number;
};

/** Shots, exhaust, hits and the light of a breaking ship. Drawn exactly in these colors. */
export const ENGINE_LIGHT: Readonly<Record<SideId, EngineLight>> = {
  charter: { core: 0xf4fbff, glow: 0x79c6ff, edge: 0x1c6ae6 },
  marshalate: { core: 0xfff6e0, glow: 0xffae45, edge: 0xf0560f },
};
