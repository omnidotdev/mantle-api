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
  /**
   * Whether Signet answered with the document an earlier request with the
   * same idempotency key created, emailing no one again
   */
  replayed: boolean;
}

/** Options for a template send */
export interface SignetSendOptions {
  /**
   * Sent as `idempotency-key`, so a retry returns the document the first
   * request created instead of creating a second. A Signet without the
   * feature ignores it
   */
  idempotencyKey?: string;
  fetchImpl?: SignetFetch;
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
  { idempotencyKey, fetchImpl = fetch }: SignetSendOptions = {},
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
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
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
    replayed: body.replayed === true,
  };
};

/** A document's progress in Signet, as an integration may read it */
export interface SignetDocumentStatus {
  documentId: string;
  /** draft | sent | completed | voided | expired */
  status: string;
  /** when every signer had signed, as an ISO time */
  completedAt: string | null;
  /** each signer's progress, in signing order */
  signers: { orderIndex: number; status: string; signedAt: string | null }[];
}

/** The integration headers naming Mantle and the workspace, with no person */
const workspaceHeaders = (
  config: SignetConfig,
  organizationId: string,
): Record<string, string> => ({
  "x-signet-integration-key": config.integrationKey,
  "x-signet-organization-id": organizationId,
});

/**
 * Read one of Signet's integration endpoints for a workspace: the JSON body,
 * or null when Signet holds no such thing (or is too old to have the
 * endpoint). Throws SignetError when Signet fails or cannot be reached
 */
const readWorkspace = async (
  config: SignetConfig,
  organizationId: string,
  path: string,
  fetchImpl: SignetFetch,
): Promise<Record<string, unknown> | null> => {
  let response: Response;
  try {
    response = await fetchImpl(`${config.apiUrl}${path}`, {
      method: "GET",
      headers: workspaceHeaders(config, organizationId),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new SignetError(0, "unreachable");
  }

  if (response.status === 404) return null;

  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;

  if (!response.ok || !body)
    throw new SignetError(
      response.status,
      typeof body?.error === "string" ? body.error : "unknown",
    );

  return body;
};

const isoOrNull = (value: unknown): string | null =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;

/**
 * A document's status in a workspace, read with Mantle's integration key
 * alone (no person), to catch up on events Mantle missed. Null when Signet
 * holds no such document in the workspace
 */
export const getSignetDocumentStatus = async (
  config: SignetConfig,
  organizationId: string,
  documentId: string,
  fetchImpl: SignetFetch = fetch,
): Promise<SignetDocumentStatus | null> => {
  const body = await readWorkspace(
    config,
    organizationId,
    `/api/integrations/documents/${encodeURIComponent(documentId)}`,
    fetchImpl,
  );
  if (!body) return null;
  if (typeof body.status !== "string")
    throw new SignetError(200, "invalid_response");

  const signers = Array.isArray(body.signers) ? body.signers : [];
  return {
    documentId,
    status: body.status,
    completedAt: isoOrNull(body.completedAt),
    signers: signers.flatMap((s: unknown) => {
      const signer = s as Record<string, unknown> | null;
      return signer && typeof signer.status === "string"
        ? [
            {
              orderIndex: Number(signer.orderIndex ?? 0),
              status: signer.status,
              signedAt: isoOrNull(signer.signedAt),
            },
          ]
        : [];
    }),
  };
};

/**
 * The document an idempotent send with this key created in the workspace,
 * with its status; null when none did (or Signet is too old to say)
 */
export const findSignetDocumentByIdempotencyKey = async (
  config: SignetConfig,
  organizationId: string,
  idempotencyKey: string,
  fetchImpl: SignetFetch = fetch,
): Promise<{ documentId: string; status: string } | null> => {
  const body = await readWorkspace(
    config,
    organizationId,
    `/api/integrations/idempotency-keys/${encodeURIComponent(idempotencyKey)}`,
    fetchImpl,
  );
  if (!body) return null;
  if (typeof body.documentId !== "string" || !body.documentId)
    throw new SignetError(200, "invalid_response");
  return {
    documentId: body.documentId,
    status: typeof body.status === "string" ? body.status : "sent",
  };
};
