import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { CopyButton } from "@/components/copy-button";
import { Lightbox } from "@/components/lightbox";

import { readFence } from "./fence";
import { highlight } from "./highlight";
import "./code-block.css";

/** Longer blocks start out folded. */
const LONG = 20;

const SHELLS = ["bash", "shell", "sh"];

/** A ``` block: coloured code, with `$` in front of shell commands, that can be copied, unfolded and seen full screen. */
export function CodeBlock({ children }: { children?: ReactNode }) {
    const { code, language } = readFence(children);
    const [html, setHtml] = useState("");
    const [open, setOpen] = useState(false);
    const [full, setFull] = useState(false);
    const block = useRef<HTMLDivElement>(null);

    useEffect(() => {
        let wanted = true;
        highlight(code, language).then(
            (result) => wanted && setHtml(result),
            () => wanted && setHtml(""),
        );
        return () => {
            wanted = false;
        };
    }, [code, language]);

    const lines = code.split("\n").length;
    const long = lines > LONG;

    const toggle = () => {
        flushSync(() => setOpen(!open));
        // Folding a long block takes away the lines you were looking at, so go back to where it starts.
        if (open) block.current?.scrollIntoView({ block: "nearest" });
    };

    const shell = SHELLS.includes(language) || undefined;
    const view = html ? (
        <div className="code-view" data-shell={shell} dangerouslySetInnerHTML={{ __html: html }} />
    ) : (
        // The same code without colours, until the highlighter is ready.
        <div className="code-view" data-shell={shell}>
            <pre tabIndex={0}>
                <code>
                    {code.split("\n").map((line, index) => (
                        <span key={index} className="line">
                            {index > 0 && "\n"}
                            {line}
                        </span>
                    ))}
                </code>
            </pre>
        </div>
    );

    return (
        <div ref={block} className="code" data-folded={(long && !open) || undefined} data-open={(long && open) || undefined}>
            {view}
            <div className="code-tools">
                {long && (
                    <button type="button" className="code-fold" aria-expanded={open} onClick={toggle}>
                        {open ? "Show less" : `Show all ${lines} lines`}
                    </button>
                )}
                <CopyButton text={code} />
                <button type="button" onClick={() => setFull(true)}>
                    Full screen
                </button>
            </div>
            <Lightbox open={full} onOpenChange={setFull} label="Code" className="poster-colors code-full">
                {view}
                <div className="code-tools">
                    <CopyButton text={code} />
                </div>
            </Lightbox>
        </div>
    );
}
