/**
 * Partner applications: people asking to join a workspace's partner program
 * from a "Become a partner" form on the brand's site. A site posts them with
 * a workspace API key holding only `partners:apply`, so a leaked key can add
 * applications and nothing else. Nothing is ever approved on its own, and
 * neither approving nor declining sends anything: approval adds them as a
 * partner with the program's terms and a code named after them, for the
 * owner to dispatch when ready
 */

import { sql } from "drizzle-orm";

import { hasRoomFor, resolveLimits } from "lib/entitlements";
import { codeUnavailableReason } from "./codes";
import { PartnerLedgerError } from "./store";

import type { dbPool } from "lib/db/db";
import type { CodeQuery } from "./codes";

/** The database, with its pool for plain queries */
type Db = typeof dbPool;

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** What a site posts */
export interface ApplicationInput {
  name?: string | null;
  email?: string | null;
  channels?: readonly (string | null)[] | null;
  audienceSize?: string | null;
  message?: string | null;
  /** Where it came from, e.g. matterforge.io */
  source?: string | null;
  /** The program applied to; the workspace's program when omitted */
  programId?: string | null;
}

/** An application as stored, once validated */
interface CleanApplication {
  name: string;
  email: string;
  channels: string[];
  audienceSize: string | null;
  message: string | null;
  source: string | null;
}

const APPLICATION_LIMITS = {
  name: 200,
  email: 254,
  channels: 10,
  channel: 300,
  audienceSize: 200,
  message: 5000,
  source: 100,
} as const;

/**
 * Most applications a workspace takes in an hour. A form flood past it is
 * refused (the site says to try later) instead of burying real applicants
 */
export const APPLICATIONS_PER_HOUR = 30;

/** Most applications waiting for review a workspace keeps */
const MAX_OPEN_APPLICATIONS = 500;

const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** A code: uppercase letters and digits, up to 20 */
const CODE = /^[A-Z0-9]{1,20}$/;

const refuse = (message: string, code: string): never => {
  throw new PartnerLedgerError(message, code);
};

/** Trimmed, inner whitespace collapsed, or null when empty */
const clean = (value: string | null | undefined): string | null => {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
};

/** Trimmed with its line breaks kept, or null when empty */
const cleanText = (value: string | null | undefined): string | null => {
  const trimmed = value
    ?.replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return trimmed ? trimmed : null;
};

const tooLong = (field: string, max: number) =>
  refuse(
    `Keep ${field} under ${max.toLocaleString("en-US")} characters.`,
    "INVALID_APPLICATION",
  );

/**
 * Check and tidy what a site posted. Throws a PartnerLedgerError
 * (`INVALID_APPLICATION`) naming the first problem, in words the site can
 * show the applicant
 */
export const validateApplication = (
  input: ApplicationInput,
): CleanApplication => {
  const name = clean(input.name);
  if (!name) return refuse("Add your name.", "INVALID_APPLICATION");
  if (name.length > APPLICATION_LIMITS.name)
    return tooLong("your name", APPLICATION_LIMITS.name);

  const email = clean(input.email)?.toLowerCase() ?? null;
  if (!email || email.length > APPLICATION_LIMITS.email || !EMAIL.test(email))
    return refuse("Add a valid email address.", "INVALID_APPLICATION");

  const channels = [
    ...new Set(
      (input.channels ?? [])
        .map((c) => clean(c))
        .filter((c): c is string => !!c),
    ),
  ];
  if (channels.length > APPLICATION_LIMITS.channels)
    return refuse(
      `List up to ${APPLICATION_LIMITS.channels} channels.`,
      "INVALID_APPLICATION",
    );
  if (channels.some((c) => c.length > APPLICATION_LIMITS.channel))
    return tooLong("each channel", APPLICATION_LIMITS.channel);

  const audienceSize = clean(input.audienceSize);
  if (audienceSize && audienceSize.length > APPLICATION_LIMITS.audienceSize)
    return tooLong("your audience size", APPLICATION_LIMITS.audienceSize);

  const message = cleanText(input.message);
  if (message && message.length > APPLICATION_LIMITS.message)
    return tooLong("your message", APPLICATION_LIMITS.message);

  const source = clean(input.source)?.slice(0, APPLICATION_LIMITS.source);

  return {
    name,
    email,
    channels,
    audienceSize,
    message,
    source: source ?? null,
  };
};

const rowsOf = async (db: Db | Tx, query: ReturnType<typeof sql>) =>
  (await db.execute(query)).rows as Record<string, unknown>[];

/**
 * The program an application goes to: the one named (it must be the
 * workspace's and active), else the workspace's oldest active program.
 * Refused when the workspace takes no applications (Partners off or no
 * active program)
 */
