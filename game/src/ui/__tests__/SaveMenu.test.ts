// @vitest-environment node
//
// In-game SAVE menu coverage. Like the other `src/ui/**` suites (see
// PauseMenu.test.ts header), the `solid-js/html` *rendering* is not exercised:
// under Vitest `html` resolves to the SSR-only stub, so the view is verified by
// manual `?scene=galaxy` smoke (docs/deployment.md — `src/ui/**` is coverage-exempt).
// What this suite pins, Node-side, are the two seams the view is built on:
//
//   - `validateSlotName`: the slot-id rules (non-empty, ≤ 64, charset,
//     reserved-id rejection) — the single validation site for user names.
//   - `createSaveMenuState`: open / close / toggle + slot refresh (reserved
//     filtered, quicksave surfaced), quick save → reserved `'quicksave'` slot,
//     new-slot validation, the existing-name → overwrite-confirm gate, the
//     overwrite-confirm flow, pause-around-write (and the no-clobber
//     `isPaused`), the lazy galaxy + activeBattles snapshot, typed status, and
//     the open/close audio cues.

import mitt, { type Emitter } from 'mitt';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { audioBus, type AudioEvents } from '@audio/bus';
import type { FactionId, GalaxyState } from '@core/types';
import { RESERVED_QUICKSAVE_SLOT, type SavedBattle, type SlotPreview } from '@persistence/index';

import {
  createSaveMenuState,
  formatSavedAt,
  MAX_SLOT_NAME_LENGTH,
  validateSlotName,
  type CreateSaveMenuStateOptions,
  type SaveGameFn,
} from '../SaveMenu';

beforeEach(() => {
  audioBus.all.clear();
});
afterEach(() => {
  audioBus.all.clear();
});

// A minimal galaxy stand-in: `saveGame` is always a spy here, so only identity
// matters (the spy records exactly what the seam forwarded).
const FAKE_GALAXY = { tick: 42 } as unknown as GalaxyState;
const HOST: FactionId = 'charter';

function preview(slotId: string, savedAtMs = 0, tick = 1): SlotPreview {
  return {
    slotId,
    era: 'armistice',
    hostFactionId: 'charter',
    guestFactionId: 'marshalate',
    tick,
    ownedPlanetCount: { charter: 1, marshalate: 1 },
    savedAtMs,
    status: 'available',
  };
}

// Build a state seam over spy persistence fns. Returns the spies so tests can
// assert calls. `getGalaxy` defaults to the fake galaxy; overridable per test.
function makeState(overrides: Partial<CreateSaveMenuStateOptions> = {}): {
  state: ReturnType<typeof createSaveMenuState>;
  saveGame: ReturnType<typeof vi.fn>;
  listSlots: ReturnType<typeof vi.fn>;
  bus: Emitter<AudioEvents>;
} {
  const bus = (overrides.bus as Emitter<AudioEvents> | undefined) ?? mitt<AudioEvents>();
  // Resolve the persistence spies once so the returned handles are exactly the
  // ones the state seam invokes (an override must win AND be assertable).
  const saveGame =
    (overrides.saveGame as ReturnType<typeof vi.fn> | undefined) ??
    vi.fn().mockResolvedValue(undefined);
  const listSlots =
    (overrides.listSlots as ReturnType<typeof vi.fn> | undefined) ?? vi.fn().mockResolvedValue([]);
  const state = createSaveMenuState({
    getGalaxy: () => FAKE_GALAXY,
    hostFactionId: HOST,
    ...overrides,
    saveGame: saveGame as unknown as SaveGameFn,
    listSlots: listSlots as unknown as () => Promise<readonly SlotPreview[]>,
    bus,
  });
  return { state, saveGame, listSlots, bus };
}

