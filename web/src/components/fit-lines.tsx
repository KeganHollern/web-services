import { useLayoutEffect, useRef } from "react";

import "./fit-lines.css";

/** A lockup whose lines all span the full width. Uses CSS text-fit, and measures where that's missing. */
export function FitLines({ as: Tag, lines }: { as: "h1" | "h2"; lines: string[] }) {
    const heading = useRef<HTMLHeadingElement>(null);

    useLayoutEffect(() => {
        const element = heading.current;
        if (!element || CSS.supports("text-fit", "grow per-line-all")) return;
        const fit = () => {
            const spans = [...element.children] as HTMLElement[];
            for (const span of spans) span.style.removeProperty("--fit");
            const scales = spans.map((span) => element.clientWidth / span.offsetWidth);
            spans.forEach((span, i) => span.style.setProperty("--fit", String(scales[i])));
        };
        const observer = new ResizeObserver(fit);
        observer.observe(element);
        document.fonts.ready.then(fit);
        return () => observer.disconnect();
    }, []);

    return (
        <Tag ref={heading} className="fit-lines" aria-label={lines.join(" ")}>
            {lines.map((line) => (
                <span key={line} aria-hidden>
                    {line}
                </span>
            ))}
        </Tag>
    );
}