const programFor = async (
  db: Db | Tx,
  organizationId: string,
  programId: string | null | undefined,
): Promise<string> => {
  const [enabled] = await rowsOf(
    db,
    sql`SELECT 1 FROM organization_settings
         WHERE organization_id = ${organizationId}
           AND 'partners' = ANY (coalesce(enabled_modules, '{}'))`,
  );
  const [program] = enabled
    ? await rowsOf(
        db,
        programId
          ? sql`SELECT id FROM partner_program
                 WHERE id = ${programId} AND organization_id = ${organizationId}
                   AND status = 'active'`
          : sql`SELECT id FROM partner_program
                 WHERE organization_id = ${organizationId} AND status = 'active'
                 ORDER BY created_at, id LIMIT 1`,
      )
    : [];

  return program
    ? String(program.id)
    : refuse(
        "This partner program is not taking applications right now.",
        "NOT_ACCEPTING",
      );
};

/**
 * Take in an application. One open application per email and program: a
 * second one while the first waits for review updates it instead, and one
 * from someone already approved changes nothing. Refused past the hourly
 * limit or the open application cap. Returns the application's id
 */
export const submitPartnerApplication = async (
  db: Db,
  organizationId: string,
  input: ApplicationInput,
): Promise<string> => {
  const application = validateApplication(input);

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`partner_application:${organizationId}`}))`,
    );
    const programId = await programFor(tx, organizationId, input.programId);

    const [existing] = await rowsOf(
      tx,
      sql`SELECT id, status FROM partner_application
           WHERE organization_id = ${organizationId}
             AND program_id = ${programId}
             AND email = ${application.email}
             AND status IN ('new', 'approved')
           ORDER BY (status = 'approved') DESC, created_at DESC
           LIMIT 1`,
    );
    if (existing?.status === "approved") return String(existing.id);

    const [counts] = await rowsOf(
      tx,
      sql`SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS recent,
                 count(*) FILTER (WHERE status = 'new')::int AS open
            FROM partner_application
           WHERE organization_id = ${organizationId}`,
    );
    if (Number(counts?.recent ?? 0) >= APPLICATIONS_PER_HOUR)
      return refuse(
        "Too many applications right now. Try again in an hour.",
        "RATE_LIMITED",
      );

    const channels = sql`ARRAY[${sql.join(
      application.channels.map((c) => sql`${c}`),
      sql`, `,
    )}]::text[]`;

    if (existing) {
      await tx.execute(
        sql`UPDATE partner_application
               SET name = ${application.name},
                   channels = ${channels},
                   audience_size = ${application.audienceSize},
                   message = ${application.message},
                   source = coalesce(${application.source}, source),
                   updated_at = now()
             WHERE id = ${String(existing.id)}`,
      );
      return String(existing.id);
    }

    if (Number(counts?.open ?? 0) >= MAX_OPEN_APPLICATIONS)
      return refuse(
        "This partner program is not taking applications right now.",
        "NOT_ACCEPTING",
      );

    const [created] = await rowsOf(
      tx,
      sql`INSERT INTO partner_application
            (organization_id, program_id, name, email, channels,
             audience_size, message, source)
          VALUES (${organizationId}, ${programId}, ${application.name},
                  ${application.email}, ${channels},
                  ${application.audienceSize}, ${application.message},
                  ${application.source})
          RETURNING id`,
    );

    return String(created?.id);
  });
};

/** Letters and digits of a name, uppercased, accents dropped */
const codePart = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");

/**
 * Codes to try for someone, best first: their first name, then with their
 * last initial, then their full name, then their first name numbered. From
 * the email's name when theirs has no usable letters
 */
export const codeCandidates = (name: string, email: string): string[] => {
  const words = name.split(/\s+/).map(codePart).filter(Boolean);
  const first = words[0] ?? codePart(email.split("@")[0] ?? "");
  const last = words.length > 1 ? (words[words.length - 1] ?? "") : "";
  const base = (first || "PARTNER").slice(0, 18);

  const candidates = [
    base,
    last ? `${base}${last[0]}` : null,
    last ? `${first}${last}`.slice(0, 20) : null,
    ...Array.from({ length: 98 }, (_, i) => `${base}${i + 2}`),
  ].filter((c): c is string => !!c && CODE.test(c));

  return [...new Set(candidates)];
};

/** A code a person asked for, uppercased, or null when unusable */
const normalizeCode = (code: string | null | undefined) => {
  const upper = code?.trim().toUpperCase() ?? "";
  return CODE.test(upper) ? upper : null;
};

interface ApproveInput {
  organizationId: string;
  applicationId: string;
  /** Who approved, for the record */
  reviewer: string;
  /** The code to give them; one named after them when omitted */
  code?: string | null;
}

export interface ApprovedApplication {
  partnerId: string;
  /** Their code (new, or the one they already had) */
  code: string | null;
  /** Whether the partner was added now, not found already in the program */
  created: boolean;
}

/** The partner row, as its event carries it */
interface PartnerRow {
  id: string;
  organization_id: string;
  program_id: string;
  person_id: string | null;
  company_id: string | null;
  status: string;
  started_on: string;
  ended_on: string | null;
}

interface ApproveDeps {
  limitsFor?: typeof resolveLimits;
  /** Announce a new partner, once committed; tests pass their own */
  emitPartnerCreated?: (row: PartnerRow) => void;
}

/** Announce a partner added from an application, as a generated create would */
const emitPartnerCreatedEvent = (row: PartnerRow) => {
  void import("lib/providers")
    .then(({ events }) =>
      events.emit({
        type: "mantle.partner.created",
        subject: row.id,
        data: {
          id: row.id,
          organizationId: row.organization_id,
          programId: row.program_id,
          personId: row.person_id,
          companyId: row.company_id,
          status: row.status,
          startedOn: row.started_on,
          endedOn: row.ended_on,
        },
      }),
    )
    .catch(() => {});
};

/**
 * Approve an application: find their contact by email (or add one, tagged
 * partner) and add them to the program as an approved partner on its default
 * terms, with a code named after them (or the one given). On an Etsy program
 * the new code is listed to create in Etsy until the owner confirms it is
 * live. Someone already in the program is kept as they are. Sends nothing.
 * The caller has checked the reviewer is an owner or admin with Partners on
 */
export const approvePartnerApplication = async (
  db: Db,
  input: ApproveInput,
  {
    limitsFor = resolveLimits,
    emitPartnerCreated = emitPartnerCreatedEvent,
  }: ApproveDeps = {},
): Promise<ApprovedApplication> => {
  const { organizationId, applicationId } = input;
  const askedCode =
    input.code === undefined || input.code === null || input.code === ""
      ? null
      : (normalizeCode(input.code) ??
        refuse(
          "A code is 1 to 20 letters and digits, e.g. AUDREY.",
          "INVALID_CODE",
        ));

  // network call, so made before the transaction holds its locks
  const { limits } = await limitsFor(organizationId);

  let createdRow: PartnerRow | null = null;
  const result = await db.transaction(async (tx) => {
    // The locks every contact and partner creation in the workspace takes
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`contact_created:${organizationId}`}))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`partner_created:${organizationId}`}))`,
    );

    const [application] = await rowsOf(
      tx,
      sql`SELECT a.id, a.name, a.email, a.status, a.partner_id, a.program_id,
                 prog.etsy_shop
            FROM partner_application a
            LEFT JOIN partner_program prog ON prog.id = a.program_id
           WHERE a.id = ${applicationId} AND a.organization_id = ${organizationId}
           FOR UPDATE OF a`,
    );
    if (!application) return refuse("Application not found", "NOT_FOUND");
    if (application.status === "declined")
      return refuse(
        "This application was declined. Ask them to apply again.",
        "APPLICATION_DECLINED",
      );
    if (!application.program_id)
      return refuse(
        "The program this application was for no longer exists.",
        "NO_PROGRAM",
      );

    const programId = String(application.program_id);
    const name = String(application.name);
    const email = String(application.email);

    // Their contact: the oldest with this email, else a new one
    const [person] = await rowsOf(
      tx,
      sql`SELECT id FROM person
           WHERE organization_id = ${organizationId}
             AND EXISTS (SELECT 1 FROM unnest(emails) AS e(address)
                          WHERE lower(e.address) = ${email})
           ORDER BY created_at, id LIMIT 1`,
    );
    let personId: string;
    if (person) {
      personId = String(person.id);
      await tx.execute(
        sql`UPDATE person
               SET tags = CASE WHEN 'partner' = ANY (coalesce(tags, '{}')) THEN tags
                          ELSE array_append(coalesce(tags, '{}'), 'partner') END,
                   updated_at = now()
             WHERE id = ${personId}`,
      );
    } else {
      const [count] = await rowsOf(
        tx,
        sql`SELECT count(*)::int AS n FROM person WHERE organization_id = ${organizationId}`,
      );
      if (!hasRoomFor(limits.max_contacts, Number(count?.n ?? 0)))
        return refuse(
          "Your plan has no room for another contact. Upgrade to add this partner.",
          "PLAN_LIMIT",
        );

      const words = name.split(/\s+/).filter(Boolean);
      const [created] = await rowsOf(
        tx,
        sql`INSERT INTO person (organization_id, first_name, last_name, emails, tags)
            VALUES (${organizationId}, ${words[0] ?? email.split("@")[0] ?? email},
                    ${words.slice(1).join(" ")}, ARRAY[${email}]::text[],
                    ARRAY['partner']::text[])
            RETURNING id`,
      );
      personId = String(created?.id);
    }

    // Their partner record in the program, or a new one
    const [existing] = await rowsOf(
      tx,
      sql`SELECT id, status FROM partner
           WHERE program_id = ${programId} AND person_id = ${personId}`,
    );
    let partnerId: string;
    let created = false;
    if (existing) {
      partnerId = String(existing.id);
    } else {
      const [count] = await rowsOf(
        tx,
        sql`SELECT count(*)::int AS n FROM partner
             WHERE organization_id = ${organizationId} AND status <> 'removed'`,
      );
      if (!hasRoomFor(limits.max_partners, Number(count?.n ?? 0)))
        return refuse(
          "Your plan has no room for another partner. Upgrade to approve this application.",
          "PLAN_LIMIT",
        );

      const [row] = (await rowsOf(
        tx,
        sql`INSERT INTO partner (organization_id, program_id, person_id, status)
            VALUES (${organizationId}, ${programId}, ${personId}, 'approved')
            RETURNING id, organization_id, program_id, person_id, company_id,
                      status, started_on::text AS started_on, ended_on::text AS ended_on`,
      )) as unknown as PartnerRow[];
      if (!row) throw new Error("partner not created");
      partnerId = row.id;
      createdRow = row;
      created = true;
    }

    // Their code: the active one they have, else a new one
    const [held] = await rowsOf(
      tx,
      sql`SELECT code FROM referral_code
           WHERE partner_id = ${partnerId} AND active
           ORDER BY created_at LIMIT 1`,
    );
    let code = held ? String(held.code) : null;
    if (!code) {
      const query: CodeQuery = async (text, values) =>
        (await tx.execute(bindPositional(text, values))).rows as Record<
          string,
          unknown
        >[];

      const candidates = askedCode ? [askedCode] : codeCandidates(name, email);
      for (const candidate of candidates) {
        const reason = await codeUnavailableReason(
          query,
          organizationId,
          candidate,
          partnerId,
        );
        if (!reason) {
          code = candidate;
          break;
        }
        if (askedCode) return refuse(reason, "CODE_TAKEN");
      }
      if (!code)
        return refuse(
          "No code named after them is free. Approve again with a code of your choice.",
          "CODE_TAKEN",
        );

      // Etsy has no coupon API: the owner creates it there, then confirms
      await tx.execute(
        sql`INSERT INTO referral_code (organization_id, partner_id, code, etsy_coupon_pending)
            VALUES (${organizationId}, ${partnerId}, ${code},
                    ${application.etsy_shop != null})`,
      );
    }

    await tx.execute(
      sql`UPDATE partner_application
             SET status = 'approved', partner_id = ${partnerId},
                 reviewed_at = coalesce(reviewed_at, now()),
                 reviewed_by = coalesce(reviewed_by, ${input.reviewer}),
                 updated_at = now()
           WHERE id = ${applicationId}`,
    );

    return { partnerId, code, created };
  });

  if (createdRow) emitPartnerCreated(createdRow);

  return result;
};

