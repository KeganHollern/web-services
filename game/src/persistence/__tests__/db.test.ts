// @vitest-environment node
//
// The idb-backed save/load engine (persistence.md). The real IndexedDB calls
// live behind the `SaveStore` seam (`db.ts`); these tests inject an in-memory
// fake so the engine runs headless in Node. Covers: GalaxyState round-trip,
// refusal of other versions, unsupported-era typed error, single-transaction
// atomic write (encode-error before the tx + mock-fail mid-write leaves no
// partial state), and a cheap listSlots that never deserializes payloads.

import { beforeEach, describe, expect, test, vi } from 'vitest';

import { seedArmistice } from '@core/scenarios/index';
import type { EraId, GalaxyState } from '@core/types';

import type { SaveMeta, StoredRecord } from '../codec';
import { CURRENT_SAVE_VERSION } from '../types';
import {
  createIdbSaveStore,
  deleteSlot,
  listSlots,
  loadGame,
  saveGame,
  type SaveStore,
} from '../db';

// -----------------------------------------------------------------------------
// In-memory fake store (one Map; each method = one "transaction")
// -----------------------------------------------------------------------------

type FakeStore = SaveStore & {
  readonly backing: Map<string, StoredRecord>;
  putCalls: number;
  failPut: boolean;
};

function createFakeStore(): FakeStore {
  const backing = new Map<string, StoredRecord>();
  const store: FakeStore = {
    backing,
    putCalls: 0,
    failPut: false,
    get: (slot) => Promise.resolve(backing.get(slot)),
    list: () =>
      Promise.resolve([...backing.entries()].map(([slotId, record]) => ({ slotId, record }))),
    put: (slot, record) => {
      store.putCalls += 1;
      if (store.failPut) {
        // Model an aborted IDB transaction: reject WITHOUT mutating the backing
        // map, so no partial state lands on disk (persistence.md).
        return Promise.reject(new Error('injected put failure'));
      }
      backing.set(slot, record);
      return Promise.resolve();
    },
    delete: (slot) => {
      backing.delete(slot);
      return Promise.resolve();
    },
  };
  return store;
}

let store: FakeStore;
beforeEach(() => {
  store = createFakeStore();
});

// -----------------------------------------------------------------------------
// Round-trip (persistence.md)
// -----------------------------------------------------------------------------

describe('saveGame / loadGame round-trip', () => {
  test.each(['easy', 'normal', 'hard'] as const)(
    'preserves %s campaign difficulty',
    async (spDifficulty) => {
      const galaxy = seedArmistice(1, 'charter', 'marshalate');
      await saveGame('difficulty', galaxy, [], 'charter', { store, spDifficulty });
      const res = await loadGame('difficulty', { store });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.save.spDifficulty).toBe(spDifficulty);
    },
  );

  test('rejects invalid difficulty metadata instead of silently changing the opponent', async () => {
    const galaxy = seedArmistice(1, 'charter', 'marshalate');
    await saveGame('difficulty', galaxy, [], 'charter', { store });
    const record = store.backing.get('difficulty')!;
    store.backing.set('difficulty', {
      ...record,
      blob: JSON.stringify({ ...JSON.parse(record.blob), spDifficulty: 'impossible' }),
    });
    const res = await loadGame('difficulty', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('corrupt');
  });
  test('a fresh GalaxyState round-trips byte-for-byte through a slot', async () => {
    const galaxy = seedArmistice(0x1111, 'charter', 'marshalate');
    await saveGame('slot-1', galaxy, [], 'charter', { store, nowMs: 1_700_000 });

    const res = await loadGame('slot-1', { store });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.save.payload).toEqual(galaxy);
    expect(res.save.version).toBe(CURRENT_SAVE_VERSION);
    expect(res.save.savedAtTick).toBe(galaxy.tick);
    expect(res.save.savedAtMs).toBe(1_700_000);
    expect(res.save.hostFactionId).toBe('charter');
    expect(res.save.activeBattles).toEqual([]);
  });

  test('active battles round-trip when their seed matches the encounter', async () => {
    const base = seedArmistice(0x2222, 'marshalate', 'charter');
    const galaxy: GalaxyState = {
      ...base,
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-00',
          participants: ['charter', 'marshalate'],
          startedAtTick: 4,
          battleSeed: 4242,
        },
      ],
    };
    const battles = [
      {
        encounterId: 'enc-1',
        battleSeed: 4242,
        currentTick: 12,
        entities: [
          {
            id: 1,
            components: {
              position: { position: { x: 1, y: 2, z: 3 } },
              hp: { hp: { current: 50 } },
              faction: { faction: 'charter' },
              shipClass: 'frigate' as const,
            },
          },
        ],
      },
    ];

    await saveGame('battle-slot', galaxy, battles, 'marshalate', { store });
    const res = await loadGame('battle-slot', { store });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.save.activeBattles).toEqual(battles);
  });

  test('deleteSlot removes the save', async () => {
    const galaxy = seedArmistice(0x3333, 'charter', 'marshalate');
    await saveGame('temp', galaxy, [], 'charter', { store });
    await deleteSlot('temp', { store });
    const res = await loadGame('temp', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('corrupt');
  });
});

