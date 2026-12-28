// @vitest-environment node
//
// The `@persistence/index` lobby surface delegates to the REAL idb-backed
// engine. This suite pins:
//   - `slotStatus` returns the can-it-be-loaded verdict the
//     SlotPicker disables rows from (lobby.md / persistence.md).
//   - `listSlots` / `saveGame` re-exported from the surface ARE the real engine:
//     a save written through the surface lists back through it. Driven against
//     an injected in-memory `SaveStore` so the test stays headless. The engine's
//     own behaviour (cheap-path meta read, typed errors) is covered
//     in depth by `db.test.ts`; this asserts the WIRING the lobby relies on.

import { describe, expect, test } from 'vitest';

import { seedArmistice } from '@core/scenarios/index';
import type { EraId, GalaxyState } from '@core/types';

import type { StoredRecord } from '../codec';
import { CURRENT_SAVE_VERSION, listSlots, saveGame, slotStatus, type SaveStore } from '../index';

// One Map; each method is one "transaction" — the same fake `db.test.ts` uses.
function memStore(): SaveStore {
  const backing = new Map<string, StoredRecord>();
  return {
    get: (slot) => Promise.resolve(backing.get(slot)),
    list: () =>
      Promise.resolve([...backing.entries()].map(([slotId, record]) => ({ slotId, record }))),
    put: (slot, record) => {
      backing.set(slot, record);
      return Promise.resolve();
    },
    delete: (slot) => {
      backing.delete(slot);
      return Promise.resolve();
    },
  };
}

describe('slotStatus — load support verdict (lobby.md / persistence.md)', () => {
  test('a save of this version and a known era is available', () => {
    expect(slotStatus(CURRENT_SAVE_VERSION, 'armistice')).toBe('available');
  });

  test('another version is named first, whatever the era', () => {
    expect(slotStatus(CURRENT_SAVE_VERSION - 1, 'armistice')).toBe('version-too-old');
    expect(slotStatus(CURRENT_SAVE_VERSION - 1, 'old-era' as EraId)).toBe('version-too-old');
    expect(slotStatus(CURRENT_SAVE_VERSION + 1, 'armistice')).toBe('version-too-new');
  });

  test('an era absent from the registry is unsupported', () => {
    // Cast through unknown: a save written by a future build could carry an era
    // id this build has never heard of.
    expect(slotStatus(CURRENT_SAVE_VERSION, 'made-up-era' as EraId)).toBe('unsupported-era');
  });
});

describe('@persistence/index — listSlots delegates to the real engine', () => {
  test('a save written through the surface lists back through it', async () => {
    const store = memStore();
    const armistice = seedArmistice(0x51075, 'charter', 'marshalate');
    const otherEra: GalaxyState = { ...armistice, era: 'other-era' as EraId };

    await saveGame('manual-1', armistice, [], 'charter', { store });
    await saveGame('autosave', armistice, [], 'charter', { store });
    await saveGame('from-other-era', otherEra, [], 'charter', { store });

    const slots = await listSlots({ store });
    // Sorted by slot id (deterministic).
    expect(slots.map((s) => s.slotId)).toEqual(['autosave', 'from-other-era', 'manual-1']);
    // Real era-support verdict rides through, not a hardcoded placeholder.
    expect(slots.find((s) => s.slotId === 'manual-1')?.status).toBe('available');
    expect(slots.find((s) => s.slotId === 'from-other-era')?.status).toBe('unsupported-era');
    // Preview fields are derived from the actual saved galaxy.
    const manual = slots.find((s) => s.slotId === 'manual-1');
    expect(manual?.era).toBe('armistice');
    expect(manual?.hostFactionId).toBe('charter');
    expect(manual?.tick).toBe(armistice.tick);
  });

  test('an empty store lists nothing (SlotPicker renders its empty state)', async () => {
    const slots = await listSlots({ store: memStore() });
    expect(slots).toEqual([]);
  });
});
