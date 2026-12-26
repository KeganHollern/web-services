import { describe, expect, it, vi } from "vitest";

import { redraw, silenceCheck } from "@/hooks/use-collaborative-editor";

import { cursorStyles, peopleIn } from "./people";
import { caretAt, COLUMNS, drawLines, firstLine, ROWS } from "./view";

describe("the document in the glasses", () => {
    it("turns words into bars where they are on the line", () => {
        expect(drawLines(["# Hi there", "\tok"])).toEqual([
            { heading: true, bars: [{ at: 0, length: 1 }, { at: 2, length: 2 }, { at: 5, length: 5 }] },
            { heading: false, bars: [{ at: 4, length: 2 }] },
        ]);
    });

    it("never draws outside the lens", () => {
        const lines = drawLines(Array.from({ length: 50 }, () => "word ".repeat(40) + "x".repeat(200)));
        expect(lines).toHaveLength(ROWS);
        for (const { at, length } of lines.flatMap((line) => line.bars)) expect(at + length).toBeLessThanOrEqual(COLUMNS);
        expect(caretAt("x".repeat(300), 250)).toBe(COLUMNS);
    });

    it("puts cursors after wide tabs", () => {
        expect(caretAt("\tab", 2)).toBe(4);
        expect(caretAt("\tab", 1)).toBe(0);
    });

    it("follows your scrolling, and your typing when that's lower on the screen", () => {
        expect(firstLine(10, 40, 12)).toBe(10);
        expect(firstLine(10, 40, 30)).toBe(30 - ROWS + 1);
        expect(firstLine(10, 40, 90)).toBe(10);
    });
});

describe("people", () => {
    const states = new Map<number, { user?: { name?: unknown; color?: unknown } }>([
        [3, { user: { name: "Bold Eagle", color: "#3b82f6" } }],
        [7, { user: { name: "Calm Turtle", color: "#22c55e" } }],
        [9, {}],
    ]);

    it("lists you first, and nobody without a name yet", () => {
        expect(peopleIn(states, 7).map((person) => person.name)).toEqual(["Calm Turtle", "Bold Eagle"]);
    });

    it("doesn't let another browser put its own styles on your page", () => {
        const sneaky = new Map([
            [1, { user: { name: '"} body { display: none } a::after { content: "', color: "#ff0000" } }],
            [2, { user: { name: "ok", color: "red; background: url(https://example.com)" } }],
        ]);
        const people = peopleIn(sneaky, 0);
        expect(people).toHaveLength(1);
        expect(cursorStyles(people)).not.toMatch(/body \{|url\(/);
        expect(cursorStyles(people).split("{")).toHaveLength(4);
    });

    it("leaves your own cursor alone", () => {
        expect(cursorStyles(peopleIn(states, 7))).not.toContain("-7");
    });

    it("draws another name when someone who goes first has yours", () => {
        const all = ["a", "b", "c"];
        expect(redraw("a", ["b"], ["b", "a"], all)).toBe("a");
        expect(redraw("a", ["a"], ["a", "b"], all)).toBe("c");
        expect(redraw("a", ["a"], ["a", "b", "c"], all)).toBe("a");
    });

    describe("a connection that goes quiet", () => {
        const connection = () => ({ shouldConnect: true, wsconnected: true, wsconnecting: false, wsLastMessageReceived: 1, connect: vi.fn(), disconnect: vi.fn() });

        it("is left alone while answers come in, however slowly", () => {
            const provider = connection();
            const check = silenceCheck(provider);
            for (let i = 0; i < 20; i++) {
                if (i % 2) provider.wsLastMessageReceived += 60_000;
                check();
            }
            expect(provider.disconnect).not.toHaveBeenCalled();
        });

        it("is started again after three checks without an answer", () => {
            const provider = connection();
            const check = silenceCheck(provider);
            check();
            check();
            expect(provider.disconnect).not.toHaveBeenCalled();
            check();
            expect(provider.disconnect).toHaveBeenCalledTimes(1);
            expect(provider.connect).toHaveBeenCalledTimes(1);
        });

        it("stays closed once you've left", () => {
            const provider = { ...connection(), shouldConnect: false };
            const check = silenceCheck(provider);
            for (let i = 0; i < 6; i++) check();
            expect(provider.connect).not.toHaveBeenCalled();
        });
    });
});
