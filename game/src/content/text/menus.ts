// The main menu and the steps before a game starts.

export const MAIN_MENU = {
  newGame: 'New Game',
  loadSave: 'Load Save',
  joinMultiplayer: 'Join Multiplayer',
  settings: 'Settings',
  credits: 'Credits',
  backToSite: '← Back to the website',
} as const;

/** The headings of the steps. A saved game goes through some of the same ones. */
export const STEP_TITLES = {
  era: 'New Game',
  faction: 'Choose Your Side',
  mode: 'Single Player or Multiplayer',
  difficulty: 'Choose Difficulty',
  slot: 'Load Save',
} as const;

/** The tiles of the first step, by era id. The label also names a saved game. */
export const ERAS = {
  armistice: {
    label: 'Year 391',
    description: 'The full game, with 40 worlds.',
  },
  tutorial: {
    label: 'Tutorial',
    description: 'Learn the basics on 4 worlds.',
  },
} as const;

/** Stands above the tutorial's tile. */
export const TUTORIAL_HINT = 'New to the game?';

export const MODES = {
  sp: 'Single Player',
  mp: 'Multiplayer',
} as const;

type DifficultyText = {
  readonly label: string;
  /** `credits` is the difference from a normal start: less on easy, more on the others. */
  readonly blurb: (values: { readonly credits: number }) => string;
};

/** The computer player's levels. */
export const DIFFICULTIES = {
  easy: {
    label: 'Easy',
    blurb: ({ credits }) => `Slower reactions · AI starts with ${credits} fewer credits`,
  },
  normal: {
    label: 'Medium',
    blurb: ({ credits }) => `Steady reactions · AI starts with ${credits} extra credits`,
  },
  hard: {
    label: 'Hard',
    blurb: ({ credits }) => `Fast reactions · AI starts with ${credits} extra credits`,
  },
} as const satisfies Record<string, DifficultyText>;

export const START_GAME = 'Start Game';

/** How many worlds a side holds in a saved game. */
export const worldsHeld = ({ count }: { readonly count: number }): string =>
  count === 1 ? '1 world' : `${count} worlds`;
