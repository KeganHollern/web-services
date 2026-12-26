import { LensView } from "@/components/lens-view";

import type { View } from "./use-view";
import { COLUMNS } from "./view";

const LEFT = 82;
const TOP = 40;
const UNIT = 136 / COLUMNS;
const LINE = 9.2;

/** The document as the glasses see it: words as bars, and everyone's cursor in their color. */
export function Screen({ lines, carets }: View) {
    return (
        <LensView>
            <g transform="rotate(-5 147 86)">
                {lines.map((line, row) =>
                    line.bars.map((bar) => (
                        <rect
                            key={`${row}-${bar.at}`}
                            x={LEFT + bar.at * UNIT}
                            y={TOP + row * LINE}
                            width={bar.length * UNIT}
                            height="5"
                            fill={line.heading ? "#f0e7d6" : "#9a9184"}
                        />
                    )),
                )}
                {carets.map((caret) => (
                    <rect
                        key={caret.id}
                        className={caret.you ? "screen-caret" : undefined}
                        x={LEFT + caret.at * UNIT + 0.5}
                        y={TOP + caret.row * LINE - 1.5}
                        width="3"
                        height="8"
                        fill={caret.color}
                    />
                ))}
            </g>
        </LensView>
    );
}
