import { useId, type ReactNode } from "react";

import { LEFT, LENS, RIGHT } from "@/lib/lens";

/** Draws the same thing in both lenses, in a space 300 wide and 164 high like the pictures use. */
export function LensView({ children }: { children: ReactNode }) {
    const id = useId();
    return (
        <g>
            {[
                { shape: LEFT, ...LENS.left },
                { shape: RIGHT, ...LENS.right },
            ].map(({ shape, x, y }) => (
                <g key={x}>
                    <clipPath id={`${id}${x}`}>
                        <path d={shape} />
                    </clipPath>
                    <g clipPath={`url(#${id}${x})`}>
                        <rect x={x} y={y} width="300" height="170" fill="#232428" />
                        <g transform={`translate(${x} ${y})`}>{children}</g>
                    </g>
                </g>
            ))}
            <path d={LEFT + RIGHT} fill="none" stroke="#0c0b0a" strokeWidth="5" />
        </g>
    );
}
