// What a ship's folder has to hold. A missing part is a compile error.

/** Along x (starboard), y (up) and z. The nose points to -z. */
export type Vec3 = readonly [x: number, y: number, z: number];

/** One block of a simple shape. Cones point at the nose, `at` is the middle of the block. */
export type ShapePart =
  /** `panels` splits every face, for more vertices to shade. */
  | { readonly kind: 'box'; readonly size: Vec3; readonly at?: Vec3; readonly panels?: number }
  | {
      readonly kind: 'cone';
      readonly radius: number;
      readonly length: number;
      readonly sides: number;
      readonly at?: Vec3;
      /** Small cubes scattered over the cone. The same seed gives the same places. */
      readonly bumps?: { readonly count: number; readonly size: number; readonly seed: number };
    }
  | {
      readonly kind: 'cylinder';
      readonly radius: number;
      readonly length: number;
      readonly sides: number;
      readonly at?: Vec3;
      /** Lies along the ship, or stands upright. */
      readonly axis: 'ship' | 'up';
    };

export type ShapeParts = readonly [ShapePart, ...ShapePart[]];

/** Drawn when a ship's model can't load. As long as the model: a frigate about 74, a destroyer about 209. */
export type SimpleShip = {
  /** Takes the side's color. */
  readonly hull: ShapeParts;
  /** Glows blue. */
  readonly engines: ShapeParts;
  /** Makes the whole ship larger. */
  readonly scale: number;
};

export type Ship = {
  readonly name: {
    /** For build menus and tooltips. */
    readonly full: string;
    /** For narrow rows: about 6 letters. */
    readonly short: string;
  };
  /** Address of the GLB: nose to -z, centered, at its real size (`docs/ship-recipe.md`). */
  readonly model: string;
  /** The drawing in the panels, as SVG paths on a 32 by 32 grid, nose up. */
  readonly outline: {
    /** Closed. Filled lightly and outlined. */
    readonly hull: string;
    /** Lines on top of the hull. */
    readonly lines: string;
  };
  readonly simple: SimpleShip;
};

/** The marker of the side's fleets on the map. Always drawn at the same length, whatever its size. */
export type FleetMarker = {
  /** Address of the GLB. The ship's own model will do. */
  readonly model: string;
  /** Drawn when the model can't load. Takes the side's color. */
  readonly simple: ShapeParts;
};

export type Destroyer = Ship & { readonly marker: FleetMarker };

export type SideShips = {
  readonly frigate: Ship;
  readonly cruiser: Ship;
  readonly destroyer: Destroyer;
};
