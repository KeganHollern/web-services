import { useId, useMemo } from "react";

import { LensView } from "@/components/lens-view";

import { COLUMNS, redact } from "./redact";

const LEFT = 88;
const TOP = 44;
const WIDTH = 118;
const LINE = 11.5;
const unit = WIDTH / COLUMNS;

type LetterProps = {
    text: string;
    /** On the dark screen instead of on paper. */
    onScreen?: boolean;
};

/** What the page says as the glasses see it: every word is blacked out, and the last one is still red. */
export function Letter({ text, onScreen }: LetterProps) {
    const id = useId();
    const lines = useMemo(() => redact(text), [text]);
    const last = lines.at(-1)?.at(-1);

    return (
        <LensView>
            <defs>
                <pattern id={`${id}dots`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(36)">
                    <circle cx="2.5" cy="2.5" r="1.5" fill="#111214" />
                </pattern>
                <linearGradient id={`${id}fade`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0.72" stopColor="#fff" stopOpacity="0" />
                    <stop offset="1" stopColor="#fff" stopOpacity="0.9" />
                </linearGradient>
                <mask id={`${id}shade`}>
                    <rect x="70" y="4" width="154" height="166" fill={`url(#${id}fade)`} />
                </mask>
            </defs>
            <g transform="rotate(-5 147 86)" className={onScreen ? "letter-on-screen" : undefined}>
                {!onScreen && (
                    <>
                        <path d="M72 4H222V172H72Z" fill="#ddd4c3" />
                        <path d="M72 4H222V172H72Z" fill={`url(#${id}dots)`} mask={`url(#${id}shade)`} />
                    </>
                )}
                {lines.map((line, row) =>
                    line.map((bar) => (
                        <rect
                            key={`${row}-${bar.at}`}
                            x={LEFT + bar.at * unit}
                            y={TOP + row * LINE}
                            width={bar.length * unit}
                            height="7"
                            fill={bar === last ? "#ff5236" : onScreen ? "#9a9184" : "#111214"}
                        />
                    )),
                )}
                {!last && <rect className="letter-caret" x={LEFT} y={TOP - 1 + (lines.length - 1) * LINE} width="3" height="9" fill="#ff5236" />}
            </g>
        </LensView>
    );
}
