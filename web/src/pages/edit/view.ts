/** How much of the document fits in a lens. */
export const COLUMNS = 46;
export const ROWS = 12;

export type Bar = { at: number; length: number };
export type Line = { heading: boolean; bars: Bar[] };

/** Every word of these lines as a bar. What doesn't fit is cut off, like in the editor's own margin. */
export function drawLines(lines: string[]): Line[] {
    return lines.slice(0, ROWS).map((raw) => {
        const line = expand(raw);
        const bars: Bar[] = [];
        for (const word of line.matchAll(/\S+/g)) {
            if (word.index >= COLUMNS) break;
            bars.push({ at: word.index, length: Math.min(word[0].length, COLUMNS - word.index) });
        }
        return { heading: /^#{1,6}\s/.test(line), bars };
    });
}

/** Where a cursor at `column` (from 1) ends up, once tabs are as wide as in the editor. */
export const caretAt = (line: string, column: number) => Math.min(expand(line.slice(0, column - 1)).length, COLUMNS);

/** The first line to show: the top of what's on the screen, or lower when you're typing further down. */
export function firstLine(top: number, bottom: number, typing: number): number {
    const onScreen = typing >= top && typing <= bottom;
    return onScreen ? Math.max(top, typing - ROWS + 1) : top;
}

const expand = (line: string) => line.replaceAll("\t", "    ");
