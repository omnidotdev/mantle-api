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

/**
 * A channel refused a call outright: a 4xx that neither retrying nor a token
 * refresh fixes, such as an unknown carrier or receipt. `reason` is the
 * channel's own error text, when it gave one
 */
export class ChannelRejectedError extends Error {
  readonly provider: string;
  readonly status: number;
  readonly reason: string | undefined;

  constructor(provider: string, status: number, reason?: string) {
    super(
      `The ${provider} channel rejected the call (${status})${reason ? `: ${reason}` : ""}`,
    );
    this.name = "ChannelRejectedError";
    this.provider = provider;
    this.status = status;
    this.reason = reason;
  }
}
