import { workspaceTimeZoneVia } from "lib/time/workspaceTimeZone";

import type { Query } from "lib/db/transaction";

/** Default prefix per document type */
const defaultPrefix = (docType: string): string => {
  switch (docType) {
    case "quote":
      return "QT";
    case "invoice":
      return "INV";
    default:
      return docType.slice(0, 3).toUpperCase();
  }
};

/** Generate an uppercase hex string of the given length */
const generateRandomHex = (length: number): string => {
  const bytes = globalThis.crypto.getRandomValues(
    new Uint8Array(Math.ceil(length / 2)),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()
    .slice(0, length);
};

/** Build the formatted document number from config parts */
const assembleNumber = (
  globalPrefix: string,
  prefix: string,
  separator: string,
  datePart: string,
  idPart: string,
): string => {
  const parts: string[] = [];
  if (globalPrefix) parts.push(globalPrefix);
  if (prefix) parts.push(prefix);
  if (datePart) parts.push(datePart);
  parts.push(idPart);
  return parts.join(separator);
};

/** Zero-padded calendar and clock parts of a moment */
interface DateParts {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
}

/** Whether `timeZone` is an IANA zone the runtime knows */
const isTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
};

/**
 * The calendar and clock parts of `now` in `timeZone`, so a number reads in
 * the caller's own day rather than the server's (UTC). An absent or unknown
 * zone falls back to the server's
 */
export const datePartsIn = (now: Date, timeZone?: string | null): DateParts => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone && isTimeZone(timeZone) ? timeZone : undefined,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";

  return {
    year: part("year"),
    month: part("month"),
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
    second: part("second"),
  };
};

/** Build the date segment from a format string */
const buildDatePart = (dateFormat: string | null, now: DateParts): string => {
  if (!dateFormat) return "";
  const { year: yyyy, month: mm } = now;
  switch (dateFormat) {
    case "YYYY":
      return yyyy;
    case "YYMM":
      return `${yyyy.slice(2)}${mm}`;
    case "YYYYMM":
      return `${yyyy}${mm}`;
    default:
      return "";
  }
};

interface NumberingConfig {
  id: string;
  global_prefix: string | null;
  prefix: string;
  separator: string;
  date_format: string | null;
  id_strategy: string;
  sequential_padding: number;
  random_length: number;
  next_sequential_number: number;
}

export interface NextDocumentNumberInput {
  organizationId: string;
  documentType: string;
  companyId?: string | null;
  idStrategy?: string | null;
  /**
   * The caller's IANA time zone, for the date in the number when the
   * workspace has none set
   */
  timeZone?: string | null;
}

/**
 * The time zone a workspace's documents are dated in: its own when set, else
 * the caller's (UTC when neither is given)
 */
export const documentTimeZone = async (
  query: Query,
  organizationId: string,
  callerTimeZone?: string | null,
): Promise<string | null> =>
  (await workspaceTimeZoneVia(query, organizationId)) ?? callerTimeZone ?? null;

/**
 * Advance a workspace's numbering sequence and return the next document
 * number. Must run inside a transaction: the config row is locked (`FOR
 * UPDATE`) so concurrent callers never receive the same sequential number.
 * A per-client override applies when one exists for `companyId`, otherwise
 * the workspace default (created on first use)
 */
export const nextDocumentNumber = async (
  query: Query,
  {
    organizationId,
    documentType,
    companyId,
    idStrategy,
    timeZone,
  }: NextDocumentNumberInput,
): Promise<string> => {
  let config: NumberingConfig | undefined;

  if (companyId) {
    [config] = await query<NumberingConfig>(
      `SELECT * FROM document_numbering_config
        WHERE organization_id = $1 AND document_type = $2 AND company_id = $3::uuid
          FOR UPDATE`,
      [organizationId, documentType, companyId],
    );
  }

  if (!config) {
    // Ensure the workspace default exists, then lock it
    await query(
      `INSERT INTO document_numbering_config
         (organization_id, document_type, prefix, separator, id_strategy,
          sequential_padding, random_length, next_sequential_number)
       VALUES ($1, $2, $3, '-', 'sequential', 4, 8, 1)
       ON CONFLICT DO NOTHING`,
      [organizationId, documentType, defaultPrefix(documentType)],
    );

    [config] = await query<NumberingConfig>(
      `SELECT * FROM document_numbering_config
        WHERE organization_id = $1 AND document_type = $2 AND company_id IS NULL
          FOR UPDATE`,
      [organizationId, documentType],
    );
  }

  if (!config) {
    throw new Error("Failed to resolve document numbering config");
  }

  const now = datePartsIn(
    new Date(),
    await documentTimeZone(query, organizationId, timeZone),
  );
  const datePart = buildDatePart(config.date_format, now);

  // A per-call override wins over the workspace config
  const strategy = idStrategy ?? config.id_strategy;

  let idPart: string;

  if (strategy === "sequential") {
    await query(
      `UPDATE document_numbering_config
          SET next_sequential_number = next_sequential_number + 1,
              updated_at = now()
        WHERE id = $1`,
      [config.id],
    );

    idPart = String(config.next_sequential_number).padStart(
      config.sequential_padding,
      "0",
    );
  } else if (strategy === "timestamp") {
    // e.g. 20260203-115447, joined with the configured separator
    const day = `${now.year}${now.month}${now.day}`;
    const time = `${now.hour}${now.minute}${now.second}`;
    idPart = `${day}${config.separator}${time}`;
  } else {
    idPart = generateRandomHex(config.random_length);
  }

  return assembleNumber(
    config.global_prefix ?? "",
    config.prefix,
    config.separator,
    datePart,
    idPart,
  );
};
