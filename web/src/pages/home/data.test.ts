import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { cover, games, posts, projects, story, words } from "./data";

describe("home page reflections", () => {
    const covers = new Set(posts.map((post) => cover(post.slug)));

    it("only reflects pictures that exist", () => {
        for (const slug of Object.values(story)) expect(covers).toContain(cover(slug));
        for (const { art } of [...words, ...games, ...projects]) expect(covers.has(art) || existsSync(`public${art}`), art).toBe(true);
    });

    it("never shows the same picture twice", () => {
        const page = readFileSync(`${import.meta.dirname}/page.tsx`, "utf8");
        const drawn = [...page.matchAll(/data-art="(\/[^"]+)"/g)].map((match) => match[1]);
        for (const art of drawn) expect(existsSync(`public${art}`), art).toBe(true);

        const shown = [
            ...[...words, ...games, ...projects].map(({ art }) => art),
            ...[...Object.values(story), ...posts.slice(0, 3).map((post) => post.slug)].map((slug) => cover(slug)),
            ...drawn,
        ];
        expect(new Set(shown).size, shown.join(" ")).toBe(shown.length);
    });

    it("shows the newest posts first", () => {
        const dates = posts.map((post) => Date.parse(post.date));
        expect(dates).toEqual([...dates].sort((a, b) => b - a));
    });
});
