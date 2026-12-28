// Galaxy-scene keymap — composes every keyboard / wheel binding the galaxy
// view owns (docs/galaxy-commands.md).
//
// The active scene owns its keys, and switching from galaxy to battle swaps them.
// This module is the galaxy half. The host attaches one `createGalaxyKeymap`
// instance on entering GalaxyScene and calls `dispose()` on the way out; the battle
// scene attaches its own bindings (`createCameraKeymap` directly, so both scenes
// share the same controller feel).
//
// Bindings (galaxy-commands.md, Mouse and Keys):
//
//   | Key                | Action                                              |
//   |--------------------|-----------------------------------------------------|
//   | `Space`            | Toggle pause (host only). Composed via             |
//   |                    | `createTimeControlHotkeys`.                         |
//   | `,`                | Decrease speed: 4× → 2× → 1× → pause. Host only.   |
//   | `.`                | Increase speed: pause → 1× → 2× → 4×. Host only.   |
//   | `B`                | Open build picker on the selected planet. No-op    |
//   |                    | if selection isn't a planet OR planet not owned by |
//   |                    | the local faction.                                  |
//   | `Esc`              | Priority chain: close active modal → deselect →    |
//   |                    | open game menu. Pops one layer per press.           |
//   | arrows `←↑↓→`      | Galaxy camera pan (composed via `createCameraKeymap`).|
//   | `Wheel`            | Galaxy camera zoom (composed via `createCameraKeymap`).|
//   | `1`–`9`            | UNBOUND in v1 (reserved for v2 control groups).     |
//
// What this module does NOT own:
//   - RMB-on-planet → route fleets — `galaxyHandlers.ts`.
//   - Garrison deploy / scuttle — `PlanetPanel.ts` buttons (no hotkey).
//   - LMB selection / marquee — `marquee.ts`.
//   - Battle camera bindings — battle constructs its own `createCameraKeymap`.
//   - Camera state — the host's `PlanarCameraController` owns it; this module
//     forwards `pan` / `zoom` deltas via the dispatch object.
//
// Determinism note (galaxy-commands.md / src/core/README.md): this module is
// render-side and is not in eslint's `SIM_DIRS` list.
//
// Test seam: `target` defaults to `window` (matches `timeControlHotkeys` —
// the canvas isn't focusable by default and attaching keyboard there
// would silently drop key events). The `canvas` opt is used for the
// wheel listener so scrolling outside the game viewport doesn't zoom.

import type {
  FactionId,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  ShipInstanceId,
} from '@core/types';
import type { Selection } from '@galaxy/selectionStore';
import type { TimeControlMultiplier } from '@ui/timeControlBar';

import {
  createCameraKeymap,
  type CameraDispatch,
  type CameraKeymap,
  type CameraZoomAnchor,
  type PanKeySet,
} from './cameraKeymap';
import { isEditableTarget } from './editableTarget';
import { createFleetActionHotkeys, type FleetActionHotkeys } from './fleetActionHotkeys';
import type { GalaxyLocalCommand } from './galaxyHandlers';
import { createTimeControlHotkeys, type TimeControlHotkeys } from './timeControlHotkeys';

export type GalaxyKeymapTimeControlOpts = {
  // Reads the current multiplier — same accessor the time-control bar's
  // `state.multiplier()` returns.
  readonly getCurrent: () => TimeControlMultiplier;
  // Submits a `time-control` command with the chosen multiplier.
  // Wired to `Session.submit({ scope: { kind: 'galaxy' }, type:
  // 'time-control', payload: { mode } })` by main.ts.
  readonly dispatch: (next: TimeControlMultiplier) => void;
  // Host-only gate. Returns `true` to ignore the keypress; non-host
  // wiring passes `() => true` (or omits the whole `timeControl` opt to
  // skip listener attachment entirely). Default: never disabled.
  readonly disabled?: () => boolean;
  // Optional shared SPACE-resume target (see timeControlHotkeys `resumeTarget`).
  // Pass the same ref the battle-view hotkeys use so the resume speed survives
  // galaxy↔battle view switches.
  readonly resumeTarget?: { current: TimeControlMultiplier };
};

// Re-exported from `cameraKeymap` under the historical names so existing
// galaxy-side imports keep resolving.
export type GalaxyZoomAnchor = CameraZoomAnchor;
export type GalaxyCameraDispatch = CameraDispatch;

