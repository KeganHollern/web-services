import { useLayoutEffect, useRef, type RefObject } from "react";

import { lightFire, mirrorInLenses, type Cover, type Hides } from "./fire";

const SECONDS = 2.3;
const PAGE: Cover["color"] = [12, 11, 10];
const GLASS: Cover["color"] = [35, 36, 40];

type BurningProps = {
    hides: Hides;
    /** Holds the portrait, and what `FireLight` puts over it. */
    face: RefObject<HTMLElement | null>;
    onDone: () => void;
};

/** Sets fire to the element it's in. The glasses see the letter burn at the same moment. */
export function Burning({ hides, face, onDone }: BurningProps) {
    const canvas = useRef<HTMLCanvasElement>(null);

    // Before the browser paints, so nothing shows that should still be covered.
    useLayoutEffect(() => {
        const fire = canvas.current!;
        const box = fire.parentElement!.getBoundingClientRect();
        const draw = lightFire(fire, box);
        if (!draw) {
            onDone();
            return;
        }

        const glow = face.current!.querySelector<HTMLElement>(".secret-glow")!;
        const lenses = face.current!.querySelector("canvas")!;
        const mirror = mirrorInLenses(lenses, face.current!.querySelector<SVGSVGElement>("svg.face")!, fire, box);
        const start = performance.now();
        const seed = Math.random() * 60;
        let frame = 0;

        const burn = () => {
            const seconds = (performance.now() - start) / 1000;
            const progress = Math.min(seconds / SECONDS, 1);
            draw({ hides: "burnt", color: GLASS }, progress, seed + seconds);
            mirror?.();
            draw({ hides, color: PAGE }, progress, seed + seconds);
            const strength = Math.min(progress * 6, (1 - progress) * 5, 1);
            glow.style.opacity = String(strength * (0.7 + 0.16 * Math.sin(seconds * 19) + 0.1 * Math.sin(seconds * 43)));
            frame = requestAnimationFrame(burn);
        };
        burn();
        // Not left to the frames, which stop when you switch tabs.
        const end = window.setTimeout(onDone, SECONDS * 1000);

        return () => {
            cancelAnimationFrame(frame);
            window.clearTimeout(end);
            glow.style.opacity = "0";
            lenses.width = 0;
        };
    }, [hides, face, onDone]);

    return <canvas ref={canvas} className="secret-fire" aria-hidden />;
}

/** Goes over the portrait: the light of the fire on it, and the fire in its glasses. */
export function FireLight() {
    return (
        <>
            <div className="secret-glow" aria-hidden />
            <canvas className="secret-lenses" width="0" height="0" aria-hidden />
        </>
    );
}
