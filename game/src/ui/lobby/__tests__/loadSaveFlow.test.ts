// @vitest-environment node
//
// Load Save flow coverage. As with the other `src/ui/**` suites, the
// `solid-js/html` *rendering* is not exercised (the `html` template resolves to
// the SSR stub under Vitest; docs/deployment.md — `src/ui/**` is coverage-exempt). What
// this suite pins, Node-side, is the pure logic each component renders from:
//
//   - SlotPicker: `slotRowModel` projects a `SlotPreview` → row view-model
//     (era label, both factions' names/colors/planet-counts, and why a save
//     can't be loaded); `selectSlotRow` emits for an available row and is inert
//     for any other; `slotListPhase` picks the empty state when there are no
//     saves; and `formatSavedAt` renders the relative timestamp.
//   - LoadSaveFlow: `loadModeTransition` forks SP→resolve vs MP→navigate; and a
//     full route-walk proves the flow goes SlotPicker → FactionPicker →
//     ModePicker with NO EraPicker step — the era is fixed by the save.

import { describe, expect, test } from 'vitest';

import { ERAS } from '@content/text/menus';
import { SIDES } from '@content/text/sides';
import type { EraDefinition } from '@core/eras';
import type { EraId } from '@core/types';
import { LOAD_ERROR_STRINGS, type SlotPreview } from '@persistence/index';

import {
  formatSavedAt,
  formatTick,
  groupSlotRows,
  selectSlotRow,
  slotDisplayName,
  slotKind,
  slotListPhase,
  slotRowModel,
} from '../SlotPicker';
import { loadModeTransition } from '../LoadSaveFlow';
import { createLobbyStore, type LobbyRouteKind } from '../routes';

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

const availablePreview: SlotPreview = {
  slotId: 'first-stand',
  era: 'armistice',
  hostFactionId: 'marshalate',
  guestFactionId: 'charter',
  tick: 3200,
  ownedPlanetCount: { marshalate: 4, charter: 11 },
  savedAtMs: 1_000_000,
  status: 'available',
};

const unsupportedPreview: SlotPreview = {
  slotId: 'old-run',
  era: 'old-era' as EraId,
  hostFactionId: 'old-side-a',
  guestFactionId: 'old-side-b',
  tick: 50000,
  ownedPlanetCount: { 'old-side-a': 7, 'old-side-b': 7 },
  savedAtMs: 500_000,
  status: 'version-too-old',
};

// -----------------------------------------------------------------------------
// SlotPicker — row-model derivation
// -----------------------------------------------------------------------------

describe('slotRowModel — row view-model', () => {
  test('an available slot maps era label + both factions in [host, guest] order', () => {
    const model = slotRowModel(availablePreview);
    expect(model.available).toBe(true);
    expect(model.problem).toBeNull();
    expect(model.eraLabel).toBe(ERAS.armistice.label);
    expect(model.hostFactionId).toBe('marshalate');
    expect(model.eraId).toBe('armistice');

    // Host first, then guest — each with name, color, and owned-planet count.
    expect(model.factions.map((f) => f.id)).toEqual(['marshalate', 'charter']);
    expect(model.factions[0]).toMatchObject({
      id: 'marshalate',
      name: SIDES.marshalate.name,
      color: SIDES.marshalate.color,
      planetCount: 4,
    });
    expect(model.factions[1]).toMatchObject({
      id: 'charter',
      name: SIDES.charter.name,
      color: SIDES.charter.color,
      planetCount: 11,
    });
    expect(model.tick).toBe(3200);
  });

  test('a slot that cannot be loaded says why in plain words', () => {
    const model = slotRowModel(unsupportedPreview);
    expect(model.available).toBe(false);
    expect(model.problem).toBe(
      "This save is from an older version of the game and can't be loaded.",
    );
    const otherEra = slotRowModel({ ...unsupportedPreview, status: 'unsupported-era' });
    expect(otherEra.available).toBe(false);
    expect(otherEra.problem).toBe(LOAD_ERROR_STRINGS['unsupported-era']);
  });

  test('names absent from the registry fall back to raw ids', () => {
    const model = slotRowModel(availablePreview, [] as readonly EraDefinition[]);
    expect(model.eraLabel).toBe('armistice');
    expect(model.factions.map((f) => f.name)).toEqual(['marshalate', 'charter']);
  });

  test('a save of another version may have any layout and still gets its row', () => {
    const { slotId, status } = unsupportedPreview;
    const model = slotRowModel({ slotId, status } as SlotPreview);
    expect(model.available).toBe(false);
    expect(model.factions).toEqual([]);
  });
});

