import { describe, expect, it } from "vitest";

import { CHANGES, MAX_ITEMS } from "./changelog";

describe("changelog", () => {
    it("lists days newest first with no duplicates", () => {
        const days = CHANGES.map((entry) => entry.day);

        for (const day of days) {
            expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        }

        expect(new Set(days).size).toBe(days.length);
        expect([...days].sort().reverse()).toEqual(days);
    });

    it("tags every item as a fix or a feature", () => {
        for (const entry of CHANGES) {
            expect(entry.items.length).toBeGreaterThan(0);

            for (const item of entry.items) {
                expect(["fix", "feature"]).toContain(item.kind);
            }
        }
    });

    it("only links to https pages", () => {
        for (const item of CHANGES.flatMap((entry) => entry.items)) {
            for (const [, url] of item.text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
                expect(url).toMatch(/^https:\/\//);
            }
        }
    });

    it("fits the item limit the panel shows", () => {
        expect(CHANGES.flatMap((entry) => entry.items).length).toBeLessThanOrEqual(MAX_ITEMS);
    });
});
