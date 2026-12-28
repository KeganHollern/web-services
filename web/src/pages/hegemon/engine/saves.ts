import { upgradeSave } from "./save-upgrade";
import type { GameState, NationId } from "./types";

/**
 * Campaign save slots. A campaign is 1-2 MB of JSON, far too much for five of them in localStorage, so each slot's
 * state lives in IndexedDB. A tiny index in localStorage keeps `listSaveSlots` synchronous.
 */
const INDEX_STORAGE_KEY = "lystic_hegemon_save_index_v2";
/** Before IndexedDB: every slot, states included, in one localStorage value. */
const OLD_SLOTS_STORAGE_KEY = "lystic_hegemon_save_slots_v1";
/** Before slots: a single campaign. Later versions kept writing a copy of the newest save here. */
const OLD_SINGLE_STORAGE_KEY = "lystic_hegemon_save_v1";

export const SAVE_SLOT_IDS = ["slot_1", "slot_2", "slot_3", "slot_4", "slot_5"] as const;
export type SaveSlotId = (typeof SAVE_SLOT_IDS)[number];

export interface SaveSlotMeta {
  readonly slotId: SaveSlotId;
  readonly name: string;
  readonly nationId: NationId;
  readonly nationName: string;
  readonly nationColor: string;
  readonly simDateStr: string;
  readonly day: number;
  readonly defcon: 1 | 2 | 3 | 4 | 5;
  readonly savedAtUtcMs: number;
}

type SaveIndex = Partial<Record<SaveSlotId, SaveSlotMeta>>;

export type SaveOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string };
export type LoadOutcome =
  | { readonly ok: true; readonly state: GameState }
  | { readonly ok: false; readonly error: string };

/** Where slot states are kept: one JSON document per slot. */
export interface SavePayloadStore {
  get(slotId: SaveSlotId): Promise<string | null>;
  put(slotId: SaveSlotId, json: string): Promise<void>;
  delete(slotId: SaveSlotId): Promise<void>;
}

export function createMemoryPayloadStore(): SavePayloadStore {
  const payloads = new Map<SaveSlotId, string>();
  return {
    get: async (slotId) => payloads.get(slotId) ?? null,
    put: async (slotId, json) => {
      payloads.set(slotId, json);
    },
    delete: async (slotId) => {
      payloads.delete(slotId);
    },
  };
}

const DB_NAME = "lystic_hegemon";
const DB_STORE = "saves";
const DB_OPEN_TIMEOUT_MS = 8000;

function createIndexedDbPayloadStore(): SavePayloadStore {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      // Some browsers never answer when storage is broken, which would leave the dialog busy for good
      const timer = setTimeout(() => reject(new Error("Timed out opening save storage")), DB_OPEN_TIMEOUT_MS);
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        db.onversionchange = () => db.close();
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        clearTimeout(timer);
        reject(request.error ?? new Error("Save storage is unavailable"));
      };
    }).catch((err: unknown) => {
      dbPromise = null; // Try again on the next save instead of failing forever
      throw err;
    });
    return dbPromise;
  };

  const run = async <T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> => {
    const db = await openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(DB_STORE, mode);
      const request = action(tx.objectStore(DB_STORE));
      // Running out of space can surface as late as the commit, so only a completed transaction counts
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? request.error ?? new Error("Save storage write was cancelled"));
    });
  };

  return {
    get: async (slotId) => {
      const json = await run<unknown>("readonly", (store) => store.get(slotId));
      return typeof json === "string" ? json : null;
    },
    put: async (slotId, json) => {
      await run("readwrite", (store) => store.put(json, slotId));
    },
    delete: async (slotId) => {
      await run("readwrite", (store) => store.delete(slotId));
    },
  };
}

let payloadStore: SavePayloadStore = createIndexedDbPayloadStore();
let migration: Promise<SaveOutcome> | null = null;

/** Swaps the payload store (tests run without IndexedDB) and forgets that old saves were already moved. */
export function setSavePayloadStore(store: SavePayloadStore): void {
  payloadStore = store;
  migration = null;
}

/** Fills in fields that saves from earlier versions of the game lack. Returns null when it is not a usable save. */
export function hydrateLoadedState(parsed: GameState): GameState | null {
  if (parsed?.version !== 1 || !parsed.nations || !parsed.cities) return null;
  for (const nat of Object.values(parsed.nations)) {
    if (!nat.regional) {
      nat.regional = {
        DRONES: 0,
        PLANES: 0,
        AIR_DEFENSE: 0,
        SRBM: 0,
        srbmAutoFire: true,
      };
    }
    nat.warheadQueue ??= [];
    nat.satellites ??= { ISR: 0, GPS: 0, SBIRS: 0 };
    if (nat.nuclearWarheads > 0 && nat.defcon === undefined) {
      nat.defcon = 4;
    }
  }
  for (const cp of Object.values(parsed.chokepoints ?? {})) {
    cp.disruptors ??= cp.blockadedBy ? [cp.blockadedBy] : [];
  }
  upgradeSave(parsed);
  return parsed;
}

function readIndex(): SaveIndex {
  try {
    const raw = localStorage.getItem(INDEX_STORAGE_KEY);
    return raw ? ((JSON.parse(raw) as SaveIndex | null) ?? {}) : {};
  } catch {
    return {};
  }
}

function writeIndex(index: SaveIndex): void {
  localStorage.setItem(INDEX_STORAGE_KEY, JSON.stringify(index));
}

function describeFailure(err: unknown, action: string): string {
  const isFull = err instanceof Error && /quota/i.test(`${err.name} ${err.message}`);
  return isFull
    ? `${action} failed: browser storage is full. Delete a save and try again.`
    : `${action} failed: the browser did not allow access to saved games.`;
}

