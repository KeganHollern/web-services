// SlotPicker — step 1 of the Load Save flow (lobby.md).
//
// Lists the save slots from `persistence/` (`listSlots`, persistence.md):
//
//   - Two sections with distinct precedence. A top "Continue" group holds the
//     reserved `autosave` / `quicksave` slots (the resume-points the player
//     reaches for most); a "Saved games" group holds named manual saves below.
//   - The save NAME is the row headline (bold), with era · tick + factions as
//     secondary lines. Reserved slots show a friendly name ("Autosave" / "Quick
//     Save") + an accent so they read as system saves, not user saves.
//   - Rows sort newest-first (by `savedAtMs`) — the expected load-screen order,
//     not slot-id alphabetical.
//   - Every row has a Delete affordance (a second click confirms), wired to
//     `persistence.deleteSlot` + a list refetch. Allowed even on rows that can't
//     be loaded, so such a save can still be cleared.
//
// A save this build can't load (an older version, an unknown era) keeps its row,
// but the load area is disabled and says why in place of the era and faction
// lines. The verdict is `SlotPreview.status`, computed by persistence.
//
// Empty state: a line of text and a single button back to `root`.
//
// As with the other lobby pickers, the `solid-js/html` *rendering* is
// coverage-exempt (docs/deployment.md — `src/ui/**`; the template resolves to the SSR
// stub under Vitest), so the row-derivation logic lives in the pure
// `slotRowModel` / `groupSlotRows` / `slotKind` / `formatSavedAt` helpers and is
// asserted Node-side. Why `solid-js/html` (not JSX): see EraPicker.ts header.

import { createResource, createSignal, onCleanup, type JSX } from 'solid-js';
import html from 'solid-js/html';

import { ERA_REGISTRY, type EraDefinition } from '@core/eras';
import type { EraId, FactionId } from '@core/types';
import {
  deleteSlot as defaultDeleteSlot,
  listSlots,
  LOAD_ERROR_STRINGS,
  RESERVED_AUTOSAVE_SLOT,
  RESERVED_QUICKSAVE_SLOT,
  type SaveSlotId,
  type SlotPreview,
} from '@persistence/index';

import { audioBus } from '@audio/bus';
import { worldsHeld } from '@content/text/menus';

export const SLOT_PICKER_TESTID = 'slot-picker';
export const SLOT_LOADING_TESTID = 'slot-picker-loading';
export const SLOT_EMPTY_TESTID = 'slot-picker-empty';
export const SLOT_EMPTY_BACK_TESTID = 'slot-empty-back';
export const SLOT_SECTION_CONTINUE_TESTID = 'slot-section-continue';
export const SLOT_SECTION_SAVED_TESTID = 'slot-section-saved';
// The row container; the clickable load area + the delete affordances sit
// inside it (a single `<button>` couldn't host actions).
export const slotRowTestId = (slotId: SaveSlotId): string => `slot-row-${slotId}`;
export const slotLoadTestId = (slotId: SaveSlotId): string => `slot-load-${slotId}`;
export const slotDeleteTestId = (slotId: SaveSlotId): string => `slot-delete-${slotId}`;
export const slotDeleteConfirmTestId = (slotId: SaveSlotId): string =>
  `slot-delete-confirm-${slotId}`;

// An armed (Confirm?) row that isn't confirmed reverts to Delete after this
// window — there is no Cancel button.
const DELETE_CONFIRM_REVERT_MS = 3500;

export const SLOT_EMPTY_TEXT = 'No saves yet.';
export const SLOT_SECTION_CONTINUE_LABEL = 'Continue';
export const SLOT_SECTION_SAVED_LABEL = 'Saved games';

// Fallback for a faction whose id is not in the era's roster — keeps the row
// renderable rather than throwing.
const UNKNOWN_FACTION_COLOR = '#7a8290';

// -----------------------------------------------------------------------------
// Pure row-model derivation — Node-testable (no DOM, no Solid).
// -----------------------------------------------------------------------------

// One faction as the row renders it: a name + color swatch + this faction's
// owned-planet count.
export type SlotFactionDisplay = {
  readonly id: FactionId;
  readonly name: string;
  readonly color: string;
  readonly planetCount: number;
};

