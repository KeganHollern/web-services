import type { editor } from "monaco-editor";

import { code } from "@/lib/code-colors";

const token = (names: string, color: string, fontStyle?: string) =>
    names.split(" ").map((name) => ({ token: name, foreground: color.slice(1), ...(fontStyle && { fontStyle }) }));

/** The site's colors. What a theme doesn't name keeps Monaco's own dark color. */
export const poster: editor.IStandaloneThemeData = {
    base: "vs-dark",
    inherit: true,
    rules: [
        ...token("comment", code.comment),
        ...token("keyword operator.sql predefined.sql metatag", code.keyword),
        ...token("number number.hex number.float constant predefined attribute.value.number attribute.value.unit string.escape", code.constant),
        ...token("type type.identifier variable.bis namespace attribute.name", code.name),
        ...token("string string.quote attribute.value", code.string),
        ...token("variable.local variable.register variable.predefined variable.parameter", code.variable),
        ...token("tag", code.tag),
        ...token("regexp annotation", code.pattern),
        ...token("invalid", code.invalid),
        ...token("identifier delimiter operator variable variable.global", code.plain),
        // Markdown
        ...token("keyword.md", code.keyword, "bold"),
        ...token("strong.md", code.plain, "bold"),
        ...token("emphasis.md", code.plain, "italic"),
        ...token("string.link.md", code.name),
        ...token("string.md", code.constant),
        ...token("variable.md variable.source.md", code.string),
    ],
    colors: {
        "editor.background": "#0c0b0a",
        "editor.foreground": code.plain,
        "editorCursor.foreground": "#ff5236",
        "editor.lineHighlightBackground": "#161412",
        "editor.lineHighlightBorder": "#00000000",
        "editorLineNumber.foreground": "#5c564e",
        "editorLineNumber.activeForeground": code.comment,
        "editor.selectionBackground": "#ff523666",
        "editor.inactiveSelectionBackground": "#ff523633",
        "editor.selectionHighlightBackground": "#ff523633",
        "editor.wordHighlightBackground": "#f0e7d61f",
        "editor.findMatchBackground": "#edbd6299",
        "editor.findMatchHighlightBackground": "#edbd6244",
        "editorIndentGuide.background1": "#2a2724",
        "editorIndentGuide.activeBackground1": "#3a3631",
        "editorWhitespace.foreground": "#3a3631",
        "editorBracketMatch.background": "#2a2724",
        "editorBracketMatch.border": "#00000000",
        "editorBracketHighlight.foreground1": code.constant,
        "editorBracketHighlight.foreground2": code.variable,
        "editorBracketHighlight.foreground3": code.name,
        "editorBracketHighlight.unexpectedBracket.foreground": code.invalid,
        "editorWidget.background": code.background,
        "editorWidget.border": "#3a3631",
        "editorSuggestWidget.selectedBackground": "#2a2724",
        "menu.background": code.background,
        "menu.foreground": code.plain,
        "menu.selectionBackground": "#2a2724",
        "input.background": "#0c0b0a",
        "input.border": "#3a3631",
        focusBorder: "#ff5236",
        "scrollbarSlider.background": "#f0e7d61f",
        "scrollbarSlider.hoverBackground": "#f0e7d633",
        "scrollbarSlider.activeBackground": "#f0e7d64d",
        "scrollbar.shadow": "#00000000",
        "editorOverviewRuler.border": "#00000000",
    },
};
