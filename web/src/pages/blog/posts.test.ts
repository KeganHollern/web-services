import { createServer } from "vite";
import { expect, it } from "vitest";

/** The home page and the blog go black when a post read with ?raw comes back compiled. */
it("reads posts as text and as pages", { timeout: 30_000 }, async () => {
    const root = `${import.meta.dirname}/../../..`;
    const server = await createServer({ root, configFile: `${root}/vite.config.ts`, logLevel: "error", server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true } });
    try {
        const post = "/src/pages/blog/posts/2022/Networked Meshes in Arma Refroger.mdx";
        const text = await server.transformRequest(`${post}?raw`);
        expect(text?.code).toMatch(/^export default "---\\ntitle: /);
        const page = await server.transformRequest(post);
        expect(page?.code).toContain("function MDXContent");
    } finally {
        await server.close();
    }
});
