/**
 * Send onboarding: one Signet signing request holding the program's partner
 * agreement (as a cover document) and Signet's built-in W-9, sent to the
 * partner on behalf of the owner or admin who asked for it. Only ever sent
 * by that explicit request, once per partner until it is signed or voided.
 * The partner signs first (the agreement and the W-9), then the owner or
 * admin who sent it countersigns the agreement for the company (never the
 * W-9), in order. Signet's events (lib/partners/signetWebhook) record when the
 * partner finished, then, once the whole request is complete, the agreement
 * as signed and the W-9 as on file. No value from the W-9 (such as a TIN)
 * ever reaches Mantle
 */

import { createHash, randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { personLegalNameSql } from "lib/people/legalName";
import {
  SignetError,
  sendSignetTemplate,
  signetConfig,
} from "lib/signet/client";
import { brandName } from "./emails";
import { PartnerLedgerError } from "./store";

import type { dbPool } from "lib/db/db";
import type {
  SignetConfig,
  SignetOwner,
  SignetSendOptions,
  SignetTemplateSend,
  SignetTemplateSent,
} from "lib/signet/client";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

/** Signet's built-in W-9 template */
const W9_TEMPLATE_ID = "w9";

/** Signet's limits on a cover document and a signature line's label */
const MAX_COVER_TEXT = 100_000;
const MAX_COVER_TITLE = 200;
const MAX_SIGNATURE_LABEL = 200;

/** A send claimed this recently, without its document yet, is still in flight */
const CLAIM_SECONDS = 120;

/** The blanks a program's agreement holds until a partner's details fill them */
const AGREEMENT_PLACEHOLDERS = [
  "[PARTNER NAME]",
  "[CODE]",
  "[START DATE]",
  "[PAYMENT METHOD]",
  "[10]",
  "[COMPANY NAME]",
] as const;

/**
 * A signature blank such as `**Jane Doe**: ______  Date: ______`. Signet ends
 * the cover with its own signature and date lines, for the partner and then
 * the company's countersignature
 */
const SIGNATURE_BLANK = /^[^\n:]+:\s*_{3,}\s+Date:\s*_{3,}[ \t]*$/gim;

/** Today as a UTC date (YYYY-MM-DD) */
const today = () => new Date().toISOString().slice(0, 10);

/** A date as the agreement states it, e.g. October 1, 2026 */
const formatAgreementDate = (isoDate: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));

/**
 * A payment method as it reads mid-sentence ("paid by bank transfer (ACH)"):
 * the first letter lowercased when the value is in sentence case. A name
 * with capitals of its own (PayPal, Cash App), an acronym (ACH), or a payment
 * brand (Zelle, Venmo) is kept as written
 */
const PAYMENT_BRANDS = new Set([
  "zelle",
  "venmo",
  "wise",
  "payoneer",
  "stripe",
  "remitly",
]);

export const paymentMethodMidSentence = (method: string): string => {
  const [first, ...rest] = method.trim().split(/\s+/);
  if (!first || !/^[A-Z][a-z]+\W*$/.test(first)) return method.trim();
  if (PAYMENT_BRANDS.has(first.replace(/\W+$/, "").toLowerCase()))
    return method.trim();
  if (rest.some((word) => /^\W*[A-Z][a-z]/.test(word))) return method.trim();
  const trimmed = method.trim();
  return `${trimmed.charAt(0).toLowerCase()}${trimmed.slice(1)}`;
};

/**
 * Fill a partner's details into the program's terms, the way the partner
 * page shows them. A placeholder whose value is missing stays in place
 */
export const fillPartnerAgreement = (
  terms: string,
  details: {
    partnerName: string | null;
    code: string | null;
    startDate: string | null;
    paymentMethod: string | null;
    discountPercent: number | null;
  },
): string => {
  const values: [string, string | null | undefined][] = [
    ["[PARTNER NAME]", details.partnerName?.trim()],
    ["[CODE]", details.code?.trim()],
    [
      "[START DATE]",
      details.startDate ? formatAgreementDate(details.startDate) : null,
    ],
    [
      "[PAYMENT METHOD]",
      details.paymentMethod?.trim()
        ? paymentMethodMidSentence(details.paymentMethod)
        : null,
    ],
    [
      "[10]",
      details.discountPercent == null ? null : String(details.discountPercent),
    ],
  ];

  return values.reduce(
    (text, [placeholder, value]) =>
      value ? text.replaceAll(placeholder, value) : text,
    terms,
  );
};

/** The longest version label kept from an agreement */
const MAX_VERSION_LABEL = 100;

/**
 * The agreement's version label: the rest of a line reading `Version ...`
 * (markdown emphasis around it ignored), or null when it has none
 */
