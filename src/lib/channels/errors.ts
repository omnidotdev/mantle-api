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

/**
 * A channel refused a call because the connection was not granted the OAuth
 * scope it needs; reconnecting the channel grants it
 */
export class ChannelScopeError extends Error {
  readonly provider: string;
  readonly scope: string;

  constructor(provider: string, scope: string) {
    super(
      `The ${provider} connection is missing the ${scope} scope; reconnect it (bun channel:connect) to grant it`,
    );
    this.name = "ChannelScopeError";
    this.provider = provider;
    this.scope = scope;
  }
}