function buildSlotMeta(state: GameState, slotId: SaveSlotId, customName?: string): SaveSlotMeta {
  const player = state.nations[state.playerNationId];
  return {
    slotId,
    name: (customName ?? "").trim().slice(0, 44) || defaultSaveName(state),
    nationId: state.playerNationId,
    nationName: player?.name ?? state.playerNationId,
    nationColor: player?.color ?? "#63b3a8",
    simDateStr: formatSaveSimDate(state),
    day: state.day,
    defcon: state.defcon,
    savedAtUtcMs: Date.now(),
  };
}

function formatSaveSimDate(state: GameState): string {
  const ms = state.simTimestampUtcMs || state.startDateUtcMs + state.day * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function defaultSaveName(state: GameState): string {
  const player = state.nations[state.playerNationId];
  return `${player?.name ?? state.playerNationId} · ${formatSaveSimDate(state)}`;
}

/** Payload first, index second: a slot is only ever listed once its state is safely stored. */
async function writeSlot(meta: SaveSlotMeta, json: string): Promise<void> {
  const previous = await payloadStore.get(meta.slotId);
  await payloadStore.put(meta.slotId, json);
  try {
    writeIndex({ ...readIndex(), [meta.slotId]: meta });
  } catch (err) {
    // Put the slot back the way the index still describes it
    if (previous !== null) await payloadStore.put(meta.slotId, previous);
    else await payloadStore.delete(meta.slotId);
    throw err;
  }
}

function readOldSaves(): Array<{ meta: SaveSlotMeta; json: string }> {
  const rawSlots = localStorage.getItem(OLD_SLOTS_STORAGE_KEY);
  if (rawSlots) {
    // The single-campaign key is only a copy of one of these by now. Importing it too would revive deleted saves.
    const slots = JSON.parse(rawSlots) as Partial<Record<SaveSlotId, SaveSlotMeta & { state?: GameState }>>;
    return SAVE_SLOT_IDS.flatMap((slotId) => {
      const { state, ...meta } = slots[slotId] ?? {};
      return state ? [{ meta: { ...(meta as SaveSlotMeta), slotId }, json: JSON.stringify(state) }] : [];
    });
  }
  const rawSingle = localStorage.getItem(OLD_SINGLE_STORAGE_KEY);
  const single = rawSingle ? hydrateLoadedState(JSON.parse(rawSingle) as GameState) : null;
  if (!single) return [];
  const name = `${single.nations[single.playerNationId]?.name ?? single.playerNationId} Campaign`;
  return [{ meta: buildSlotMeta(single, "slot_1", name), json: JSON.stringify(single) }];
}

async function moveOldSaves(): Promise<SaveOutcome> {
  try {
    if (
      localStorage.getItem(OLD_SLOTS_STORAGE_KEY) === null &&
      localStorage.getItem(OLD_SINGLE_STORAGE_KEY) === null
    ) {
      return { ok: true };
    }
    for (const { meta, json } of readOldSaves()) {
      const index = readIndex();
      // Already moved by an earlier attempt that was cut short
      if (Object.values(index).some((m) => m.savedAtUtcMs === meta.savedAtUtcMs && m.name === meta.name)) continue;
      const slotId = index[meta.slotId] ? SAVE_SLOT_IDS.find((id) => !index[id]) : meta.slotId;
      if (!slotId) {
        return { ok: false, error: "Some older saves are waiting for a free slot. Delete a save and reload." };
      }
      await writeSlot({ ...meta, slotId }, json);
    }
    localStorage.removeItem(OLD_SLOTS_STORAGE_KEY);
    localStorage.removeItem(OLD_SINGLE_STORAGE_KEY);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeFailure(err, "Moving older saves") };
  }
}

/** Moves saves from earlier versions into the current store, once. They stay where they were if that fails. */
export function migrateOldSaves(): Promise<SaveOutcome> {
  migration ??= moveOldSaves();
  return migration;
}

export function listSaveSlots(): Array<SaveSlotMeta | null> {
  const index = readIndex();
  return SAVE_SLOT_IDS.map((id) => index[id] ?? null);
}

export function hasSavedGame(): boolean {
  return listSaveSlots().some((slot) => slot !== null);
}

export async function saveGameToSlot(
  state: GameState,
  slotId: SaveSlotId,
  customName?: string,
): Promise<SaveOutcome> {
  try {
    // Captured before the first await: the running game keeps changing `state` in place
    const json = JSON.stringify(state);
    const meta = buildSlotMeta(state, slotId, customName);
    await migrateOldSaves();
    await writeSlot(meta, json);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeFailure(err, "Save") };
  }
}

export async function loadGameFromSlot(slotId: SaveSlotId): Promise<LoadOutcome> {
  let json: string | null;
  try {
    await migrateOldSaves();
    json = await payloadStore.get(slotId);
  } catch (err) {
    return { ok: false, error: describeFailure(err, "Load") };
  }
  try {
    const state = json === null ? null : hydrateLoadedState(JSON.parse(json) as GameState);
    if (state) return { ok: true, state };
  } catch {
    // Unreadable: reported below
  }
  return { ok: false, error: "Load failed: this save is missing or damaged." };
}

export async function deleteSaveSlot(slotId: SaveSlotId): Promise<SaveOutcome> {
  try {
    await migrateOldSaves();
    await payloadStore.delete(slotId);
    const index = readIndex();
    delete index[slotId];
    writeIndex(index);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeFailure(err, "Delete") };
  }
}
