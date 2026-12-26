/** How many letters fit on a line of the little letter, and how many lines. */
export const COLUMNS = 26;
export const ROWS = 9;

export type Bar = { at: number; length: number };

/**
 * Where the black bars go that stand in for the words of a text. Only knows how long the words are,
 * never what they say. A text that is too long shows its end, where you're typing.
 */
export function redact(text: string): Bar[][] {
    const lines: Bar[][] = [];
    // More than fits on the letter, whatever the words are like.
    for (const paragraph of text.slice(-COLUMNS * ROWS * 2).split("\n")) {
        let line: Bar[] = [];
        let at = 0;
        lines.push(line);
        for (const word of paragraph.matchAll(/\S+/g)) {
            let left = [...word[0]].length;
            while (left > 0) {
                if (at > 0 && at + left > COLUMNS) {
                    lines.push((line = []));
                    at = 0;
                }
                const length = Math.min(left, COLUMNS);
                line.push({ at, length });
                at += length + 1;
                left -= length;
            }
        }
    }
    return lines.slice(-ROWS);
}
