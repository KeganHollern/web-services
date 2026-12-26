import type { editor } from "monaco-editor";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { MonacoBinding } from "y-monaco";

import { BackLink } from "@/components/back-link";
import { CopyButton } from "@/components/copy-button";
import { Face } from "@/components/face";
import { Editor } from "@/components/monaco-editor/editor";
import { PageMeta } from "@/components/page-meta";
import { useCollaborativeEditor, type CollaborativeEditor } from "@/hooks/use-collaborative-editor";
import "@/styles/poster.css";
import "@/styles/y-remote-cursors.css";

import "./edit.css";
import { cursorStyles, readPeople, type Person } from "./people";
import { Screen } from "./screen";
import { useView } from "./use-view";

const createDocId = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export function EditPage() {
    const { hash } = useLocation();
    const navigate = useNavigate();
    const [fresh] = useState(createDocId);
    const docId = hash.slice(1) || fresh;

    useEffect(() => {
        // Replaces the address without a document, or Back would bring you there and straight into a new one.
        if (!hash) navigate({ hash: fresh }, { replace: true });
    }, [hash, fresh, navigate]);

    const collab = useCollaborativeEditor(docId);
    const [instance, setInstance] = useState<editor.IStandaloneCodeEditor | null>(null);
    useBinding(instance, collab);
    const people = usePeople(collab?.awareness);
    const view = useView(instance, collab);

    return (
        <div className="poster edit">
            <PageMeta
                title="Collaborative editor"
                description="Real-time collaborative markdown editing in the browser. Share a link to edit together."
            />
            <header className="edit-top">
                <div className="edit-face">
                    <BackLink to="/" className="edit-home">
                        Home
                    </BackLink>
                    <Face>
                        <Screen {...view} />
                    </Face>
                </div>
                <h1>Editor</h1>
                <div className="edit-side">
                    <p>Anyone with this link can type here with you. It&apos;s gone a day after the last person leaves.</p>
                    <CopyButton text={`${window.location.origin}/edit#${docId}`} className="poster-button">
                        Copy link
                    </CopyButton>
                </div>
                <People people={people} status={collab?.status ?? "connecting"} />
            </header>
            <main className="edit-text">
                <Editor language="markdown" label="Document" onMount={setInstance} />
            </main>
        </div>
    );
}

const SHOWN = 5;

function People({ people, status }: { people: Person[]; status: CollaborativeEditor["status"] }) {
    // It drops to "connecting" on every new try, so that alone doesn't mean it's the first one.
    const [wasConnected, setWasConnected] = useState(false);
    if (status === "connected" && !wasConnected) setWasConnected(true);

    const connected = status === "connected";
    const lost = !connected && wasConnected;

    return (
        <div className="edit-people">
            <p role="status" data-lost={lost || undefined}>
                {connected ? "Connected" : lost ? "Connection lost. Keep typing, it's sent when you're back." : "Connecting"}
            </p>
            {connected && (
                <ul aria-label="In this document">
                    {people.slice(0, SHOWN).map((person) => (
                        <li key={person.id}>
                            <span className="edit-color" style={{ background: person.you ? "var(--red)" : person.color }} aria-hidden />
                            {person.you ? `You, as ${person.name}` : person.name}
                        </li>
                    ))}
                    {people.length > SHOWN && <li>and {people.length - SHOWN} more</li>}
                </ul>
            )}
        </div>
    );
}

/** Everyone in the document, and the colors of their cursors in the text. */
function usePeople(awareness: CollaborativeEditor["awareness"] | undefined): Person[] {
    const [people, setPeople] = useState<Person[]>([]);

    useEffect(() => {
        if (!awareness) return;
        const styles = document.createElement("style");
        document.head.append(styles);
        let known = "";
        // It also changes with every move of a cursor, which isn't news here.
        const update = () => {
            const now = readPeople(awareness);
            const next = JSON.stringify(now);
            if (next === known) return;
            known = next;
            styles.textContent = cursorStyles(now);
            setPeople(now);
        };
        update();
        // When someone leaves, the server has everyone say hello again. Waiting a moment keeps the names from blinking.
        let timer = 0;
        const updateSoon = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(update, 100);
        };
        awareness.on("change", updateSoon);
        return () => {
            window.clearTimeout(timer);
            awareness.off("change", updateSoon);
            styles.remove();
        };
    }, [awareness]);

    return people;
}

/** Ties the editor to the shared document. */
function useBinding(instance: editor.IStandaloneCodeEditor | null, collab: CollaborativeEditor | null) {
    const ytext = collab?.ytext;
    const awareness = collab?.awareness;

    useEffect(() => {
        const model = instance?.getModel();
        if (!instance || !model || !ytext || !awareness) return;
        const binding = new MonacoBinding(ytext, model, new Set([instance]), awareness);

        // y-monaco redraws the cursors at once when someone moves, which can be in the middle of a change to the text.
        // Monaco then throws "Invoking deltaDecorations recursively", so it waits for the next frame.
        const inner = binding as unknown as { _rerenderDecorations?: () => void };
        const redraw = inner._rerenderDecorations;
        let frame = 0;
        if (redraw) {
            inner._rerenderDecorations = () => {
                frame ||= requestAnimationFrame(() => {
                    frame = 0;
                    redraw.call(binding);
                });
            };
        }
        return () => {
            cancelAnimationFrame(frame);
            binding.destroy();
        };
    }, [instance, ytext, awareness]);
}
