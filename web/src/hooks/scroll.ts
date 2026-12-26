import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigationType } from "react-router";

/** How far down each visited page was, by its place in the history. */
const positions = new Map<string, number>();

/** Starts every new page at the top, and puts you back where you were when you go back. */
export default function ScrollToTop() {
    const { pathname, key } = useLocation();
    const goingBack = useNavigationType() === "POP";
    const shown = useRef("");

    useLayoutEffect(() => {
        if (shown.current !== pathname) window.scrollTo(0, (goingBack && positions.get(key)) || 0);
        shown.current = pathname;
        const save = () => positions.set(key, window.scrollY);
        window.addEventListener("scroll", save, { passive: true });
        return () => window.removeEventListener("scroll", save);
    }, [pathname, key, goingBack]);

    return null;
}
