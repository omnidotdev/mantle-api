import {
  KEYSTONE_API_URL,
  KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY,
} from "lib/config/env.config";

/** A site form sender's recognized details, as Keystone answers them */
export interface FormSender {
  email?: string;
  name?: string;
  phone?: string;
  company?: string;
  message?: string;
}

/** A site form submission, read from the site's inbox in Keystone */
interface FormSubmission {
  submissionId: string;
  siteId: string;
  siteName: string;
  formName: string;
  submittedAt: string;
  contact: FormSender;
}

/**
 * The submission (`found`), or `gone` when Keystone has no such submission for
 * the workspace (deleted from the inbox, or never the workspace's)
 */
export type FormSubmissionRead =
  | { status: "found"; submission: FormSubmission }
  | { status: "gone" };

export type ReadFormSubmission = (
  organizationId: string,
  submissionId: string,
) => Promise<FormSubmissionRead>;

/** Longest wait for Keystone, so a slow read never holds a webhook or a page */
const TIMEOUT_MS = 5_000;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/**
 * Read a site form submission from Keystone, the inbox being where it lives:
 * Mantle never keeps the message, only a reference to it. Throws when Keystone
 * cannot answer (unreachable, refused, or no key configured), so a webhook is
 * retried and a page can say the message is unavailable
 */
export const createFormSubmissionReader =
  ({
    baseUrl = KEYSTONE_API_URL,
    serviceKey = KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY,
    fetchImpl = fetch,
  }: {
    baseUrl?: string;
    serviceKey?: string;
    fetchImpl?: typeof fetch;
  } = {}): ReadFormSubmission =>
  async (organizationId, submissionId) => {
    if (!serviceKey)
      throw new Error("KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY is not set");

    const url = new URL(
      `/internal/organizations/${encodeURIComponent(organizationId)}/form-submissions/${encodeURIComponent(submissionId)}`,
      baseUrl,
    );

    const res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status === 404) return { status: "gone" };
    if (!res.ok) throw new Error(`Keystone answered ${res.status}`);

    const body = (await res.json()) as Record<string, unknown>;
    const contact =
      typeof body.contact === "object" && body.contact !== null
        ? (body.contact as Record<string, unknown>)
        : {};

    return {
      status: "found",
      submission: {
        submissionId: str(body.submissionId) ?? submissionId,
        siteId: str(body.siteId) ?? "",
        siteName: str(body.siteName) ?? "",
        formName: str(body.formName) ?? "",
        submittedAt: str(body.submittedAt) ?? "",
        contact: {
          email: str(contact.email),
          name: str(contact.name),
          phone: str(contact.phone),
          company: str(contact.company),
          message: str(contact.message),
        },
      },
    };
  };

/**
 * Reads with the configured Keystone API and key. Held in an object so a test
 * can stand in for Keystone
 */
export const formSubmissions: { read: ReadFormSubmission } = {
  read: createFormSubmissionReader(),
};

/** Read a site form submission with the current reader (see formSubmissions) */
export const readFormSubmission: ReadFormSubmission = (
  organizationId,
  submissionId,
) => formSubmissions.read(organizationId, submissionId);
