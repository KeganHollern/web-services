import { useCallback, useEffect, useRef, useState } from "react";

import { cover, posts, words } from "./data";

const INTRO_MS = 480;
const FLIP_MS = 150;

/** Posts that run through the lenses when you point at the blog. */
const flips = posts.slice(0, 16).map((post) => cover(post.slug));

const stillPreferred = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * What the sunglasses are looking at. Runs through every word once when the page
 * opens, so the joke lands without a mouse too, and then waits to be pointed at.
 */
export function useReel() {
    const [at, setAt] = useState(0);
    const [flip, setFlip] = useState<number | null>(null);
    const timer = useRef(0);

    const show = useCallback((next: number) => {
        window.clearInterval(timer.current);
        setAt(next);
        setFlip(null);
        if (words[next].id !== "blog" || stillPreferred()) return;
        let count = 0;
        timer.current = window.setInterval(() => {
            setFlip(count++);
            if (count === flips.length) window.clearInterval(timer.current);
        }, FLIP_MS);
    }, []);

    const next = useCallback(() => show((at + 1) % words.length), [at, show]);

    useEffect(() => {
        for (const picture of [...words.map((word) => word.art), ...flips]) new Image().src = picture;
        if (stillPreferred()) return;
        let index = 0;
        timer.current = window.setInterval(() => {
            index = (index + 1) % words.length;
            setAt(index);
            if (index === 0) window.clearInterval(timer.current);
        }, INTRO_MS);
        return () => window.clearInterval(timer.current);
    }, []);

    return { at, show, next, src: flip === null ? words[at].art : flips[flip], quick: flip !== null };
}