export type GalaxyKeymapCameraOpts = {
  // World-units per second pan speed at 1× shift.
  readonly panSpeed?: number;
  // Hold-shift multiplier on pan and wheel-zoom magnitudes.
  readonly shiftMultiplier?: number;
  // World-units per `WheelEvent.deltaY` unit.
  readonly zoomStep?: number;
  // Which keys pan. The galaxy scene passes `'arrows'` so the
  // WASD letters are free for fleet-command hotkeys. Defaults to `'wasd'`.
  readonly panKeySet?: PanKeySet;
  // Enable middle-mouse click-and-drag grab-pan.
  readonly enableDragPan?: boolean;
  // World-units of target shift per drag pixel (before per-zoom scaling).
  readonly dragPanFactor?: number;
  // Per-frame deltas. The host applies them to the camera.
  readonly dispatch: GalaxyCameraDispatch;
  // Test seam — defaults to `performance.now`.
  readonly now?: () => number;
};

// `G` / `D` / `S` / `Delete` / `F` fleet-command hotkeys
// (galaxy-commands.md). Omit to skip listener attachment (e.g. a
// spectator-only view). The callbacks mirror the FleetPanel / PlanetPanel
// button paths.
export type GalaxyKeymapFleetActionOpts = {
  readonly getGalaxy: () => GalaxyState;
  readonly getSelectedShipIds: () => ReadonlySet<ShipInstanceId>;
  readonly mintFleetId: () => FleetId;
  readonly submit: (cmd: GalaxyLocalCommand) => void;
  // Auto-select a freshly-deployed fleet (`F`). Wired to the selection store.
  readonly selectFleet?: (fleetId: FleetId) => void;
  // Suppress all fleet hotkeys while a modal is open. Default: never blocked.
  readonly isInputBlocked?: () => boolean;
};

export type GalaxyKeymapOpts = {
  // SPACE / `,` / `.` time-control hotkeys. Omit on non-host clients
  // so the listener never attaches.
  readonly timeControl?: GalaxyKeymapTimeControlOpts;
  // `B` — open build picker on the selected planet.
  readonly onOpenBuildPicker?: (planetId: PlanetId) => void;
  // ESC priority chain layer 1 — "close active modal." Returns `true` if a
  // modal was closed (so the keymap stops the chain there).
  readonly onCloseModal?: () => boolean;
  // ESC priority chain layer 3 — "open game menu." Called only when no
  // modal closed AND selection was already `{ kind: 'none' }`.
  readonly onOpenGameMenu?: () => void;
  // Selection access for `B` (planet check) + `Esc` (deselect step).
  readonly getSelection: () => Selection;
  // Lookup for the `B` ownership check.
  readonly getPlanet: (planetId: PlanetId) => Planet | undefined;
  // Local faction id for the `B` ownership check.
  readonly localFactionId: FactionId;
  // ESC priority chain layer 2 — "deselect."
  readonly clearSelection: () => void;
  // `G` / `D` / `S` / `Delete` / `F` fleet-command hotkeys. Omit to skip them.
  // Reuses `getSelection`, `getPlanet`, and `localFactionId` from this opts
  // object for selection / ownership gating.
  readonly fleetActions?: GalaxyKeymapFleetActionOpts;
  // Camera pan / zoom. Omit if the host wires camera bindings elsewhere.
  readonly camera?: GalaxyKeymapCameraOpts;
  // Test seam for keyboard listeners. Defaults to `window`. The mouse
  // wheel listener attaches to `canvas` if provided.
  readonly target?: Window | Document | HTMLElement;
  readonly canvas?: HTMLElement;
};

export type GalaxyKeymap = {
  // Per-render-frame integration for the composed camera keymap.
  // Idempotent on consecutive calls with no inputs. If `camera` opts
  // weren't provided this is a no-op.
  update(): void;
  // Idempotent. Detaches every listener this module attached.
  dispose(): void;
};

