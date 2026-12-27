/**
 * Partners asking for a different code from their dashboard, and the owner's
 * review. The new code is added beside the old one, which stays active: links
 * and coupons already posted keep earning. On Etsy and Halo the new code
 * waits, as any code Mantle makes does, until the owner creates it there and
 * marks it live; the old one stays the partner's current code until then
 */

import { sql } from "drizzle-orm";

import { addPartnerCode, askedCode, programChannel } from "./channelCodes";
import { linkCodeRefusal } from "./links";
import { PartnerLedgerError } from "./store";

import type { dbPool } from "lib/db/db";

type Db = typeof dbPool;

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

/** Requests a partner can make in a day */
const MAX_REQUESTS_PER_DAY = 5;

/** Ask for a code. A partner has one open request; asking again replaces it */
export const requestCodeChange = async (
  db: Db,
  partnerId: string,
  wanted: string,
): Promise<string> => {
  const code = askedCode(wanted);
  if (!code || code.length < 2)
    return refuse(
      "Use 2 to 20 letters and digits, with no spaces.",
      "INVALID_CODE",
    );

  await db.transaction(async (tx) => {
    const [partner] = (
      await tx.execute(
        sql`SELECT p.organization_id, p.status, prog.etsy_shop, prog.link_site,
                   prog.halo_store_id::text AS halo_store_id
              FROM partner p JOIN partner_program prog ON prog.id = p.program_id
             WHERE p.id = ${partnerId} FOR UPDATE OF p`,
      )
    ).rows as Record<string, unknown>[];
    if (partner?.status !== "approved")
      return refuse(
        "Your code can't be changed right now. Email us and we'll help.",
        "PARTNER_INACTIVE",
      );
    const linkProblem = linkCodeRefusal(
      {
        etsyShop: partner.etsy_shop as string | null,
        haloStoreId: partner.halo_store_id as string | null,
        linkSite: partner.link_site as string | null,
      },
      code,
    );
    if (linkProblem) return refuse(linkProblem, "INVALID_CODE");

    const [counts] = (
      await tx.execute(
        sql`SELECT
              (SELECT count(*)::int FROM partner_code_request
                WHERE partner_id = ${partnerId} AND created_at > now() - interval '1 day') AS today,
              EXISTS (SELECT 1 FROM referral_code
                       WHERE organization_id = ${String(partner.organization_id)} AND code = ${code}) AS taken`,
      )
    ).rows as { today: number; taken: boolean }[];
    if ((counts?.today ?? 0) >= MAX_REQUESTS_PER_DAY)
      return refuse("Try again tomorrow, or email us.", "RATE_LIMITED");
    if (counts?.taken)
      return refuse(`${code} isn't available. Try another one.`, "CODE_TAKEN");

    await tx.execute(
      sql`UPDATE partner_code_request SET status = 'cancelled', updated_at = now()
           WHERE partner_id = ${partnerId} AND status = 'new'`,
    );
    await tx.execute(
      sql`INSERT INTO partner_code_request (organization_id, partner_id, code)
          VALUES (${String(partner.organization_id)}, ${partnerId}, ${code})`,
    );
  });

  return code;
};

/** The workspace of a code request, to authorize its review */
export const codeRequestOrganization = async (
  db: Db,
  requestId: string,
): Promise<string | null> => {
  const [row] = (
    await db.execute(
      sql`SELECT organization_id FROM partner_code_request WHERE id = ${requestId}`,
    )
  ).rows as { organization_id: string }[];

  return row?.organization_id ?? null;
};

/** Approve (adding the code) or decline an open request. Sends nothing */
export const reviewCodeRequest = async (
  db: Db,
  input: { requestId: string; approve: boolean; reviewerId: string | null },
): Promise<{ partnerId: string; code: string; pending: boolean }> =>
  db.transaction(async (tx) => {
    const [request] = (
      await tx.execute(
        sql`UPDATE partner_code_request
               SET status = ${input.approve ? "approved" : "declined"},
                   reviewed_at = now(), reviewed_by = ${input.reviewerId},
                   updated_at = now()
             WHERE id = ${input.requestId} AND status = 'new'
         RETURNING organization_id, partner_id, code`,
      )
    ).rows as { organization_id: string; partner_id: string; code: string }[];
    if (!request)
      return refuse("This request was already reviewed.", "ALREADY_REVIEWED");

    const { partner_id: partnerId, code } = request;
    if (!input.approve) return { partnerId, code, pending: false };

    const [program] = (
      await tx.execute(
        sql`SELECT p.status, prog.etsy_shop, prog.link_site,
                   prog.halo_store_id::text AS halo_store_id
              FROM partner p JOIN partner_program prog ON prog.id = p.program_id
             WHERE p.id = ${partnerId}`,
      )
    ).rows as Record<string, unknown>[];
    if (program?.status !== "approved")
      return refuse(
        "This partner is not active. Bring them back before changing their code.",
        "PARTNER_INACTIVE",
      );
    const { pending } = await addPartnerCode(tx, {
      organizationId: request.organization_id,
      partnerId,
      code,
      channel: programChannel(program),
    });

    return { partnerId, code, pending };
  });
