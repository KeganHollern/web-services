// Every ship in the game. Each has a folder of its own, which holds all that
// makes it look and read the way it does, so replacing a ship touches nothing
// else. What a ship can do (strength, speed, cost) is in `core/balance.ts`.
//
// The order is written out here on purpose: it never depends on file names.

import type { SideId } from '../text/sides';
import { charterCruiser } from './charter-cruiser';
import { charterDestroyer } from './charter-destroyer';
import { charterFrigate } from './charter-frigate';
import { marshalateCruiser } from './marshalate-cruiser';
import { marshalateDestroyer } from './marshalate-destroyer';
import { marshalateFrigate } from './marshalate-frigate';
import type { SideShips } from './types';

export type * from './types';

export const SHIPS: Readonly<Record<SideId, SideShips>> = {
  charter: {
    frigate: charterFrigate,
    cruiser: charterCruiser,
    destroyer: charterDestroyer,
  },
  marshalate: {
    frigate: marshalateFrigate,
    cruiser: marshalateCruiser,
    destroyer: marshalateDestroyer,
  },
};
