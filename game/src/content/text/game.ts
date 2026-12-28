// The name of the game. `vite.config.ts` reads this file too, to put the title
// into index.html, so it can't use the `@…` import paths.

export const GAME_NAME = 'Armistice';

/** The name on the main menu, one entry for each line. */
export const MENU_TITLE = [GAME_NAME] as const;

/** What the browser tab and search results say. */
export const PAGE_TITLE = `${GAME_NAME} — space strategy game`;
