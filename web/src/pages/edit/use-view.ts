import type { editor } from "monaco-editor";
import { useEffect, useState } from "react";
import * as Y from "yjs";

import type { CollaborativeEditor } from "@/hooks/use-collaborative-editor";

import { readPeople } from "./people";
import { caretAt, drawLines, firstLine, ROWS, type Line } from "./view";

type Caret = { id: number; row: number; at: number; color: string; you: boolean };
export type View = { lines: Line[]; carets: Caret[] };

const nothing: View = { lines: [], carets: [{ id: 0, row: 0, at: 0, color: "#ff5236", you: true }] };

/** What the document looks like from where you are in it, kept up to date. */
export function useView(instance: editor.IStandaloneCodeEditor | null, collab: CollaborativeEditor | null): View {
    const [view, setView] = useState(nothing);
    const awareness = collab?.awareness;
    const ydoc = collab?.ydoc;

    useEffect(() => {
        const model = instance?.getModel();
        if (!instance || !model || !awareness || !ydoc) return;

        const look = () => {
            const cursor = instance.getPosition() ?? { lineNumber: 1, column: 1 };
            const seen = instance.getVisibleRanges()[0];
            const first = firstLine(seen?.startLineNumber ?? 1, seen?.endLineNumber ?? 1, cursor.lineNumber);
            const lines: string[] = [];
            for (let n = first; n < first + ROWS && n <= model.getLineCount(); n++) lines.push(model.getLineContent(n));

            const carets: Caret[] = [];
            const states = awareness.getStates();
            for (const { id, color, you } of readPeople(awareness)) {
                let spot: { lineNumber: number; column: number } | undefined = you ? cursor : undefined;
                const head = states.get(id)?.selection?.head;
                if (!you && head) {
                    const place = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(head), ydoc);
                    if (place) spot = model.getPositionAt(place.index);
                }
                const row = spot ? spot.lineNumber - first : -1;
                if (!spot || row < 0 || row >= lines.length) continue;
                carets.push({ id, row, at: caretAt(lines[row], spot.column), color: you ? "#ff5236" : color, you });
            }
            setView({ lines: drawLines(lines), carets });
        };

        // However much happens at once, it looks once per frame.
        let frame = 0;
        const lookSoon = () => {
            frame ||= requestAnimationFrame(() => {
                frame = 0;
                look();
            });
        };
        lookSoon();
        const listeners = [
            instance.onDidChangeModelContent(lookSoon),
            instance.onDidChangeCursorPosition(lookSoon),
            instance.onDidScrollChange(lookSoon),
        ];
        awareness.on("change", lookSoon);
        return () => {
            cancelAnimationFrame(frame);
            listeners.forEach((listener) => listener.dispose());
            awareness.off("change", lookSoon);
        };
    }, [instance, awareness, ydoc]);

    return view;
}
