// What the panels of the galaxy screen say about worlds and fleets. Plain labels,
// buttons and their tooltips are in the panels themselves.
//
// `side` and `owner` are the form for inside a sentence, "the Charter", except in
// the title.

/** The panel on the left. */
export const COMMAND = {
  /** `side` without its article. */
  title: ({ side }: { readonly side: string }): string => `${side} Command`,
  // Shown where a list is empty.
  noCaptures: 'No worlds being captured.',
  noSystems: 'No worlds.',
  noFleets: 'No fleets. Deploy one from a garrison.',
  noGarrisons: 'No ships in garrison.',
  noBuilds: 'Nothing being built.',
} as const;

/** What is happening to a world that somebody is trying to take. */
export const CAPTURE = {
  capturing: ({ side }: { readonly side: string }): string => `Capturing for ${side}`,
  /** Another side still owns it. The capture itself comes after that. */
  decapturing: ({ owner }: { readonly owner: string }): string => `Taking from ${owner}`,
  underAttack: 'Under attack',
  contested: 'Contested',
  fleetTooSmall: 'Fleet too small to capture',
  /** Added to one of the above while progress is being lost. */
  decaying: ({ label }: { readonly label: string }): string => `${label} · progress falling`,
  /** `needed` and `have` are capture power. */
  defended: ({ needed, have }: { readonly needed: number; readonly have: number }): string =>
    `Needs ${needed} capture power. You have ${have}.`,
} as const;

/** A world taken not long ago. */
export const OCCUPATION = {
  title: 'Occupation',
  /** The world's income follows it. */
  resistance: ({ percent }: { readonly percent: string }): string =>
    `Resistance ${percent}% · income`,
  pacifying: ({ perSecond }: { readonly perSecond: string }): string =>
    `Falling by ${perSecond}% a second`,
  pacifyingSlowly: ({ perSecond }: { readonly perSecond: string }): string =>
    `Falling by ${perSecond}% a second · faster with a garrison`,
} as const;

/** The panel of a chosen world or fleet. */
export const PANEL = {
  heldBy: ({ side }: { readonly side: string }): string => `Held by ${side}`,
  neutral: 'Neutral',
  /** Nobody of ours is near enough to see who holds it. */
  ownerUnknown: 'Owner unknown',
  outOfRange: 'Out of sensor range',
  contactLost: 'Contact lost. Out of sensor range.',
  noGarrison: 'No ships in garrison.',
  shipyardIdle: 'Nothing being built. Choose a ship above.',
  noConstruction: 'Nothing being built.',
  noShipsLeft: 'No ships left.',
} as const;
