import { useEffect, useRef } from "react";

import { Face } from "@/components/face";

import { drawLenses, TUNING, type Showing } from "./lenses";

const FRAMES = { nothing: 14, calling: 30, code: 14, screen: 24 };

/** The portrait, with something moving in its glasses. `showing` should only change when the picture does. */
export function Glasses({ showing }: { showing: Showing }) {
    const canvas = useRef<HTMLCanvasElement>(null);

    useEffect(() => {
        const own = canvas.current!;
        const ctx = own.getContext("2d");
        const portrait = own.parentElement!.querySelector<SVGSVGElement>("svg.face")!;
        if (!ctx) return;

        const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        const start = performance.now();
        let last = -Infinity;
        let frame = 0;

        const draw = (now: number) => {
            const since = still ? TUNING : (now - start) / 1000;
            drawLenses(ctx, showing, still ? 0 : now / 1000, since);
        };
        const tick = (now: number) => {
            if (now - last >= 1000 / FRAMES[showing.kind] - 4) {
                last = now;
                draw(now);
            }
            // The number stands still once it's there, and the shared screen is what you came to see move.
            const moving = showing.kind === "screen" || (!still && (showing.kind !== "code" || now - start < TUNING * 1000 + 100));
            if (moving) frame = requestAnimationFrame(tick);
        };
        const fit = new ResizeObserver(() => {
            const matrix = portrait.getScreenCTM();
            const box = own.getBoundingClientRect();
            if (!matrix) return;
            const scale = Math.min(window.devicePixelRatio, 2);
            own.width = Math.round(box.width * scale);
            own.height = Math.round(box.height * scale);
            ctx.setTransform(matrix.a * scale, 0, 0, matrix.d * scale, (matrix.e - box.left) * scale, (matrix.f - box.top) * scale);
            draw(performance.now());
        });
        fit.observe(own);
        frame = requestAnimationFrame(tick);
        return () => {
            cancelAnimationFrame(frame);
            fit.disconnect();
        };
    }, [showing]);

    return (
        <div className="share-portrait">
            <Face />
            <canvas ref={canvas} aria-hidden />
        </div>
    );
}
