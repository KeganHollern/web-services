// Galaxy-scene LMB selection — single-click fleet / planet pick + marquee
// drag (docs/galaxy-commands.md).
//
// Decoupled from Three.js by design (mirrors `createGalaxyHandlers`): this
// module does not import `Raycaster` / `PerspectiveCamera`. The host
// (`main.ts` / GalaxyScene wiring) provides three callbacks that wrap
// whatever picking + projection strategy the renderer uses:
//
//   - `hitTestPlanet(x, y) → PlanetId | null`   (screen-space planet pick)
//   - `hitTestFleet(x, y)  → FleetId  | null`   (screen-space fleet pick)
//   - `getFleetIconCenter(fleetId) → {x, y}|null` (projected screen center)
//
// jsdom unit tests stub all three; production wiring routes them through
// the existing raycaster + camera-project paths in galaxy/scene.ts.
//
// Gesture summary (galaxy-commands.md, Mouse):
//
//   | Gesture                                   | Effect                          |
//   |-------------------------------------------|---------------------------------|
//   | LMB-up on planet (no drag, no shift)      | select planet                   |
//   | LMB-up on fleet icon (no drag, no shift)  | select fleet (single)           |
//   | LMB-down on empty + drag past threshold   | marquee → fleet selection       |
//   | LMB-up on empty (no drag, no shift)       | deselect ({ kind: 'none' })     |
//   | SHIFT + LMB-up on fleet icon (no drag)    | toggle fleet in/out of selection|
//   | SHIFT + LMB-down on empty + marquee       | ADD marqueed fleets to selection|
//   | SHIFT + LMB-up on empty (no drag)         | keep current selection (no-op)  |
//
// SHIFT multi-select: holding SHIFT turns fleet picks additive. A shifted fleet
// click toggles that one fleet; a shifted marquee unions its hits with the current
// fleet selection; a shifted empty click is a no-op so the player doesn't lose a
// multi-select by clicking past it. SHIFT on a planet pick is non-additive (planets
// have no multi-select in v1) and selects the planet normally. The merge math lives
// in `selectionStore` (`toggleFleetId` / `unionFleetIds`) so the
// ascending-`fleetIds` invariant is single-sourced; the handler reads the current
// selection via `getSelection`.
//
// Marquee selection rule:
//   - A fleet's icon CENTER falls inside the screen-space rectangle defined
//     by drag-start and drag-end. Edge intersections do NOT count.
//   - Planets are ignored even when the rectangle overlaps them.
//   - Cross-faction filter: only fleets owned by `localFactionId` are added.
//   - Output `fleetIds` are sorted ascending for downstream determinism.
//
// Drag threshold: 4 px (Manhattan distance). Below threshold the gesture
// resolves as a click on whatever was under the mouse-DOWN point — i.e.,
// click-on-empty deselects, click-on-planet selects, click-on-fleet selects
// the single fleet. The threshold lives in `MARQUEE_DRAG_THRESHOLD_PX` so
// tests can pin against the same constant the handler uses.
//
// Determinism: render-side (no entry in eslint's deterministic-paths list).
// Reads no wall-clock; the only mutation is calls into `setSelection`,
// which writes to the UI-local zustand store and never to `GalaxyState`.

import { audioBus } from '@audio/bus';
import type { Fleet, GalaxyState, FactionId, FleetId, PlanetId } from '@core/types';
import { fleetIdsOf, toggleFleetId, unionFleetIds, type Selection } from '@galaxy/selectionStore';

// galaxy-commands.md — drag threshold "e.g. 4 px". Pinned as a constant so
// the marquee tests can match the handler's behavior without leaking the
// literal across the test/prod boundary.
export const MARQUEE_DRAG_THRESHOLD_PX = 4;

// Screen-space point in client coordinates (the same coordinate space the
// browser's MouseEvent.clientX/Y reports — origin at the document viewport).
export type ScreenPoint = { readonly x: number; readonly y: number };