export function createGalaxyKeymap(opts: GalaxyKeymapOpts): GalaxyKeymap {
  const target = opts.target ?? window;
  const canvas = opts.canvas;

  // Compose time-control hotkeys when the host opts in.
  let timeControl: TimeControlHotkeys | null = null;
  if (opts.timeControl !== undefined) {
    timeControl = createTimeControlHotkeys({
      getCurrent: opts.timeControl.getCurrent,
      dispatch: opts.timeControl.dispatch,
      ...(opts.timeControl.disabled !== undefined ? { disabled: opts.timeControl.disabled } : {}),
      ...(opts.timeControl.resumeTarget !== undefined
        ? { resumeTarget: opts.timeControl.resumeTarget }
        : {}),
      target,
    });
  }

  // Compose the shared camera keymap (pan + wheel) when the host opts in.
  // Battle uses the same factory directly without the rest of this module.
  let cameraKeymap: CameraKeymap | null = null;
  if (opts.camera !== undefined) {
    cameraKeymap = createCameraKeymap({
      dispatch: opts.camera.dispatch,
      ...(opts.camera.panSpeed !== undefined ? { panSpeed: opts.camera.panSpeed } : {}),
      ...(opts.camera.shiftMultiplier !== undefined
        ? { shiftMultiplier: opts.camera.shiftMultiplier }
        : {}),
      ...(opts.camera.zoomStep !== undefined ? { zoomStep: opts.camera.zoomStep } : {}),
      ...(opts.camera.panKeySet !== undefined ? { panKeySet: opts.camera.panKeySet } : {}),
      ...(opts.camera.enableDragPan !== undefined
        ? { enableDragPan: opts.camera.enableDragPan }
        : {}),
      ...(opts.camera.dragPanFactor !== undefined
        ? { dragPanFactor: opts.camera.dragPanFactor }
        : {}),
      ...(opts.camera.now !== undefined ? { now: opts.camera.now } : {}),
      target,
      ...(canvas !== undefined ? { canvas } : {}),
    });
  }

  // Compose the fleet-command hotkeys (G / D / S / Delete / F) when the host
  // opts in. Shares this module's selection / planet / faction accessors.
  let fleetActions: FleetActionHotkeys | null = null;
  if (opts.fleetActions !== undefined) {
    fleetActions = createFleetActionHotkeys({
      getSelection: opts.getSelection,
      getGalaxy: opts.fleetActions.getGalaxy,
      getPlanet: opts.getPlanet,
      getSelectedShipIds: opts.fleetActions.getSelectedShipIds,
      localFactionId: opts.localFactionId,
      mintFleetId: opts.fleetActions.mintFleetId,
      submit: opts.fleetActions.submit,
      ...(opts.fleetActions.selectFleet !== undefined
        ? { selectFleet: opts.fleetActions.selectFleet }
        : {}),
      ...(opts.fleetActions.isInputBlocked !== undefined
        ? { isInputBlocked: opts.fleetActions.isInputBlocked }
        : {}),
      target,
    });
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.code === 'KeyB') {
      const sel = opts.getSelection();
      if (sel.kind !== 'planet') return;
      const planet = opts.getPlanet(sel.planetId);
      if (planet === undefined) return;
      if (planet.ownerId !== opts.localFactionId) return;
      e.preventDefault();
      opts.onOpenBuildPicker?.(planet.id);
      return;
    }

    if (e.code === 'Escape') {
      // Don't eat ESC when it's targeting an editable element. The textbox
      // owns ESC there (blur / clear); the galaxy keymap stays out of it —
      // no preventDefault, no chain. The galaxy scene has no text input in
      // v1, but the lobby (room-id field) and any future overlay do, and
      // this listener is on `window`.
      if (isEditableTarget(e.target)) return;
      // Priority chain: pop ONE layer per press (galaxy-commands.md,
      // Keys). The chain is short-circuit:
      //   1. Modal open → close it, stop.
      //   2. Selection non-empty → deselect, stop.
      //   3. Otherwise → open game menu (PauseMenu).
      const closed = opts.onCloseModal?.() ?? false;
      if (closed) {
        e.preventDefault();
        return;
      }
      const sel = opts.getSelection();
      if (sel.kind !== 'none') {
        e.preventDefault();
        opts.clearSelection();
        return;
      }
      e.preventDefault();
      opts.onOpenGameMenu?.();
      return;
    }
    // `1`-`9` and `R` are explicitly unbound (galaxy-commands.md); the
    // events fall through.
  };

  target.addEventListener('keydown', onKeyDown as EventListener);

  function update(): void {
    cameraKeymap?.update();
  }

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    target.removeEventListener('keydown', onKeyDown as EventListener);
    cameraKeymap?.dispose();
    cameraKeymap = null;
    timeControl?.dispose();
    timeControl = null;
    fleetActions?.dispose();
    fleetActions = null;
  }

  return { update, dispose };
}
