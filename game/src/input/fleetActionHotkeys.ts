// Fleet-command hotkeys for the galaxy scene — the keyboard counterparts of the
// FleetPanel / PlanetPanel action buttons (docs/galaxy-commands.md).
//
// Bindings (all no-ops when their preconditions don't hold, like `B`):
//
//   | Key                | Action                                              |
//   |--------------------|-----------------------------------------------------|
//   | `G`                | Merge co-located selected fleets.                   |
//   | `D`                | Split the selected ship subset out of the (single)  |
//   |                    | selected fleet into a new fleet; falls back to a    |
//   |                    | deterministic 50/50 split when no ships are          |
//   |                    | sub-selected.                                       |
//   | `S`                | Split the (single) selected fleet in half.          |
//   | `Delete` / `Backspace` | Cancel movement / route for selected fleets.    |
//   | `F`                | Deploy the selected planet's garrison into a fleet. |
//
// These are NOT host-gated: fleet/garrison commands are per-player and the
// reducer authoritatively checks ownership. They ARE suppressed while an
// editable element is focused (`isEditableTarget`) or while a modal is open
// (`isInputBlocked`), so typing in the lobby room-id field or navigating the
// PauseMenu never fires a stray split/merge.
//
// Mirrors `timeControlHotkeys.ts`: a factory that attaches one `keydown`
// listener to `target` (default `window`) and returns an idempotent
// `dispose()`. Three-free + serialization-free so it unit-tests in jsdom with
// stubbed getters and a `submit` spy.
//
// Determinism: render-side (not in eslint's SIM_DIRS). Commands flow through
// the `submit*` helpers in `galaxyHandlers.ts`, which already sort ids.

import type {
  FactionId,
  Fleet,
  FleetId,
  GalaxyState,
  Planet,
  PlanetId,
  ShipInstanceId,
} from '@core/types';
import type { Selection } from '@galaxy/selectionStore';

import { isEditableTarget } from './editableTarget';
import {
  isCancelRouteDisabled,
  isFleetReorgDisabled,
  isGarrisonActionDisabled,
  multiMergeGroups,
  splitHalfTakeShipIds,
  submitCancelRoute,
  submitDeployGarrison,
  submitMergeFleets,
  submitSplitFleet,
  type GalaxyLocalCommand,
} from './galaxyHandlers';

export type FleetActionHotkeysOpts = {
  // Current UI selection (the same accessor the panels read).
  readonly getSelection: () => Selection;
  // Latest committed galaxy state.
  readonly getGalaxy: () => GalaxyState;
  // Planet lookup for the `F` (deploy garrison) ownership/garrison check.
  readonly getPlanet: (planetId: PlanetId) => Planet | undefined;
  // Per-ship sub-selection from the fleet panel (drives `D`). Empty set when
  // no individual ships are picked.
  readonly getSelectedShipIds: () => ReadonlySet<ShipInstanceId>;
  // Local faction id for ownership gating.
  readonly localFactionId: FactionId;
  // Mints a fresh, peer-prefixed fleet id for split / deploy.
  readonly mintFleetId: () => FleetId;
  // Submits a galaxy-scoped command (the host wires `Session.submit`).
  readonly submit: (cmd: GalaxyLocalCommand) => void;
  // Switch the UI selection to a freshly-created fleet. Wired by the host to
  // the selection store; called after `F` deploys a garrison so the player can
  // immediately issue orders to the new fleet without re-clicking it. Optional
  // (omit to leave the selection on the source planet).
  readonly selectFleet?: (fleetId: FleetId) => void;
  // Returns `true` to suppress all bindings (e.g. a modal is open). Default:
  // never blocked.
  readonly isInputBlocked?: () => boolean;
  // Test seam — defaults to `window`.
  readonly target?: Window | Document | HTMLElement;
};

export type FleetActionHotkeys = {
  dispose(): void;
};

// Resolve the selected fleet ids to live `Fleet` objects owned by the local
// faction. Filters out ids that no longer exist (reconciled away mid-frame)
// and cross-faction fleets (defensive — selection is normally single-owner).
function ownedSelectedFleets(
  sel: Selection,
  galaxy: GalaxyState,
  localFactionId: FactionId,
): readonly Fleet[] {
  if (sel.kind !== 'fleet') return [];
  const wanted = new Set<FleetId>(sel.fleetIds);
  return galaxy.fleets.filter((f) => wanted.has(f.id) && f.ownerFactionId === localFactionId);
}

