import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useParams } from "react-router";

import { fetchSecret, SecretGone } from "@/api/secret";
import portrait from "@/assets/home-portrait.webp";
import { BackLink } from "@/components/back-link";
import { CopyButton } from "@/components/copy-button";
import { Face } from "@/components/face";
import { PageMeta } from "@/components/page-meta";
import { decryptSecret } from "@/lib/crypto";
import "@/styles/poster.css";

import { Burning, FireLight } from "./burning";
import { Letter } from "./letter";
import { readKey } from "./link";
import "./secret.css";

type Phase = "opening" | "open" | "unreachable" | "incomplete" | "gone" | "locked";

const messages: Record<Phase, string> = {
    opening: "Someone sent you a secret. Opening it now.",
    open: "This was the only copy. If you need it later, save it now, because it's gone when you close this page.",
    unreachable: "I couldn't get it from the server. Check your connection and try again.",
    incomplete: "Part of this link is missing, so I didn't open it. Ask for the whole link.",
    gone: "This secret is gone. Someone already opened it, or it waited too long.",
    locked: "The key in this link doesn't fit, and opening it used up the secret. Ask for a new link.",
};

/** Stands in for the words until the secret is open. */
const UNREAD = "xxxx xxx xxxxxxx xx xxxxx\nxxxxxxx xxxx xx xxxxxxxxx\nxxx xxxxxxxx xxxx\n\nxxxxxx xx xxxxxxx xxxx\nxxxx xxxxxxxxxx xxx xxx\nxxxxxxxx xxxxx\n\nxxxxx xxxxxxx";

/** So there's a face to light up. A slow connection shows the secret without waiting for it. */
async function portraitReady() {
    const image = new Image();
    image.src = portrait;
    await Promise.race([
        Promise.allSettled([image.decode(), document.fonts.ready]),
        new Promise((done) => window.setTimeout(done, 1500)),
    ]);
}

/** Starts over when the link changes, like when someone pastes the whole one over a cut-off one. */
export function SecretViewerPage() {
    const { id = "" } = useParams();
    const { hash } = useLocation();
    return <SealedSecret key={id + hash} id={id} hash={hash} />;
}

function SealedSecret({ id, hash }: { id: string; hash: string }) {
    const key = readKey(hash);
    const [phase, setPhase] = useState<Phase>(key ? "opening" : "incomplete");
    const [text, setText] = useState("");
    const [burning, setBurning] = useState(false);
    const face = useRef<HTMLDivElement>(null);
    const secret = useRef<HTMLPreElement>(null);
    const started = useRef(false);

    const burntOut = useCallback(() => setBurning(false), []);

    const open = useCallback(async () => {
        if (!key) return;
        setPhase("opening");
        let sealed: string;
        try {
            sealed = await fetchSecret(id);
        } catch (error) {
            setPhase(error instanceof SecretGone ? "gone" : "unreachable");
            return;
        }
        try {
            const opened = await decryptSecret(sealed, key);
            await portraitReady();
            setText(opened);
            setBurning(window.matchMedia("(prefers-reduced-motion: no-preference)").matches);
            setPhase("open");
        } catch {
            setPhase("locked");
        }
    }, [id, key]);

    useEffect(() => {
        // Once someone is looking. Browsers can load a page they only expect you to visit, and that would use up the secret.
        const start = () => {
            if (document.hidden || started.current) return;
            started.current = true;
            void open();
        };
        start();
        document.addEventListener("visibilitychange", start);
        return () => document.removeEventListener("visibilitychange", start);
    }, [open]);

    useEffect(() => {
        // Ctrl+A selects the secret, without the rest of the page.
        const selectSecret = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "a") return;
            if (!secret.current) return;
            event.preventDefault();
            window.getSelection()?.selectAllChildren(secret.current);
        };
        window.addEventListener("keydown", selectSecret);
        return () => window.removeEventListener("keydown", selectSecret);
    }, []);

    return (
        <div className="poster secret" data-phase={phase}>
            <PageMeta
                title="View encrypted secret"
                description="Someone sent you a secret that can only be opened once. It's decrypted in your browser with the key from the link."
            />
            <div ref={face} className="secret-face">
                <BackLink to="/" className="secret-home">
                    Home
                </BackLink>
                <div className="secret-portrait">
                    <Face src={phase === "gone" || phase === "locked" ? "/art/secret.webp" : undefined}>
                        <Letter text={phase === "open" && !burning ? text : UNREAD} onScreen={phase === "open" && !burning} />
                    </Face>
                    <FireLight />
                </div>
            </div>
            <main>
                <div className="secret-side">
                    <h1>Secret</h1>
                    <p role="status">{messages[phase]}</p>
                    <div className="secret-actions">
                        {phase === "unreachable" && (
                            <button type="button" className="poster-button" onClick={open}>
                                Try again
                            </button>
                        )}
                        {phase !== "opening" && phase !== "unreachable" && (
                            <Link to="/secret" className="secret-again">
                                Write your own
                            </Link>
                        )}
                    </div>
                </div>
                {phase === "open" && (
                    <div className="secret-stage" data-burning={burning ? "" : undefined}>
                        <pre ref={secret} className="secret-box" aria-label="The secret">
                            {text}
                        </pre>
                        <CopyButton icon text={text} className="secret-copy">
                            Copy the secret
                        </CopyButton>
                        {burning && <Burning hides="unburnt" face={face} onDone={burntOut} />}
                    </div>
                )}
            </main>
        </div>
    );
}
