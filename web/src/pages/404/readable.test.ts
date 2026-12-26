import { describe, expect, it } from "vitest";

import { readable } from "./readable";

describe("the address on the 404 page", () => {
    it("is written out", () => {
        expect(readable("/caf%C3%A9%20menu")).toBe("/café menu");
    });

    it("doesn't break on one that can't be", () => {
        expect(readable("/100%")).toBe("/100%");
        expect(readable("/%E0%A4%A")).toBe("/%E0%A4%A");
    });
});
