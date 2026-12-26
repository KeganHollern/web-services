import { readdirSync, readFileSync } from "node:fs";

import { createElement } from "react";
import { bundledLanguages } from "shiki";
import { describe, expect, it } from "vitest";

import { readFence } from "./fence";
import { COLORS, highlight } from "./highlight";

const folder = `${import.meta.dirname}/posts`;
const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".mdx"));

/** The colour of every piece of code, by its text. */
async function colors(code: string, language: string) {
    const html = await highlight(code, language);
    return new Map([...html.matchAll(/<span style="color:(#\w+)">([^<]+)<\/span>/g)].map(([, color, text]) => [text.trim(), color.toLowerCase()]));
}

describe("code blocks", () => {
    it("knows every language the posts use", () => {
        const used = files.flatMap((file) => [...readFileSync(`${folder}/${file}`, "utf8").matchAll(/^\s*```(\S+)/gm)].map((match) => match[1]));
        expect(used.length).toBeGreaterThan(200);
        for (const language of new Set(used)) {
            expect(language === "sqf" || language === "text" || language in bundledLanguages, language).toBe(true);
        }
    });

    it("gives every kind of code its own colour", () => {
        expect(new Set(Object.values(COLORS)).size).toBe(Object.keys(COLORS).length);
    });

    it("only uses the poster's colours", async () => {
        const own = new Set(Object.values(COLORS));
        for (const [code, language] of [['#include <a>\nint main() { return "x"[0]; } // hi', "cpp"], ["mov eax, 1 ; hi", "asm"], ['{"a": 1}', "json"], ["cd /etc", "bash"]]) {
            const html = (await highlight(code, language)).toLowerCase();
            for (const [color] of html.matchAll(/#[0-9a-f]{6}/g)) expect(own, `${color} in ${language}`).toContain(color);
        }
    });

    it("escapes code and leaves unknown languages plain", async () => {
        const html = await highlight('<b onclick="x">', "nonsense");
        expect(html).toContain("&#x3C;b");
        expect(html).not.toContain("<b ");
    });

    it("reads the code and language out of what MDX passes", () => {
        const code = createElement("code", { className: "language-sqf" }, 'hint "hi";\n');
        expect(readFence(code)).toEqual({ code: 'hint "hi";', language: "sqf" });
        expect(readFence(createElement("code", {}, "a\n\nb\n"))).toEqual({ code: "a\n\nb", language: "text" });
        expect(readFence("bare")).toEqual({ code: "bare", language: "text" });
    });
});

describe("SQF", () => {
    it("tells commands, keywords, variables, strings and comments apart", async () => {
        const found = await colors('if (alive _unit) then { _unit setDamage 1; hint "done"; MyTag_total = 2; }; // bye', "sqf");
        const kinds = [found.get("if"), found.get("setDamage"), found.get("_unit"), found.get('"done"'), found.get("MyTag_total"), found.get("// bye")];
        expect(kinds).not.toContain(undefined);
        expect(new Set(kinds).size).toBe(kinds.length);
    });

    it("ignores case, like the game does", async () => {
        const found = await colors("SYSTEMCHAT _a; systemChat _a;", "sqf");
        expect(found.get("SYSTEMCHAT")).toBe(COLORS["#79b8ff"]);
        expect(found.get("systemChat")).toBe(COLORS["#79b8ff"]);
    });
});
