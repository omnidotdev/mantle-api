/**
 * The people filters a saved view stores: the people list's URL params, all
 * strings. This mirrors the app's own copy (mantle-app
 * `features/people/filterContacts.ts` and `columnMatch.ts`, which filter the
 * list instantly in the browser); both are tested against one contract,
 * `__tests__/fixtures/peopleFilterCases.json`, so the two cannot drift
 */

type PeopleTypeFilter = "all" | "internal" | "external";

/** Email consent: anyone, only people who consented, or only people who did not */
type PeopleConsentFilter = "any" | "yes" | "no";

export interface PeopleFilters {
  /** Free text matched against name, any email, phone, any tag, notes */
  search: string;
  type: PeopleTypeFilter;
  consent: PeopleConsentFilter;
  /** Custom field filters, field id to option id */
  fields: Record<string, string>;
  /** A company id the person is a member of, or "" for any company */
  company: string;
  /** An exact tag, or "" for any tag */
  tag: string;
  /** Column "contains" filters (name, email, phone), column to text */
  match: Record<string, string>;
}

/** No filter at all: every person */
export const NO_FILTERS: PeopleFilters = {
  search: "",
  type: "all",
  consent: "any",
  fields: {},
  company: "",
  tag: "",
  match: {},
};

/**
 * Custom field filters from the `fields` param: `fieldId:optionId` pairs
 * joined by commas. A pair without exactly one colon is ignored
 */
export const parseFieldFilters = (raw: string): Record<string, string> =>
  Object.fromEntries(
    raw
      .split(",")
      .map((pair) => pair.split(":"))
      .filter(
        (parts): parts is [string, string] =>
          parts.length === 2 && !!parts[0] && !!parts[1],
      ),
  );

/**
 * Column filters from the `match` param: `column:text` pairs joined by `;`,
 * each text URI-encoded. Blank texts and malformed pairs are ignored
 */
export const parseColumnMatch = (raw: string): Record<string, string> => {
  const match: Record<string, string> = {};
  for (const pair of raw.split(";")) {
    const at = pair.indexOf(":");
    if (at <= 0) continue;
    try {
      const text = decodeURIComponent(pair.slice(at + 1)).trim();
      if (text) match[pair.slice(0, at)] = text;
    } catch {
      // A malformed pair (hand-edited URL) is ignored
    }
  }
  return match;
};

/** A stored filter value, when it is a non-empty string */
const stringValue = (filters: Record<string, unknown>, key: string): string => {
  const value = filters[key];
  return typeof value === "string" ? value : "";
};

/**
 * The people filters a saved view's stored `filters` hold. Anything that is
 * not an object, and any value that is not a string, counts as unset
 */
export const parseViewFilters = (stored: unknown): PeopleFilters => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return NO_FILTERS;
  }
  const filters = stored as Record<string, unknown>;
  const type = stringValue(filters, "type");
  const consent = stringValue(filters, "consent");

  return {
    search: stringValue(filters, "search"),
    type: type === "internal" || type === "external" ? type : "all",
    consent: consent === "yes" || consent === "no" ? consent : "any",
    fields: parseFieldFilters(stringValue(filters, "fields")),
    company: stringValue(filters, "company"),
    tag: stringValue(filters, "tag"),
    match: parseColumnMatch(stringValue(filters, "match")),
  };
};
