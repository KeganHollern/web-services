import { Link, useLocation } from "react-router";

import youAreLost from "@/assets/you-are-lost.gif";
import youAreLostStill from "@/assets/you-are-lost-still.webp";
import { BackLink } from "@/components/back-link";
import { Face } from "@/components/face";
import { FitLines } from "@/components/fit-lines";
import { PageMeta } from "@/components/page-meta";
import "@/styles/poster.css";

import { readable } from "./readable";
import "./lost.css";

const WAYS_OUT = {
    "/": "Take me home",
    "/blog": "Take me to the blog",
    "/secret": "Take me to Secret",
    "/edit": "Take me to the Editor",
    "/share": "Take me to Share",
};

/** `section` is where the visitor was looking. The glasses play the scene the headline is from. */
export function PageNotFound({ section = "/" }: { section?: keyof typeof WAYS_OUT }) {
    const { pathname } = useLocation();
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    return (
        <div className="poster lost">
            <PageMeta title="Page not found" description="There's nothing here." />
            {/* The server answers every address with this app, so search engines have to hear it from the page. */}
            <meta name="robots" content="noindex" />
            <div className="lost-face">
                <BackLink to="/" className="lost-home">
                    Home
                </BackLink>
                <Face src={still ? youAreLostStill : youAreLost} />
            </div>
            <main>
                {/* Only one of them shows, depending on how wide the page is. */}
                <div className="lost-wide">
                    <FitLines as="h1" lines={["Well then you are lost!"]} />
                </div>
                <div className="lost-narrow">
                    <FitLines as="h1" lines={["Well then", "you are lost!"]} />
                </div>
                <p>There&apos;s nothing at {readable(pathname)}</p>
                <Link to={section} className="poster-button">
                    {WAYS_OUT[section]}
                </Link>
            </main>
        </div>
    );
}
