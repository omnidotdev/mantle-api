/**
 * Partner invites: an owner or admin invites one person, and sends them the
 * link themselves. The link names the invite and is no secret: it opens
 * nothing until the person signs in with their Omni account, which proves
 * their address. They then send their own details, and the invite joins the
 * applications waiting for review. Nothing here sends anything or adds a
 * partner; approving does (lib/partners/applications)
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { sql } from "drizzle-orm";

import { API_KEY_PEPPER } from "lib/config/env.config";
import { APPLICATIONS_PER_HOUR, EMAIL } from "./applications";
import { askedCode, queryIn } from "./channelCodes";
import { codeUnavailableReason } from "./codes";
import { linkCodeRefusal } from "./links";
import { PARTNER_EMAIL, comparableEmail } from "./partnerEmail";
import { PartnerLedgerError } from "./store";

import type { dbPool } from "lib/db/db";

type Db = typeof dbPool;

const INVITE_DAYS = 14;
/** How long someone who signed in has to send their details */
export const JOIN_MINUTES = 30;
/** Most invites a workspace keeps open */
const MAX_OPEN_INVITES = 200;
/** How people who apply on a partner site are paid */
export const APPLY_PAYOUT_METHOD = "Zelle";
const NO_PARTNER = "00000000-0000-0000-0000-000000000000";

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

const clean = (value: string | null | undefined) =>
  value?.replace(/\s+/g, " ").trim() ?? "";

