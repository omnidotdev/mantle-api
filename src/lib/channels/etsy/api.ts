import namedError from "lib/logging/namedError";

import type { ChannelAuth } from "../types";

export const ETSY_API_BASE = "https://openapi.etsy.com/v3/application";
export const ETSY_TOKEN_URL = "https://api.etsy.com/v3/public/oauth/token";

/** An Etsy call that failed; the message never carries credentials */
export class EtsyApiError extends Error {
  readonly status: number;
  /** Etsy's own error text, when it gave one */
  readonly detail: string | undefined;

  constructor(operation: string, status: number, detail?: string) {
    super(`Etsy ${operation} failed (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "EtsyApiError";
    this.status = status;
    this.detail = detail;
  }
}

/**
 * The full `ETSY_API_KEY` (`keystring:shared_secret`). Etsy requires both
 * halves in the `x-api-key` header on every call
 */
export const etsyApiKey = (): string => {
  const apiKey = process.env.ETSY_API_KEY;

  if (!apiKey) throw namedError("EtsyApiKeyMissing", "ETSY_API_KEY is not set");
  if (!apiKey.includes(":")) {
    throw namedError(
      "EtsyApiKeyMalformed",
      "ETSY_API_KEY must be `keystring:shared_secret`",
    );
  }

  return apiKey;
};

/** The app keystring alone, the OAuth `client_id` */
export const etsyKeystring = (): string => etsyApiKey().split(":")[0]!;

type EtsyCredentials = { accessToken?: string };

/** Headers for an Etsy call: the API key, plus the OAuth token when held */
export const etsyHeaders = (
  credentials: Record<string, unknown> = {},
): Record<string, string> => {
  const { accessToken } = credentials as EtsyCredentials;

  return {
    "x-api-key": etsyApiKey(),
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };
};

/** Etsy's own error text, without echoing anything else from the response */
const errorDetail = async (res: Response): Promise<string | undefined> => {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : undefined;
  } catch {
    return undefined;
  }
};

type RequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH";
  json?: unknown;
  form?: FormData;
  /** Fields sent as `application/x-www-form-urlencoded` */
  urlencoded?: Record<string, string>;
  /** Aborts the call, rate-limit retries included */
  signal?: AbortSignal;
};

/** Retries of a rate-limited call before giving up */
const MAX_RETRIES = 5;

/** Wait `ms`, rejecting early when `signal` aborts */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** How long to wait before retrying a rate-limited call */
const retryDelayMs = (res: Response, attempt: number): number => {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * 1000
    : 500 * 2 ** attempt;
};

/**
 * Call the Etsy Open API v3 and return the parsed JSON response. A call over
 * Etsy's per-second rate limit (429) is retried with backoff, until `signal`
 * (when given) aborts
 */
export const etsyRequest = async <T>(
  auth: ChannelAuth,
  operation: string,
  path: string,
  { method = "GET", json, form, urlencoded, signal }: RequestOptions = {},
): Promise<T> => {
  const headers = etsyHeaders(auth.credentials);
  let body: BodyInit | undefined = form;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (urlencoded) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(urlencoded).toString();
  }

  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${ETSY_API_BASE}${path}`, {
      method,
      headers,
      body,
      signal,
    });

    if (res.status === 429 && attempt < MAX_RETRIES) {
      await sleep(retryDelayMs(res, attempt), signal);
      continue;
    }

    if (!res.ok) {
      throw new EtsyApiError(operation, res.status, await errorDetail(res));
    }

    return (await res.json()) as T;
  }
};

/** The connection's Etsy shop id, required by every shop-scoped call */
export const shopIdOf = (auth: ChannelAuth): string => {
  if (!auth.externalShopId) {
    throw namedError("EtsyShopIdMissing", "The Etsy connection has no shop id");
  }
  return auth.externalShopId;
};
