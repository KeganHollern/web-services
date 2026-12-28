// The words for a side, from its id. `Faction.name` in the game state is only the
// short form, and an old save keeps the names it was made with.

import { SIDES, type SideId, type SideText } from '@content/text/sides';
import type { FactionId } from '@core/types';

const isSide = (id: FactionId): id is SideId => id in SIDES;

/** Unknown sides only exist in tests. They show as `fallback`. */
export function sideText(
  id: FactionId,
  fallback: string = id,
): Pick<SideText, 'name' | 'inText' | 'title'> {
  return isSide(id) ? SIDES[id] : { name: fallback, inText: fallback, title: fallback };
}

/** The color in panels. The map reads the same one from the game state. */
export function sideColor(id: FactionId): string {
  return isSide(id) ? SIDES[id].color : '#888888';
}

/** What kind of state it is, for the player who has to choose. */
export function sideAbout(id: FactionId): string {
  return isSide(id) ? SIDES[id].about : '';
}
