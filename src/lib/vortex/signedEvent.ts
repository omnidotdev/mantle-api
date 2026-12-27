import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time check of a hex HMAC-SHA256 signature over the raw body */
const verifyVortexSignature = (
  rawBody: string,
  signature: string,
  secret: string,
): boolean => {
  try {
    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
    const a = Buffer.from(signature, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

/** A CloudEvent as Vortex delivers it in envelope mode */
interface VortexEvent {
  id?: unknown;
  type?: unknown;
  time?: unknown;
  data?: Record<string, unknown>;
}

export type ReadVortexEvent =
  | { ok: true; event: VortexEvent }
  | { ok: false; status: 400 | 401 | 503; error: string };

/**
 * Verify and parse a CloudEvent Vortex delivered (envelope mode, signed with
 * `x-vortex-signature`, a hex HMAC-SHA256 of the raw body). No secret is a
 * 503 (fail closed), a missing or bad signature a 401, and an unreadable body
 * a 400. `secretName` names the setting in the warning logged when it is unset
 */
export const readVortexEvent = (
  rawBody: string,
  signature: string | undefined,
  secret: string | undefined,
  secretName: string,
): ReadVortexEvent => {
  if (!secret) {
    console.warn(`${secretName} not set, rejecting unverifiable event`);
    return { ok: false, status: 503, error: "Webhook secret not configured" };
  }
  if (!signature) return { ok: false, status: 401, error: "Missing signature" };
  if (!verifyVortexSignature(rawBody, signature, secret))
    return { ok: false, status: 401, error: "Invalid signature" };

  try {
    const event = JSON.parse(rawBody) as VortexEvent;
    if (typeof event !== "object" || event === null)
      return { ok: false, status: 400, error: "Invalid JSON" };
    return { ok: true, event };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON" };
  }
};

export const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** An ISO time from an event, or now when it carries none that parses */
export const eventTime = (value: unknown): string => {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return new Date(Number.isNaN(time) ? Date.now() : time).toISOString();
};

/**
 * When an event's change happened, as an ISO time: the time its payload
 * names, else the CloudEvents `time`, else now. A sender that queues events
 * (Halo's outbox) may deliver one hours late, and Vortex stamps `time` on
 * arrival, so only the payload's time dates the change itself
 */
export const occurredTime = (
  payloadTime: unknown,
  envelopeTime: unknown,
): string =>
  typeof payloadTime === "string" && !Number.isNaN(Date.parse(payloadTime))
    ? eventTime(payloadTime)
    : eventTime(envelopeTime);
