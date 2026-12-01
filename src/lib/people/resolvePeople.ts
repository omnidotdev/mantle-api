import { sql } from "drizzle-orm";

import { NO_FILTERS, parseViewFilters } from "lib/people/filters";

import type { SQL } from "drizzle-orm";
import type { dbPool } from "lib/db/db";
import type { PeopleFilters } from "lib/people/filters";

/**
 * Server-side people resolution: a workspace's people, optionally narrowed by
 * a saved view's filters, evaluated in SQL and paged by id. Machine readers
 * (e.g. Herald resolving a Mantle-backed audience at send time) read people
 * live through this instead of copying them
 */

type Db = typeof dbPool;

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUuid = (value: string): boolean => UUID_PATTERN.test(value);

/** The saved view does not exist, is not a people view, or is another workspace's */
export class SavedViewNotFoundError extends Error {
  constructor() {
    super("Saved view not found");
    this.name = "SavedViewNotFoundError";
  }
}

/** The paging cursor is not one this endpoint issued */
export class InvalidCursorError extends Error {
  constructor() {
    super("Invalid cursor");
    this.name = "InvalidCursorError";
  }
}

export interface ResolvePeopleOptions {
  organizationId: string;
  /** Narrow to a saved view's filters; omitted means every person */
  savedViewId?: string | null;
  /** Resume after this person (the previous page's `nextCursor`) */
  cursor?: string | null;
  /** Page size, capped at MAX_PAGE_SIZE */
  limit?: number;
  /** Skip people without an email */
  requireEmail?: boolean;
  /** Only people who consented to email (`email_consent = true`) */
  requireConsent?: boolean;
  /** Skip the workspace's own team (`internal`) */
  excludeInternal?: boolean;
}

interface ResolvedPerson {
  id: string;
  /** The person's first email, or null when they have none */
  email: string | null;
  firstName: string;
  lastName: string;
  fullName: string;
  /** The primary company's name (campaign merge variables use the same rule) */
  company: string | null;
  tags: string[];
  emailConsent: boolean;
  internal: boolean;
}

export interface ResolvedPeoplePage {
  people: ResolvedPerson[];
  /** Pass back as `cursor` for the next page; null on the last page */
  nextCursor: string | null;
}

/**
 * A person's primary company name: the membership marked primary, else the
 * earliest. Reads the person as `p`; shared with campaign merge variables
 */
export const primaryCompanyName = sql`(SELECT c.name FROM company_member m
    JOIN company c ON c.id = m.company_id
   WHERE m.person_id = p.id
   ORDER BY m.is_primary DESC NULLS LAST, m.created_at
   LIMIT 1)`;

/** Trim as JavaScript's `String.trim` does (any whitespace, both ends) */
const trimmed = (column: SQL) =>
  sql`regexp_replace(${column}, '^[[:space:]]+|[[:space:]]+$', '', 'g')`;

/** The display name: first and last name, trimmed, joined by a space when both are set */
const fullName = sql`concat_ws(' ', nullif(${trimmed(sql`p.first_name`)}, ''), nullif(${trimmed(sql`p.last_name`)}, ''))`;

/** Whether `value` contains the (already lowercased) `needle`, ignoring case */
const contains = (value: SQL, needle: string) =>
  sql`strpos(lower(${value}), ${needle}::text) > 0`;

/** Whether any element of a text array column contains `needle`, ignoring case */
const anyContains = (column: SQL, needle: string) =>
  sql`EXISTS (SELECT 1 FROM unnest(${column}) AS item WHERE ${contains(sql`item`, needle)})`;

/** Column "contains" filters the people list offers; any other column matches nothing */
const COLUMN_MATCHERS: Record<string, (needle: string) => SQL> = {
  name: (needle) => contains(fullName, needle),
  email: (needle) => anyContains(sql`p.emails`, needle),
  phone: (needle) => contains(sql`coalesce(p.phone, '')`, needle),
};

