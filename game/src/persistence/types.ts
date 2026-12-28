// Persistence wire shapes — the single source of truth for the v1 save format
// (persistence.md).
//
// Both the idb-backed engine (`db.ts`) and the lobby-facing surface
// (`index.ts`) import these so they can never drift on the envelope shape.
// Pure type declarations + two constants — no runtime imports from three /
// miniplex / the DOM.

import type { EraId, FactionId, GalaxyState, ShipClassId, ShipInstanceId, Vec3 } from '@core/types';
import type { AiDifficultyPresetName } from '@ai/presets';

// -----------------------------------------------------------------------------
// Slot ids (persistence.md)
// -----------------------------------------------------------------------------

// A save-slot identifier. `'autosave'` is reserved; user slots are arbitrary
// validated strings (the save UI validates; the persistence layer trusts
// validated input — persistence.md).
export type SaveSlotId = string;

// The single reserved slot the autosave subscriber overwrites
// (persistence.md).
export const RESERVED_AUTOSAVE_SLOT: SaveSlotId = 'autosave';

// The reserved slot the in-game Quick Save button overwrites. Separate from
// `'autosave'` so a manual quick save never clobbers the event-driven
// autosave and vice-versa.
//
// Both reserved ids are off-limits to user slot names (the save UI rejects
// them — persistence.md, Slots).
export const RESERVED_QUICKSAVE_SLOT: SaveSlotId = 'quicksave';

// The reserved slot ids no user-named slot may collide with. The save UI
// validates against this set (persistence.md).
export const RESERVED_SLOT_IDS: readonly SaveSlotId[] = [
  RESERVED_AUTOSAVE_SLOT,
  RESERVED_QUICKSAVE_SLOT,
];

// Current save schema version (persistence.md). Raise it whenever the wire
// shape or the ids inside a save change: saves with another version are then
// refused with a message instead of loading into nonsense.
export const CURRENT_SAVE_VERSION = 2;

// -----------------------------------------------------------------------------
// Mid-battle snapshot (persistence.md)
// -----------------------------------------------------------------------------
//
// The shapes below are the documented save format for an active battle world.
// `battleCodec.ts` projects a live miniplex world into `SerializedEntity[]` and
// rehydrates it.

// Only mutable per-entity state is serialized; static per-class fields
// (`Weapon`, `hullRadius`, `Hp.max`, the `Renderable` mirror) are rederived at
// load from `shipClass` + `core/balance.ts` (persistence.md).
export type SerializedComponents = {
  // Present on ships; absent on projectiles.
  readonly position?: { readonly position: Vec3 };
  readonly velocity?: { readonly velocity: Vec3 };
  readonly heading?: { readonly heading: Vec3 };
  readonly hp?: { readonly hp: { readonly current: number } }; // .max rederived from shipClass
  readonly faction?: { readonly faction: FactionId };
  readonly target?: { readonly target: { readonly entityId: number | null } }; // battle-world id
  readonly cooldown?: { readonly cooldown: { readonly ticksRemaining: number } };
  readonly shipInstanceId?: ShipInstanceId; // links back to galaxy ShipInstance
  // Per-ship XP carried on the `shipInstanceLink` (battle.md). Mutable
  // per-entity state — the battle-end survivor fold-back reads it (`xp + 1`),
  // and it rides in the determinism hash (`shipInstanceLink.xp`), so a faithful
  // resume must persist it.
  readonly shipInstanceXp?: number;
  readonly shipClass?: ShipClassId; // derives Weapon, hullRadius, hp.max, Renderable

  // Present on projectiles; absent on ships.
  readonly projectile?: {
    readonly ownerFaction: FactionId;
    readonly damage: number; // bankruptcy-adjusted at fire time (battle.md)
    readonly targetEntityId: number; // recorded for audio.nearMiss
    readonly expiresAtTick: number;
    // Blast radius stamped from the firer's weapon at fire time (battle.md).
    // Persisted because a projectile carries no `shipClass` to rederive it
    // from (unlike Weapon.splashRadius on a ship, which is rederived) — a
    // resumed in-flight capital shot must keep its splash to stay
    // byte-identical to a never-saved continuation.
    readonly splashRadius: number;
    // Single-emit guard for the near-miss whoosh (battle.md / audio.md).
    // Audio-only (excluded from the determinism hash), but persisted so a
    // resumed projectile lingering in the near-miss band does not re-whoosh.
    readonly nearMissEmitted?: boolean;
  };
};

