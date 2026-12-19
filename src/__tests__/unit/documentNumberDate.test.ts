import { describe, expect, test } from "bun:test";

import { datePartsIn } from "lib/documents/documentNumber";

// 11:17pm on Dec 18 in Chicago is already Dec 19 in UTC
const LATE_EVENING_CHICAGO = new Date(Date.UTC(2026, 11, 19, 5, 17, 9));

describe("datePartsIn", () => {
	test("reads the day and time in the caller's zone", () => {
		expect(datePartsIn(LATE_EVENING_CHICAGO, "America/Chicago")).toEqual({
			year: "2026",
			month: "12",
			day: "18",
			hour: "23",
			minute: "17",
			second: "09",
		});
	});

	test("reads UTC as UTC", () => {
		expect(datePartsIn(LATE_EVENING_CHICAGO, "UTC")).toMatchObject({
			day: "19",
			hour: "05",
		});
	});

	test("uses a 00 hour at midnight, not 24", () => {
		const midnight = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

		expect(datePartsIn(midnight, "UTC").hour).toBe("00");
	});

	test("ignores an unknown zone instead of failing", () => {
		expect(() => datePartsIn(LATE_EVENING_CHICAGO, "Not/AZone")).not.toThrow();
	});
});