// -----------------------------------------------------------------------------
// Typed load errors (persistence.md)
// -----------------------------------------------------------------------------

describe('loadGame — typed errors (never throws on a known-bad save)', () => {
  test('a missing slot is corrupt', async () => {
    const res = await loadGame('nope', { store });
    expect(res).toEqual({ ok: false, error: { kind: 'corrupt', detail: expect.any(String) } });
  });

  test('an unparseable blob is corrupt', async () => {
    await saveGame('garbage', seedArmistice(1, 'charter', 'marshalate'), [], 'charter', { store });
    store.backing.set('garbage', {
      ...store.backing.get('garbage')!,
      blob: '{ this is not json',
    });
    const res = await loadGame('garbage', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('corrupt');
  });

  test('a save whose era is not in this build is unsupported-era', async () => {
    const base = seedArmistice(0x4444, 'charter', 'marshalate');
    const otherEra: GalaxyState = { ...base, era: 'other-era' as EraId };
    await saveGame('other', otherEra, [], 'charter', { store });

    const res = await loadGame('other', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.kind).toBe('unsupported-era');
      if (res.error.kind === 'unsupported-era') expect(res.error.eraId).toBe('other-era');
    }
  });

  test('a battleSeed that disagrees with its encounter is corrupt', async () => {
    const base = seedArmistice(0x6666, 'charter', 'marshalate');
    const galaxy: GalaxyState = {
      ...base,
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-00',
          participants: ['charter', 'marshalate'],
          startedAtTick: 1,
          battleSeed: 1,
        },
      ],
    };
    await saveGame(
      'drift',
      galaxy,
      [{ encounterId: 'enc-1', battleSeed: 2, currentTick: 0, entities: [] }],
      'charter',
      {
        store,
      },
    );
    const res = await loadGame('drift', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe('corrupt');
  });
});

// -----------------------------------------------------------------------------
// Saves of another version: refused with the reason, listed, never touched
// -----------------------------------------------------------------------------