const rowsOf = async (db: Pick<Db, "execute">, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

export interface InviteInput {
  organizationId: string;
  programId: string;
  name: string;
  email: string;
  /** How they will be paid, which they confirm */
  payoutMethod: string;
}

/**
 * Invite someone, returning the invite's id. Inviting them again renews the
 * invite they have, so a link already sent keeps working, and inviting an
 * applicant turns their application into an invite
 */
export const invitePartner = async (
  db: Db,
  { organizationId, programId, ...input }: InviteInput,
): Promise<string> => {
  const name = clean(input.name);
  if (!name || name.length > 200)
    return refuse("Add their name, up to 200 characters.", "INVALID_INVITE");
  const email = comparableEmail(input.email);
  if (!email || !EMAIL.test(email))
    return refuse("Add a valid email address.", "INVALID_INVITE");
  const payoutMethod = clean(input.payoutMethod);
  if (!payoutMethod || payoutMethod.length > 60)
    return refuse(
      "Say how they will be paid, up to 60 characters.",
      "INVALID_INVITE",
    );

  return db.transaction(async (tx) => {
    // The lock every application takes
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`partner_application:${organizationId}`}))`,
    );
    const [program] = await rowsOf(
      tx,
      sql`SELECT (SELECT count(*)::int FROM partner_application
                   WHERE organization_id = ${organizationId}
                     AND status = 'invited' AND expires_at > now()) AS open,
                 EXISTS (SELECT 1 FROM partner p
                           LEFT JOIN person pe ON pe.id = p.person_id
                           LEFT JOIN company co ON co.id = p.company_id
                          WHERE p.program_id = prog.id
                            AND ${PARTNER_EMAIL} = ${email}) AS partner
            FROM partner_program prog
           WHERE prog.id = ${programId} AND prog.status = 'active'
             AND prog.organization_id = ${organizationId}`,
    );
    if (!program)
      return refuse("This program isn't taking new partners.", "NOT_ACCEPTING");
    if (program.partner)
      return refuse(
        "Someone with this email is already in your program.",
        "ALREADY_PARTNER",
      );

    const [existing] = await rowsOf(
      tx,
      sql`SELECT id, confirmed_at FROM partner_application
           WHERE program_id = ${programId} AND email = ${email}
             AND status IN ('invited', 'new')
           ORDER BY (confirmed_at IS NOT NULL) DESC, (status = 'invited') DESC,
                    created_at DESC
           LIMIT 1`,
    );
    if (existing?.confirmed_at)
      return refuse(
        "They already sent their details. Review them in Applications.",
        "ALREADY_CONFIRMED",
      );

    const expires = sql`now() + make_interval(days => ${INVITE_DAYS})`;
    if (existing) {
      await tx.execute(
        sql`UPDATE partner_application
               SET status = 'invited', name = ${name},
                   payout_method = ${payoutMethod}, expires_at = ${expires},
                   updated_at = now()
             WHERE id = ${String(existing.id)}`,
      );
      return String(existing.id);
    }

    if (Number(program.open) >= MAX_OPEN_INVITES)
      return refuse(
        "You have too many open invites. Cancel some first.",
        "RATE_LIMITED",
      );
    const [created] = await rowsOf(
      tx,
      sql`INSERT INTO partner_application
            (organization_id, program_id, name, email, status, payout_method, expires_at)
          VALUES (${organizationId}, ${programId}, ${name}, ${email}, 'invited',
                  ${payoutMethod}, ${expires})
          RETURNING id`,
    );
    return String(created?.id);
  });
};

export interface Invite {
  id: string;
  /** `open` takes details, `sent` waits for review, `closed` takes nothing */
  state: "open" | "sent" | "approved" | "closed";
  name: string;
  email: string;
  payoutMethod: string;
}

const findInvite = async (
  db: Db,
  programId: string,
  match: ReturnType<typeof sql>,
): Promise<Invite | null> => {
  const [row] = await rowsOf(
    db,
    sql`SELECT a.id, a.name, a.email, a.payout_method,
               CASE WHEN a.status = 'approved' THEN 'approved'
                    WHEN a.status = 'new' THEN 'sent'
                    WHEN a.status = 'invited' AND a.expires_at > now()
                         AND prog.status = 'active' THEN 'open'
                    ELSE 'closed' END AS state
          FROM partner_application a
          JOIN partner_program prog ON prog.id = a.program_id
          JOIN organization_settings s ON s.organization_id = a.organization_id
         WHERE a.program_id = ${programId}
           AND 'partners' = ANY (s.enabled_modules)
           AND (a.status = 'invited' OR a.confirmed_at IS NOT NULL)
           AND ${match}
         ORDER BY (a.status = 'new') DESC, a.created_at DESC
         LIMIT 1`,
  );
  return row
    ? {
        id: String(row.id),
        state: row.state as Invite["state"],
        name: String(row.name),
        email: String(row.email),
        payoutMethod: String(row.payout_method ?? ""),
      }
    : null;
};

/** The invite a link names in this program, or null */
export const inviteById = (db: Db, programId: string, id: string) =>
  findInvite(db, programId, sql`a.id = ${id}`);

/** The invite open or waiting for review for a proven address, or null */
export const inviteForEmail = (db: Db, programId: string, email: string) =>
  findInvite(
    db,
    programId,
    sql`a.email = ${email}
        AND (a.status = 'new' OR (a.status = 'invited' AND a.expires_at > now()))`,
  );

/** What a person types on the partner site */
export interface DetailsForm {
  name: string | null;
  code: string | null;
  eligible: boolean;
  payable: boolean;
}

/** Check and tidy what they typed, naming the first problem */
const cleanDetails = (form: DetailsForm): { name: string; code: string } => {
  const name = clean(form.name);
  // An agreement needs a first and a last name
  if (!name.includes(" ") || name.length > 200)
    return refuse("Enter your full legal name.", "INVALID_DETAILS");
  const code = askedCode(form.code);
  if (!code || code.length < 2)
    return refuse(
      "For your code, use 2 to 20 letters and digits, with no spaces.",
      "INVALID_CODE",
    );
  if (!form.eligible || !form.payable)
    return refuse(
      "Check both boxes to continue. If one isn't true for you, email us and we'll help.",
      "INVALID_DETAILS",
    );
  return { name, code };
};

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Refuse a code they can't have. Why it is taken is not theirs to know */
const assertCodeFree = async (
  tx: Tx,
  program: Record<string, unknown>,
  code: string,
) => {
  const linkProblem = linkCodeRefusal(
    {
      etsyShop: program.etsy_shop as string | null,
      haloStoreId: program.halo_store_id as string | null,
      linkSite: program.link_site as string | null,
    },
    code,
  );
  if (linkProblem) return refuse(linkProblem, "INVALID_CODE");
  if (
    await codeUnavailableReason(
      queryIn(tx),
      String(program.organization_id),
      code,
      NO_PARTNER,
    )
  )
    return refuse(`${code} isn't available. Try another one.`, "CODE_TAKEN");
};

/**
 * Take an invited person's details, for review. `email` is the address they
 * proved by signing in; when it isn't the one invited, the owner sees both
 */
