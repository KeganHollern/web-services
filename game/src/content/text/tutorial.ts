// Everything the tutorial says. When a step is done and what it points at is
// decided in `src/ui/tutorial/tutorialSteps.ts`; the two are joined by the step's
// id, which is also the order here.
//
// Keep it short and plain (`docs/world.md`, section 9). Buttons, places and numbers
// have to match the screen.

import { plural, withA } from './plural';

/** The names the lessons mention. They come from the map and the ship list. */
export type TutorialNames = {
  /** The player's world, where the ships are built. */
  readonly home: string;
  /** The second world: nobody owns it and nothing defends it. */
  readonly neutral: string;
  /** The third world: it has defenses, and an enemy fleet above it. */
  readonly defended: string;
  /** The last world, the enemy's only one. */
  readonly enemyHome: string;
  /** Short names of the player's ships. */
  readonly frigate: string;
  readonly cruiser: string;
  readonly destroyer: string;
};

export type TutorialStepText = {
  /** Set where a new chapter begins; the steps after it belong to it too. */
  readonly chapter?: string;
  readonly title: string;
  /** One or two short sentences: what to do, then at most one thing to know. */
  readonly body: string;
};

export const tutorialStepTexts = ({
  home,
  neutral,
  defended,
  enemyHome,
  frigate,
  cruiser,
  destroyer,
}: TutorialNames) =>
  ({
    welcome: {
      chapter: 'Basics',
      title: 'Welcome',
      body: `Capture ${enemyHome}, the enemy’s home world, to win. Move the map with the arrow keys and scroll to zoom.`,
    },
    'select-home': {
      title: 'Your home world',
      body: `Click ${home} on the map or in the list on the left.`,
    },
    economy: {
      title: 'Credits',
      body: 'Worlds earn credits and ships cost upkeep. If you run out, you can’t build anything.',
    },
    'build-fleet': {
      chapter: 'Building ships',
      title: 'Build three ships',
      body: `Order three ${plural(frigate)} under Build ships. You have just enough credits.`,
    },
    'build-queue': {
      title: 'Build queue',
      body: 'Ships are built one at a time. You can cancel any order except the first for a full refund. Keep all three for now.',
    },
    'let-time-flow': {
      title: 'Speed up time',
      body: 'Click 4× at the top and wait for your three ships.',
    },
    'squadron-ready': {
      title: 'Garrison',
      body: 'New ships join the garrison of the world that built them. They defend it and cost a fifth of the normal upkeep.',
    },
    'set-pace': {
      title: 'Back to normal speed',
      body: 'Click 1×. You can pause with Space and change speed with the comma and period keys.',
    },
    'deploy-fleet': {
      title: 'Deploy your fleet',
      body: `Select ${home} and press F or click Deploy. The whole garrison becomes a fleet.`,
    },
    'fleet-selected': {
      title: 'Your fleet',
      body: 'Your new fleet is selected and its ships are listed on the right. You can select it again in the Fleets list or on the map.',
    },
    sensors: {
      chapter: 'Capturing worlds',
      title: 'What you can see',
      body: 'You can see one lane away from your worlds and fleets. Enemies further away are hidden.',
    },
    'move-to-neutral': {
      title: 'Move your fleet',
      body: `Right-click ${neutral} while your fleet is selected.`,
    },
    'route-controls': {
      title: 'Change course',
      body: 'Right-click another world to send a moving fleet there instead. Cancel route or the Delete key sends it back to the last world it left.',
    },
    'capture-neutral': {
      title: `Capture ${neutral}`,
      body: `Keep your fleet at ${neutral} until the bar under Captures is full.`,
    },
    occupation: {
      title: 'Resistance',
      body: 'A captured world resists at first and can cost you credits. A garrison ends this sooner.',
    },
    'combat-roles': {
      chapter: 'Battle',
      title: 'Ship types',
      body: `The ${frigate} is a fast, cheap frigate. The ${cruiser} is a cruiser with stronger guns. The ${destroyer} is a destroyer with heavy armor, and its shots can hit several ships at once.`,
    },
    'attack-defended': {
      title: 'Attack',
      body: `An enemy frigate is guarding ${defended}. Select your fleet and right-click ${defended} to attack it.`,
    },
    'watch-battle': {
      title: 'Watch the battle',
      body: 'Click View under Battles in progress. Your ships fight on their own. Back to galaxy returns to the map.',
    },
    'win-picket': {
      title: 'Win the battle',
      body: `Wait for the battle to end. If you lose, build new ships at ${home} and send them to ${defended}.`,
    },
    'repair-ships': {
      title: 'Repairs',
      body: 'Damaged ships are repaired at your own worlds, as long as nobody is attacking.',
    },
    'defense-wall': {
      chapter: 'Cruisers and upgrades',
      title: 'Capture power',
      body: `Your ${plural(frigate)} don’t have enough capture power to take ${defended}. A cruiser has as much as four of them.`,
    },
    'take-defended': {
      title: 'Build a cruiser',
      body: `Build ${withA(cruiser)} at ${home}, deploy it and send it to ${defended}. Leave your ${plural(frigate)} there to help.`,
    },
    'merge-fleets': {
      title: 'Merge your fleets',
      body: 'Shift-click both fleets in the Fleets list, then press G or click Merge. They have to be at the same world.',
    },
    'planet-upgrades': {
      title: 'World upgrades',
      body: 'Select one of your worlds and open World upgrades to see what they do. You don’t have to buy one now.',
    },
    'support-upgrades': {
      title: 'Keeping upgrades',
      body: 'Upgrades are permanent. If a world is captured, the new owner gets them.',
    },
    'fleet-actions': {
      title: 'Split and transfer',
      body: 'Mark ships in a fleet’s list, then click Split to put them in a new fleet or Transfer to move them to another one. Split half divides the fleet evenly.',
    },
    'save-and-shortcuts': {
      chapter: 'Last world',
      title: 'Saving and shortcuts',
      body: 'Escape opens the menu, where you can save. If something is selected, press it twice. Fleet keys: F deploy, G merge, D split, S split half.',
    },
    'capture-home': {
      title: `Capture ${enemyHome}`,
      body: `Send your fleet to ${enemyHome} and capture it to win.`,
    },
  }) satisfies Record<string, TutorialStepText>;

export type TutorialStepId = keyof ReturnType<typeof tutorialStepTexts>;

/** The card around the lessons. Lessons mention its buttons by name. */
export const COACH = {
  name: 'Tutorial',
  label: 'Tutorial guide',
  progress: 'Tutorial progress',
  minimize: 'Minimize tutorial guide',
  show: 'Show tutorial guide',
  /** The small button left when the card is minimized. */
  minimized: ({ lesson, total }: { readonly lesson: number; readonly total: number }): string =>
    `Tutorial · Lesson ${lesson} / ${total} · Expand`,
  back: 'Back',
  skip: 'Skip lesson',
  next: 'Next',
  /** Under the lesson, depending on what moves it on. */
  reviewing: 'Earlier lesson. Click Next to go on.',
  reading: 'Click Next to continue.',
  acting: 'Do this to continue.',
} as const;
