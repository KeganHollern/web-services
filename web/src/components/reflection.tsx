import { useEffect, useId, useState } from "react";

import { LEFT, RIGHT } from "@/lib/lens";
import "./reflection.css";

type Shot = { key: number; src: string };

/**
 * Both lenses, drawn in the portrait's 700 unit space. A new picture sweeps in
 * over the last one, but only once it has loaded, so the lenses never go blank.
 * With `over`, the first picture sweeps in too, over what is already drawn there.
 */
export function Reflection({ src, quick, over }: { src: string; quick?: boolean; over?: boolean }) {
    const id = useId();
    const [shots, setShots] = useState<Shot[]>([]);
    const last = shots.at(-1);

    useEffect(() => {
        let wanted = true;
        const picture = new Image();
        picture.onload = () => {
            if (!wanted) return;
            setShots((before) => {
                const top = before.at(-1);
                return top?.src === src ? before : [...before.slice(-1), { key: (top?.key ?? -1) + 1, src }];
            });
        };
        picture.src = src;
        return () => {
            wanted = false;
        };
    }, [src]);

    // Until then he keeps the reflections he was photographed with.
    if (!last) return null;

    return (
        <g data-quick={quick || undefined}>
            <clipPath id={`${id}l`}>
                <path d={LEFT} />
            </clipPath>
            <clipPath id={`${id}r`}>
                <path d={RIGHT} />
            </clipPath>
            {!over && <path d={LEFT + RIGHT} fill="#0c0b0a" />}
            {[
                { clip: "l", x: 88, y: 230 },
                { clip: "r", x: 306, y: 250 },
            ].map((lens) => (
                <g key={lens.clip} clipPath={`url(#${id}${lens.clip})`}>
                    {shots.map((shot) => (
                        <g key={shot.key} className={over || shot.key > 0 ? "lens-shot" : undefined}>
                            <image href={shot.src} x={lens.x} y={lens.y} width="300" height="164" preserveAspectRatio="xMidYMid slice" />
                        </g>
                    ))}
                    <path key={last.key} className="lens-glint" d={`M${lens.x + 60} ${lens.y - 20}h34l-70 210h-34z`} fill="#fff" />
                </g>
            ))}
            <path d={LEFT + RIGHT} fill="none" stroke="#0c0b0a" strokeWidth="5" />
        </g>
    );
}