export function createFleetActionHotkeys(opts: FleetActionHotkeysOpts): FleetActionHotkeys {
  const target = opts.target ?? window;
  const isBlocked = opts.isInputBlocked ?? ((): boolean => false);

  // `G` — merge every ≥2-fleet co-located group within the selection.
  function handleMerge(sel: Selection): boolean {
    const fleets = ownedSelectedFleets(sel, opts.getGalaxy(), opts.localFactionId);
    const groups = multiMergeGroups(fleets);
    if (groups.length === 0) return false;
    for (const group of groups) {
      submitMergeFleets({ fleetIds: group.fleetIds, submit: opts.submit });
    }
    return true;
  }

  // Shared single-fleet resolver for the split bindings: exactly one selected
  // fleet that the player owns AND that is docked (reorg precondition).
  function singleReorgFleet(sel: Selection): Fleet | null {
    if (sel.kind !== 'fleet' || sel.fleetIds.length !== 1) return null;
    const id = sel.fleetIds[0]!;
    const fleet = opts.getGalaxy().fleets.find((f) => f.id === id);
    if (fleet === undefined) return null;
    if (isFleetReorgDisabled(fleet, opts.localFactionId)) return null;
    return fleet;
  }

  // `D` — split the sub-selected ships into a new fleet, or fall back to a
  // 50/50 split when the sub-selection is empty or would empty the source.
  function handleSplit(sel: Selection): boolean {
    const fleet = singleReorgFleet(sel);
    if (fleet === null) return false;
    const fleetShipIds = new Set<ShipInstanceId>(fleet.ships.map((s) => s.id));
    const subset = [...opts.getSelectedShipIds()]
      .filter((id) => fleetShipIds.has(id))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    // A proper non-empty subset splits exactly those ships; anything else
    // (no sub-selection, or every ship picked — which would empty the source)
    // falls back to the deterministic half split.
    const takeShipIds =
      subset.length > 0 && subset.length < fleet.ships.length
        ? subset
        : splitHalfTakeShipIds(fleet);
    if (takeShipIds.length === 0) return false;
    submitSplitFleet({
      fleetId: fleet.id,
      takeShipIds,
      newFleetId: opts.mintFleetId(),
      submit: opts.submit,
    });
    return true;
  }

  // `S` — always the deterministic 50/50 split.
  function handleSplitHalf(sel: Selection): boolean {
    const fleet = singleReorgFleet(sel);
    if (fleet === null) return false;
    const takeShipIds = splitHalfTakeShipIds(fleet);
    if (takeShipIds.length === 0) return false;
    submitSplitFleet({
      fleetId: fleet.id,
      takeShipIds,
      newFleetId: opts.mintFleetId(),
      submit: opts.submit,
    });
    return true;
  }

  // `Delete` / `Backspace` — cancel route for the in-transit subset.
  function handleCancelRoute(sel: Selection): boolean {
    if (sel.kind !== 'fleet') return false;
    const galaxy = opts.getGalaxy();
    if (
      isCancelRouteDisabled({
        fleetIds: sel.fleetIds,
        galaxy,
        localFactionId: opts.localFactionId,
      })
    ) {
      return false;
    }
    submitCancelRoute({
      fleetIds: sel.fleetIds,
      galaxy,
      localFactionId: opts.localFactionId,
      submit: opts.submit,
    });
    return true;
  }

  // `F` — deploy the selected planet's garrison into a new fleet.
  function handleDeployGarrison(sel: Selection): boolean {
    if (sel.kind !== 'planet') return false;
    const planet = opts.getPlanet(sel.planetId);
    if (planet === undefined) return false;
    if (isGarrisonActionDisabled(planet, opts.localFactionId)) return false;
    const newFleetId = opts.mintFleetId();
    submitDeployGarrison({
      planetId: planet.id,
      newFleetId,
      submit: opts.submit,
    });
    // Switch the selection to the just-deployed fleet so the player can issue
    // orders straight away. The fleet doesn't exist in `galaxy` until the
    // command applies next tick, but the id is deterministic and the fleet
    // panel filters to live fleets, so selecting it now is safe.
    opts.selectFleet?.(newFleetId);
    return true;
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (isEditableTarget(e.target)) return;
    if (isBlocked()) return;
    const sel = opts.getSelection();
    let acted: boolean;
    switch (e.code) {
      case 'KeyG':
        acted = handleMerge(sel);
        break;
      case 'KeyD':
        acted = handleSplit(sel);
        break;
      case 'KeyS':
        acted = handleSplitHalf(sel);
        break;
      case 'Delete':
      case 'Backspace':
        acted = handleCancelRoute(sel);
        break;
      case 'KeyF':
        acted = handleDeployGarrison(sel);
        break;
      default:
        return;
    }
    // Only swallow the key when the binding actually did something, matching
    // the `B` build hotkey — an inert `S` over an in-transit fleet stays a
    // no-op rather than eating the keystroke.
    if (acted) e.preventDefault();
  };

  target.addEventListener('keydown', onKeyDown as EventListener);

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      target.removeEventListener('keydown', onKeyDown as EventListener);
    },
  };
}
