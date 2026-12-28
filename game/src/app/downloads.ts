// When each part of the game is fetched, and what happens when that fails.
//
// The first script holds the menu. The game (Three.js, the map, the battle code) follows when the
// menu has settled, or when the player starts. What only a battle needs (ships, sounds) follows when
// the map stands. Multiplayer and the developer scenes come when they are asked for.

import { LOADING } from '@content/text/loading';
import { VERSION_JSON_PATH, createUpdateChecker } from '@ui/updateBanner';

import type { Cover } from './cover';

/** One download for all callers. A failed one is forgotten, so that the next caller tries again. */
export function retryable<T>(load: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | null = null;
  return () => {
    current ??= load().catch((err: unknown) => {
      current = null;
      throw err;
    });
    return current;
  };
}

/** The game with everything the map shows. */
export const loadGame = retryable(async () => {
  const game = await import('./game');
  await game.loadModels('markers');
  return game;
});

export const loadMultiplayer = retryable(() => import('./multiplayer'));

export const loadDevScenes = retryable(() => import('./devScenes'));

// Not in TypeScript's DOM types: only some browsers have it.
type WithConnection = Navigator & { readonly connection?: { readonly saveData?: boolean } };

/** Fetch something before it is needed, once the page has nothing better to do. Does nothing for a
 *  visitor who saves data. A failure is silent: it is fetched again when it is needed. */
export function fetchAhead(load: () => Promise<unknown>): void {
  if ((navigator as WithConnection).connection?.saveData === true) return;
  const start = (): void => {
    load().catch(() => {});
  };
  // Safari has no requestIdleCallback.
  if ('requestIdleCallback' in window) window.requestIdleCallback(start, { timeout: 3000 });
  else setTimeout(start, 1000);
}

/**
 * Wait for a download behind `cover`. When it fails, the player can try again or go back; going back
 * resolves with null. `inGame` never reloads the page, because that would lose the game.
 */
export async function loadBehind<T>(
  cover: Cover,
  load: () => Promise<T>,
  { inGame = false } = {},
): Promise<T | null> {
  const back = inGame ? LOADING.backToMap : LOADING.backToMenu;
  for (let failures = 1; ; failures++) {
    cover.wait();
    try {
      return await load();
    } catch (err) {
      console.warn('[loading] download failed:', err);
    }
    const server = await askServer();
    if (server === 'new version') {
      // The files this page asks for are gone, so trying again can't help.
      if (inGame) {
        await cover.ask(LOADING.newVersionInGame, [back]);
        return null;
      }
      if ((await cover.ask(LOADING.newVersion, [LOADING.reload, back])) === back) return null;
      return freshPage();
    } else {
      if ((await cover.ask(LOADING.failed, [LOADING.tryAgain, back])) === back) return null;
      // Some browsers remember a script that failed and never ask for it again. When the server
      // answers and it still doesn't load, only a fresh page helps.
      if (!inGame && failures > 1 && server === 'reachable') return freshPage();
    }
  }
}

/** Never resolves: nothing may start in the moment before the page is replaced. */
function freshPage(): Promise<never> {
  window.location.reload();
  return new Promise(() => {});
}

async function askServer(): Promise<'new version' | 'reachable' | 'unreachable'> {
  const checker = createUpdateChecker({ currentBuildId: __BUILD_ID__, onUpdate: () => {} });
  if (await checker.checkNow()) return 'new version';
  try {
    const answer = await fetch(VERSION_JSON_PATH, { cache: 'no-store' });
    return answer.ok ? 'reachable' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}
