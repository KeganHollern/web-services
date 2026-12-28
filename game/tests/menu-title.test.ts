// The title on the main menu, the page's head and the manifest are made from the name of the game by
// tools/logo/build.mjs. These notice a new name or design whose files haven't been made yet.

import { readFileSync } from 'node:fs';

import { expect, test } from 'vitest';

import { GAME_NAME, MENU_TITLE } from '../src/content/text/game';
import { menuTitle } from '../tools/logo/designs.mjs';

const file = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const command = 'run: node tools/logo/build.mjs';

test('the title on the main menu shows the current name', () => {
  expect(file('src/ui/lobby/menu-title.svg') === menuTitle(MENU_TITLE), command).toBe(true);
});

test('shared links and home screens show the current name', () => {
  expect(file('index.html'), command).toContain(`property="og:title" content="${GAME_NAME}"`);
  const about = /<script type="application\/ld\+json">([^]*?)<\/script>/.exec(file('index.html'))![1]!;
  expect(JSON.parse(about)).toMatchObject({ name: GAME_NAME });
  expect(JSON.parse(file('public/site.webmanifest')), command).toMatchObject({ name: GAME_NAME });
});
