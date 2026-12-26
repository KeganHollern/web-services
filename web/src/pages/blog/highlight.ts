import { bundledLanguages, createHighlighter, type BundledLanguage, type Highlighter } from "shiki";

import { code } from "@/lib/code-colors";

import { LanguageShortToFull } from "./constants";
import { sqfGrammar } from "./sqf-grammar";

/**
 * GitHub's theme decides which parts of the code get their own colour, and each of its colours
 * is swapped for one that suits the poster. Keep these all different, or parts of the code blend together.
 */
export const COLORS: Record<string, string> = {
    "#24292e": code.background, // background
    "#e1e4e8": code.plain, // plain code
    "#6a737d": code.comment, // comments
    "#f97583": code.keyword, // keywords and operators
    "#79b8ff": code.constant, // built-in commands, numbers and constants
    "#b392f0": code.name, // names of functions, types and SQF globals
    "#9ecbff": code.string, // strings
    "#ffab70": code.variable, // variables and parameters
    "#85e89d": code.tag, // tags
    "#dbedff": code.pattern, // regular expressions
    "#fdaeb7": code.invalid, // invalid code
};

let highlighter: Promise<Highlighter> | undefined;

/** Code as coloured HTML. Languages Shiki doesn't know come back as plain text. */
export async function highlight(code: string, name: string): Promise<string> {
    highlighter ??= createHighlighter({ themes: ["github-dark"], langs: [sqfGrammar] });
    const shiki = await highlighter;

    let lang = LanguageShortToFull[name] ?? name;
    if (!shiki.getLoadedLanguages().includes(lang)) {
        if (lang in bundledLanguages) await shiki.loadLanguage(bundledLanguages[lang as BundledLanguage]);
        else lang = "plaintext";
    }
    return shiki.codeToHtml(code, { lang, theme: "github-dark", colorReplacements: COLORS });
}
