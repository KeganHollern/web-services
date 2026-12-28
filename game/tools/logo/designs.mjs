// The designs for the title: how the letters are set and which mark goes with them. A design takes
// the lines of the title and gives back a picture 330 wide, the room in the menu's card.

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openFont } from './font.mjs';
import { place, setBlock, setLine } from './lettering.mjs';
import { AMBER, PALE, WHITE, hourglass, ring, shape, world } from './marks.mjs';

/** The design in the game. Change it and run `node tools/logo/build.mjs`. */
export const CHOSEN = 'carved';

export const WIDTH = 330;
const INK = '#e6eaef';
const TICK = '#8493a5';

const font = (file) => openFont(join(dirname(fileURLToPath(import.meta.url)), 'fonts', file));

const markOnTop = (mark, size) =>
  `<g transform="translate(${(WIDTH - size) / 2}) scale(${size / 100})">${mark.large}</g>`;

/** The sixty years of the armistice as a ruler. The last tick is the morning it ended. */
function sixtyYears(y) {
  const thick = 1.5;
  let ticks = '';
  let tens = '';
  let end = '';
  for (let year = 0; year <= 60; year++) {
    const x = Math.round((year * (WIDTH - thick) * 100) / 60) / 100;
    const long = year % 10 === 0;
    const tick = `M${x} ${y + (long ? 0 : 2.5)}h${thick}v${long ? 12 : 7}h-${thick}z`;
    if (year === 60) end = tick;
    else if (long) tens += tick;
    else ticks += tick;
  }
  return shape(ticks, TICK) + shape(tens, INK) + shape(end, AMBER);
}

/** The smaller first line of a title with more than one, and the big rest. */
const split = (lines) => (lines.length > 1 ? [lines[0], lines.slice(1)] : [null, lines]);

export const DESIGNS = {
  /** Letters as if cut in stone, with sixty years between the lines or under them. */
  carved: {
    mark: ring,
    draw(lines) {
      const mark = 72;
      const block = setBlock(font('FacultyGlyphic-Regular.ttf'), lines, {
        width: WIDTH,
        gap: 42,
        air: 0.24,
      });
      const from = mark + 18;
      const last = block.at(-1);
      const end = from + last.y + last.height + 1;
      // Between the lines, or under the only one.
      const under = block.length === 1;
      const rulers = under
        ? [sixtyYears(end + 14)]
        : block.slice(1).map((line) => sixtyYears(from + line.y - 27));
      return {
        height: under ? end + 14 + 12 : end,
        body:
          markOnTop(ring, mark) +
          `<g transform="translate(0 ${from})">${shape(block.map((line) => line.d).join(''), INK)}</g>` +
          rulers.join(''),
      };
    },
  },

  /** A narrow book face, like the first page of a treaty. */
  treaty: {
    mark: hourglass,
    draw(lines) {
      const face = font('InstrumentSerif-Regular.ttf');
      const [first, rest] = split(lines);
      let y = 70 + 20;
      let body = markOnTop(hourglass, 70);
      if (first !== null) {
        const set = setLine(face, first, { air: 0.4, word: 0.95 });
        const line = place(set, { scale: 22, x: (WIDTH - set.width * 22) / 2, y });
        const side = line.x - 16;
        const middle = y + 11;
        body +=
          shape(line.d, INK) +
          shape(`M0 ${middle}L${side} ${middle - 1.5}v3Z`, PALE) +
          shape(`M${WIDTH} ${middle}L${WIDTH - side} ${middle - 1.5}v3Z`, AMBER);
        y += 22 + 16;
      }
      const block = setBlock(face, rest, { width: WIDTH, gap: 14, air: 0.2 });
      body += `<g transform="translate(0 ${y})">${shape(block.map((line) => line.d).join(''), INK)}</g>`;
      return { height: y + block.at(-1).y + block.at(-1).height + 1, body };
    },
  },

  /** Wide and plain, with a line that breaks where the armistice did. */
  wide: {
    mark: world,
    draw(lines) {
      const mark = 66;
      const block = setBlock(font('ArchivoExpanded-Medium.ttf'), lines, {
        width: WIDTH,
        gap: 30,
        air: 0.26,
      });
      const from = mark + 20;
      const cut = WIDTH * 0.72;
      const breaks = block.slice(1).map((line) => {
        const y = from + line.y - 17.25;
        return (
          shape(`M0 ${y}H${cut}l-1.75 2.5H0Z`, PALE) +
          shape(`M${WIDTH} ${y + 2}H${cut + 5}l-1.75 2.5H${WIDTH}Z`, AMBER)
        );
      });
      const last = block.at(-1);
      return {
        height: from + last.y + last.height + 1,
        body:
          markOnTop(world, mark) +
          `<g transform="translate(0 ${from})">${shape(block.map((line) => line.d).join(''), WHITE)}</g>` +
          breaks.join(''),
      };
    },
  },
};

export const svg = (width, height, body, more = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"${more}>${body}</svg>\n`;

// As wide as the card. In a low window the title shrinks, so that the buttons stay in view. The
// menu is zoomed by `ui/uiScale.ts`, which the height has to allow for.
const IN_THE_MENU = 'display: block; width: 100%; max-height: calc(34vh / var(--ui-scale, 1))';

/** The file the game shows, `src/ui/lobby/menu-title.svg`. */
export function menuTitle(lines) {
  const { height, body } = DESIGNS[CHOSEN].draw(lines);
  const rounded = Math.round(height * 100) / 100;
  return svg(WIDTH, rounded, body, ` aria-hidden="true" style="${IN_THE_MENU}"`);
}
