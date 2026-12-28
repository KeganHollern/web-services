// In-game SAVE menu. A HUD overlay that lets the player save the current galaxy
// mid-play — the write half of the persistence loop. The READ half (loading a save)
// lives in the lobby's `SlotPicker` (lobby.md) after returning to the main menu;
// this panel has NO load button by design.
//
// Entry point: the player opens this overlay from the PauseMenu's "Save game"
// button (ESC → Save game). There is no dedicated save hotkey — saving lives
// behind one discoverable door. The overlay itself offers Quick Save (the
// reserved `'quicksave'` slot), a named new save, and overwrite-with-confirm.
//
// Source-of-truth docs:
//   - persistence.md (`saveGame` / `listSlots`; the reserved slots; user slots are
//     validated `[A-Za-z0-9 _-]`, ≤ 64 chars; the envelope with `activeBattles`).
//   - persistence.md, Saving by hand: quick save, new slot, overwrite with
//     confirmation.
//   - A save holds the state at the end of a tick. The active Session is paused
//     around the write so no tick commits between the snapshot read and the IDB
//     flush (a belt-and-suspenders guarantee: `saveGame` encodes synchronously, but
//     the pause makes the stable-snapshot intent explicit and SP-correct).
//
// Scope split (do NOT widen here):
//   - The LOAD flow is the lobby `SlotPicker`. This panel only writes.
//   - The live battle-world → `SavedBattle[]` projection
//     (persistence/battleCodec.ts). This menu takes `getActiveBattles` as an
//     injected getter (defaulting to none) and just forwards its result to
//     `saveGame` — it never reaches into a miniplex world itself.
//   - The autosave subscriber is elsewhere (persistence/autosave.ts).
//
// Quick save vs autosave: the Quick Save button writes the reserved
// `'quicksave'` slot; the autosave subscriber writes the reserved `'autosave'` slot.
// They never collide, and neither id is a legal user slot name (validated below).
//
// Why `solid-js/html` (not JSX), and why `.ts` not `.tsx`: identical rationale
// to PauseMenu.ts / GameOverScreen.ts — the project has no `vite-plugin-solid`
// / JSX tsconfig, so components use the `solid-js/html` tagged-template API. Per
// docs/deployment.md `src/ui/**` is coverage-exempt: under Vitest
// `solid-js/html` resolves to the SSR stub, so the *rendering* is verified by manual
// `?scene=galaxy` smoke. The Node-testable surface is the pure `validateSlotName`
// helper and the `createSaveMenuState` seam (open/close, quick save, new-slot +
// overwrite-confirm, pause-around-write, slot refresh).

import type { Accessor, JSX } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';
import type { Emitter } from 'mitt';

import { audioBus, type AudioEvents } from '@audio/bus';
import { ERA_REGISTRY } from '@core/eras';
import type { FactionId, GalaxyState } from '@core/types';
import { listSlots as defaultListSlots, saveGame as defaultSaveGame } from '@persistence/db';
import {
  RESERVED_QUICKSAVE_SLOT,
  RESERVED_SLOT_IDS,
  type SavedBattle,
  type SaveSlotId,
  type SlotPreview,
} from '@persistence/index';

// Test ids — exported so manual smoke + any future harness can grep for the
// exact selectors (mirrors `PAUSE_MENU_*` / `GAME_OVER_*`).
export const SAVE_MENU_TESTID = 'save-menu';
export const SAVE_MENU_CLOSE_TESTID = 'save-menu-close';
export const SAVE_MENU_QUICKSAVE_TESTID = 'save-menu-quicksave';
export const SAVE_MENU_NEW_INPUT_TESTID = 'save-menu-new-input';
export const SAVE_MENU_NEW_SAVE_TESTID = 'save-menu-new-save';
export const SAVE_MENU_STATUS_TESTID = 'save-menu-status';
export const SAVE_MENU_EMPTY_TESTID = 'save-menu-empty';
// Per-slot row + overwrite affordances: prefix + slot id.
export const saveSlotRowTestId = (slotId: SaveSlotId): string => `save-menu-slot-${slotId}`;
export const saveSlotOverwriteTestId = (slotId: SaveSlotId): string =>
  `save-menu-overwrite-${slotId}`;
