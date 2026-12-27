// The regions of the main map, and the captions drawn over it.

export const REGION_IDS = [
  'landings',
  'interval',
  'allotment',
  'lee',
  'tolls',
  'commonage',
  'lapse',
] as const;

export type RegionId = (typeof REGION_IDS)[number];

export type RegionCaption = {
  readonly name: string;
  /** The middle of the caption on the map plane; `z` is a position's `y`. */
  readonly labelPos: { readonly x: number; readonly z: number };
};

// One caption for each region, in the order above, placed by hand in open space
// so that at the start no caption covers a world or its name. The camera looks
// down at an angle, which squeezes depth (z): captions need more room in z than
// it seems.
export const REGION_CAPTIONS: readonly RegionCaption[] = [
  { name: 'The Landings', labelPos: { x: 346, z: 295 } },
  { name: 'The Interval', labelPos: { x: 314, z: 123 } },
  { name: 'The Allotment', labelPos: { x: 275, z: -4 } },
  { name: 'The Lee', labelPos: { x: 251, z: -142 } },
  { name: 'The Tolls', labelPos: { x: 149, z: 234 } },
  { name: 'The Commonage', labelPos: { x: 203, z: 429 } },
  { name: 'The Lapse', labelPos: { x: 324, z: 371 } },
];
