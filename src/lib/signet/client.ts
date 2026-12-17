import { SIGNET_API_URL, SIGNET_INTEGRATION_KEY } from "lib/config/env.config";

/**
 * Minimal Signet (Omni e-signature) client for first-party integration
 * calls: Mantle sends with its integration key, on behalf of the workspace
 * member who asked for it. Signet confirms that person belongs to the
 * workspace on every request, and emails the signing links itself
 */

/** Where Signet is and Mantle's key there; null when not configured */
export interface SignetConfig {
  apiUrl: string;
  integrationKey: string;
}

/** The workspace member a request is sent on behalf of */
export interface SignetOwner {
  /** Their Gatekeeper user id (the OIDC subject) */
  id: string;
  email: string;
  name?: string | null;
  /** The Gatekeeper organization id of the workspace */
  organizationId: string;
}

interface SignetSigner {
  name: string;
  email: string;
}

/** A template send, with an optional cover document placed before it */
export interface SignetTemplateSend {
  signers: SignetSigner[];
  name: string;
  message?: string;
  verification?: "email_otp";
  cover?: { title: string; text: string };
  /**
   * The member it is sent on behalf of countersigns the cover after every
   * signer, on a signature line under this label (e.g. "Acme LLC, by Bea
   * Owner"). Signet emails them their link when it is their turn
   */
  countersign?: { label: string };
  draft?: boolean;
}

export interface SignetTemplateSent {
  documentId: string;
  status: "sent" | "draft";
  documentUrl: string;
}

/**
 * A refused or failed Signet call: the HTTP status (0 when Signet could not
 * be reached) and Signet's error code. Never shown to users as is
 */
export class SignetError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(`Signet request failed (${status} ${code})`);
    this.name = "SignetError";
    this.status = status;
    this.code = code;
  }
}

/** The fetch Signet is called with; tests pass their own */
export type SignetFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Longest wait for Signet before giving up */
const TIMEOUT_MS = 15_000;

/** Signet's address and Mantle's key, or null when either is unset */
export const signetConfig = (): SignetConfig | null =>
  SIGNET_API_URL && SIGNET_INTEGRATION_KEY
    ? {
        apiUrl: SIGNET_API_URL.replace(/\/+$/, ""),
        integrationKey: SIGNET_INTEGRATION_KEY,
      }
    : null;

/** The integration headers naming Mantle, the member and their workspace */
const ownerHeaders = (
  config: SignetConfig,
  owner: SignetOwner,
): Record<string, string> => ({
  "x-signet-integration-key": config.integrationKey,
  "x-signet-owner-id": owner.id,
  "x-signet-owner-email": owner.email,
  ...(owner.name?.trim()
    ? { "x-signet-owner-name": encodeURIComponent(owner.name.trim()) }
    : {}),
  "x-signet-organization-id": owner.organizationId,
});

/**
 * Send a template (a built-in id such as `w9`, or a template id) to its
 * signers. Signet emails each signer a signing link
 */
export const sendSignetTemplate = async (
  config: SignetConfig,
  owner: SignetOwner,
  templateId: string,
  send: SignetTemplateSend,
  fetchImpl: SignetFetch = fetch,
): Promise<SignetTemplateSent> => {
  let response: Response;
  try {
    response = await fetchImpl(
      `${config.apiUrl}/api/templates/${encodeURIComponent(templateId)}/send`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...ownerHeaders(config, owner),
        },
        body: JSON.stringify(send),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
  } catch {
    throw new SignetError(0, "unreachable");
  }

  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;

  if (!response.ok) {
    throw new SignetError(
      response.status,
      typeof body?.error === "string" ? body.error : "unknown",
    );
  }

  if (typeof body?.documentId !== "string" || !body.documentId) {
    throw new SignetError(response.status, "invalid_response");
  }

  return {
    documentId: body.documentId,
    status: body.status === "draft" ? "draft" : "sent",
    documentUrl: typeof body.documentUrl === "string" ? body.documentUrl : "",
  };
};
