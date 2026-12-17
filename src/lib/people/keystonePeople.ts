import { and, asc, count, eq, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  companyMemberTable,
  companyTable,
  organizationSettingsTable,
  personActivityTable,
  personTable,
} from "lib/db/schema";
import { hasRoomFor, resolveLimits } from "lib/entitlements";

/**
 * How someone reached the workspace through Keystone: a message sent through
 * a form on one of its sites, or a confirmed subscription to its newsletter
 */
type KeystonePersonKind = "form" | "newsletter";

export interface KeystonePerson {
  organizationId: string;
  kind: KeystonePersonKind;
  email: string;
  name?: string;
  phone?: string;
  company?: string;
  message?: string;
  /** The Keystone site, for a form message */
  siteId?: string;
  siteName?: string;
  formName?: string;
  /** ISO time it happened */
  occurredAt: string;
  /** Names the event it came from, so a redelivery changes nothing */
  dedupeKey: string;
}

/**
 * What adding someone did: `added` a new contact, `merged` into the contact
 * with that email, `duplicate` (the event was seen before), `off` (the
 * workspace has not turned this on), or `limit` (a new contact would pass the
 * workspace's plan limit, so none was added)
 */
export type KeystonePersonOutcome =
  | "added"
  | "merged"
  | "duplicate"
  | "off"
  | "limit";

/** The tag each kind of arrival puts on a contact */
const KEYSTONE_TAGS: Record<KeystonePersonKind, string> = {
  form: "website",
  newsletter: "newsletter",
};

const ACTIVITY_KIND: Record<KeystonePersonKind, string> = {
  form: "keystone_form",
  newsletter: "keystone_newsletter",
};

/** First and last name from a full name; the email's local part when there is none */
const splitName = (name: string | undefined, email: string) => {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);

  if (parts.length === 0)
    return { firstName: email.split("@")[0] ?? email, lastName: "" };

  return { firstName: parts[0] ?? "", lastName: parts.slice(1).join(" ") };
};

interface Deps {
  /** The workspace's plan limits, defaults to the billing lookup */
  limitsFor?: typeof resolveLimits;
}

/**
 * Add someone who reached the workspace through Keystone to its contacts,
 * when the workspace turned that on in Workspace settings (each kind has its
 * own switch, both off by default).
 *
 * Only ever inside `organizationId`: the contact with that email (matched
 * case-insensitively) is reused, so no duplicate is made, and a new one is
 * created only while the plan has room. Either way the contact gets the
 * kind's tag (`website` or `newsletter`), an empty phone is filled, and the
 * arrival is recorded as a person activity (the site, form and message), which
 * the app shows as where they came from. A company named in a form is linked
 * when the workspace already has exactly one company by that name; none is
 * created from a visitor's input.
 *
 * Email consent comes only from a confirmed newsletter subscription: a form
 * message is not consent to marketing, so it never sets it, and never clears
 * a consent the contact already gave. Opting out later goes through Herald as
 * for any contact (see heraldOptOutWebhook).
 *
 * Idempotent: the activity's `dedupeKey` is unique per workspace, and the
 * whole change runs under the lock every contact creation in the workspace
 * takes, so a redelivered event or a race never adds or changes anything twice
 */