export const SAVE_MENU_OVERWRITE_CONFIRM_TESTID = 'save-menu-overwrite-confirm';
export const SAVE_MENU_OVERWRITE_CANCEL_TESTID = 'save-menu-overwrite-cancel';

// `panelId` tag for the open / close audio cues (audio.md).
export const SAVE_MENU_PANEL_ID = 'save-menu';

// persistence.md — user slot names are non-empty, ≤ 64 chars, charset
// `[A-Za-z0-9 _-]`. Exported so the test pins the exact bound.
export const MAX_SLOT_NAME_LENGTH = 64;
const SLOT_NAME_CHARSET = /^[A-Za-z0-9 _-]+$/;

// -----------------------------------------------------------------------------
// Slot-name validation — pure, Node-testable. THE single validation site
// (persistence.md, Slots); the persistence layer trusts validated input.
// -----------------------------------------------------------------------------

export type SlotNameValidation =
  | { readonly ok: true; readonly slotId: SaveSlotId }
  | { readonly ok: false; readonly reason: string };

/**
 * Validate a user-typed save name into a `SaveSlotId` (persistence.md). Trims
 * surrounding whitespace, enforces the length + charset rules, and rejects
 * the reserved ids (`'autosave'`, `'quicksave'`) so a manual save can never
 * clobber the event-driven autosave or shadow the Quick Save slot.
 */
export function validateSlotName(raw: string): SlotNameValidation {
  const name = raw.trim();
  if (name.length === 0) {
    return { ok: false, reason: 'Enter a name for the save.' };
  }
  if (name.length > MAX_SLOT_NAME_LENGTH) {
    return { ok: false, reason: `Name must be ${MAX_SLOT_NAME_LENGTH} characters or fewer.` };
  }
  if (!SLOT_NAME_CHARSET.test(name)) {
    return { ok: false, reason: 'Use only letters, numbers, spaces, _ or -.' };
  }
  if (RESERVED_SLOT_IDS.includes(name)) {
    return { ok: false, reason: `"${name}" is reserved. Choose another name.` };
  }
  return { ok: true, slotId: name };
}

// -----------------------------------------------------------------------------
// Relative "saved …" label — pure, Node-testable. Mirrors the lobby
// SlotPicker's formatter so the save + load surfaces read identically
// (persistence.md — `savedAtMs` is display-only). Clamps clock skew to "just
// now".
// -----------------------------------------------------------------------------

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

// -----------------------------------------------------------------------------
// State seam — open / close + quick save + new-slot + overwrite-confirm +
// pause-around-write + slot refresh. Node-testable (no `solid-js/web`).
// -----------------------------------------------------------------------------

// Outcome of the most recent save attempt, surfaced as the panel's status line.
export type SaveStatus =
  | { readonly kind: 'success'; readonly slotId: SaveSlotId; readonly message: string }
  | { readonly kind: 'error'; readonly message: string };

// The persistence write the panel drives. Matches `@persistence/db`'s
// `saveGame` (minus the optional opts) so production needs no plumbing; tests
// inject a spy.
export type SaveGameFn = (
  slot: SaveSlotId,
  state: GalaxyState,
  activeBattles: readonly SavedBattle[],
  hostFactionId: FactionId,
) => Promise<void>;

export type CreateSaveMenuStateOptions = {
  // Read LAZILY at write time so the save captures the latest committed galaxy
  // (the same lazy-snapshot discipline as the autosave subscriber).
  readonly getGalaxy: () => GalaxyState;
  // The host's faction id, stamped into the envelope (persistence.md /
  // lobby.md — defaults the lobby Load flow's FactionPicker).
  readonly hostFactionId: FactionId;
  // Active battle snapshots to persist alongside the galaxy
  // (persistence.md). Read lazily at write time. Defaults to none, for
  // tests.
  readonly getActiveBattles?: () => readonly SavedBattle[];
  // The persistence write. Defaults to `@persistence/db`'s real idb-backed
  // `saveGame`.
  readonly saveGame?: SaveGameFn;
  // The cheap-path slot listing (persistence.md). Defaults to the real
  // idb-backed `listSlots` so the player sees their actual saves to overwrite.
  readonly listSlots?: () => Promise<readonly SlotPreview[]>;
  // Session soft-pause hook — wired to `Session.setPaused`. Called `true`
  // immediately before the snapshot read and `false` after the write resolves,
  // so no tick commits across the write (sessions.md). Honored only in the
  // no-remote-peer SP topology (the Scheduler no-ops it in MP, where the save
  // simply rides the live snapshot — `saveGame` encodes synchronously). Omit
  // in a test or a pre-Session mount.
  readonly setPaused?: (paused: boolean) => void;
  // Whether the Session is ALREADY paused (e.g. the PauseMenu is open). When
  // true the write does NOT toggle pause — so quick-saving while paused via the
  // PauseMenu can't accidentally resume the game underneath it. Defaults to
  // "never already paused".
  readonly isPaused?: () => boolean;
  // Audio bus for the panel open / close + button cues (audio.md).
  // Defaults to the module singleton; tests inject a fresh emitter.
  readonly bus?: Emitter<AudioEvents>;
};

