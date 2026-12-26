import type { ReactNode } from "react";

import portrait from "@/assets/home-portrait.webp";

import { Reflection } from "./reflection";
import "./face.css";

type FaceProps = {
    /** A picture to reflect in both lenses. */
    src?: string;
    quick?: boolean;
    /** Something drawn in the lenses instead, like a LensView. A picture sweeps in over it. */
    children?: ReactNode;
};

/** The portrait, cropped to the sunglasses. */
export function Face({ src, quick, children }: FaceProps) {
    return (
        <svg className="face" viewBox="100 224 476 172" aria-hidden>
            <image href={portrait} x="0" y="110" width="660" height="470" />
            {children}
            {src && <Reflection src={src} quick={quick} over={!!children} />}
        </svg>
    );
}
