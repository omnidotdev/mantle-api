import {
  KEYSTONE_API_URL,
  KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY,
} from "lib/config/env.config";
import namedError from "lib/logging/namedError";

/**
 * A site form sender's recognized details, as Keystone answers them. Never the
 * message: Keystone leaves it out of this read, and it is only ever read on
 * its own to show it (see {@link createFormMessageReader})
 */
export interface FormSender {
  email?: string;
  name?: string;
  phone?: string;
  company?: string;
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

/** What showing a contact's form message needs, without the sender's details */
interface FormMessage {
  siteName: string;
  formName: string;
  submittedAt: string;
  message?: string;
}

/** The message (`found`), or `gone` as for {@link FormSubmissionRead} */
export type FormMessageRead =
  | { status: "found"; message: FormMessage }
  | { status: "gone" };

export type ReadFormMessage = (
  organizationId: string,
  submissionId: string,
) => Promise<FormMessageRead>;

/** Longest wait for Keystone, so a slow read never holds a webhook or a page */
const TIMEOUT_MS = 5_000;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

interface ReaderOptions {
  baseUrl?: string;
  serviceKey?: string;
  fetchImpl?: typeof fetch;
}

/**
 * GET the submission from Keystone's internal route, optionally only one part
 * of it. Null for a 404; throws when Keystone cannot answer
 */
const fetchSubmission = async (
  {
    baseUrl = KEYSTONE_API_URL,
    serviceKey = KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY,
    fetchImpl = fetch,
  }: ReaderOptions,
  organizationId: string,
  submissionId: string,
  part?: "message",
): Promise<Record<string, unknown> | null> => {
  if (!serviceKey)
    throw namedError(
      "KeystoneServiceKeyMissing",
      "KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY is not set",
    );

  const url = new URL(
    `/internal/organizations/${encodeURIComponent(organizationId)}/form-submissions/${encodeURIComponent(submissionId)}`,
    baseUrl,
  );
  if (part) url.searchParams.set("part", part);

  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (res.status === 404) return null;
  if (!res.ok)
    throw namedError(
      "KeystoneRequestFailed",
      `Keystone answered ${res.status}`,
      res.status,
    );

  return (await res.json()) as Record<string, unknown>;
};

/**
 * Read a site form submission's sender from Keystone, the inbox being where it
 * lives, to add or merge them as a contact. Throws when Keystone cannot answer
 * (unreachable, refused, or no key configured), so the webhook is retried
 */
export const createFormSubmissionReader =
  (options: ReaderOptions = {}): ReadFormSubmission =>
  async (organizationId, submissionId) => {
    const body = await fetchSubmission(options, organizationId, submissionId);
    if (!body) return { status: "gone" };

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
        },
      },
    };
  };

/**
 * Read only a submission's message from Keystone (`?part=message`), to show it
 * on a contact: Mantle never keeps the message, and showing it never fetches
 * the sender's details. Throws when Keystone cannot answer, so the page can
 * say the message is unavailable
 */
export const createFormMessageReader =
  (options: ReaderOptions = {}): ReadFormMessage =>
  async (organizationId, submissionId) => {
    const body = await fetchSubmission(
      options,
      organizationId,
      submissionId,
      "message",
    );
    if (!body) return { status: "gone" };

    return {
      status: "found",
      message: {
        siteName: str(body.siteName) ?? "",
        formName: str(body.formName) ?? "",
        submittedAt: str(body.submittedAt) ?? "",
        message: str(body.message),
      },
    };
  };

/**
 * Reads with the configured Keystone API and key. Held in an object so a test
 * can stand in for Keystone
 */
export const formSubmissions: {
  read: ReadFormSubmission;
  readMessage: ReadFormMessage;
} = {
  read: createFormSubmissionReader(),
  readMessage: createFormMessageReader(),
};

/** Read a site form submission with the current reader (see formSubmissions) */
export const readFormSubmission: ReadFormSubmission = (
  organizationId,
  submissionId,
) => formSubmissions.read(organizationId, submissionId);

/** Read only a submission's message with the current reader */
export const readFormMessage: ReadFormMessage = (
  organizationId,
  submissionId,
) => formSubmissions.readMessage(organizationId, submissionId);
