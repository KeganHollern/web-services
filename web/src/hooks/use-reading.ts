import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** How many pictures to load ahead of the one being read. */
const AHEAD = 6;

/**
 * Follows which `data-art` passage of a page is being read, and marks it with `data-reading`.
 * Returns that passage's picture, or null where it has none. `list` says when the passages change.
 */
export function useReading(root: RefObject<HTMLElement | null>, list?: string) {
    const [art, setArt] = useState<string | null>(null);
    const reading = useRef<HTMLElement | null>(null);

    const read = useCallback((passage: HTMLElement) => {
        if (reading.current === passage) return;
        reading.current?.removeAttribute("data-reading");
        reading.current = passage;
        passage.setAttribute("data-reading", "");
        setArt(passage.dataset.art || null);
    }, []);

    useEffect(() => {
        const passages = [...root.current!.querySelectorAll<HTMLElement>("[data-art]")];
        const load = (from: number) => {
            for (const { dataset } of passages.slice(from, from + AHEAD)) if (dataset.art) new Image().src = dataset.art;
        };
        load(0);
        // A thin strip in the middle of the part below the glasses.
        const observer = new IntersectionObserver(
            (entries) => {
                for (const { isIntersecting, target } of entries) {
                    if (!isIntersecting) continue;
                    read(target as HTMLElement);
                    load(passages.indexOf(target as HTMLElement));
                }
            },
            { rootMargin: "-68% 0px -28% 0px" },
        );
        for (const passage of passages) observer.observe(passage);
        return () => {
            observer.disconnect();
            reading.current?.removeAttribute("data-reading");
            reading.current = null;
            setArt(null);
        };
    }, [root, list, read]);

    return { art, read };
}
