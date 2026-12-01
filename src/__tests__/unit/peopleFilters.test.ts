import { describe, expect, test } from "bun:test";

import {
  NO_FILTERS,
  parseColumnMatch,
  parseFieldFilters,
  parseViewFilters,
} from "lib/people/filters";

describe("people filters", () => {
  test("parses a saved view's stored filters", () => {
    expect(
      parseViewFilters({
        search: "ada",
        type: "internal",
        consent: "yes",
        fields: "rel:press,topics:ai",
        company: "c1",
        tag: "vip",
        match: "name:ada;email:%40press",
        sortBy: "lastName",
      }),
    ).toEqual({
      search: "ada",
      type: "internal",
      consent: "yes",
      fields: { rel: "press", topics: "ai" },
      company: "c1",
      tag: "vip",
      match: { name: "ada", email: "@press" },
    });
  });

  test("anything that is not a filters object, or not a string, is unset", () => {
    expect(parseViewFilters(null)).toEqual(NO_FILTERS);
    expect(parseViewFilters(["search"])).toEqual(NO_FILTERS);
    expect(parseViewFilters({ search: 5, type: "everyone", tag: null })).toEqual(
      NO_FILTERS,
    );
  });

  test("field pairs need exactly one colon and both sides", () => {
    expect(parseFieldFilters("a:1,b,c:2:3,:4,d:,e:5")).toEqual({
      a: "1",
      e: "5",
    });
  });

  test("column texts are decoded and trimmed; malformed or blank ones dropped", () => {
    expect(parseColumnMatch("name:%20Ada%20;email:%E0%A4%A;phone:;:x;bad")).toEqual(
      { name: "Ada" },
    );
  });
});