export type SaveMenuState = {
  // Whether the overlay is visible. The view shows / hides off this.
  readonly open: Accessor<boolean>;
  // User-overwritable slots (reserved `'autosave'` / `'quicksave'` filtered
  // out — those are not hand-overwritable here), sorted by slot id. This is
  // the "what would I overwrite" list.
  readonly slots: Accessor<readonly SlotPreview[]>;
  // The reserved quicksave slot's preview, surfaced next to the Quick Save
  // button so the player sees when they last quick-saved. `null` until one
  // exists.
  readonly quicksave: Accessor<SlotPreview | null>;
  // True while a write is in flight — the view disables the save affordances.
  readonly saving: Accessor<boolean>;
  // The outcome of the latest save attempt, or `null` before any.
  readonly status: Accessor<SaveStatus | null>;
  // The slot awaiting an overwrite confirmation, or `null`. Set by clicking a
  // slot's "Overwrite" (or by typing an existing name into New Save).
  readonly pendingOverwrite: Accessor<SaveSlotId | null>;

  // Open the menu (and refresh the slot list). Idempotent.
  openMenu(): void;
  // Close the menu (clears any armed overwrite confirmation). Idempotent.
  closeMenu(): void;
  toggle(): void;

  // Re-read the slot list from persistence. Awaitable so a test can assert the
  // post-write list.
  refreshSlots(): Promise<void>;
  // Quick Save — writes the reserved `'quicksave'` slot. Exposed on the state
  // seam so the overlay's Quick Save button (and tests) can drive it directly.
  quickSave(): Promise<void>;
  // Save under a user-typed name. Validates (persistence.md); a name that
  // collides with an existing slot arms the overwrite confirmation instead of
  // writing blind.
  saveNewSlot(name: string): Promise<void>;
  // Arm the overwrite confirmation for an existing slot.
  requestOverwrite(slotId: SaveSlotId): void;
  // Commit the armed overwrite (no-op if none armed).
  confirmOverwrite(): Promise<void>;
  // Dismiss the armed overwrite without writing.
  cancelOverwrite(): void;
};

