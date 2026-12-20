/**
 * Calendar days in a time zone. Every day Mantle records (a signed day, a paid
 * day, a sale's start) is the workspace's own day, not the server's (UTC), so
 * an evening in Chicago is still that day and a payment on Dec 31 stays in
 * its tax year
 */

/** Longest time zone name accepted, well above any IANA name */
const MAX_TIME_ZONE_LENGTH = 64;

/**
 * IANA name shape: `UTC`, `Etc/GMT+5`, `America/Argentina/Buenos_Aires`.
 * Refuses offsets such as `+05:00`, which some runtimes also accept
 */
const TIME_ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;

/** Whether `name` is an IANA time zone name the runtime knows, e.g. America/Chicago */
export const isTimeZone = (name: unknown): name is string => {
  if (
    typeof name !== "string" ||
    name.length > MAX_TIME_ZONE_LENGTH ||
    !TIME_ZONE_NAME.test(name)
  )
    return false;

  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
};

/**
 * The calendar day (YYYY-MM-DD) of `at` in `timeZone`. No zone, or one the
 * runtime does not know, is UTC
 */
export const localDay = (
  timeZone: string | null | undefined,
  at: Date = new Date(),
): string => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: isTimeZone(timeZone) ? timeZone : "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";

  return `${part("year")}-${part("month")}-${part("day")}`;
};
