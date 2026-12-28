// The name a ship class goes by on each side (presentation layer only). The same
// class (`frigate` / `cruiser` / `destroyer`) is a different ship for each side;
// the names are in `src/content/ships/`.
//
// This is pure presentation: it never feeds the deterministic sim, so it is
// free to key off scenario faction ids. Unknown factions (or a missing id)
// fall back to the generic class name, so the helpers are safe to call from
// any render site whether or not the owner is known.

import { SHIPS, type Ship, type SideShips } from '@content/ships';
import type { FactionId, ShipClassId } from '@core/types';

const GENERIC: Readonly<Record<ShipClassId, string>> = {
  frigate: 'Frigate',
  cruiser: 'Cruiser',
  destroyer: 'Destroyer',
};

const BY_FACTION: Readonly<Partial<Record<FactionId, SideShips>>> = SHIPS;

/** The ship a side uses for a class, or undefined when the side is unknown. */
export function shipOf(shipClass: ShipClassId, factionId?: FactionId | null): Ship | undefined {
  return factionId == null ? undefined : BY_FACTION[factionId]?.[shipClass];
}

/**
 * Full ship name, for where there is room: build menus, headers, tooltips.
 * Falls back to the generic class name ("Destroyer") when the faction is
 * unknown or omitted.
 */
export function shipClassName(shipClass: ShipClassId, factionId?: FactionId | null): string {
  return shipOf(shipClass, factionId)?.name.full ?? GENERIC[shipClass];
}

/**
 * Compact name, for dense rows (fleet ship lists, garrison lists) where the
 * full name would overflow. Falls back like `shipClassName`; pair with it as a
 * `title` tooltip.
 */
export function shipClassShortName(shipClass: ShipClassId, factionId?: FactionId | null): string {
  return shipOf(shipClass, factionId)?.name.short ?? GENERIC[shipClass];
}
