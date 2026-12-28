// Lobby route model + navigation store (lobby.md).
//
// This is the pure, DOM-free core of the lobby: the route discriminated
// union (one variant per node in the flow tree, carrying exactly the state
// that node needs), and the navigation store that owns the route signal.
// `LobbyRoot` (the Solid component) reads from this store and nothing else.
//
// Why a route *stack* rather than a single route signal:
//   Going back keeps the earlier choices, so the player can change one
//   decision without repeating all of them. A stack gives that for free:
//   forward navigation pushes a frame that carries the accumulated state;
//   `back()` pops, and every frame below it keeps its carried data. Walking
//   Era → Faction → Mode and then backing up to Faction lands on a frame that
//   still knows the chosen `eraId`. Every way back leads to the parent that
//   pushed the screen, so a single generic `back()` covers them all. What
//   else has to happen on the way back (closing the room, disconnecting) is
//   up to the MP screens.
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM — this
// module is Node-testable on its own (the route transitions + back-preserves-
// state tests live in __tests__/lobby.test.ts).

import { createSignal, type Accessor } from 'solid-js';

import type { EraId, FactionId } from '@core/types';

// The lobby → `Session` bootstrap contract lives in `@lobby/types` (the
// Node-pure boot module) so `bootstrapSession` can consume it without
// reaching through this Solid/DOM layer. Re-exported here for the screens.
export type { LobbyResult, SaveSlotId } from '@lobby/types';
import type { LobbyResult, SaveSlotId } from '@lobby/types';

// -----------------------------------------------------------------------------
// Route union — one variant per screen (lobby.md, Screens).
// -----------------------------------------------------------------------------

// Each variant carries what has been chosen so far. Forward transitions
// accumulate state down the tree; `back()` (pop) reveals the parent frame
// with its carried state intact.
export type LobbyRoute =
  | { readonly kind: 'root' }
  // Pre-game settings. A leaf pushed from `root`; carries no state and
  // pops straight back to `root`.
  | { readonly kind: 'settings' }
  // Who made what the game ships. Like `settings`, a leaf of `root`.
  | { readonly kind: 'credits' }
  | { readonly kind: 'new-game/era' }
  | { readonly kind: 'new-game/faction'; readonly eraId: EraId }
  | {
      readonly kind: 'new-game/mode';
      readonly eraId: EraId;
      readonly hostFactionId: FactionId;
    }
  // SP-only AI difficulty pick. Pushed from `new-game/mode` when the player
  // chooses Single Player (Multiplayer skips straight to `mp/host-wait` — a
  // human guest has no difficulty). Carries the accumulated era + host faction
  // so `back()` lands on `new-game/mode` with both intact.
  | {
      readonly kind: 'new-game/difficulty';
      readonly eraId: EraId;
      readonly hostFactionId: FactionId;
    }
  | { readonly kind: 'load/slot' }
  | {
      readonly kind: 'load/faction';
      readonly slotId: SaveSlotId;
      readonly era: EraId;
      readonly savedHostFactionId: FactionId;
    }
  | {
      readonly kind: 'load/mode';
      readonly slotId: SaveSlotId;
      readonly hostFactionId: FactionId;
    }
  | { readonly kind: 'mp/host-wait'; readonly result: LobbyResult }
  | { readonly kind: 'mp/guest-join' }
  | {
      readonly kind: 'mp/guest-confirm';
      readonly era: EraId;
      readonly hostFactionId: FactionId;
      readonly guestFactionId: FactionId;
    };

export type LobbyRouteKind = LobbyRoute['kind'];

// The child component each route mounts. A group collapses the multi-step
// sub-flows (`new-game/*`, `load/*`) onto the single stepper component that
// owns them — `LobbyRoot` switches on the group, the stepper reads the
// precise `kind` to know which step to show.
export type LobbyRouteGroup =
  | 'root'
  | 'settings'
  | 'credits'
  | 'new-game'
  | 'load'
  | 'mp/host-wait'
  | 'mp/guest-join'
  | 'mp/guest-confirm';

export function routeGroup(kind: LobbyRouteKind): LobbyRouteGroup {
  if (kind === 'root') return 'root';
  if (kind === 'settings') return 'settings';
  if (kind === 'credits') return 'credits';
  if (
    kind === 'new-game/era' ||
    kind === 'new-game/faction' ||
    kind === 'new-game/mode' ||
    kind === 'new-game/difficulty'
  ) {
    return 'new-game';
  }
  if (kind === 'load/slot' || kind === 'load/faction' || kind === 'load/mode') {
    return 'load';
  }
  if (kind === 'mp/host-wait') return 'mp/host-wait';
  if (kind === 'mp/guest-join') return 'mp/guest-join';
  return 'mp/guest-confirm';
}

// The boot route: the main menu, the only route with no back.
export const ROOT_ROUTE: LobbyRoute = { kind: 'root' };

// -----------------------------------------------------------------------------
// Navigation store
// -----------------------------------------------------------------------------

export type LobbyStore = {
  // The current route — the top of the stack. Reactive: the `LobbyRoot`
  // switch re-renders when this changes.
  readonly route: Accessor<LobbyRoute>;
  // The full route stack, oldest (root) first. Exposed for the breadcrumb /
  // back affordances and for tests that assert earlier frames are preserved.
  readonly stack: Accessor<readonly LobbyRoute[]>;
  // True when there is a parent frame to pop to (i.e. not at `root`).
  readonly canGoBack: Accessor<boolean>;
  // Forward navigation — push a new frame. Caused by user action only.
  // The pushed route carries the state accumulated so far.
  navigate(route: LobbyRoute): void;
  // Back / cancel — pop to the parent frame, preserving its carried state.
  // No-op at `root` (the only frame with no back).
  back(): void;
  // Collapse the stack back to `[root]`. Used by error paths that bail the
  // whole flow (e.g. an MP host/guest disconnect that returns to the root
  // menu) rather than unwinding one frame at a time.
  reset(): void;
};

export function createLobbyStore(initial: LobbyRoute = ROOT_ROUTE): LobbyStore {
  const [stack, setStack] = createSignal<readonly LobbyRoute[]>([initial]);

  const route: Accessor<LobbyRoute> = () => {
    const s = stack();
    return s[s.length - 1];
  };
  const canGoBack: Accessor<boolean> = () => stack().length > 1;

  return {
    route,
    stack,
    canGoBack,
    navigate(next: LobbyRoute): void {
      setStack((s) => [...s, next]);
    },
    back(): void {
      setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
    },
    reset(): void {
      setStack([ROOT_ROUTE]);
    },
  };
}
