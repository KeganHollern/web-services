// idb-backed save/load (persistence.md). Object store `'saves'`, keyed by slot
// id.
//
// The IndexedDB calls live behind a tiny `SaveStore` seam so the engine's
// logic (encode / decode / cheap listing) is Node-testable without a
// browser: tests inject an in-memory store; production uses `createIdbSaveStore`
// over the real `idb` library. Each `SaveStore` method maps to exactly one IDB
// transaction, so "single transaction per saveGame" holds by construction —
// `saveGame` issues exactly one `store.put`.

import { openDB, type IDBPDatabase } from 'idb';

import type { FactionId, GalaxyState } from '@core/types';

import {
  decodeBlob,
  encodeStoredRecord,
  buildSavedGame,
  previewFromMeta,
  type StoredRecord,
} from './codec';
import type { LoadResult, SavedBattle, SaveSlotId, SlotPreview } from './types';

// -----------------------------------------------------------------------------
// IDB layout (persistence.md)
// -----------------------------------------------------------------------------

// Not named after the game, so a new title can't lose anybody's saves.
export const SAVES_DB_NAME = 'space-strategy-saves';
export const SAVES_DB_VERSION = 1;
export const SAVES_STORE = 'saves';

// -----------------------------------------------------------------------------
// Storage seam
// -----------------------------------------------------------------------------

// The minimal async key→record surface the engine needs. Each method is one
// IDB transaction in the real implementation; tests provide an in-memory fake.
export interface SaveStore {
  get(slot: SaveSlotId): Promise<StoredRecord | undefined>;
  list(): Promise<ReadonlyArray<{ readonly slotId: SaveSlotId; readonly record: StoredRecord }>>;
  put(slot: SaveSlotId, record: StoredRecord): Promise<void>;
  delete(slot: SaveSlotId): Promise<void>;
}

/**
 * The production `SaveStore` over IndexedDB via `idb`. The connection is opened
 * lazily (and memoised) on first use, so importing this module never touches
 * IndexedDB — only calling a method does, which keeps Node imports safe.
 */
export function createIdbSaveStore(): SaveStore {
  let connection: Promise<IDBPDatabase> | undefined;
  const conn = (): Promise<IDBPDatabase> =>
    (connection ??= openDB(SAVES_DB_NAME, SAVES_DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(SAVES_STORE)) {
          db.createObjectStore(SAVES_STORE);
        }
      },
    }));

  return {
    async get(slot) {
      return (await conn()).get(SAVES_STORE, slot) as Promise<StoredRecord | undefined>;
    },

    async list() {
      const db = await conn();
      // One readonly transaction reads both keys and values together.
      const tx = db.transaction(SAVES_STORE, 'readonly');
      const keys = await tx.store.getAllKeys();
      const values = (await tx.store.getAll()) as StoredRecord[];
      await tx.done;
      return keys.map((key, i) => ({ slotId: String(key), record: values[i]! }));
    },

    async put(slot, record) {
      const db = await conn();
      // Single read-write transaction; resolves only after the commit lands —
      // either the whole record is written or none of it (persistence.md).
      const tx = db.transaction(SAVES_STORE, 'readwrite');
      await tx.store.put(record, slot);
      await tx.done;
    },

    async delete(slot) {
      const db = await conn();
      const tx = db.transaction(SAVES_STORE, 'readwrite');
      await tx.store.delete(slot);
      await tx.done;
    },
  };
}

// Lazily-created default store so the engine functions work with no plumbing in
// production while staying fully injectable in tests.
let defaultStore: SaveStore | undefined;
function resolveStore(opts?: PersistenceOpts): SaveStore {
  return opts?.store ?? (defaultStore ??= createIdbSaveStore());
}

// Injection points for tests; production callers omit them.
export type PersistenceOpts = {
  readonly spDifficulty?: import('@ai/presets').AiDifficultyPresetName;
  readonly store?: SaveStore; // swap the IDB backing for an in-memory fake
  readonly nowMs?: number; // pin `savedAtMs` (otherwise Date.now())
};

// -----------------------------------------------------------------------------
// Public API (persistence.md)
// -----------------------------------------------------------------------------

/**
 * Persist end-of-tick sim state to a slot (persistence.md). Encodes the
 * envelope FIRST — `JSON.stringify` throws on non-serializable input,
 * rejecting the call before any transaction opens, so the prior on-disk
 * contents stay valid. The write itself is a single IDB transaction.
 *
 * `hostFactionId` rides along so the lobby's Load flow can default its
 * FactionPicker (lobby.md). `savedAtMs` is DISPLAY ONLY — the sim never reads
 * it.
 */
export async function saveGame(
  slot: SaveSlotId,
  state: GalaxyState,
  activeBattles: readonly SavedBattle[],
  hostFactionId: FactionId,
  opts?: PersistenceOpts,
): Promise<void> {
  const save = buildSavedGame(
    state,
    activeBattles,
    hostFactionId,
    opts?.nowMs ?? Date.now(),
    opts?.spDifficulty,
  );
  const record = encodeStoredRecord(save); // throws here ⇒ no transaction opens
  await resolveStore(opts).put(slot, record); // single transaction
}

/**
 * Load a slot to a typed `LoadResult` (persistence.md). Resolves to `{ ok:
 * false, error }` for any known-bad save (missing, corrupt, unsupported era,
 * version mismatch); never throws on those. A genuinely unexpected condition
 * (IDB unavailable) propagates as a rejected promise.
 */
export async function loadGame(slot: SaveSlotId, opts?: PersistenceOpts): Promise<LoadResult> {
  const record = await resolveStore(opts).get(slot);
  if (record === undefined) {
    return { ok: false, error: { kind: 'corrupt', detail: `no save in slot '${slot}'` } };
  }
  return decodeBlob(record.blob);
}

/**
 * The cheap-path slot listing the SlotPicker consumes (persistence.md,
 * lobby.md). Reads each record's `meta` sidecar and never deserializes the
 * payload blob. A save this build can't load is listed too, with the reason as
 * its status. Rows are returned sorted by slot id for a deterministic order (no
 * Map-iteration assumptions, per the determinism contract).
 */
export async function listSlots(opts?: PersistenceOpts): Promise<readonly SlotPreview[]> {
  const records = await resolveStore(opts).list();
  const previews = records.map(({ slotId, record }) => previewFromMeta(slotId, record.meta));
  return previews.sort((a, b) => (a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0));
}

/** Delete a slot (persistence.md). Single IDB transaction. */
export async function deleteSlot(slot: SaveSlotId, opts?: PersistenceOpts): Promise<void> {
  await resolveStore(opts).delete(slot);
}