export const addKeystonePerson = async (
  input: KeystonePerson,
  db: typeof dbPool = dbPool,
  { limitsFor = resolveLimits }: Deps = {},
): Promise<KeystonePersonOutcome> => {
  const { organizationId, kind } = input;
  const email = input.email.trim().toLowerCase();

  const [settings] = await db
    .select({
      forms: organizationSettingsTable.peopleFromKeystoneForms,
      newsletter: organizationSettingsTable.peopleFromKeystoneNewsletter,
    })
    .from(organizationSettingsTable)
    .where(eq(organizationSettingsTable.organizationId, organizationId))
    .limit(1);

  if (!settings?.[kind === "form" ? "forms" : "newsletter"]) return "off";

  // a network call, so made before the transaction holds the lock
  const { limits } = await limitsFor(organizationId);
  const tag = KEYSTONE_TAGS[kind];

  return db.transaction(async (tx) => {
    // the lock PlanLimits takes for every contact creation in the workspace
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`contact_created:${organizationId}`}))`,
    );

    const [seen] = await tx
      .select({ id: personActivityTable.id })
      .from(personActivityTable)
      .where(
        and(
          eq(personActivityTable.organizationId, organizationId),
          eq(personActivityTable.dedupeKey, input.dedupeKey),
        ),
      )
      .limit(1);

    if (seen) return "duplicate";

    const [existing] = await tx
      .select({ id: personTable.id })
      .from(personTable)
      .where(
        and(
          eq(personTable.organizationId, organizationId),
          sql`exists (select 1 from unnest(${personTable.emails}) as e(address) where lower(e.address) = ${email})`,
        ),
      )
      .orderBy(asc(personTable.createdAt), asc(personTable.id))
      .limit(1);

    let personId: string;
    let outcome: KeystonePersonOutcome;

    if (existing) {
      await tx
        .update(personTable)
        .set({
          tags: sql`case when ${tag} = any(coalesce(${personTable.tags}, '{}')) then ${personTable.tags} else array_append(coalesce(${personTable.tags}, '{}'), ${tag}::text) end`,
          ...(input.phone
            ? {
                phone: sql`coalesce(nullif(${personTable.phone}, ''), ${input.phone})`,
              }
            : {}),
          ...(kind === "newsletter" ? { emailConsent: true } : {}),
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(personTable.id, existing.id),
            eq(personTable.organizationId, organizationId),
          ),
        );

      personId = existing.id;
      outcome = "merged";
    } else {
      const [row] = await tx
        .select({ n: count() })
        .from(personTable)
        .where(eq(personTable.organizationId, organizationId));

      if (!hasRoomFor(limits.max_contacts, row?.n ?? 0)) return "limit";

      const [created] = await tx
        .insert(personTable)
        .values({
          organizationId,
          ...splitName(input.name, email),
          emails: [email],
          phone: input.phone ?? null,
          tags: [tag],
          emailConsent: kind === "newsletter",
        })
        .returning({ id: personTable.id });

      if (!created) throw new Error("contact not created");

      personId = created.id;
      outcome = "added";
    }

    if (input.company)
      await linkCompany(tx, organizationId, personId, input.company);

    await tx
      .insert(personActivityTable)
      .values({
        organizationId,
        personId,
        kind: ACTIVITY_KIND[kind],
        sourceId: input.siteId ?? null,
        sourceName: input.siteName ?? null,
        formName: input.formName ?? null,
        message: input.message ?? null,
        dedupeKey: input.dedupeKey,
        occurredAt: input.occurredAt,
      })
      .onConflictDoNothing();

    return outcome;
  });
};

type Tx = Parameters<Parameters<typeof dbPool.transaction>[0]>[0];

/**
 * Link the contact to the workspace's company of that name (matched
 * case-insensitively) when there is exactly one and they are not linked yet
 */
const linkCompany = async (
  tx: Tx,
  organizationId: string,
  personId: string,
  name: string,
): Promise<void> => {
  const matches = await tx
    .select({ id: companyTable.id })
    .from(companyTable)
    .where(
      and(
        eq(companyTable.organizationId, organizationId),
        sql`lower(${companyTable.name}) = lower(${name.trim()})`,
      ),
    )
    .limit(2);

  const [company] = matches;

  if (!company || matches.length > 1) return;

  const [linked] = await tx
    .select({ id: companyMemberTable.id })
    .from(companyMemberTable)
    .where(
      and(
        eq(companyMemberTable.companyId, company.id),
        eq(companyMemberTable.personId, personId),
      ),
    )
    .limit(1);

  if (!linked)
    await tx
      .insert(companyMemberTable)
      .values({ companyId: company.id, personId });
};

/**
 * Withdraw the email consent of the workspace's contacts with an address,
 * after they unsubscribed from its Keystone newsletter (Herald suppresses the
 * address for the whole workspace, so Mantle's record follows). Only ever
 * inside `organizationId`. Returns how many contacts changed
 */
export const withdrawConsentByEmail = async (
  organizationId: string,
  address: string,
  db: typeof dbPool = dbPool,
): Promise<number> => {
  const changed = await db
    .update(personTable)
    .set({ emailConsent: false, updatedAt: sql`now()` })
    .where(
      and(
        eq(personTable.organizationId, organizationId),
        eq(personTable.emailConsent, true),
        sql`exists (select 1 from unnest(${personTable.emails}) as e(address) where lower(e.address) = ${address.trim().toLowerCase()})`,
      ),
    )
    .returning({ id: personTable.id });

  return changed.length;
};