// Screen-space rectangle. Always normalized so `min.x <= max.x` and
// `min.y <= max.y`, regardless of which corner the drag started from.
export type ScreenRect = {
  readonly min: ScreenPoint;
  readonly max: ScreenPoint;
};

/**
 * Build a normalized `ScreenRect` from two screen points (drag start and
 * drag end). The corners can be in any order; the rect is always
 * left-top → right-bottom in canonical form so consumers can call
 * `pointInRect` without re-checking orientation.
 */
export function rectFromPoints(a: ScreenPoint, b: ScreenPoint): ScreenRect {
  return {
    min: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) },
    max: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) },
  };
}

/**
 * Strict point-in-rect test: edge contact does NOT count: only centers count,
 * so clustered fleets are predictable to pick apart. A fleet whose icon
 * center sits exactly on the rect's boundary is excluded — the player is
 * unambiguously pointing AT the icon, not BOXING it in.
 */
export function pointInRect(p: ScreenPoint, r: ScreenRect): boolean {
  return p.x > r.min.x && p.x < r.max.x && p.y > r.min.y && p.y < r.max.y;
}

/**
 * Pure marquee selection rule (galaxy-commands.md).
 *
 * For each fleet in `fleets`:
 *   - Skip if `ownerFactionId !== localFactionId` (cross-faction filter).
 *   - Skip if `getCenterFor(fleet)` returns null (icon not currently on
 *     screen — e.g. clipped by camera frustum, in transit through an
 *     unrendered region).
 *   - Skip if the center is on or outside the rect.
 *
 * The kept ids are returned sorted ascending so the resulting `Selection`
 * is reproducible regardless of `GalaxyState.fleets` iteration order.
 */
export function selectFleetsInsideRect(args: {
  readonly fleets: readonly Fleet[];
  readonly rect: ScreenRect;
  readonly localFactionId: FactionId;
  readonly getCenterFor: (fleet: Fleet) => ScreenPoint | null;
}): readonly FleetId[] {
  const { fleets, rect, localFactionId, getCenterFor } = args;
  const matched: FleetId[] = [];
  for (const fleet of fleets) {
    if (fleet.ownerFactionId !== localFactionId) continue;
    const center = getCenterFor(fleet);
    if (center === null) continue;
    if (!pointInRect(center, rect)) continue;
    matched.push(fleet.id);
  }
  matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return matched;
}

// -----------------------------------------------------------------------------
// Live handler
// -----------------------------------------------------------------------------

export type MarqueeHandlersOpts = {
  readonly hitTestPlanet: (clientX: number, clientY: number) => PlanetId | null;
  readonly hitTestFleet: (clientX: number, clientY: number) => FleetId | null;
  readonly getFleetIconCenter: (fleetId: FleetId) => ScreenPoint | null;
  readonly getGalaxy: () => GalaxyState;
  readonly localFactionId: FactionId;
  readonly setSelection: (next: Selection) => void;
  // Read the live selection so a SHIFT gesture can merge with it
  // (additive marquee, toggle-click). Optional — when omitted, SHIFT
  // gestures fall back to non-additive (replace) behavior, which keeps
  // existing tests + minimal wirings working without a selection source.
  readonly getSelection?: () => Selection;
  // Render-side overlay sink. The host hooks this to a DOM element that
  // draws the dashed selection rectangle. `null` means "no marquee active";
  // a non-null rect means "show the rectangle at these screen coords".
  // Optional — tests don't need to wire it.
  readonly onMarqueeRectChange?: (rect: ScreenRect | null) => void;
  readonly target?: Window | Document | HTMLElement;
  // Override the 4 px threshold for tests that want to exercise drag
  // behavior with synthetic event coordinates. Production wiring should
  // leave it at the default.
  readonly dragThresholdPx?: number;
};

export type MarqueeHandlers = {
  // Idempotent. Detaches the mouse listeners and clears any in-flight
  // marquee rect via `onMarqueeRectChange(null)`.
  dispose(): void;
};

