// @vitest-environment node
//
// Lobby coverage. Like the other `src/ui/**` suites (see timeControlBar.test.ts header), the
// `solid-js/html` *rendering* is not exercised here: under Vitest the `html` template resolves to the
// SSR stub, so the view is verified by manual smoke (docs/deployment.md — `src/ui/**` is
// coverage-exempt). What this suite pins, Node-side:
//
//   - the route store transitions correctly (forward `navigate` pushes;
//     `route()` tracks the top of the stack);
//   - `back()` navigation preserves earlier choices on the stack — backing up
//     one step lands on the parent frame with its carried state intact, so the player can change one
//     decision without repeating the others;
//   - every way back is a single generic pop;
//   - the root menu has exactly its five entries. `ROOT_MENU_ITEMS` is the data the menu maps over, so
//     asserting it stands in for "menu renders these buttons".

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { MAIN_MENU } from '@content/text/menus';

import { ROOT_MENU_ITEMS } from '../LobbyRoot';
import { createLobbyStore, routeGroup, type LobbyRoute, type LobbyRouteKind } from '../routes';

// Run a body inside a Solid root so signal reads/writes are scoped, then
// dispose. Mirrors GameOverScreen.test.ts's `createRoot` usage.
function withRoot<T>(fn: () => T): T {
  return createRoot((dispose) => {
    const out = fn();
    dispose();
    return out;
  });
}

describe('createLobbyStore — forward navigation', () => {
  test('starts at root with no back', () => {
    withRoot(() => {
      const store = createLobbyStore();
      expect(store.route().kind).toBe('root');
      expect(store.canGoBack()).toBe(false);
      expect(store.stack()).toHaveLength(1);
    });
  });

  test('navigate pushes a frame and route() tracks the top', () => {
    withRoot(() => {
      const store = createLobbyStore();

      store.navigate({ kind: 'new-game/era' });
      expect(store.route().kind).toBe('new-game/era');
      expect(store.canGoBack()).toBe(true);

      store.navigate({ kind: 'new-game/faction', eraId: 'armistice' });
      const r = store.route();
      expect(r.kind).toBe('new-game/faction');
      // Narrow to read the carried state.
      if (r.kind === 'new-game/faction') {
        expect(r.eraId).toBe('armistice');
      }
      expect(store.stack()).toHaveLength(3);
    });
  });

  test('the two root-menu destinations are reachable', () => {
    withRoot(() => {
      const store = createLobbyStore();
      store.navigate({ kind: 'new-game/era' });
      expect(routeGroup(store.route().kind)).toBe('new-game');

      store.reset();
      expect(store.route().kind).toBe('root');

      store.navigate({ kind: 'load/slot' });
      expect(routeGroup(store.route().kind)).toBe('load');
    });
  });

  test.each(['settings', 'credits'] as const)('%s opens from root and goes back to it', (kind) => {
    withRoot(() => {
      const store = createLobbyStore();
      store.navigate({ kind });
      expect(store.route().kind).toBe(kind);
      expect(routeGroup(store.route().kind)).toBe(kind);
      expect(store.canGoBack()).toBe(true);

      store.back();
      expect(store.route().kind).toBe('root');
      expect(store.canGoBack()).toBe(false);
    });
  });
});

