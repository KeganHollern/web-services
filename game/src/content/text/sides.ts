// What a player reads about the two sides. The ids never change, the rest can.
//
// `name` and `color` are copied into every new game and saved with it. No hash
// contains them, but the recorded replay does: after a change here, write it again
// (`tests/galaxy-replay.canary.test.ts` says how).

export type SideText = {
  /** On its own, as a label: "Charter Command", "Charter 12 worlds". */
  readonly name: string;
  /** Inside a sentence: "Held by the Charter". */
  readonly inText: string;
  /** At the start of a sentence, and as a heading. */
  readonly title: string;
  /** For the player who has to choose. A few plain words. */
  readonly about: string;
  /** The side's color in menus, panels and on the map, as `#rrggbb`. */
  readonly color: string;
};

export const SIDES = {
  charter: {
    name: 'Charter',
    inText: 'the Charter',
    title: 'The Charter',
    about: 'An elected government.',
    color: '#4fa3ff',
  },
  marshalate: {
    name: 'Marshalate',
    inText: 'the Marshalate',
    title: 'The Marshalate',
    about: 'A military government.',
    color: '#e0a030',
  },
} as const satisfies Record<string, SideText>;

export type SideId = keyof typeof SIDES;
