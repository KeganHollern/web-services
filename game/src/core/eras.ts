// Era registry — the data the lobby's `EraPicker` renders and the
// new-game flow resolves a `LobbyResult` against (lobby.md).
//
// Source-of-truth docs:
//   - lobby.md, Which game — the picker reads from this registry, so adding
//     an era is an append here, no component change.
//   - lobby.md, Side — the faction picker renders the two factions of the
//     selected era.
//
// Why this lives in `core/` (not `ui/`): it is pure, DOM-free data + lookups
// with no Solid / Three / DOM coupling, so it is unit-testable Node-side and
// stays under the core/ coverage floor. This module owns the *data*, the UI
// owns the *rendering*: `FactionPicker` maps over `era.factions`, `EraPicker`
// over the registry, and both grow with the data.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import { ERAS } from '@content/text/menus';
import { SIDES, type SideId } from '@content/text/sides';

import type { EraId, FactionId } from './types';

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

// A faction within an era. The lobby's `FactionPicker` renders `name` + `color`,
// and the New Game scenario factory stamps the same onto `GalaxyState.factions`.
export type EraFaction = {
  readonly id: FactionId;
  readonly name: string;
  readonly color: string; // hex, e.g. '#4fa3ff'
};

// One era pack. v1 eras have exactly two factions (lobby.md — the guest faction
// is "the other one"); the registry stays open to >2-faction packs that the v1
// lobby simply does not surface.
export type EraDefinition = {
  readonly id: EraId;
  // Tile title. Also names a saved game.
  readonly label: string;
  // One-line tile subtitle.
  readonly description: string;
  readonly factions: readonly EraFaction[];
};

// -----------------------------------------------------------------------------
// Registry
// -----------------------------------------------------------------------------

// The words are in `src/content/text/` (`menus.ts`, `sides.ts`).
const faction = (id: SideId): EraFaction => ({
  id,
  name: SIDES[id].name,
  color: SIDES[id].color,
});

export const ERA_REGISTRY: readonly EraDefinition[] = [
  {
    id: 'armistice',
    ...ERAS.armistice,
    factions: [faction('charter'), faction('marshalate')],
  },
  {
    // Self-contained onboarding scenario, listed LAST and rendered set apart
    // (EraPicker spaces + de-emphasizes it) so it clearly reads as a practice
    // mode, not a full game. Selecting it skips the faction/mode/difficulty
    // steps and drops the player straight into a single-player Charter session
    // on a tiny authored map (the `tutorial` scenario factory +
    // `src/ui/tutorial/` coach overlay).
    id: 'tutorial',
    ...ERAS.tutorial,
    factions: [faction('charter'), faction('marshalate')],
  },
];

// -----------------------------------------------------------------------------
// Lookups
// -----------------------------------------------------------------------------

/** The era with this id, or `undefined` if it is not in the current build's
 *  registry. (A save whose era is absent is the "unsupported" case of
 *  lobby.md, Saves — handled by `SlotPicker`.) */
export function findEra(id: EraId): EraDefinition | undefined {
  return ERA_REGISTRY.find((era) => era.id === id);
}

/**
 * The *other* faction in a two-faction era — the auto-assigned guest faction:
 * a Charter host gets a Marshalate guest, and vice versa. Computed at the
 * boundary, never chosen.
 *
 * @throws if `factionId` is not in the era, or the era is not exactly two
 *   factions (v1 invariant — >2-faction packs are out of scope, lobby.md).
 */
export function otherFactionId(era: EraDefinition, factionId: FactionId): FactionId {
  if (era.factions.length !== 2) {
    throw new Error(
      `otherFactionId: era '${era.id}' has ${era.factions.length} factions; v1 expects exactly 2`,
    );
  }
  if (!era.factions.some((f) => f.id === factionId)) {
    throw new Error(`otherFactionId: faction '${factionId}' is not in era '${era.id}'`);
  }
  // Exactly two distinct factions, one of which matched above, so the other
  // always exists; the guard is for the malformed "both ids equal" case.
  const other = era.factions.find((f) => f.id !== factionId);
  if (other === undefined) {
    throw new Error(`otherFactionId: era '${era.id}' has duplicate faction id '${factionId}'`);
  }
  return other.id;
}