export const agreementVersion = (agreement: string): string | null => {
  for (const line of agreement.split("\n")) {
    const plain = line.trim().replace(/^[*_]+|[*_]+$/g, "");
    const match = plain.match(/^Version (.+)$/);
    const label = match?.[1]?.trim();
    if (label) return label.slice(0, MAX_VERSION_LABEL);
  }
  return null;
};

/** The record kept of an agreement sent: its exact text, hash and version */
export const agreementSnapshot = (text: string) => ({
  text,
  sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  version: agreementVersion(text),
});

/** The blanks still left in an agreement, in the order they are listed */
export const agreementBlanks = (agreement: string): string[] =>
  AGREEMENT_PLACEHOLDERS.filter((placeholder) =>
    agreement.includes(placeholder),
  );

/** The agreement as Signet's cover document: without its signature blanks */
export const coverText = (agreement: string): string =>
  `${agreement
    .replace(SIGNATURE_BLANK, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()}\n`;

/**
 * The company's countersignature line: its legal name, by the person signing
 * for it and their title when set, e.g. "MatterForge LLC, by Jane Doe, Owner".
 * The person alone when the workspace has no company name
 */
export const countersignLabel = (
  companyName: string | null | undefined,
  signer: { name?: string | null; email: string },
  signerTitle?: string | null,
): string => {
  const title = signerTitle?.trim();
  const named = signer.name?.trim() || signer.email.trim();
  const person = title ? `${named}, ${title}` : named;
  const company = companyName?.trim();
  return (company ? `${company}, by ${person}` : person).slice(
    0,
    MAX_SIGNATURE_LABEL,
  );
};

/** Sends a template through Signet; tests pass their own */
type SendTemplate = (
  config: SignetConfig,
  owner: SignetOwner,
  templateId: string,
  send: SignetTemplateSend,
  options?: SignetSendOptions,
) => Promise<SignetTemplateSent>;

interface SendOnboardingInput {
  organizationId: string;
  partnerId: string;
  /** The owner or admin who asked, as Signet's integration auth names them */
  owner: Omit<SignetOwner, "organizationId">;
  /**
   * The agreement as the partner page shows it (with the partner's details
   * and any custom deal); the program's terms filled in when omitted
   */
  agreement?: string | null;
}

interface SendOnboardingDeps {
  /** Signet's address and Mantle's key; null when not configured */
  config?: SignetConfig | null;
  send?: SendTemplate;
}

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

/**
 * Whether Signet may have created the document despite the failure: it timed
 * out, could not be reached, failed, or is still working on an earlier send
 * with the same key. A retry then sends the same key, so it finds that
 * document instead of sending a second
 */
const mayHaveSent = (err: unknown): boolean =>
  !(err instanceof SignetError) ||
  err.status === 0 ||
  err.status >= 500 ||
  err.code === "idempotency_in_progress";

/** A Signet failure as a plain message for the owner, logged in full */
const signetRefusal = (err: SignetError, organizationId: string): never => {
  console.error(
    `[partners] ${organizationId}: Signet refused partner onboarding (${err.status} ${err.code})`,
  );

  if (err.code === "idempotency_in_progress")
    return refuse(
      "Signet is still sending this request. Refresh in a minute.",
      "SIGNET_UNAVAILABLE",
    );
  if (err.status === 0 || err.status >= 500)
    return refuse(
      "Signet is not available right now. Try again in a few minutes.",
      "SIGNET_UNAVAILABLE",
    );
  if (err.status === 403)
    return refuse(
      "Signet could not confirm you belong to this workspace. Sign in again and retry.",
      "SIGNET_FORBIDDEN",
    );
  if (err.code === "invalid_signers" || err.code === "signers_for_each_role")
    return refuse(
      "Signet could not use this partner's name or email. Check their contact details.",
      "SIGNET_REFUSED",
    );
  if (err.code === "invalid_cover")
    return refuse(
      "Signet could not use the agreement. Check the program's agreement and try again.",
      "SIGNET_REFUSED",
    );
  if (err.code === "invalid_countersign")
    return refuse(
      "Signet could not add your countersignature. Check your account's name and email, then try again.",
      "SIGNET_REFUSED",
    );
  if (err.status === 401 || err.status === 404)
    return refuse(
      "Sending onboarding is not available right now.",
      "ONBOARDING_UNAVAILABLE",
    );

  return refuse(
    "Signet could not send the request. Try again.",
    "SIGNET_REFUSED",
  );
};

/**
 * Whether a partner's onboarding document is out for signing: one is set
 * and Signet has not completed it (a completed one carries its tax form link)
 */
const OUTSTANDING = sql`(p.onboarding_document_id IS NOT NULL
  AND coalesce(p.tax_form_url, '') NOT LIKE '%/documents/' || p.onboarding_document_id)`;

