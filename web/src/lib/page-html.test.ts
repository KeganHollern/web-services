import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { gamePages } from "../pages/game-pages";
import { fillGameHead, fillHead } from "./page-html";

const index = readFileSync("index.html", "utf8");

/** Every value a tag has in the page, so a tag that is there twice shows up. */
function read(html: string, tag: string): string[] {
    return [...html.matchAll(new RegExp(`<(?:meta|link)\\s+${tag}[^>]*?(?:content|href)="([^"]*)"`, "g"))].map((match) => match[1]);
}

describe("the head of a page", () => {
    it.each(Object.values(gamePages))("tells shared links and search engines about $name", (game) => {
        const html = fillGameHead(index, game);
        const url = `https://lystic.dev${game.path}`;
        const image = `https://lystic.dev${game.image}`;

        expect(html).toContain(`<title>${game.title} | lystic.dev</title>`);
        for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
            expect(read(html, tag), tag).toEqual([game.description]);
        }
        for (const tag of ['property="og:title"', 'name="twitter:title"']) {
            expect(read(html, tag), tag).toEqual([`${game.title} | lystic.dev`]);
        }
        for (const tag of ['property="og:image"', 'name="twitter:image"']) expect(read(html, tag), tag).toEqual([image]);
        for (const tag of ['rel="canonical"', 'property="og:url"']) expect(read(html, tag), tag).toEqual([url]);
        expect(existsSync(`public${game.image}`)).toBe(true);

        const about = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(html)![1];
        expect(JSON.parse(about)).toMatchObject({ name: game.name, url, image });
        // Search results cut off what is longer.
        expect(game.description.length).toBeLessThanOrEqual(160);
    });

    it("keeps special characters as they were written", () => {
        const html = fillHead(index, {
            title: 'Costs $1 & "more" <b>',
            description: "$& $1",
            url: "https://lystic.dev/a",
            image: "https://lystic.dev/a.png",
        });
        expect(html).toContain("<title>Costs $1 &amp; &quot;more&quot; &lt;b&gt; | lystic.dev</title>");
        expect(read(html, 'name="description"')).toEqual(["$&amp; $1"]);
    });
});