describe('validateSlotName (persistence.md)', () => {
  test('accepts a normal name and trims surrounding whitespace', () => {
    expect(validateSlotName('  First Stand  ')).toEqual({ ok: true, slotId: 'First Stand' });
  });

  test('accepts the full legal charset', () => {
    expect(validateSlotName('Run_2 - alpha')).toEqual({ ok: true, slotId: 'Run_2 - alpha' });
  });

  test('rejects an empty / whitespace-only name', () => {
    expect(validateSlotName('')).toMatchObject({ ok: false });
    expect(validateSlotName('   ')).toMatchObject({ ok: false });
  });

  test(`rejects a name longer than ${MAX_SLOT_NAME_LENGTH} chars`, () => {
    expect(validateSlotName('a'.repeat(MAX_SLOT_NAME_LENGTH))).toMatchObject({ ok: true });
    expect(validateSlotName('a'.repeat(MAX_SLOT_NAME_LENGTH + 1))).toMatchObject({ ok: false });
  });

  test('rejects out-of-charset characters', () => {
    expect(validateSlotName('bad/name')).toMatchObject({ ok: false });
    expect(validateSlotName('emoji😀')).toMatchObject({ ok: false });
    expect(validateSlotName('dot.name')).toMatchObject({ ok: false });
  });

  test('rejects the reserved slot ids', () => {
    expect(validateSlotName('autosave')).toMatchObject({ ok: false });
    expect(validateSlotName('quicksave')).toMatchObject({ ok: false });
    // Even with surrounding whitespace (trim happens before the reserved check).
    expect(validateSlotName('  autosave ')).toMatchObject({ ok: false });
  });
});

describe('formatSavedAt', () => {
  test('renders relative buckets and clamps clock skew to "just now"', () => {
    const now = 10_000_000;
    expect(formatSavedAt(now, now)).toBe('just now');
    expect(formatSavedAt(now - 30_000, now)).toBe('just now');
    expect(formatSavedAt(now - 60_000, now)).toBe('1 minute ago');
    expect(formatSavedAt(now - 5 * 60_000, now)).toBe('5 minutes ago');
    expect(formatSavedAt(now - 2 * 3_600_000, now)).toBe('2 hours ago');
    expect(formatSavedAt(now - 3 * 86_400_000, now)).toBe('3 days ago');
    // Future timestamp (skew) clamps rather than going negative.
    expect(formatSavedAt(now + 99_999, now)).toBe('just now');
  });
});

describe('createSaveMenuState — open / close / toggle', () => {
  test('starts closed; openMenu / closeMenu / toggle flip the signal', () => {
    const { state } = makeState();
    expect(state.open()).toBe(false);
    state.openMenu();
    expect(state.open()).toBe(true);
    state.closeMenu();
    expect(state.open()).toBe(false);
    state.toggle();
    expect(state.open()).toBe(true);
    state.toggle();
    expect(state.open()).toBe(false);
  });

  test('openMenu emits ui.panel.open; closeMenu emits ui.panel.close', () => {
    const { state, bus } = makeState();
    const opens: string[] = [];
    const closes: string[] = [];
    bus.on('ui.panel.open', (e) => opens.push(e.panelId));
    bus.on('ui.panel.close', (e) => closes.push(e.panelId));
    state.openMenu();
    state.closeMenu();
    expect(opens).toEqual(['save-menu']);
    expect(closes).toEqual(['save-menu']);
  });

  test('closeMenu clears an armed overwrite confirmation', () => {
    const { state } = makeState();
    state.requestOverwrite('slot-a');
    expect(state.pendingOverwrite()).toBe('slot-a');
    state.openMenu();
    state.closeMenu();
    expect(state.pendingOverwrite()).toBeNull();
  });
});

describe('createSaveMenuState — slot refresh', () => {
  test('openMenu loads slots, filters reserved ids, and surfaces the quicksave', async () => {
    const { state, listSlots } = makeState({
      listSlots: vi
        .fn()
        .mockResolvedValue([
          preview('autosave', 1000),
          preview('quicksave', 2000),
          preview('first-stand', 3000),
        ]),
    });
    state.openMenu();
    await state.refreshSlots(); // deterministically await the load
    expect(state.slots().map((s) => s.slotId)).toEqual(['first-stand']);
    expect(state.quicksave()?.slotId).toBe('quicksave');
    expect(listSlots).toHaveBeenCalled();
  });

  test('no quicksave present ⇒ quicksave() is null', async () => {
    const { state } = makeState({
      listSlots: vi.fn().mockResolvedValue([preview('first-stand')]),
    });
    await state.refreshSlots();
    expect(state.quicksave()).toBeNull();
    expect(state.slots().map((s) => s.slotId)).toEqual(['first-stand']);
  });
});