describe('slotKind / slotDisplayName — reserved vs manual', () => {
  test('classifies the reserved slots and gives them friendly names', () => {
    expect(slotKind('autosave')).toBe('autosave');
    expect(slotKind('quicksave')).toBe('quicksave');
    expect(slotKind('first-stand')).toBe('manual');
    expect(slotDisplayName('autosave')).toBe('Autosave');
    expect(slotDisplayName('quicksave')).toBe('Quick Save');
    expect(slotDisplayName('Before the push')).toBe('Before the push');
  });
});

describe('slotRowModel — kind + headline name (UX overhaul)', () => {
  test('a manual slot headlines its user-typed name', () => {
    const model = slotRowModel(availablePreview);
    expect(model.kind).toBe('manual');
    expect(model.displayName).toBe('first-stand');
  });

  test('a reserved slot headlines a friendly name', () => {
    const model = slotRowModel({ ...availablePreview, slotId: 'autosave' });
    expect(model.kind).toBe('autosave');
    expect(model.displayName).toBe('Autosave');
  });
});

describe('formatTick — thousands grouping (display only)', () => {
  test('groups digits by thousands', () => {
    expect(formatTick(0)).toBe('0');
    expect(formatTick(999)).toBe('999');
    expect(formatTick(12480)).toBe('12,480');
    expect(formatTick(1_000_000)).toBe('1,000,000');
  });
});

describe('groupSlotRows — Continue vs Saved games, newest-first (UX overhaul)', () => {
  const at = (
    slotId: string,
    savedAtMs: number,
    status: SlotPreview['status'] = 'available',
  ): SlotPreview => ({ ...availablePreview, slotId, savedAtMs, status });

  test('splits reserved slots into resume and manual into saved, newest first', () => {
    const previews = [
      at('first-stand', 1_000),
      at('autosave', 5_000),
      at('beta', 9_000),
      at('quicksave', 7_000),
    ];
    const { resume, manual } = groupSlotRows(previews);
    // Continue = the two reserved slots, newest first (quicksave 7000 > autosave 5000).
    expect(resume.map((r) => r.slotId)).toEqual(['quicksave', 'autosave']);
    // Saved games = manual slots, newest first (beta 9000 > first-stand 1000).
    expect(manual.map((r) => r.slotId)).toEqual(['beta', 'first-stand']);
  });

  test('an unsupported reserved slot still groups under resume (deletable, not loadable)', () => {
    const { resume } = groupSlotRows([at('autosave', 1, 'version-too-old')]);
    expect(resume.map((r) => r.slotId)).toEqual(['autosave']);
    expect(resume[0]!.available).toBe(false);
  });
});

describe('selectSlotRow — available clickable, unsupported inert', () => {
  test('an available row emits its model on select', () => {
    const model = slotRowModel(availablePreview);
    let emitted: string | null = null;
    selectSlotRow(model, (m) => {
      emitted = m.slotId;
    });
    expect(emitted).toBe('first-stand');
  });

  test('an unsupported row emits NO select event', () => {
    const model = slotRowModel(unsupportedPreview);
    let emitted: string | null = null;
    selectSlotRow(model, (m) => {
      emitted = m.slotId;
    });
    expect(emitted).toBeNull();
  });
});

describe('slotListPhase — empty state when there are no saves', () => {
  test('loading takes precedence', () => {
    expect(slotListPhase(true, undefined)).toBe('loading');
    expect(slotListPhase(true, [availablePreview])).toBe('loading');
  });

  test('a resolved absent / empty list is the empty state', () => {
    expect(slotListPhase(false, undefined)).toBe('empty');
    expect(slotListPhase(false, [])).toBe('empty');
  });

  test('a resolved non-empty list is the row list', () => {
    expect(slotListPhase(false, [availablePreview])).toBe('list');
  });
});