/**
 * Ask Signet to send a partner their onboarding: the agreement and a W-9 in
 * one signing request, which the owner countersigns once the partner has
 * signed. The caller has checked that the owner is an owner or admin of the
 * workspace with Partners on. Refused when Signet is not
 * configured, the partner was removed, already signed, has a request out,
 * or has no email, and when the program has no agreement or it still has
 * blanks. The agreement sent is kept on the partner (its text, hash and
 * version). Each send carries an idempotency key that is kept until Signet
 * confirms it: a send that timed out or failed in transit is retried with
 * the same key and the same agreement, so Signet answers with the document
 * it may already have created instead of sending a second request. Returns
 * the Signet document id
 */
export const sendPartnerOnboarding = async (
  db: Db,
  input: SendOnboardingInput,
  {
    config = signetConfig(),
    send = sendSignetTemplate,
  }: SendOnboardingDeps = {},
): Promise<string> => {
  const { organizationId, partnerId } = input;

  if (!config)
    return refuse(
      "Sending onboarding is not available right now.",
      "ONBOARDING_UNAVAILABLE",
    );

  const rows = (
    await db.execute(
      sql`SELECT p.status, p.agreement_signed_on, p.started_on::text AS started_on,
                 p.payout_method, p.onboarding_sent_on::text AS onboarding_sent_on,
                 p.onboarding_request_key, p.agreement_text,
                 ${OUTSTANDING} AS outstanding,
                 coalesce(${personLegalNameSql}, co.name, '') AS name,
                 nullif(trim(coalesce(pe.emails[1], co.email, '')), '') AS email,
                 prog.name AS program_name, prog.terms, prog.buyer_discount_percent,
                 s.company_name, s.signer_title,
                 (SELECT rc.code FROM referral_code rc
                   WHERE rc.partner_id = p.id
                   ORDER BY rc.active DESC, rc.created_at LIMIT 1) AS code
            FROM partner p
            JOIN partner_program prog ON prog.id = p.program_id
            LEFT JOIN person pe ON pe.id = p.person_id
            LEFT JOIN company co ON co.id = p.company_id
            LEFT JOIN organization_settings s ON s.organization_id = p.organization_id
           WHERE p.id = ${partnerId} AND p.organization_id = ${organizationId}`,
    )
  ).rows as Record<string, unknown>[];
  const partner = rows[0];

  if (!partner) return refuse("Partner not found", "NOT_FOUND");
  if (partner.status === "removed")
    return refuse(
      "This partner was removed. Bring them back before sending onboarding.",
      "PARTNER_REMOVED",
    );
  if (partner.agreement_signed_on)
    return refuse(
      "They already signed the partner agreement.",
      "ALREADY_SIGNED",
    );
  if (partner.outstanding)
    return refuse(
      "Onboarding was already sent and is still waiting to be signed.",
      "ONBOARDING_OUTSTANDING",
    );
  if (typeof partner.email !== "string")
    return refuse(
      "Add an email to their contact before sending onboarding.",
      "PARTNER_NO_EMAIL",
    );

  const partnerName = String(partner.name).trim() || partner.email;

  // A send Signet never confirmed is retried as it was first sent
  const unconfirmed =
    typeof partner.onboarding_request_key === "string" &&
    typeof partner.agreement_text === "string" &&
    partner.agreement_text.length > 0;

  let text: string;
  if (unconfirmed) {
    text = partner.agreement_text as string;
  } else {
    const terms = typeof partner.terms === "string" ? partner.terms.trim() : "";
    if (!terms)
      return refuse(
        "Add a partner agreement to the program before sending onboarding.",
        "NO_AGREEMENT",
      );

    const agreement = input.agreement?.trim()
      ? input.agreement
      : fillPartnerAgreement(terms, {
          partnerName,
          code: (partner.code as string | null) ?? null,
          startDate: (partner.started_on as string | null) ?? null,
          paymentMethod: (partner.payout_method as string | null) ?? null,
          discountPercent:
            partner.buyer_discount_percent == null
              ? null
              : Number(partner.buyer_discount_percent),
        });

    const blanks = agreementBlanks(agreement);
    if (blanks.length)
      return refuse(
        `The agreement still has blanks to fill in (${blanks.join(", ")}). Add the missing details to the partner first.`,
        "AGREEMENT_INCOMPLETE",
      );

    text = coverText(agreement);
    if (text.length > MAX_COVER_TEXT)
      return refuse(
        "The agreement is too long to send. Keep it under 100,000 characters.",
        "AGREEMENT_TOO_LONG",
      );
  }
  const snapshot = agreementSnapshot(text);

  const brand =
    (typeof partner.company_name === "string" &&
      brandName(partner.company_name)) ||
    String(partner.program_name);

  // Claim the send, so two clicks never send two requests. A new send gets
  // a new idempotency key and records the agreement it sends; a send never
  // confirmed keeps both, and the claim answers with what it holds
  const claimed = await db.execute(
    sql`UPDATE partner AS p
           SET onboarding_sent_on = ${today()}::date,
               onboarding_document_id = NULL,
               onboarding_request_key = coalesce(p.onboarding_request_key,
                 ${`partner-onboarding:${partnerId}:${randomUUID()}`}),
               agreement_text = CASE WHEN p.onboarding_request_key IS NULL OR p.agreement_text IS NULL
                 THEN ${snapshot.text} ELSE p.agreement_text END,
               agreement_sha256 = CASE WHEN p.onboarding_request_key IS NULL OR p.agreement_text IS NULL
                 THEN ${snapshot.sha256} ELSE p.agreement_sha256 END,
               agreement_version = CASE WHEN p.onboarding_request_key IS NULL OR p.agreement_text IS NULL
                 THEN ${snapshot.version} ELSE p.agreement_version END,
               agreement_sent_at = CASE WHEN p.onboarding_request_key IS NULL OR p.agreement_text IS NULL
                 THEN now() ELSE p.agreement_sent_at END,
               updated_at = now()
         WHERE p.id = ${partnerId}
           AND p.organization_id = ${organizationId}
           AND p.agreement_signed_on IS NULL
           AND p.status <> 'removed'
           AND NOT ${OUTSTANDING}
           AND NOT (p.onboarding_document_id IS NULL
             AND p.onboarding_sent_on IS NOT NULL
             AND p.updated_at > now() - make_interval(secs => ${CLAIM_SECONDS}))
     RETURNING p.onboarding_request_key, p.agreement_text`,
  );
  const claim = claimed.rows[0] as
    | { onboarding_request_key: string; agreement_text: string | null }
    | undefined;
  if (!claim)
    return refuse(
      "Onboarding is already being sent to this partner. Refresh in a moment.",
      "ONBOARDING_OUTSTANDING",
    );
  const sentText = claim.agreement_text || text;

  /**
   * Give the send up. When Signet may have created the document, its key and
   * agreement are kept for the retry (or the reconcile) to find it; when it
   * surely did not, both are cleared
   */
  const release = (keepRequest: boolean) =>
    keepRequest
      ? db.execute(
          sql`UPDATE partner SET onboarding_sent_on = NULL, updated_at = now()
               WHERE id = ${partnerId} AND onboarding_document_id IS NULL`,
        )
      : db.execute(
          sql`UPDATE partner
                 SET onboarding_sent_on = NULL,
                     onboarding_request_key = NULL,
                     agreement_text = NULL,
                     agreement_sha256 = NULL,
                     agreement_version = NULL,
                     agreement_sent_at = NULL,
                     updated_at = now()
               WHERE id = ${partnerId} AND onboarding_document_id IS NULL
                 AND onboarding_request_key = ${claim.onboarding_request_key}`,
        );

  let sent: SignetTemplateSent;
  try {
    sent = await send(
      config,
      { ...input.owner, organizationId },
      W9_TEMPLATE_ID,
      {
        signers: [{ name: partnerName, email: partner.email }],
        name: `${brand} partner onboarding`,
        verification: "email_otp",
        cover: {
          title: `${brand} partner agreement`.slice(0, MAX_COVER_TITLE),
          text: sentText,
        },
        countersign: {
          label: countersignLabel(
            typeof partner.company_name === "string"
              ? partner.company_name
              : null,
            input.owner,
            typeof partner.signer_title === "string"
              ? partner.signer_title
              : null,
          ),
        },
      },
      { idempotencyKey: claim.onboarding_request_key },
    );
  } catch (err) {
    await release(mayHaveSent(err));
    if (err instanceof SignetError) return signetRefusal(err, organizationId);
    throw err;
  }

  if (sent.replayed)
    console.warn(
      `[partners] ${organizationId}: Signet document ${sent.documentId} from an earlier unconfirmed send recorded for partner ${partnerId}`,
    );

  try {
    await db.execute(
      sql`UPDATE partner
             SET onboarding_document_id = ${sent.documentId},
                 onboarding_request_key = NULL,
                 tax_form_status = CASE WHEN tax_form_status = 'received'
                   THEN 'received' ELSE 'requested' END,
                 updated_at = now()
           WHERE id = ${partnerId}`,
    );
  } catch (err) {
    // The request is out; keep its id in the logs to link it by hand
    console.error(
      `[partners] ${organizationId}: Signet document ${sent.documentId} sent to partner ${partnerId} but not recorded (${err instanceof Error ? err.message : "unknown error"})`,
    );
    throw err;
  }

  return sent.documentId;
};