/**
 * A statement written with positional parameters ($1, $2, ...), as codes.ts
 * shares them, bound as drizzle parameters
 */
const bindPositional = (text: string, values: readonly unknown[]) => {
  const parts = text.split(/\$(\d+)/);
  let query = sql.raw(parts[0] ?? "");
  for (let i = 1; i < parts.length; i += 2)
    query = sql`${query}${values[Number(parts[i]) - 1]}${sql.raw(parts[i + 1] ?? "")}`;

  return query;
};

/**
 * Decline an application. Sends nothing; the applicant is not told. An
 * approved application stays approved (remove the partner instead)
 */
export const declinePartnerApplication = async (
  db: Db,
  input: { organizationId: string; applicationId: string; reviewer: string },
): Promise<void> => {
  const [row] = await rowsOf(
    db,
    sql`SELECT status FROM partner_application
         WHERE id = ${input.applicationId} AND organization_id = ${input.organizationId}`,
  );
  if (!row) return refuse("Application not found", "NOT_FOUND");
  if (row.status === "approved")
    return refuse(
      "This application was approved. Remove the partner instead.",
      "APPLICATION_APPROVED",
    );

  await db.execute(
    sql`UPDATE partner_application
           SET status = 'declined', reviewed_at = now(),
               reviewed_by = ${input.reviewer}, updated_at = now()
         WHERE id = ${input.applicationId} AND status = 'new'`,
  );
};

/** The workspace an application belongs to, or null when there is none */
export const applicationOrganization = async (
  db: Db,
  applicationId: string,
): Promise<string | null> => {
  const [row] = await rowsOf(
    db,
    sql`SELECT organization_id FROM partner_application WHERE id = ${applicationId}`,
  );
  return row ? String(row.organization_id) : null;
};