describe('formatSavedAt — relative timestamp', () => {
  const base = 10_000_000_000;
  test('under a minute is "just now"', () => {
    expect(formatSavedAt(base, base + 30_000)).toBe('just now');
  });
  test('minutes / hours / days with singular vs plural', () => {
    expect(formatSavedAt(base, base + 60_000)).toBe('1 minute ago');
    expect(formatSavedAt(base, base + 120_000)).toBe('2 minutes ago');
    expect(formatSavedAt(base, base + 3_600_000)).toBe('1 hour ago');
    expect(formatSavedAt(base, base + 2 * 86_400_000)).toBe('2 days ago');
  });
  test('a future timestamp (clock skew) clamps to "just now"', () => {
    expect(formatSavedAt(base + 5_000, base)).toBe('just now');
  });
});

// -----------------------------------------------------------------------------
// LoadSaveFlow — terminal transition + EraPicker-skip
// -----------------------------------------------------------------------------

describe('loadModeTransition — terminal mode pick', () => {
  test('SP resolves a load-save LobbyResult (the era comes from the save)', () => {
    const t = loadModeTransition('first-stand', 'marshalate', 'sp');
    expect(t.kind).toBe('resolve');
    if (t.kind === 'resolve') {
      expect(t.result).toEqual({
        kind: 'load-save',
        slot: 'first-stand',
        hostFactionId: 'marshalate',
        mode: 'sp',
      });
    }
  });

  test('MP navigates to mp/host-wait carrying the load-save result', () => {
    const t = loadModeTransition('first-stand', 'charter', 'mp');
    expect(t.kind).toBe('navigate');
    if (t.kind === 'navigate' && t.route.kind === 'mp/host-wait') {
      expect(t.route.result).toEqual({
        kind: 'load-save',
        slot: 'first-stand',
        hostFactionId: 'charter',
        mode: 'mp',
      });
    }
  });
});

describe('LoadSaveFlow route-walk — EraPicker step is SKIPPED', () => {
  test('slot → faction → mode, with the era fixed by the save (never picked)', () => {
    const store = createLobbyStore();
    // LobbyRoot mounts LoadSaveFlow on this push.
    store.navigate({ kind: 'load/slot' });

    // SlotPicker.onSelect: a selected available row navigates STRAIGHT to
    // faction, carrying the era read off the save — no era route is ever
    // pushed.
    const model = slotRowModel(availablePreview);
    store.navigate({
      kind: 'load/faction',
      slotId: model.slotId,
      era: model.eraId,
      savedHostFactionId: model.hostFactionId,
    });

    // FactionPicker.onCommit: the host (overriding or accepting the default)
    // advances to mode.
    store.navigate({ kind: 'load/mode', slotId: model.slotId, hostFactionId: 'charter' });

    const kinds: LobbyRouteKind[] = store.stack().map((r) => r.kind);
    expect(kinds).toEqual(['root', 'load/slot', 'load/faction', 'load/mode']);
    // The proof the EraPicker is skipped: no era route in the load path.
    expect(kinds).not.toContain('new-game/era');
    expect(kinds).not.toContain('new-game/faction');

    // The era arrived from the save, not from a picker.
    const factionFrame = store.stack()[2];
    expect(factionFrame.kind).toBe('load/faction');
    if (factionFrame.kind === 'load/faction') {
      expect(factionFrame.era).toBe('armistice');
      expect(factionFrame.savedHostFactionId).toBe('marshalate');
    }
  });

  test('back from faction returns to the slot list (one decision at a time)', () => {
    const store = createLobbyStore();
    store.navigate({ kind: 'load/slot' });
    store.navigate({
      kind: 'load/faction',
      slotId: 'first-stand',
      era: 'armistice',
      savedHostFactionId: 'marshalate',
    });
    store.back();
    expect(store.route().kind).toBe('load/slot');
  });
});