export function createSaveMenuState(options: CreateSaveMenuStateOptions): SaveMenuState {
  const {
    getGalaxy,
    hostFactionId,
    getActiveBattles,
    saveGame = defaultSaveGame,
    listSlots = defaultListSlots,
    setPaused,
    isPaused,
    bus = audioBus,
  } = options;

  const [open, setOpen] = createSignal(false);
  const [slots, setSlots] = createSignal<readonly SlotPreview[]>([]);
  const [quicksave, setQuicksave] = createSignal<SlotPreview | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [status, setStatus] = createSignal<SaveStatus | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = createSignal<SaveSlotId | null>(null);

  const refreshSlots = async (): Promise<void> => {
    const all = await listSlots();
    // Reserved slots are not hand-overwritable rows; surface quicksave on its
    // own button. `listSlots` already returns slot-id-sorted, so the filtered
    // view stays sorted (deterministic order, no Map-iteration assumptions).
    setSlots(all.filter((s) => !RESERVED_SLOT_IDS.includes(s.slotId)));
    setQuicksave(all.find((s) => s.slotId === RESERVED_QUICKSAVE_SLOT) ?? null);
  };

  // THE single write choke point. Pauses the Session around the snapshot read +
  // IDB flush so no tick commits across it (only when not already paused —
  // `isPaused`), records the typed status, and refreshes the slot list.
  const performSave = async (slot: SaveSlotId): Promise<void> => {
    if (saving()) return; // re-entrancy guard — one write at a time
    setSaving(true);
    setStatus(null);
    const alreadyPaused = isPaused?.() ?? false;
    if (!alreadyPaused) setPaused?.(true);
    // Snapshot AFTER pausing so the captured state is the frozen one.
    const galaxy = getGalaxy();
    const activeBattles = getActiveBattles?.() ?? [];
    try {
      await saveGame(slot, galaxy, activeBattles, hostFactionId);
      setStatus({ kind: 'success', slotId: slot, message: `Saved to "${slot}".` });
      bus.emit('ui.button', {});
    } catch (err) {
      setStatus({ kind: 'error', message: `Save to "${slot}" failed.` });
      console.error('[save-menu] saveGame failed', err);
    } finally {
      if (!alreadyPaused) setPaused?.(false);
      setSaving(false);
      await refreshSlots();
    }
  };

  const openMenu = (): void => {
    if (open()) return;
    setOpen(true);
    setStatus(null);
    bus.emit('ui.panel.open', { panelId: SAVE_MENU_PANEL_ID });
    void refreshSlots();
  };

  const closeMenu = (): void => {
    if (!open()) return;
    setOpen(false);
    setPendingOverwrite(null);
    bus.emit('ui.panel.close', { panelId: SAVE_MENU_PANEL_ID });
  };

  const toggle = (): void => {
    if (open()) closeMenu();
    else openMenu();
  };

  const quickSave = (): Promise<void> => performSave(RESERVED_QUICKSAVE_SLOT);

  const saveNewSlot = async (name: string): Promise<void> => {
    const validation = validateSlotName(name);
    if (!validation.ok) {
      setStatus({ kind: 'error', message: validation.reason });
      return;
    }
    // A name that already exists is an overwrite — arm the confirmation rather
    // than writing blind.
    if (slots().some((s) => s.slotId === validation.slotId)) {
      requestOverwrite(validation.slotId);
      return;
    }
    await performSave(validation.slotId);
  };

  const requestOverwrite = (slotId: SaveSlotId): void => {
    setPendingOverwrite(slotId);
  };

  const confirmOverwrite = async (): Promise<void> => {
    const slot = pendingOverwrite();
    if (slot === null) return;
    setPendingOverwrite(null);
    await performSave(slot);
  };

  const cancelOverwrite = (): void => {
    setPendingOverwrite(null);
  };

  return {
    open,
    slots,
    quicksave,
    saving,
    status,
    pendingOverwrite,
    openMenu,
    closeMenu,
    toggle,
    refreshSlots,
    quickSave,
    saveNewSlot,
    requestOverwrite,
    confirmOverwrite,
    cancelOverwrite,
  };
}

// -----------------------------------------------------------------------------
// Styling — inline, parity with PauseMenu.ts / GameOverScreen.ts.
// -----------------------------------------------------------------------------

function overlayStyle(visible: boolean): string {
  return [
    'position: fixed',
    'inset: 0',
    // Below the GameOverScreen (z 1000) so an ended game always wins; above the
    // PauseMenu (z 900) and every HUD panel (z 50).
    'z-index: 910',
    `display: ${visible ? 'flex' : 'none'}`,
    'align-items: center',
    'justify-content: center',
    `pointer-events: ${visible ? 'auto' : 'none'}`,
    'background: rgba(4, 6, 12, 0.7)',
    'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  ].join('; ');
}

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'gap: 14px',
  'width: 420px',
  // /var(--ui-scale): viewport units are scaled by the HUD's `zoom` (see
  // ui/uiScale.ts), so divide the cap back out to keep it screen-true.
  'max-height: calc(80vh / var(--ui-scale, 1))',
  'overflow-y: auto',
  'padding: 24px 28px',
  'background: rgba(12, 16, 26, 0.94)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
  'color: #e6f0ff',
].join('; ');

const HEADER_ROW_STYLE = [
  'display: flex',
  'align-items: baseline',
  'justify-content: space-between',
].join('; ');

const TITLE_STYLE = [
  'margin: 0',
  'font-size: 20px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'color: #c8d2e0',
].join('; ');

const SECTION_LABEL_STYLE = [
  'margin: 6px 0 2px',
  'font-size: 11px',
  'text-transform: uppercase',
  'letter-spacing: 0.08em',
  'opacity: 0.6',
].join('; ');

