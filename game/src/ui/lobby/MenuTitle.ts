// The game's title on the main menu. The picture is made from the name by `node tools/logo/build.mjs`,
// so there are no fonts to load; screen readers get the name as text.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { GAME_NAME } from '@content/text/game';

import picture from './menu-title.svg?raw';

export function MenuTitle(): JSX.Element {
  return html`<h1
    style="flex: none; margin: 0 0 10px;"
    aria-label=${GAME_NAME}
    innerHTML=${picture}
  ></h1>` as JSX.Element;
}