// What kind of slot a row represents. The two reserved slots are grouped into
// the "Continue" section; everything else is a hand-named manual save.
export type SlotKind = 'autosave' | 'quicksave' | 'manual';

// Friendly display name for the two reserved kinds. Manual saves use their
// (user-typed) slot id verbatim, so they have no fixed label here.
export const SLOT_KIND_LABEL: Readonly<Record<SlotKind, string>> = {
  autosave: 'Autosave',
  quicksave: 'Quick Save',
  manual: '',
};

/** Classify a slot id (persistence.md reserved-id rules). */
export function slotKind(slotId: SaveSlotId): SlotKind {
  if (slotId === RESERVED_AUTOSAVE_SLOT) return 'autosave';
  if (slotId === RESERVED_QUICKSAVE_SLOT) return 'quicksave';
  return 'manual';
}

/** The headline label for a slot: the friendly name for reserved slots, the
 *  user's slot id for a manual save. */
export function slotDisplayName(slotId: SaveSlotId): string {
  const kind = slotKind(slotId);
  return kind === 'manual' ? slotId : SLOT_KIND_LABEL[kind];
}

// Everything one slot row needs to render, derived from a `SlotPreview`. Carries
// `eraId` / `hostFactionId` / `slotId` so a selected row hands the Load flow the
// era (fixed by the save) and the saved host faction (the FactionPicker
// default).
export type SlotRowModel = {
  readonly slotId: SaveSlotId;
  readonly kind: SlotKind;
  // Bold headline: "Autosave" / "Quick Save" / the user's save name.
  readonly displayName: string;
  readonly eraId: EraId;
  readonly eraLabel: string;
  readonly hostFactionId: FactionId;
  // [host, guest] in that order; empty for a save that can't be loaded.
  readonly factions: readonly SlotFactionDisplay[];
  readonly tick: number;
  readonly savedAtMs: number;
  // `true` only for `status: 'available'`. Other rows do not LOAD — they are
  // still deletable.
  readonly available: boolean;
  // Why the save can't be loaded, as the player reads it; `null` when it can.
  readonly problem: string | null;
};

/**
 * Relative "saved …" label from a save timestamp and the current wall-clock
 * (`savedAtMs` is display only, persistence.md). Pure in `(savedAtMs, nowMs)`
 * so the label is Node-testable; the view passes `Date.now()`. Clamps a
 * future timestamp (clock skew) to "just now".
 */
