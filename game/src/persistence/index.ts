// Persistence — the lobby-facing surface (SlotPicker, bootstrapSession,
// SaveMenu).
//
// The real idb-backed engine lives in `@persistence/db` (saveGame / loadGame /
// listSlots / deleteSlot over IndexedDB, the versioned envelope and the
// typed `LoadError`). This module is the single import
// surface the lobby and in-game UI reach for: it re-exports the engine's wire
// SHAPES (from `@persistence/types`) alongside the engine functions, so a
// consumer imports types and runtime from one place and can never drift on the
// envelope shape.
//
// `SlotPicker` (its `listSlots` default) and `resolveLobbyGalaxy` (its
// `loadGame` default) use the engine below. Headless tests inject an in-memory
// `SaveStore` through the `{ store }` option every engine function accepts
// (persistence.md), so no test needs a real IndexedDB.
//
// Import-time safety: `db`'s IndexedDB connection is opened lazily on first
// call (never at import), so importing this module stays Node-runnable.

// -----------------------------------------------------------------------------
// Shared wire shapes — defined in `./types`, re-exported so consumers import
// types and the engine from one place. `./db` imports the same definitions.
// -----------------------------------------------------------------------------

export type {
  SaveSlotId,
  SlotStatus,
  SlotPreview,
  SavedBattle,
  SerializedEntity,
  SerializedComponents,
  SavedGame,
  LoadError,
  LoadResult,
} from './types';
export {
  CURRENT_SAVE_VERSION,
  LOAD_ERROR_STRINGS,
  RESERVED_AUTOSAVE_SLOT,
  RESERVED_QUICKSAVE_SLOT,
  RESERVED_SLOT_IDS,
} from './types';

// -----------------------------------------------------------------------------
// The real idb-backed engine (persistence.md). `loadGame` / `listSlots` are
// what the lobby's SlotPicker + bootstrapSession now call; `saveGame` /
// `deleteSlot` back the in-game SaveMenu. The `{ store }` / `{ nowMs }` options
// (PersistenceOpts) are the test seam — production omits them and gets the lazy
// IndexedDB store.
// -----------------------------------------------------------------------------

export {
  saveGame,
  loadGame,
  listSlots,
  deleteSlot,
  createIdbSaveStore,
  type SaveStore,
  type PersistenceOpts,
} from './db';

// The can-it-be-loaded verdict the SlotPicker renders (lobby.md /
// persistence.md). Shared with the engine.
export { slotStatus } from './support';

// The autosave subscriber (persistence.md) — wired by the host onto the galaxy
// bus so significant events write the reserved `'autosave'` slot.
export {
  createAutosaveSubscriber,
  AUTOSAVE_DEBOUNCE_MS,
  type AutosaveDeps,
  type AutosaveSubscription,
  type AutosaveWrite,
} from './autosave';

// Mid-battle snapshot codec (persistence.md) — project a live battle ECS world
// into `SerializedEntity[]` and rehydrate a byte-identical world.
export {
  serializeBattleWorld,
  rehydrateBattleWorld,
  rehydrateIntoWorld,
  type SerializedBattleWorld,
} from './battleCodec';

// Resume composition (persistence.md, sessions.md) — snapshot active battles
// into the envelope and spin fresh Sessions over them on load.
export {
  collectActiveBattles,
  rehydrateActiveBattles,
  rehydrateBattleScene,
  type ActiveBattleSource,
  type RehydrateBattleDeps,
} from './resume';