type DragState = {
  readonly startedOn:
    | { readonly kind: 'planet'; readonly planetId: PlanetId }
    | { readonly kind: 'fleet'; readonly fleetId: FleetId }
    | { readonly kind: 'empty' };
  readonly startPoint: ScreenPoint;
  // Whether the pointer has moved past the drag threshold since mousedown.
  // Once true, we're in marquee mode (only meaningful when startedOn.kind
  // is 'empty'); once false→true, we never go back to false in the same
  // gesture (a player re-entering the threshold mid-drag still expects the
  // marquee box to track the cursor).
  pastThreshold: boolean;
  // Most recent client-space pointer position. Used by `mouseup` to derive
  // the final marquee rect without depending on whatever event fires last.
  currentPoint: ScreenPoint;
};

export function createMarqueeHandlers(opts: MarqueeHandlersOpts): MarqueeHandlers {
  const target = opts.target ?? document;
  const threshold = opts.dragThresholdPx ?? MARQUEE_DRAG_THRESHOLD_PX;
  let drag: DragState | null = null;

  function emitRectChange(rect: ScreenRect | null): void {
    if (opts.onMarqueeRectChange === undefined) return;
    opts.onMarqueeRectChange(rect);
  }

  const onMouseDown = (e: Event): void => {
    if (!(e instanceof MouseEvent)) return;
    if (e.button !== 0) return;
    // SHIFT is NOT bailed here anymore — a shifted LMB-down begins a
    // (possibly additive) gesture just like a plain one. Whether the
    // result is additive is decided at mouseup by the SHIFT state then,
    // so the player can press/release SHIFT mid-drag and the release
    // wins (standard RTS behavior).
    const planetId = opts.hitTestPlanet(e.clientX, e.clientY);
    const fleetId = planetId === null ? opts.hitTestFleet(e.clientX, e.clientY) : null;
    const startedOn: DragState['startedOn'] =
      planetId !== null
        ? { kind: 'planet', planetId }
        : fleetId !== null
          ? { kind: 'fleet', fleetId }
          : { kind: 'empty' };
    drag = {
      startedOn,
      startPoint: { x: e.clientX, y: e.clientY },
      pastThreshold: false,
      currentPoint: { x: e.clientX, y: e.clientY },
    };
  };

  const onMouseMove = (e: Event): void => {
    if (!(e instanceof MouseEvent)) return;
    if (drag === null) return;
    drag.currentPoint = { x: e.clientX, y: e.clientY };
    if (!drag.pastThreshold) {
      const dx = Math.abs(drag.currentPoint.x - drag.startPoint.x);
      const dy = Math.abs(drag.currentPoint.y - drag.startPoint.y);
      // Manhattan distance (max of dx, dy) is used for the threshold —
      // Euclidean would round-trip a 3+3 motion to 4.24 and surprise a
      // player who only moved 3 px in either direction.
      if (Math.max(dx, dy) >= threshold) {
        drag.pastThreshold = true;
      }
    }
    if (drag.pastThreshold && drag.startedOn.kind === 'empty') {
      emitRectChange(rectFromPoints(drag.startPoint, drag.currentPoint));
    }
  };

  const onMouseUp = (e: Event): void => {
    if (!(e instanceof MouseEvent)) return;
    if (e.button !== 0) return;
    const state = drag;
    drag = null;
    if (state === null) return;
    // Anchor the rect to the mouseup position so a release that arrives
    // without an intervening mousemove (rare but possible — e.g. the
    // pointer leaves the canvas, re-enters, and releases) still produces
    // a sensible drag-end. The threshold below also re-evaluates against
    // this final position so a release at exactly the threshold registers.
    const finalPoint: ScreenPoint = { x: e.clientX, y: e.clientY };
    if (!state.pastThreshold) {
      const dx = Math.abs(finalPoint.x - state.startPoint.x);
      const dy = Math.abs(finalPoint.y - state.startPoint.y);
      if (Math.max(dx, dy) >= threshold) {
        state.pastThreshold = true;
      }
    }
    state.currentPoint = finalPoint;
    // SHIFT at release makes fleet picks additive (toggle a click, union
    // a marquee). `getSelection` is the merge base; without it we fall
    // back to non-additive replace so the handler still works in minimal
    // wirings / older tests.
    const additive = e.shiftKey && opts.getSelection !== undefined;
    const currentFleetIds = (): readonly FleetId[] =>
      opts.getSelection === undefined ? [] : fleetIdsOf(opts.getSelection());

    if (state.pastThreshold && state.startedOn.kind === 'empty') {
      // Marquee finalize.
      const rect = rectFromPoints(state.startPoint, state.currentPoint);
      const galaxy = opts.getGalaxy();
      const marqueed = selectFleetsInsideRect({
        fleets: galaxy.fleets,
        rect,
        localFactionId: opts.localFactionId,
        getCenterFor: (fleet) => opts.getFleetIconCenter(fleet.id),
      });
      emitRectChange(null);
      if (additive) {
        // SHIFT-marquee → ADD to the current selection. An empty box
        // leaves the existing multi-select untouched (the player was
        // extending, not starting over) — no setSelection, no emit.
        if (marqueed.length === 0) return;
        const fleetIds = unionFleetIds(currentFleetIds(), marqueed);
        opts.setSelection({ kind: 'fleet', fleetIds });
        audioBus.emit('selection.fleet', { fleetIds });
        return;
      }
      // Empty marquee → deselect (like a click on empty space). A no-fleet
      // marquee is, in practice, a misclick-and-drag — clearing avoids the
      // surprising "marquee didn't change my old selection" feel.
      if (marqueed.length === 0) {
        opts.setSelection({ kind: 'none' });
        return;
      }
      opts.setSelection({ kind: 'fleet', fleetIds: marqueed });
      // Fire the selection ack at the UI seam (audio.md: selection
      // events emit immediately, never round-tripping through the sim).
      // One chime per emission regardless of `fleetIds.length` —
      // galaxySfx.ts collapses a 12-fleet marquee to a single play.
      audioBus.emit('selection.fleet', { fleetIds: marqueed });
      return;
    }

    // Either no drag past threshold, OR the drag started on a planet /
    // fleet (marquee is fleets-only on EMPTY space —
    // galaxy-commands.md). Resolve the gesture by what was under the
    // mouse-DOWN point.
    if (state.startedOn.kind === 'planet') {
      // Planets have no multi-select in v1 — SHIFT on a planet pick is a
      // plain planet select.
      opts.setSelection({ kind: 'planet', planetId: state.startedOn.planetId });
      // Same UI-seam emit as the marquee path. The audio router does
      // not branch on click-vs-marquee; selection.planet is fired
      // exactly once per planet-pick gesture.
      audioBus.emit('selection.planet', {
        planetId: state.startedOn.planetId,
      });
    } else if (state.startedOn.kind === 'fleet') {
      const fleetId = state.startedOn.fleetId;
      // SHIFT-click toggles the one fleet in/out of the current set;
      // plain click replaces with a singleton. Toggling out the last
      // fleet collapses to none (no ack — same as a deselect).
      const fleetIds = additive ? toggleFleetId(currentFleetIds(), fleetId) : [fleetId];
      if (fleetIds.length === 0) {
        opts.setSelection({ kind: 'none' });
      } else {
        opts.setSelection({ kind: 'fleet', fleetIds });
        audioBus.emit('selection.fleet', { fleetIds });
      }
    } else if (additive) {
      // SHIFT-click on empty space → preserve the current selection
      // (don't blow away a multi-select with a stray click).
    } else {
      opts.setSelection({ kind: 'none' });
      // No emit on deselect — the UI's panel-close (fired by the panel
      // mount when its selection becomes empty) covers the deselect cue.
    }
    emitRectChange(null);
  };

  target.addEventListener('mousedown', onMouseDown);
  target.addEventListener('mousemove', onMouseMove);
  target.addEventListener('mouseup', onMouseUp);

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      drag = null;
      target.removeEventListener('mousedown', onMouseDown);
      target.removeEventListener('mousemove', onMouseMove);
      target.removeEventListener('mouseup', onMouseUp);
      emitRectChange(null);
    },
  };
}
