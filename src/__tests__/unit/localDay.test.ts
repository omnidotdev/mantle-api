import { describe, expect, test } from "bun:test";

import { isTimeZone, localDay } from "lib/time/localDay";

// 9:28pm on Dec 19 in Chicago (CST, UTC-6) is already Dec 20 in UTC
const EVENING_CHICAGO = new Date(Date.UTC(2026, 11, 20, 3, 28, 0));

// 8pm on Dec 31 in Chicago is already Jan 1 in UTC
const NEW_YEARS_EVE_CHICAGO = new Date(Date.UTC(2027, 0, 1, 2, 0, 0));

// 11:30pm on Dec 31 in UTC is already Jan 1 in Auckland (NZDT, UTC+13)
const NEW_YEARS_EVE_UTC = new Date(Date.UTC(2026, 11, 31, 23, 30, 0));

describe("localDay", () => {
  test("records an evening signature in Chicago on its own day", () => {
    expect(localDay("America/Chicago", EVENING_CHICAGO)).toBe("2026-12-19");
    expect(localDay("UTC", EVENING_CHICAGO)).toBe("2026-12-20");
  });

  test("keeps a Dec 31 evening payment in its year", () => {
    expect(localDay("America/Chicago", NEW_YEARS_EVE_CHICAGO)).toBe(
      "2026-12-31",
    );
    expect(localDay(null, NEW_YEARS_EVE_CHICAGO)).toBe("2027-01-01");
  });

  test("moves to Jan 1 in a zone ahead of UTC", () => {
    expect(localDay("Pacific/Auckland", NEW_YEARS_EVE_UTC)).toBe("2027-01-01");
    expect(localDay("UTC", NEW_YEARS_EVE_UTC)).toBe("2026-12-31");
  });

  test("reads no zone, or an unknown one, as UTC", () => {
    expect(localDay(null, EVENING_CHICAGO)).toBe("2026-12-20");
    expect(localDay(undefined, EVENING_CHICAGO)).toBe("2026-12-20");
    expect(localDay("Not/AZone", EVENING_CHICAGO)).toBe("2026-12-20");
  });

  test("follows daylight saving time", () => {
    // 11:30pm on Jul 4 in Chicago (CDT, UTC-5)
    const summerEvening = new Date(Date.UTC(2026, 6, 5, 4, 30, 0));

    expect(localDay("America/Chicago", summerEvening)).toBe("2026-07-04");
  });

  test("pads months and days to two digits", () => {
    expect(localDay("UTC", new Date(Date.UTC(2027, 0, 5, 12)))).toBe(
      "2027-01-05",
    );
  });
});

describe("isTimeZone", () => {
  test("accepts IANA time zone names", () => {
    for (const name of [
      "America/Chicago",
      "UTC",
      "Etc/GMT+5",
      "America/Argentina/Buenos_Aires",
      "Pacific/Kiritimati",
    ])
      expect(isTimeZone(name)).toBe(true);
  });

  test("refuses anything else", () => {
    for (const value of [
      "",
      "+05:00",
      "Not/AZone",
      "America/Chicago; DROP TABLE",
      "A".repeat(65),
      null,
      undefined,
      42,
    ])
      expect(isTimeZone(value)).toBe(false);
  });
});
