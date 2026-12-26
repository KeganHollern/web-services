import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { pushSecret } from "@/api/secret";
import { BackLink } from "@/components/back-link";
import { CopyButton } from "@/components/copy-button";
import { Face } from "@/components/face";
import { PageMeta } from "@/components/page-meta";
import { encryptSecret } from "@/lib/crypto";
import "@/styles/poster.css";

import { Burning, FireLight } from "./burning";
import { Letter } from "./letter";
import { createKey, secretLink } from "./link";
import "./secret.css";

export function SecretEditorPage() {
    const [text, setText] = useState("");
    const [link, setLink] = useState("");
    /** What was in the box, only while it burns. */
    const [burning, setBurning] = useState<{ text: string; height: number; scroll: number }>();
    const [saving, setSaving] = useState(false);
    const [problem, setProblem] = useState("");
    const form = useRef<HTMLFormElement>(null);
    const face = useRef<HTMLDivElement>(null);
    const box = useRef<HTMLTextAreaElement>(null);
    const copy = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        // Straight to typing, but not on a phone, where the keyboard would cover the page.
        if (!link && window.matchMedia("(pointer: fine)").matches) box.current?.focus({ preventScroll: true });
        if (link) copy.current?.focus({ preventScroll: true });
    }, [link]);

    useEffect(() => {
        const save = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
            event.preventDefault();
            form.current?.requestSubmit();
        };
        window.addEventListener("keydown", save);
        return () => window.removeEventListener("keydown", save);
    }, []);

    const burntOut = useCallback(() => setBurning(undefined), []);

    const writeAnother = () => {
        burntOut();
        setLink("");
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (saving) return;
        if (!text.trim()) {
            box.current?.focus();
            return;
        }
        setSaving(true);
        setProblem("");
        try {
            const key = createKey();
            const id = await pushSecret(await encryptSecret(text, key));
            if (box.current && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
                setBurning({ text, height: box.current.offsetHeight, scroll: box.current.scrollTop });
            }
            setLink(secretLink(window.location.origin, id, key));
            setText("");
        } catch {
            setProblem("That didn't save, so there's no link yet. Your text is still here, so try again.");
        }
        setSaving(false);
    };

    return (
        <div className="poster secret">
            <PageMeta
                title="Encrypted one-time secrets"
                description="Turn a password or a note into a link that only works once. It's encrypted in your browser, and the key never leaves the link."
            />
            <div ref={face} className="secret-face">
                <BackLink to="/" className="secret-home">
                    Home
                </BackLink>
                <div className="secret-portrait">
                    <Face>
                        <Letter text={burning?.text ?? (link.replace(/[/#-]+/g, " ") || text)} onScreen={!!link && !burning} />
                    </Face>
                    <FireLight />
                </div>
            </div>
            <main>
                <div className="secret-side">
                    <h1>Secret</h1>
                    {link ? (
                        <p>Send this link to one person. Once they open it, it&apos;s gone. Unopened ones don&apos;t last forever, so send it soon.</p>
                    ) : (
                        <p>
                            Write something and get a link that only works once. It&apos;s locked in your browser before it&apos;s sent, and the
                            key is only in the link, so I can&apos;t read it.
                        </p>
                    )}
                </div>
                {link ? (
                    <div>
                        <div className="secret-stage" data-burning={burning && ""}>
                            {burning && (
                                <>
                                    <pre
                                        className="secret-box"
                                        aria-hidden
                                        ref={(old) => {
                                            if (old) old.scrollTop = burning.scroll;
                                        }}
                                    >
                                        {burning.text}
                                    </pre>
                                    <Burning hides="burnt" face={face} onDone={burntOut} />
                                </>
                            )}
                            <p className="secret-box" style={{ minBlockSize: burning?.height }}>
                                <span>{link}</span>
                            </p>
                        </div>
                        <div className="secret-actions">
                            <CopyButton ref={copy} text={link} className="poster-button">
                                Copy link
                            </CopyButton>
                            <button type="button" className="secret-again" onClick={writeAnother}>
                                Write another
                            </button>
                        </div>
                    </div>
                ) : (
                    <form ref={form} className="secret-form" onSubmit={submit}>
                        <textarea
                            ref={box}
                            className="secret-box"
                            aria-label="Your secret"
                            placeholder="Write or paste it here"
                            spellCheck={false}
                            autoComplete="off"
                            autoCapitalize="off"
                            value={text}
                            onChange={(event) => setText(event.target.value)}
                        />
                        <div className="secret-actions">
                            <button className="poster-button" aria-disabled={saving}>
                                {saving ? "Locking it" : "Get the link"}
                            </button>
                            <p role="alert">{problem}</p>
                        </div>
                    </form>
                )}
            </main>
        </div>
    );
}