/** The SQL conditions for a set of people filters, reading the person as `p` */
const filterConditions = (filters: PeopleFilters): SQL[] => {
  const conditions: SQL[] = [];

  const term = filters.search.trim().toLowerCase();
  if (term) {
    conditions.push(
      sql`(${contains(fullName, term)}
        OR ${anyContains(sql`p.emails`, term)}
        OR ${contains(sql`coalesce(p.phone, '')`, term)}
        OR ${anyContains(sql`p.tags`, term)}
        OR ${contains(sql`coalesce(p.notes, '')`, term)})`,
    );
  }

  if (filters.type === "internal") conditions.push(sql`p.internal`);
  if (filters.type === "external") conditions.push(sql`NOT p.internal`);

  if (filters.consent === "yes") conditions.push(sql`p.email_consent`);
  if (filters.consent === "no") conditions.push(sql`NOT p.email_consent`);

  if (filters.company) {
    // Compared as text so an id that is not a uuid matches nothing instead of
    // failing the cast
    conditions.push(
      sql`EXISTS (SELECT 1 FROM company_member m
                   WHERE m.person_id = p.id
                     AND m.company_id::text = ${filters.company}::text)`,
    );
  }

  if (filters.tag) {
    conditions.push(sql`coalesce(${filters.tag}::text = ANY(p.tags), false)`);
  }

  for (const [column, text] of Object.entries(filters.match)) {
    const matcher = Object.hasOwn(COLUMN_MATCHERS, column)
      ? COLUMN_MATCHERS[column]
      : undefined;
    conditions.push(matcher ? matcher(text.toLowerCase()) : sql`false`);
  }

  // A select value equals the option; a multi-select array contains it
  for (const [fieldId, optionId] of Object.entries(filters.fields)) {
    const value = sql`(p.custom_fields -> ${fieldId}::text)`;
    conditions.push(
      sql`(${value} = to_jsonb(${optionId}::text)
        OR (jsonb_typeof(${value}) = 'array'
            AND ${value} @> jsonb_build_array(${optionId}::text)))`,
    );
  }

  return conditions;
};

/** A saved people view's filters, or SavedViewNotFoundError outside the workspace */
const savedViewFilters = async (
  db: Db,
  organizationId: string,
  savedViewId: string,
): Promise<PeopleFilters> => {
  if (!isUuid(savedViewId)) throw new SavedViewNotFoundError();

  const result = await db.execute(
    sql`SELECT filters FROM saved_view
         WHERE id = ${savedViewId}::uuid
           AND organization_id = ${organizationId}
           AND entity = 'person'`,
  );
  const row = result.rows[0] as { filters: unknown } | undefined;
  if (!row) throw new SavedViewNotFoundError();

  return parseViewFilters(row.filters);
};

/** A requested page size, clamped to 1..MAX_PAGE_SIZE */
const pageSize = (limit: number | undefined): number =>
  limit === undefined || !Number.isFinite(limit)
    ? DEFAULT_PAGE_SIZE
    : Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE_SIZE);

interface PersonRow {
  id: string;
  email: string | null;
  first_name: string;
  last_name: string;
  full_name: string;
  company: string | null;
  tags: string[] | null;
  email_consent: boolean;
  internal: boolean;
}

/**
 * One page of a workspace's people, optionally narrowed by a saved view,
 * ordered by id. Only `organizationId`'s people and views are ever read
 */
export const resolvePeople = async (
  db: Db,
  options: ResolvePeopleOptions,
): Promise<ResolvedPeoplePage> => {
  const { organizationId } = options;
  if (options.cursor && !isUuid(options.cursor)) throw new InvalidCursorError();

  const filters = options.savedViewId
    ? await savedViewFilters(db, organizationId, options.savedViewId)
    : NO_FILTERS;
  const limit = pageSize(options.limit);
  const email = sql`nullif(btrim(p.emails[1]), '')`;

  const conditions = [
    sql`p.organization_id = ${organizationId}`,
    ...filterConditions(filters),
  ];
  if (options.cursor) conditions.push(sql`p.id > ${options.cursor}::uuid`);
  if (options.requireEmail) conditions.push(sql`${email} IS NOT NULL`);
  if (options.requireConsent) conditions.push(sql`p.email_consent`);
  if (options.excludeInternal) conditions.push(sql`NOT p.internal`);

  const result = await db.execute(
    sql`SELECT p.id, ${email} AS email, p.first_name, p.last_name,
               ${fullName} AS full_name, ${primaryCompanyName} AS company,
               p.tags, p.email_consent, p.internal
          FROM person p
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY p.id
         LIMIT ${limit + 1}`,
  );
  const rows = result.rows as unknown as PersonRow[];
  const page = rows.slice(0, limit);

  return {
    people: page.map((row) => ({
      id: row.id,
      email: row.email,
      firstName: row.first_name,
      lastName: row.last_name,
      fullName: row.full_name,
      company: row.company,
      tags: row.tags ?? [],
      emailConsent: row.email_consent,
      internal: row.internal,
    })),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
};