export const confirmInvite = async (
  db: Db,
  programId: string,
  id: string,
  email: string,
  form: DetailsForm,
): Promise<void> => {
  const { name, code } = cleanDetails(form);

  await db.transaction(async (tx) => {
    const [invite] = await rowsOf(
      tx,
      sql`SELECT a.organization_id, prog.etsy_shop, prog.link_site,
                 prog.halo_store_id::text AS halo_store_id
            FROM partner_application a
            JOIN partner_program prog ON prog.id = a.program_id
           WHERE a.id = ${id} AND a.program_id = ${programId}
             AND a.status = 'invited' AND a.expires_at > now()
             AND prog.status = 'active'
           FOR UPDATE OF a`,
    );
    if (!invite)
      return refuse("This invite isn't open anymore.", "INVITE_CLOSED");
    await assertCodeFree(tx, invite, code);

    await tx.execute(
      sql`UPDATE partner_application
             SET status = 'new', confirmed_at = now(),
                 review_notified_at = NULL, name = ${name},
                 invited_email = CASE WHEN email = ${email} THEN NULL ELSE email END,
                 email = ${email}, wanted_code = ${code}, updated_at = now()
           WHERE id = ${id}`,
    );
  });
};

/**
 * Take an application from someone who signed in on a program's partner site
 * without an invite, for review. `email` is the address they proved. One they
 * already have waiting is replaced, unless they confirmed it
 */
export const applyAsPartner = async (
  db: Db,
  programId: string,
  email: string,
  form: DetailsForm & { channels: string | null },
): Promise<void> => {
  const channels = clean(form.channels);
  if (!channels || channels.length > 300)
    return refuse(
      "Tell us where you post, up to 300 characters.",
      "INVALID_DETAILS",
    );
  const { name, code } = cleanDetails(form);

  await db.transaction(async (tx) => {
    const [program] = await rowsOf(
      tx,
      sql`SELECT organization_id, etsy_shop, link_site,
                 halo_store_id::text AS halo_store_id
            FROM partner_program
           WHERE id = ${programId} AND status = 'active'`,
    );
    if (!program)
      return refuse(
        "We aren't taking new partners right now.",
        "NOT_ACCEPTING",
      );
    const organizationId = String(program.organization_id);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`partner_application:${organizationId}`}))`,
    );
    const [state] = await rowsOf(
      tx,
      sql`SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS recent,
                 bool_or(program_id = ${programId} AND email = ${email}
                         AND status = 'new' AND confirmed_at IS NOT NULL) AS sent
            FROM partner_application
           WHERE organization_id = ${organizationId}`,
    );
    if (state?.sent) return;
    if (Number(state?.recent ?? 0) >= APPLICATIONS_PER_HOUR)
      return refuse(
        "We're busy right now. Try again in an hour.",
        "RATE_LIMITED",
      );
    await assertCodeFree(tx, program, code);

    await tx.execute(
      sql`DELETE FROM partner_application
           WHERE program_id = ${programId} AND email = ${email} AND status = 'new'`,
    );
    await tx.execute(
      sql`INSERT INTO partner_application
            (organization_id, program_id, name, email, channels, wanted_code,
             payout_method, source, confirmed_at)
          VALUES (${organizationId}, ${programId}, ${name}, ${email},
                  ARRAY[${channels}]::text[], ${code}, ${APPLY_PAYOUT_METHOD},
                  'the partner site', now())`,
    );
  });
};

const sign = (value: string) => {
  if (!API_KEY_PEPPER) throw new Error("API_KEY_PEPPER is not set");
  return createHmac("sha256", API_KEY_PEPPER)
    .update(`partner-join:${value}`)
    .digest("base64url");
};

/** What a browser keeps to show it proved an address for an invite */
export const joinPass = (
  inviteId: string,
  email: string,
  now = Date.now(),
): string => {
  const value = Buffer.from(
    JSON.stringify([inviteId, email, now + JOIN_MINUTES * 60_000]),
  ).toString("base64url");
  return `${value}.${sign(value)}`;
};

/** The address a pass proves for an invite, or null */
export const joinPassEmail = (
  pass: string | null,
  inviteId: string,
  now = Date.now(),
): string | null => {
  const [value, signature] = pass?.split(".") ?? [];
  if (!value || !signature) return null;
  const given = Buffer.from(signature);
  const expected = Buffer.from(sign(value));
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return null;

  const [id, email, until] = JSON.parse(
    Buffer.from(value, "base64url").toString(),
  ) as [string, string, number];
  return id === inviteId && until > now ? email : null;
};
