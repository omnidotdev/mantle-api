import { DrizzleQueryError } from "drizzle-orm";

/**
 * A one-line error message safe to print. A failed query's message carries
 * its bound parameters (a connection write holds OAuth tokens), so only the
 * database's own reason is kept
 */
export const describeError = (err: unknown): string => {
  if (err instanceof DrizzleQueryError) {
    const cause = err.cause as { message?: unknown } | undefined;
    return `Database error: ${typeof cause?.message === "string" ? cause.message : "query failed"}`;
  }
  if (err instanceof Error) return err.message;
  return "Unknown error";
};