describe('saves of another version', () => {
  // What a build with another version number would have stored.
  async function storeWithVersion(version: number | undefined): Promise<StoredRecord> {
    const galaxy = seedArmistice(0x7777, 'charter', 'marshalate');
    await saveGame('other', galaxy, [], 'charter', { store });
    const { meta, blob } = store.backing.get('other')!;
    const record = {
      // Side and era ids an older build may have used; nothing here knows them.
      meta: { ...meta, version, era: 'old-era', hostFactionId: 'old-side' } as unknown as SaveMeta,
      blob: JSON.stringify({ ...JSON.parse(blob), version }),
    };
    store.backing.set('other', record);
    return record;
  }

  test.each([
    [CURRENT_SAVE_VERSION - 1, 'version-too-old'],
    [0, 'version-too-old'],
    [undefined, 'version-too-old'],
    [CURRENT_SAVE_VERSION + 1, 'version-too-new'],
  ] as const)('version %s: loadGame and listSlots both say %s', async (version, reason) => {
    const record = await storeWithVersion(version);

    const res = await loadGame('other', { store });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.kind).toBe(reason);

    const slots = await listSlots({ store });
    expect(slots.map((s) => [s.slotId, s.status])).toEqual([['other', reason]]);
    expect(store.backing.get('other')).toBe(record); // still there, untouched
  });

  test('the version is judged before the shape, so an old layout is not called damaged', async () => {
    await storeWithVersion(CURRENT_SAVE_VERSION);
    const record = store.backing.get('other')!;
    store.backing.set('other', { ...record, blob: JSON.stringify({ version: 1, galaxy: {} }) });
    const res = await loadGame('other', { store });
    if (!res.ok) expect(res.error.kind).toBe('version-too-old');
    expect(res.ok).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// Atomic write (persistence.md)
// -----------------------------------------------------------------------------

describe('saveGame — single transaction, no partial state', () => {
  test('issues exactly one store put (one IDB transaction)', async () => {
    const galaxy = seedArmistice(0x8888, 'charter', 'marshalate');
    await saveGame('once', galaxy, [], 'charter', { store });
    expect(store.putCalls).toBe(1);
  });

  test('a non-serializable payload rejects BEFORE any transaction opens', async () => {
    const galaxy = seedArmistice(0x9999, 'charter', 'marshalate');
    // Seed a prior save so we can prove it survives the failed write.
    await saveGame('keep', galaxy, [], 'charter', { store });
    const putsAfterSeed = store.putCalls;

    // A cycle makes JSON.stringify throw.
    const cyclic: GalaxyState = { ...galaxy };
    (cyclic as unknown as { self: unknown }).self = cyclic;

    await expect(saveGame('cyclic', cyclic, [], 'charter', { store })).rejects.toThrow();
    expect(store.putCalls).toBe(putsAfterSeed); // no new transaction opened
    expect(store.backing.has('cyclic')).toBe(false); // nothing landed
    expect(store.backing.has('keep')).toBe(true); // prior save untouched
  });

  test('a put that fails mid-write leaves the prior slot contents intact', async () => {
    const galaxyA = seedArmistice(0x1010, 'charter', 'marshalate');
    const galaxyB = seedArmistice(0x2020, 'marshalate', 'charter');

    await saveGame('slot', galaxyA, [], 'charter', { store }); // A lands
    store.failPut = true;
    await expect(saveGame('slot', galaxyB, [], 'marshalate', { store })).rejects.toThrow();

    // No partial state: the slot still holds A, not a half-written B.
    store.failPut = false;
    const res = await loadGame('slot', { store });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.save.payload).toEqual(galaxyA);
      expect(res.save.hostFactionId).toBe('charter');
    }
  });
});

// -----------------------------------------------------------------------------
// Cheap listSlots (persistence.md)
// -----------------------------------------------------------------------------

describe('listSlots — cheap path (does not deserialize payloads)', () => {
  test('builds previews from the meta sidecar without parsing the payload blob', async () => {
    const meta: SaveMeta = {
      version: CURRENT_SAVE_VERSION,
      savedAtTick: 7,
      savedAtMs: 999,
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
      tick: 7,
      ownedPlanetCount: { charter: 3, marshalate: 2 },
    };
    // A deliberately unparseable blob: if listSlots touched it, this would throw.
    store.backing.set('cheap', { meta, blob: '<<payload-not-parsed>>' });

    const parseSpy = vi.spyOn(JSON, 'parse');
    const slots = await listSlots({ store });
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();

    expect(slots).toHaveLength(1);
    expect(slots[0]).toEqual({
      slotId: 'cheap',
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
      tick: 7,
      ownedPlanetCount: { charter: 3, marshalate: 2 },
      savedAtMs: 999,
      status: 'available',
    });
  });

  test('returns rows sorted by slot id, with the right support status per era', async () => {
    const armistice = seedArmistice(0xaaaa, 'charter', 'marshalate');
    const otherEra: GalaxyState = { ...armistice, era: 'other-era' as EraId };
    await saveGame('z-manual', armistice, [], 'charter', { store });
    await saveGame('autosave', armistice, [], 'charter', { store });
    await saveGame('a-other', otherEra, [], 'charter', { store });

    const slots = await listSlots({ store });
    expect(slots.map((s) => s.slotId)).toEqual(['a-other', 'autosave', 'z-manual']);
    expect(slots.find((s) => s.slotId === 'a-other')?.status).toBe('unsupported-era');
    expect(slots.find((s) => s.slotId === 'autosave')?.status).toBe('available');
    // The preview carries no payload — only the documented cheap fields.
    expect(slots[0]).not.toHaveProperty('payload');
  });
});

// -----------------------------------------------------------------------------
// Production store factory shell (the IDB method bodies need a browser)
// -----------------------------------------------------------------------------

describe('createIdbSaveStore', () => {
  test('returns a SaveStore without touching IndexedDB at construction time', () => {
    const idbStore = createIdbSaveStore();
    expect(typeof idbStore.get).toBe('function');
    expect(typeof idbStore.put).toBe('function');
    expect(typeof idbStore.list).toBe('function');
    expect(typeof idbStore.delete).toBe('function');
  });
});
