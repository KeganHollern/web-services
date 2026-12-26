import { describe, expect, it } from "vitest";

import { computeSAS } from "./sas";

describe("the number both sides compare", () => {
    it("is the same on both sides", async () => {
        expect(await computeSAS("sha-256 AA:BB", "sha-256 CC:DD")).toBe(await computeSAS("sha-256 CC:DD", "sha-256 AA:BB"));
    });

    it("is two halves of three digits, one for each lens", async () => {
        for (let i = 0; i < 50; i++) expect(await computeSAS(`sha-256 ${i}`, "sha-256 X")).toMatch(/^\d{3} \d{3}$/);
    });

    it("changes when someone is in between", async () => {
        expect(await computeSAS("sha-256 AA:BB", "sha-256 EE:FF")).not.toBe(await computeSAS("sha-256 AA:BB", "sha-256 CC:DD"));
    });
});