describe('createSaveMenuState — quick save', () => {
  test('writes the reserved quicksave slot with the lazy galaxy + host faction', async () => {
    const { state, saveGame } = makeState();
    await state.quickSave();
    expect(saveGame).toHaveBeenCalledTimes(1);
    expect(saveGame).toHaveBeenCalledWith(RESERVED_QUICKSAVE_SLOT, FAKE_GALAXY, [], HOST);
    expect(state.status()).toMatchObject({ kind: 'success', slotId: RESERVED_QUICKSAVE_SLOT });
  });

  test('forwards getActiveBattles() to the write (snapshot hook)', async () => {
    const battles: readonly SavedBattle[] = [
      { encounterId: 'enc-1', battleSeed: 7, currentTick: 42, entities: [] },
    ];
    const { state, saveGame } = makeState({ getActiveBattles: () => battles });
    await state.quickSave();
    expect(saveGame).toHaveBeenCalledWith(RESERVED_QUICKSAVE_SLOT, FAKE_GALAXY, battles, HOST);
  });

  test('pauses the Session around the write, then resumes', async () => {
    const setPaused = vi.fn();
    const { state } = makeState({ setPaused });
    await state.quickSave();
    expect(setPaused.mock.calls).toEqual([[true], [false]]);
  });

  test('does NOT toggle pause when the game is already paused (no-clobber)', async () => {
    const setPaused = vi.fn();
    const { state } = makeState({ setPaused, isPaused: () => true });
    await state.quickSave();
    expect(setPaused).not.toHaveBeenCalled();
  });

  test('resumes the Session even when the write throws', async () => {
    const setPaused = vi.fn();
    const saveGame = vi.fn().mockRejectedValue(new Error('quota exceeded'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { state } = makeState({ setPaused, saveGame });
    await state.quickSave();
    expect(setPaused.mock.calls).toEqual([[true], [false]]);
    expect(state.status()).toMatchObject({ kind: 'error' });
    errSpy.mockRestore();
  });
});

describe('createSaveMenuState — new slot', () => {
  test('a fresh valid name writes immediately', async () => {
    const { state, saveGame } = makeState();
    await state.saveNewSlot('First Stand');
    expect(saveGame).toHaveBeenCalledWith('First Stand', FAKE_GALAXY, [], HOST);
    expect(state.status()).toMatchObject({ kind: 'success', slotId: 'First Stand' });
  });

  test('an invalid name sets an error status and does NOT write', async () => {
    const { state, saveGame } = makeState();
    await state.saveNewSlot('bad/name');
    expect(saveGame).not.toHaveBeenCalled();
    expect(state.status()).toMatchObject({ kind: 'error' });
  });

  test('a name that collides with an existing slot arms overwrite instead of writing', async () => {
    const { state, saveGame } = makeState({
      listSlots: vi.fn().mockResolvedValue([preview('first-stand')]),
    });
    await state.refreshSlots();
    await state.saveNewSlot('first-stand');
    expect(saveGame).not.toHaveBeenCalled();
    expect(state.pendingOverwrite()).toBe('first-stand');
  });
});

describe('createSaveMenuState — overwrite confirmation', () => {
  test('requestOverwrite arms; confirmOverwrite writes that slot and disarms', async () => {
    const { state, saveGame } = makeState();
    state.requestOverwrite('first-stand');
    expect(state.pendingOverwrite()).toBe('first-stand');
    await state.confirmOverwrite();
    expect(saveGame).toHaveBeenCalledWith('first-stand', FAKE_GALAXY, [], HOST);
    expect(state.pendingOverwrite()).toBeNull();
    expect(state.status()).toMatchObject({ kind: 'success', slotId: 'first-stand' });
  });

  test('cancelOverwrite disarms without writing', async () => {
    const { state, saveGame } = makeState();
    state.requestOverwrite('first-stand');
    state.cancelOverwrite();
    expect(state.pendingOverwrite()).toBeNull();
    await state.confirmOverwrite(); // nothing armed → no-op
    expect(saveGame).not.toHaveBeenCalled();
  });
});

describe('createSaveMenuState — write side effects', () => {
  test('refreshes the slot list after a write so a new slot shows up', async () => {
    const listSlots = vi
      .fn()
      .mockResolvedValueOnce([]) // pre-save (none yet)
      .mockResolvedValue([preview('first-stand')]); // post-save
    const { state } = makeState({ listSlots });
    await state.refreshSlots();
    expect(state.slots()).toHaveLength(0);
    await state.saveNewSlot('first-stand');
    expect(state.slots().map((s) => s.slotId)).toEqual(['first-stand']);
  });

  test('a write in flight is single-flighted (re-entrant call is dropped)', async () => {
    let resolve: (() => void) | undefined;
    const saveGame = vi.fn().mockImplementation(
      () =>
        new Promise<void>((r) => {
          resolve = r;
        }),
    );
    const { state } = makeState({ saveGame });
    const first = state.quickSave();
    await state.quickSave(); // dropped — a write is already in flight
    expect(saveGame).toHaveBeenCalledTimes(1);
    resolve?.();
    await first;
  });
});
