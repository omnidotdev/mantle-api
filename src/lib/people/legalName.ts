/**
 * @file A contact's full legal name: first, middle and last.
 *
 * Only for where a legal name is written out (partner agreements, Signet
 * signers, statements, payouts and tax lists). Greetings, lists, search and
 * sorting keep first and last only
 */

import { sql } from "drizzle-orm";

type NamePart = string | null | undefined;

/** First, middle and last joined by single spaces, skipping blank parts */
export const legalName = (
  firstName: NamePart,
  middleName: NamePart,
  lastName: NamePart,
): string =>
  [firstName, middleName, lastName]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" ");

/**
 * The same name in SQL for the person aliased `pe`, or null when every part
 * is blank
 */
const PERSON_LEGAL_NAME = `nullif(concat_ws(' ',
  nullif(trim(pe.first_name), ''),
  nullif(trim(pe.middle_name), ''),
  nullif(trim(pe.last_name), '')
), '')`;

/** {@link PERSON_LEGAL_NAME} as a fragment for Drizzle's `sql` */
export const personLegalNameSql = sql.raw(PERSON_LEGAL_NAME);