export function formatSavedAt(savedAtMs: number, nowMs: number): string {
  const sec = Math.floor(Math.max(0, nowMs - savedAtMs) / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? '' : 's'} ago`;
  const day = Math.floor(hr / 24);
  return `${day} day${day === 1 ? '' : 's'} ago`;
}

/** Thousands-grouped tick for display ("12480" → "12,480"). Pure. */
export function formatTick(tick: number): string {
  return tick.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Project a `SlotPreview` into its row view-model. `registry` is injectable
 * (defaults to the live `ERA_REGISTRY`) so the era-label / faction-display
 * derivation is testable against a mock registry. Anything absent from it falls
 * back to the raw id + a neutral color rather than throwing. A save that can't
 * be loaded gets no factions: another version may have stored them differently.
 */
export function slotRowModel(
  preview: SlotPreview,
  registry: readonly EraDefinition[] = ERA_REGISTRY,
): SlotRowModel {
  const era = registry.find((e) => e.id === preview.era);
  const factionDisplay = (id: FactionId): SlotFactionDisplay => {
    const f = era?.factions.find((ef) => ef.id === id);
    return {
      id,
      name: f?.name ?? id,
      color: f?.color ?? UNKNOWN_FACTION_COLOR,
      planetCount: preview.ownedPlanetCount[id] ?? 0,
    };
  };
  const available = preview.status === 'available';
  return {
    slotId: preview.slotId,
    kind: slotKind(preview.slotId),
    displayName: slotDisplayName(preview.slotId),
    eraId: preview.era,
    eraLabel: era?.label ?? preview.era,
    hostFactionId: preview.hostFactionId,
    factions: available
      ? [factionDisplay(preview.hostFactionId), factionDisplay(preview.guestFactionId)]
      : [],
    tick: preview.tick,
    savedAtMs: preview.savedAtMs,
    available,
    problem: preview.status === 'available' ? null : LOAD_ERROR_STRINGS[preview.status],
  };
}

/**
 * Click guard: a row that can't be loaded does NOT emit a select event. Routing
 * every load click through this keeps the "disabled never selects" rule a single,
 * Node-testable choke point.
 */
export function selectSlotRow(model: SlotRowModel, onSelect: (model: SlotRowModel) => void): void {
  if (!model.available) return;
  onSelect(model);
}

// The picker's two sections. `resume` = the reserved auto/quick slots (the
// "Continue" group); `manual` = hand-named saves. Both newest-first.
export type GroupedSlotRows = {
  readonly resume: readonly SlotRowModel[];
  readonly manual: readonly SlotRowModel[];
};

/**
 * Split + sort previews into the two rendered sections. Reserved (auto/quick)
 * slots go to `resume`, manual saves to `manual`; each is sorted by `savedAtMs`
 * descending (newest first) — the load-screen ordering, independent of the
 * `listSlots` slot-id sort. Pure + Node-testable.
 */
export function groupSlotRows(
  previews: readonly SlotPreview[],
  registry: readonly EraDefinition[] = ERA_REGISTRY,
): GroupedSlotRows {
  const rows = previews.map((p) => slotRowModel(p, registry));
  const newestFirst = (a: SlotRowModel, b: SlotRowModel): number => b.savedAtMs - a.savedAtMs;
  return {
    resume: rows.filter((r) => r.kind !== 'manual').sort(newestFirst),
    manual: rows.filter((r) => r.kind === 'manual').sort(newestFirst),
  };
}

// Which of the three views the picker shows. Pulled out of the component so the
// "empty state renders when there are no saves" branch is a pure, Node-testable
// decision rather than a DOM scrape (the `solid-js/html` render is
// coverage-exempt). `loading` is the `createResource` in-flight flag; once
// resolved, an empty/absent list ⇒ the empty state, otherwise the row list.
export type SlotListPhase = 'loading' | 'empty' | 'list';

export function slotListPhase(
  loading: boolean,
  previews: readonly SlotPreview[] | undefined,
): SlotListPhase {
  if (loading) return 'loading';
  return (previews ?? []).length === 0 ? 'empty' : 'list';
}

// -----------------------------------------------------------------------------
// Styling — consistent with EraPicker.ts / FactionPicker.ts / SaveMenu.ts.
// -----------------------------------------------------------------------------

const COLUMN_STYLE = ['display: flex', 'flex-direction: column', 'gap: 22px'].join('; ');
const SECTION_STYLE = ['display: flex', 'flex-direction: column', 'gap: 8px'].join('; ');

const SECTION_HEADER_STYLE = [
  'margin: 0',
  'font-size: 11px',
  'font-weight: 700',
  'text-transform: uppercase',
  'letter-spacing: 0.1em',
  'color: rgba(170, 190, 220, 0.6)',
].join('; ');

const LIST_STYLE = ['display: flex', 'flex-direction: column', 'gap: 8px'].join('; ');

// Accent stripe down the left edge marks a reserved (system) slot.
const KIND_ACCENT: Readonly<Record<SlotKind, string>> = {
  autosave: '#5ec6c0',
  quicksave: '#b9a4e8',
  manual: 'transparent',
};

function rowContainerStyle(model: SlotRowModel): string {
  const accent = KIND_ACCENT[model.kind];
  return [
    'display: flex',
    'align-items: stretch',
    'gap: 6px',
    'border-radius: 8px',
    `background: ${model.available ? 'rgba(20, 28, 44, 0.9)' : 'rgba(16, 20, 30, 0.6)'}`,
    `border: 1px solid ${model.available ? 'rgba(120, 160, 220, 0.4)' : 'rgba(120, 130, 150, 0.22)'}`,
    // Left accent stripe for reserved slots; manual saves are flush.
    `border-left: ${model.kind === 'manual' ? '1px' : '3px'} solid ${
      model.kind === 'manual'
        ? model.available
          ? 'rgba(120, 160, 220, 0.4)'
          : 'rgba(120, 130, 150, 0.22)'
        : accent
    }`,
    `opacity: ${model.available ? '1' : '0.6'}`,
    'overflow: hidden',
  ].join('; ');
}

function loadAreaStyle(available: boolean): string {
  return [
    'flex: 1 1 auto',
    'min-width: 0',
    'display: flex',
    'flex-direction: column',
    'gap: 6px',
    'text-align: left',
    'padding: 12px 14px',
    'font-family: inherit',
    'color: #e6f0ff',
    'background: transparent',
    'border: none',
    `cursor: ${available ? 'pointer' : 'not-allowed'}`,
  ].join('; ');
}

const HEAD_ROW_STYLE = [
  'display: flex',
  'justify-content: space-between',
  'align-items: baseline',
  'gap: 12px',
].join('; ');

const NAME_STYLE = [
  'font-size: 16px',
  'font-weight: 700',
  'letter-spacing: 0.01em',
  'color: #eef4ff',
  'white-space: nowrap',
  'overflow: hidden',
  'text-overflow: ellipsis',
].join('; ');

const TIME_STYLE = ['flex: 0 0 auto', 'font-size: 11px', 'color: rgba(200, 210, 224, 0.6)'].join(
  '; ',
);

const META_STYLE = ['font-size: 12px', 'color: rgba(200, 210, 224, 0.7)'].join('; ');

// Brighter than META_STYLE, because the row around it is dimmed.
const PROBLEM_STYLE = ['font-size: 12px', 'color: #ffffff'].join('; ');

const FACTION_ROW_STYLE = ['display: flex', 'flex-wrap: wrap', 'gap: 5px 14px'].join('; ');
const FACTION_CELL_STYLE = [
  'display: flex',
  'align-items: center',
  'gap: 7px',
  'font-size: 12px',
].join('; ');

function swatchStyle(color: string): string {
  return [
    'flex: 0 0 auto',
    'width: 11px',
    'height: 11px',
    'border-radius: 50%',
    `background: ${color}`,
    'border: 1px solid rgba(255, 255, 255, 0.25)',
  ].join('; ');
}

const PLANET_COUNT_STYLE = ['color: rgba(200, 210, 224, 0.7)'].join('; ');

// Actions rail down the right edge of a row (delete / confirm-delete).
const ACTIONS_STYLE = [
  'flex: 0 0 auto',
  'display: flex',
  'align-items: center',
  'gap: 6px',
  'padding: 0 10px 0 4px',
].join('; ');

// The single delete affordance, in its two states. Both carry the SAME
// `min-width` + centered text so arming (Delete → Confirm?) never changes the
// button's width — the row layout stays put, no second button appears. A text
// label (not an emoji glyph) keeps rendering consistent across platforms.
const DELETE_BUTTON_BASE = [
  'min-width: 84px',
  'padding: 6px 12px',
  'font-size: 12px',
  'font-family: inherit',
  'text-align: center',
  'border-radius: 6px',
  'cursor: pointer',
];

// Resting: a muted-danger ghost.
const DELETE_GHOST_STYLE = [
  ...DELETE_BUTTON_BASE,
  'color: rgba(226, 150, 140, 0.85)',
  'background: transparent',
  'border: 1px solid rgba(226, 120, 111, 0.35)',
].join('; ');

// Armed: filled red — clicking again deletes.
const DELETE_CONFIRM_STYLE = [
  ...DELETE_BUTTON_BASE,
  'color: #f0d6d2',
  'background: rgba(120, 36, 36, 0.9)',
  'border: 1px solid rgba(226, 120, 111, 0.6)',
].join('; ');

const EMPTY_WRAP_STYLE = [
  'display: flex',
  'flex-direction: column',
  'gap: 14px',
  'align-items: center',
].join('; ');

const EMPTY_TEXT_STYLE = ['margin: 0', 'font-size: 14px', 'color: rgba(200, 210, 224, 0.8)'].join(
  '; ',
);

const BUTTON_STYLE = [
  'min-width: 220px',
  'padding: 12px 18px',
  'font-size: 15px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

// -----------------------------------------------------------------------------
// View.
// -----------------------------------------------------------------------------

export type SlotPickerProps = {
  // Injectable for tests / manual smoke; defaults to the real idb-backed
  // `listSlots`. Tests pass an in-memory-store-backed loader so the picker
  // stays headless.
  readonly loadSlots?: () => Promise<readonly SlotPreview[]>;
  // Delete a slot. Defaults to the real idb-backed `deleteSlot`; tests inject a
  // spy. The picker refetches the list after a successful delete.
  readonly deleteSlot?: (slotId: SaveSlotId) => Promise<void>;
  // Emitted only by available rows. The Load flow advances to
  // `load/faction` carrying the row's era (fixed by the save) + saved host.
  readonly onSelect: (model: SlotRowModel) => void;
  // Empty-state button → `root`.
  readonly onEmptyBack: () => void;
};

// Per-row delete state shared with each rendered row. `armed` is the slot id
// awaiting confirmation (or null); `busy` guards against double-submits.
type DeleteState = {
  readonly armed: () => SaveSlotId | null;
  readonly busy: () => boolean;
  readonly arm: (slotId: SaveSlotId) => void;
  readonly confirm: (slotId: SaveSlotId) => void;
};

function FactionCell(faction: SlotFactionDisplay): JSX.Element {
  return html`
    <span style=${FACTION_CELL_STYLE}>
      <span style=${swatchStyle(faction.color)}></span>
      <span>${faction.name}</span>
      <span style=${PLANET_COUNT_STYLE}>${worldsHeld({ count: faction.planetCount })}</span>
    </span>
  ` as unknown as JSX.Element;
}

function SlotRow(
  model: SlotRowModel,
  onSelect: SlotPickerProps['onSelect'],
  del: DeleteState,
): JSX.Element {
  const armed = (): boolean => del.armed() === model.slotId;
  return html`
    <div data-testid=${slotRowTestId(model.slotId)} style=${rowContainerStyle(model)}>
      <button
        type="button"
        data-testid=${slotLoadTestId(model.slotId)}
        data-available=${String(model.available)}
        disabled=${!model.available}
        style=${loadAreaStyle(model.available)}
        onClick=${(): void => {
          if (!model.available) return;
          audioBus.emit('ui.menuButton', {});
          selectSlotRow(model, onSelect);
        }}
      >
        <span style=${HEAD_ROW_STYLE}>
          <span style=${NAME_STYLE}>${model.displayName}</span>
          <span style=${TIME_STYLE}>${formatSavedAt(model.savedAtMs, Date.now())}</span>
        </span>
        ${model.problem === null
          ? (html`
              <span style=${META_STYLE}>${model.eraLabel} · tick ${formatTick(model.tick)}</span>
              <span style=${FACTION_ROW_STYLE}> ${model.factions.map((f) => FactionCell(f))} </span>
            ` as unknown as JSX.Element)
          : (html`<span style=${PROBLEM_STYLE}>${model.problem}</span>` as unknown as JSX.Element)}
      </button>
      <div style=${ACTIONS_STYLE}>
        <button
          type="button"
          data-testid=${(): string =>
            armed() ? slotDeleteConfirmTestId(model.slotId) : slotDeleteTestId(model.slotId)}
          aria-label=${(): string =>
            armed() ? `Confirm delete ${model.displayName}` : `Delete save ${model.displayName}`}
          disabled=${(): boolean => del.busy()}
          onClick=${(): void => {
            if (armed()) del.confirm(model.slotId);
            else del.arm(model.slotId);
          }}
          style=${(): string => (armed() ? DELETE_CONFIRM_STYLE : DELETE_GHOST_STYLE)}
        >
          ${(): string => (armed() ? 'Confirm?' : 'Delete')}
        </button>
      </div>
    </div>
  ` as unknown as JSX.Element;
}

function Section(
  testId: string,
  label: string,
  rows: readonly SlotRowModel[],
  props: SlotPickerProps,
  del: DeleteState,
): JSX.Element | null {
  if (rows.length === 0) return null;
  return html`
    <div data-testid=${testId} style=${SECTION_STYLE}>
      <p style=${SECTION_HEADER_STYLE}>${label}</p>
      <div style=${LIST_STYLE}>${rows.map((row) => SlotRow(row, props.onSelect, del))}</div>
    </div>
  ` as unknown as JSX.Element;
}

export function SlotPicker(props: SlotPickerProps): JSX.Element {
  // Wrap the default so `listSlots` is always called with no args (the real
  // engine takes an optional `{ store }` — `createResource` would otherwise
  // hand its fetcher key in as that option).
  const loader = props.loadSlots ?? ((): Promise<readonly SlotPreview[]> => listSlots());
  const [previews, { refetch }] = createResource(loader);
  const del =
    props.deleteSlot ?? ((slotId: SaveSlotId): Promise<void> => defaultDeleteSlot(slotId));

  // `busy` guards a double-submit while the IDB delete is in flight; the list
  // refetches after so the row disappears.
  const [armed, setArmed] = createSignal<SaveSlotId | null>(null);
  const [busy, setBusy] = createSignal(false);
  // Single-button confirm: clicking "Delete" arms the row ("Confirm?"); a second
  // click deletes. There is NO Cancel button — an armed row that isn't confirmed
  // auto-reverts after a short window (and arming another row disarms the prior
  // one), so the action rail never grows a second button or changes width.
  let revertTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRevert = (): void => {
    if (revertTimer !== null) {
      clearTimeout(revertTimer);
      revertTimer = null;
    }
  };
  onCleanup(clearRevert);
  const deleteState: DeleteState = {
    armed,
    busy,
    arm: (slotId) => {
      audioBus.emit('ui.menuButton', {});
      setArmed(slotId);
      clearRevert();
      revertTimer = setTimeout(() => {
        setArmed(null);
        revertTimer = null;
      }, DELETE_CONFIRM_REVERT_MS);
    },
    confirm: (slotId) => {
      if (busy()) return;
      clearRevert();
      setBusy(true);
      audioBus.emit('ui.menuButton', {});
      void del(slotId)
        .catch((err: unknown) => {
          console.error('[slot-picker] deleteSlot failed', err);
        })
        .finally(() => {
          setArmed(null);
          setBusy(false);
          void refetch();
        });
    },
  };

  const body = (): JSX.Element => {
    const phase = slotListPhase(previews.loading, previews());
    if (phase === 'loading') {
      return html`<p data-testid=${SLOT_LOADING_TESTID} style=${EMPTY_TEXT_STYLE}>
        Loading saves…
      </p>` as unknown as JSX.Element;
    }
    if (phase === 'empty') {
      return html`
        <div data-testid=${SLOT_EMPTY_TESTID} style=${EMPTY_WRAP_STYLE}>
          <p style=${EMPTY_TEXT_STYLE}>${SLOT_EMPTY_TEXT}</p>
          <button
            type="button"
            data-testid=${SLOT_EMPTY_BACK_TESTID}
            style=${BUTTON_STYLE}
            onClick=${(): void => {
              audioBus.emit('ui.menuButton', {});
              props.onEmptyBack();
            }}
          >
            Back to menu
          </button>
        </div>
      ` as unknown as JSX.Element;
    }
    const grouped = groupSlotRows(previews() ?? []);
    return html`
      <div style=${COLUMN_STYLE}>
        ${Section(
          SLOT_SECTION_CONTINUE_TESTID,
          SLOT_SECTION_CONTINUE_LABEL,
          grouped.resume,
          props,
          deleteState,
        )}
        ${Section(
          SLOT_SECTION_SAVED_TESTID,
          SLOT_SECTION_SAVED_LABEL,
          grouped.manual,
          props,
          deleteState,
        )}
      </div>
    ` as unknown as JSX.Element;
  };

  return html`<div data-testid=${SLOT_PICKER_TESTID}>${body}</div>` as unknown as JSX.Element;
}
