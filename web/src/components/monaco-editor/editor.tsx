import { Editor as MonacoEditor, loader, type Monaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";

import { ASMLanguageDefinition, SQFLanguageDefinition } from "./constants";
import { poster } from "./theme";

type EditorProps = {
    language: string;
    /** Read out for people who can't see the page. */
    label: string;
    onMount: (editor: editor.IStandaloneCodeEditor) => void;
};

loader.init().then((monaco) => {
    monaco.languages.register({ id: "sqf" });
    monaco.languages.setMonarchTokensProvider("sqf", SQFLanguageDefinition);

    monaco.languages.register({ id: "asm" });
    monaco.languages.setMonarchTokensProvider("asm", ASMLanguageDefinition);
});

const defineTheme = (monaco: Monaco) => monaco.editor.defineTheme("poster", poster);

/** Fills its parent, which has to be positioned. */
export function Editor({ language, label, onMount }: EditorProps) {
    const mounted = (instance: editor.IStandaloneCodeEditor, monaco: Monaco) => {
        onMount(instance);
        // It measures letters once, so the cursor would drift if the font came in later.
        document.fonts.ready.then(() => monaco.editor.remeasureFonts());
    };

    return (
        <MonacoEditor
            // This replaces its own styles, and it needs to be a flexbox to get its height.
            wrapperProps={{ style: { position: "absolute", inset: 0, display: "flex" } }}
            theme="poster"
            defaultLanguage={language}
            beforeMount={defineTheme}
            onMount={mounted}
            loading={null}
            options={{
                ariaLabel: label,
                automaticLayout: true,
                fontFamily: '"Google Sans Code", ui-monospace, monospace',
                fontSize: 16,
                hideCursorInOverviewRuler: true,
                lineNumbersMinChars: 3,
                minimap: { enabled: false },
                // Room for the names over other people's cursors on the first line.
                padding: { top: 24, bottom: 24 },
                wordWrap: "on",
            }}
        />
    );
}
