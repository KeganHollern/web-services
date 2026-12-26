import { describe, expect, it } from "vitest";

import { decryptSecret, encryptSecret } from "@/lib/crypto";

import { createKey, readKey, secretLink } from "./link";
import { COLUMNS, redact, ROWS } from "./redact";

describe("locking a secret", () => {
    it("still opens secrets that were locked before the redesign", async () => {
        const sealed = "jRuwpm2t5tEAhr3zTXfLouAKdTJT3QZMkzFWBedohLlWNazfbmuQSNZmt9py5xsmSLhYkbzvHoFAiOmsZ8loHUqGzmxbUx3BoMnQrpCUCix5mhkf";
        const text = 'p\u00e4ssword: "hunter2"\n\n  two spaces \u{1f98a}\n';
        expect(await decryptSecret(sealed, "00112233445566778899aabbccddeeff00112233")).toBe(text);
    });

    it("gives back exactly what went in, however long it is", async () => {
        const key = createKey();
        for (const text of [" leading and trailing \n", "a\tb\r\nc", "x".repeat(1_000_000)]) {
            expect((await decryptSecret(await encryptSecret(text, key), key)) === text).toBe(true);
        }
    });

    it("doesn't open with another key", async () => {
        await expect(decryptSecret(await encryptSecret("hi", createKey()), createKey())).rejects.toThrow();
    });
});

describe("links", () => {
    it("keep the key after the #, where the server never sees it", () => {
        const key = createKey();
        const link = new URL(secretLink("https://lystic.dev", "some-id", key));
        expect(link.pathname + link.search).toBe("/secret/s/some-id");
        expect(readKey(link.hash)).toBe(key);
    });

    it("are refused when part of the key is missing", () => {
        const key = createKey();
        for (const hash of ["", "#", `#${key.slice(0, -1)}`, `#${key}0`, `#${key.slice(1)}!`]) expect(readKey(hash)).toBeNull();
    });
});

describe("the blacked out letter", () => {
    it("only knows how long the words are", () => {
        expect(redact("my pass word")).toEqual(redact("ab cdef ghij"));
        expect(redact("one two")).toEqual([[{ at: 0, length: 3 }, { at: 4, length: 3 }]]);
    });

    it("never runs off the paper", () => {
        for (const text of ["", "a".repeat(500), "word ".repeat(5000), "\n".repeat(100), `${"b".repeat(COLUMNS)} c`]) {
            const lines = redact(text);
            expect(lines.length).toBeLessThanOrEqual(ROWS);
            for (const { at, length } of lines.flat()) expect(at + length).toBeLessThanOrEqual(COLUMNS);
        }
    });

    it("keeps the end of a long text in view", () => {
        expect(redact(`${"long ".repeat(400)}end`).at(-1)?.at(-1)?.length).toBe(3);
    });
});
