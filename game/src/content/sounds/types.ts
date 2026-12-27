// What the game needs to know about a sound effect. The ids are fixed, because
// the code in `src/audio/` plays each one at its own moment.

import type { Origin } from '../music/origin';

export type Sound = {
  /** The imported audio file, which must lie in the group's folder. */
  readonly file: string;
  /** Its name on the credits screen, if it was made only in code. */
  readonly title: string;
  /** One for each recording it is made from. */
  readonly origins: readonly [Origin, ...Origin[]];
};

export type BattleSoundId =
  | 'weaponFrigate'
  | 'weaponCruiser'
  | 'weaponDestroyer'
  | 'explosionSmall'
  | 'explosionLarge'
  | 'impact'
  | 'flyBy';

export type InterfaceSoundId =
  | 'button'
  | 'menuButton'
  | 'panelOpen'
  | 'panelClose'
  | 'error'
  | 'planetSelect'
  | 'fleetSelect'
  | 'routeConfirm'
  | 'buildQueued'
  | 'buildComplete'
  | 'captureTick'
  | 'captureComplete';