const ROW_STYLE = ['display: flex', 'align-items: center', 'gap: 10px'].join('; ');

const BUTTON_STYLE = [
  'padding: 9px 16px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
  'flex: 0 0 auto',
].join('; ');

const PRIMARY_BUTTON_STYLE = [
  'padding: 9px 16px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #04121f',
  'background: #7fb4ff',
  'border: 1px solid #7fb4ff',
  'border-radius: 6px',
  'cursor: pointer',
  'font-weight: 600',
  'flex: 0 0 auto',
].join('; ');

const CLOSE_BUTTON_STYLE = [
  'padding: 4px 10px',
  'font-size: 14px',
  'font-family: inherit',
  'color: #c8d2e0',
  'background: transparent',
  'border: 1px solid rgba(120, 160, 220, 0.35)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

const INPUT_STYLE = [
  'flex: 1 1 auto',
  'min-width: 0',
  'padding: 8px 10px',
  'font-size: 13px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(6, 10, 18, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.4)',
  'border-radius: 6px',
].join('; ');

const QUICKSAVE_META_STYLE = ['font-size: 11px', 'color: rgba(200, 210, 224, 0.6)'].join('; ');

const SLOT_LIST_STYLE = [
  'list-style: none',
  'margin: 0',
  'padding: 0',
  'display: flex',
  'flex-direction: column',
  'gap: 6px',
].join('; ');

const SLOT_ROW_STYLE = [
  'display: flex',
  'align-items: center',
  'gap: 10px',
  'padding: 8px 10px',
  'background: rgba(20, 28, 44, 0.7)',
  'border: 1px solid rgba(120, 160, 220, 0.25)',
  'border-radius: 6px',
].join('; ');

const SLOT_BODY_STYLE = ['flex: 1 1 auto', 'min-width: 0'].join('; ');
const SLOT_NAME_STYLE = ['font-size: 13px', 'color: #e6f0ff'].join('; ');
const SLOT_META_STYLE = [
  'font-size: 10px',
  'color: rgba(200, 210, 224, 0.55)',
  'font-variant-numeric: tabular-nums',
].join('; ');

const EMPTY_STYLE = [
  'margin: 2px 0',
  'padding: 8px 10px',
  'font-size: 12px',
  'font-style: italic',
  'color: rgba(180, 200, 230, 0.5)',
].join('; ');

function statusStyle(kind: SaveStatus['kind']): string {
  return [
    'margin: 0',
    'font-size: 12px',
    `color: ${kind === 'error' ? '#e2786f' : '#7fd49a'}`,
  ].join('; ');
}

// -----------------------------------------------------------------------------
// View + mount.
// -----------------------------------------------------------------------------

export type SaveMenuProps = {
  readonly state: SaveMenuState;
};

function eraLabel(eraId: string): string {
  return ERA_REGISTRY.find((e) => e.id === eraId)?.label ?? eraId;
}

function slotSummary(preview: SlotPreview): string {
  return preview.status === 'available'
    ? `${eraLabel(preview.era)} · tick ${preview.tick}`
    : "can't be loaded in this version";
}

function SlotRow(props: SaveMenuProps, preview: SlotPreview): JSX.Element {
  const { state } = props;
  const armed = (): boolean => state.pendingOverwrite() === preview.slotId;
  return html`
    <li data-testid=${saveSlotRowTestId(preview.slotId)} style=${SLOT_ROW_STYLE}>
      <span style=${SLOT_BODY_STYLE}>
        <span style=${SLOT_NAME_STYLE}>${preview.slotId}</span>
        <span style=${SLOT_META_STYLE}>
          ${' '}${slotSummary(preview)} · ${formatSavedAt(preview.savedAtMs, Date.now())}
        </span>
      </span>
      ${(): JSX.Element =>
        armed()
          ? (html`
              <span style=${ROW_STYLE}>
                <button
                  type="button"
                  data-testid=${SAVE_MENU_OVERWRITE_CONFIRM_TESTID}
                  disabled=${(): boolean => state.saving()}
                  onClick=${(): void => {
                    void state.confirmOverwrite();
                  }}
                  style=${PRIMARY_BUTTON_STYLE}
                >
                  Overwrite
                </button>
                <button
                  type="button"
                  data-testid=${SAVE_MENU_OVERWRITE_CANCEL_TESTID}
                  onClick=${(): void => state.cancelOverwrite()}
                  style=${BUTTON_STYLE}
                >
                  Cancel
                </button>
              </span>
            ` as unknown as JSX.Element)
          : (html`
              <button
                type="button"
                data-testid=${saveSlotOverwriteTestId(preview.slotId)}
                disabled=${(): boolean => state.saving()}
                onClick=${(): void => state.requestOverwrite(preview.slotId)}
                style=${BUTTON_STYLE}
              >
                Overwrite
              </button>
            ` as unknown as JSX.Element)}
    </li>
  ` as unknown as JSX.Element;
}

function SaveMenuView(props: SaveMenuProps): JSX.Element {
  const { state } = props;
  const [draft, setDraft] = createSignal('');

  const onNewSave = (): void => {
    void state.saveNewSlot(draft());
  };

  return html`
    <div
      data-testid=${SAVE_MENU_TESTID}
      role="dialog"
      aria-modal="true"
      aria-label="Save game"
      style=${(): string => overlayStyle(state.open())}
    >
      <div style=${CARD_STYLE}>
        <div style=${HEADER_ROW_STYLE}>
          <h2 style=${TITLE_STYLE}>Save Game</h2>
          <button
            type="button"
            data-testid=${SAVE_MENU_CLOSE_TESTID}
            aria-label="Close"
            onClick=${(): void => state.closeMenu()}
            style=${CLOSE_BUTTON_STYLE}
          >
            ✕
          </button>
        </div>

        <p style=${SECTION_LABEL_STYLE}>Quick save</p>
        <div style=${ROW_STYLE}>
          <button
            type="button"
            data-testid=${SAVE_MENU_QUICKSAVE_TESTID}
            disabled=${(): boolean => state.saving()}
            onClick=${(): void => {
              void state.quickSave();
            }}
            style=${PRIMARY_BUTTON_STYLE}
          >
            Quick Save
          </button>
          <span style=${QUICKSAVE_META_STYLE}>
            ${(): string => {
              const qs = state.quicksave();
              return qs === null
                ? 'No quick save yet'
                : `last: ${formatSavedAt(qs.savedAtMs, Date.now())}`;
            }}
          </span>
        </div>

        <p style=${SECTION_LABEL_STYLE}>New save</p>
        <div style=${ROW_STYLE}>
          <input
            type="text"
            data-testid=${SAVE_MENU_NEW_INPUT_TESTID}
            placeholder="Save name…"
            maxlength=${String(MAX_SLOT_NAME_LENGTH)}
            value=${(): string => draft()}
            onInput=${(e: Event): void => {
              setDraft((e.currentTarget as HTMLInputElement).value);
            }}
            onKeyDown=${(e: KeyboardEvent): void => {
              if (e.key === 'Enter') onNewSave();
            }}
            style=${INPUT_STYLE}
          />
          <button
            type="button"
            data-testid=${SAVE_MENU_NEW_SAVE_TESTID}
            disabled=${(): boolean => state.saving()}
            onClick=${onNewSave}
            style=${PRIMARY_BUTTON_STYLE}
          >
            Save
          </button>
        </div>

        <p style=${SECTION_LABEL_STYLE}>Overwrite a save</p>
        ${(): JSX.Element => {
          const list = state.slots();
          if (list.length === 0) {
            return html`<p data-testid=${SAVE_MENU_EMPTY_TESTID} style=${EMPTY_STYLE}>
              No manual saves yet.
            </p>` as unknown as JSX.Element;
          }
          return html`
            <ul style=${SLOT_LIST_STYLE} role="list">
              ${list.map((preview) => SlotRow(props, preview))}
            </ul>
          ` as unknown as JSX.Element;
        }}
        ${(): JSX.Element | null => {
          const s = state.status();
          if (s === null) return null;
          return html`<p
            data-testid=${SAVE_MENU_STATUS_TESTID}
            data-kind=${s.kind}
            style=${statusStyle(s.kind)}
          >
            ${s.message}
          </p>` as unknown as JSX.Element;
        }}
      </div>
    </div>
  ` as unknown as JSX.Element;
}

export type MountedSaveMenu = {
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountSaveMenu(root: HTMLElement, props: SaveMenuProps): MountedSaveMenu {
  const disposeFn = render(() => SaveMenuView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