describe('createLobbyStore — back preserves earlier choices', () => {
  test('backing up from mode to faction keeps the chosen era', () => {
    withRoot(() => {
      const store = createLobbyStore();
      // Walk Era → Faction → Mode, accumulating state down the tree.
      store.navigate({ kind: 'new-game/era' });
      store.navigate({ kind: 'new-game/faction', eraId: 'armistice' });
      store.navigate({
        kind: 'new-game/mode',
        eraId: 'armistice',
        hostFactionId: 'charter',
      });
      expect(store.route().kind).toBe('new-game/mode');

      // Change one decision: back up to the faction picker. The earlier era
      // choice must survive so the player re-picks one field, not all.
      store.back();
      const faction = store.route();
      expect(faction.kind).toBe('new-game/faction');
      if (faction.kind === 'new-game/faction') {
        expect(faction.eraId).toBe('armistice');
      }
    });
  });

  test('back walks the stack up to root, then is a no-op', () => {
    withRoot(() => {
      const store = createLobbyStore();
      store.navigate({ kind: 'new-game/era' });
      store.navigate({ kind: 'new-game/faction', eraId: 'armistice' });

      store.back();
      expect(store.route().kind).toBe('new-game/era');

      store.back();
      expect(store.route().kind).toBe('root');
      expect(store.canGoBack()).toBe(false);

      // No-op at root (the only route with no back).
      store.back();
      expect(store.route().kind).toBe('root');
      expect(store.stack()).toHaveLength(1);
    });
  });

  test('every way back is a single pop to the parent', () => {
    // Each row: pushing the child from its parent, then back() lands on the
    // parent.
    const rows: ReadonlyArray<{
      parent: LobbyRoute;
      child: LobbyRoute;
      backTo: LobbyRouteKind;
    }> = [
      { parent: { kind: 'root' }, child: { kind: 'new-game/era' }, backTo: 'root' },
      {
        parent: { kind: 'new-game/era' },
        child: { kind: 'new-game/faction', eraId: 'armistice' },
        backTo: 'new-game/era',
      },
      { parent: { kind: 'root' }, child: { kind: 'load/slot' }, backTo: 'root' },
      { parent: { kind: 'root' }, child: { kind: 'mp/guest-join' }, backTo: 'root' },
      {
        parent: { kind: 'mp/guest-join' },
        child: {
          kind: 'mp/guest-confirm',
          era: 'armistice',
          hostFactionId: 'charter',
          guestFactionId: 'marshalate',
        },
        backTo: 'mp/guest-join',
      },
    ];

    for (const row of rows) {
      withRoot(() => {
        const store = createLobbyStore(row.parent);
        store.navigate(row.child);
        store.back();
        expect(store.route().kind).toBe(row.backTo);
      });
    }
  });
});

describe('routeGroup — child mounted per route', () => {
  test('maps each route kind to its child group', () => {
    expect(routeGroup('root')).toBe('root');
    expect(routeGroup('new-game/era')).toBe('new-game');
    expect(routeGroup('new-game/faction')).toBe('new-game');
    expect(routeGroup('new-game/mode')).toBe('new-game');
    expect(routeGroup('load/slot')).toBe('load');
    expect(routeGroup('load/faction')).toBe('load');
    expect(routeGroup('load/mode')).toBe('load');
    expect(routeGroup('mp/host-wait')).toBe('mp/host-wait');
    expect(routeGroup('mp/guest-join')).toBe('mp/guest-join');
    expect(routeGroup('mp/guest-confirm')).toBe('mp/guest-confirm');
    expect(routeGroup('settings')).toBe('settings');
  });
});

describe('ROOT_MENU_ITEMS — New Game + Load Save + Join MP + Settings + Credits', () => {
  // Credits: some of the music and sounds may only be used if their makers are
  // named.
  test('exactly New Game + Load Save + Join Multiplayer + Settings + Credits', () => {
    expect(ROOT_MENU_ITEMS.map((i) => i.label)).toEqual([
      MAIN_MENU.newGame,
      MAIN_MENU.loadSave,
      MAIN_MENU.joinMultiplayer,
      MAIN_MENU.settings,
      MAIN_MENU.credits,
    ]);
  });

  test('each entry navigates into its sub-flow', () => {
    const newGame = ROOT_MENU_ITEMS.find((i) => i.label === MAIN_MENU.newGame);
    const loadSave = ROOT_MENU_ITEMS.find((i) => i.label === MAIN_MENU.loadSave);
    const joinMp = ROOT_MENU_ITEMS.find((i) => i.label === MAIN_MENU.joinMultiplayer);
    const settings = ROOT_MENU_ITEMS.find((i) => i.label === MAIN_MENU.settings);
    expect(newGame?.route.kind).toBe('new-game/era');
    expect(loadSave?.route.kind).toBe('load/slot');
    expect(joinMp?.route.kind).toBe('mp/guest-join');
    expect(settings?.route.kind).toBe('settings');
    const credits = ROOT_MENU_ITEMS.find((i) => i.label === MAIN_MENU.credits);
    expect(credits?.route.kind).toBe('credits');
  });
});