export type SerializedEntity = {
  readonly id: number; // miniplex entity id, stable within the battle world
  readonly components: SerializedComponents;
};

export type SavedBattle = {
  readonly encounterId: string; // matches GalaxyState.encounters[i].id
  readonly battleSeed: number; // == Encounter.battleSeed; verified at load
  readonly currentTick: number; // global sim tick at snapshot time
  readonly entities: readonly SerializedEntity[]; // sorted by id ascending
  // The battle world's entity-id high-water mark (miniplex `nextId`) at snapshot
  // time. Persisted so a resumed world resumes id assignment from the same
  // counter — projectiles spawned after load then receive the same ids a
  // never-saved continuation would, keeping the determinism hash byte-identical
  // beyond the first resume tick. Optional: a save written without it
  // (hand-built) rehydrates with a `max(id) + 1` fallback, which is still
  // collision-free and deterministic.
  readonly nextEntityId?: number;
};

// -----------------------------------------------------------------------------
// The save envelope (persistence.md)
// -----------------------------------------------------------------------------

export type SavedGame = {
  // Optional campaign setting; legacy saves retain the Medium default.
  readonly spDifficulty?: AiDifficultyPresetName;
  readonly version: number; // monotonic; current = CURRENT_SAVE_VERSION
  readonly savedAtTick: number; // == payload.tick at save time; sim hash anchor
  readonly savedAtMs: number; // Date.now() at save time. DISPLAY ONLY — the sim NEVER reads it.
  readonly payload: GalaxyState; // includes era: EraId (lobby.md)
  readonly activeBattles: readonly SavedBattle[]; // one per active encounter; usually empty
  readonly hostFactionId: FactionId; // host's faction at save time (lobby.md)
};

// -----------------------------------------------------------------------------
// Load result + typed errors (persistence.md)
// -----------------------------------------------------------------------------

// `loadGame` NEVER throws on a known-bad save — it resolves to a typed error so
// the lobby can render the verdict. Throwing is reserved for genuinely
// unexpected conditions (IDB unavailable, quota exceeded).
export type LoadError =
  | { readonly kind: 'unsupported-era'; readonly eraId: string; readonly detail?: string }
  | { readonly kind: 'corrupt'; readonly detail?: string }
  | { readonly kind: 'version-too-new'; readonly detail?: string } // save from a newer build
  | { readonly kind: 'version-too-old'; readonly detail?: string }; // save from an older build

// What the player reads for each of them, wherever a save turns out not to load.
export const LOAD_ERROR_STRINGS: Record<LoadError['kind'], string> = {
  'unsupported-era': 'This save is from a game that this version doesn’t have.',
  corrupt: "Couldn't load the save. Pick another slot and try again.",
  'version-too-new':
    'This save is from a newer version of the game. Reload the page to update, then try again.',
  'version-too-old': "This save is from an older version of the game and can't be loaded.",
};

export type LoadResult =
  | { readonly ok: true; readonly save: SavedGame }
  | { readonly ok: false; readonly error: LoadError };

// -----------------------------------------------------------------------------
// Slot preview (persistence.md)
// -----------------------------------------------------------------------------

// A row in the SlotPicker's availability model. `available` slots load in this
// build; every other row renders disabled, with the reason (lobby.md).
export type SlotStatus = 'available' | LoadError['kind'];

// The cheap-path preview `listSlots()` returns — carries only what the
// SlotPicker renders, never the full GalaxyState payload (persistence.md).
export type SlotPreview = {
  readonly slotId: SaveSlotId;
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId; // computed from the era roster
  readonly tick: number;
  readonly ownedPlanetCount: Readonly<Record<FactionId, number>>;
  readonly savedAtMs: number; // DISPLAY ONLY — relative "N days ago" label
  readonly status: SlotStatus;
};
