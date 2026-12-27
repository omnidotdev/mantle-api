import { and, asc, count, eq, sql } from "drizzle-orm";

import { dbPool } from "lib/db/db";
import {
  companyMemberTable,
  companyTable,
  eventReceiptTable,
  organizationSettingsTable,
  personActivityTable,
  personTable,
} from "lib/db/schema";
import { hasRoomFor, resolveLimits } from "lib/entitlements";

import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * How someone reached the workspace through another Omni product, named as the
 * person activity it records: a message sent through a form on one of its
 * Keystone sites, a confirmed subscription to its Keystone newsletter, or a
 * confirmed sign-up through an email signup block on its Blink pages
 */
export type PersonSource =
  | "keystone.form"
  | "keystone.newsletter"
  | "blink.signup";

/** Count one more person a plan limit kept out, per product */
const SKIPPED = {
  keystone: () => ({
    peopleFromKeystoneSkipped: sql`${organizationSettingsTable.peopleFromKeystoneSkipped} + 1`,
    peopleFromKeystoneSkippedAt: sql`now()`,
  }),
  blink: () => ({
    peopleFromBlinkSkipped: sql`${organizationSettingsTable.peopleFromBlinkSkipped} + 1`,
    peopleFromBlinkSkippedAt: sql`now()`,
  }),
} as const;

interface SourceRule {
  /** The workspace switch that turns the source on */
  setting: AnyPgColumn;
  /** The tag it puts on a contact */
  tag: string;
  /** A subscription, which grants email consent once confirmed by email */
  subscription: boolean;
  /** The product whose count a plan-limit skip adds to */
  skipped: keyof typeof SKIPPED;
}

const SOURCES: Record<PersonSource, SourceRule> = {
  "keystone.form": {
    setting: organizationSettingsTable.peopleFromKeystoneForms,
    tag: "website",
    // a form message is not consent to marketing
    subscription: false,
    skipped: "keystone",
  },
  "keystone.newsletter": {
    setting: organizationSettingsTable.peopleFromKeystoneNewsletter,
    tag: "newsletter",
    subscription: true,
    skipped: "keystone",
  },
  "blink.signup": {
    setting: organizationSettingsTable.peopleFromBlinkSignups,
    tag: "blink",
    subscription: true,
    skipped: "blink",
  },
};

/** Who arrived, read only once the workspace turned this on */
interface ProductSender {
  email?: string;
  name?: string;
  phone?: string;
  company?: string;
}

export interface ProductArrival {
  organizationId: string;
  source: PersonSource;
  /**
   * Names the event it came from (e.g. `keystone.form:<submission id>`), kept
   * as a receipt so a redelivered or replayed event changes nothing, even
   * after the contact was deleted
   */
  eventKey: string;
  /** The record in the product that owns it: the Keystone submission, or the Herald contact */
  sourceId: string;
  /** The Keystone site, for a form message */
  siteId?: string;
  formName?: string;
  /** ISO time it happened */
  occurredAt: string;
  /**
   * For a subscriber (a Keystone newsletter or Blink sign-up): when they
   * confirmed by email (a double opt-in). Without it nobody is added, and
   * consent is granted only when it is newer than the contact's last consent
   * change
   */
  confirmedAt?: string;
  /**
   * Read who arrived (a form's sender comes from the site's inbox in
   * Keystone); null when the record is gone
   */
  sender: () => Promise<ProductSender | null>;
}

/**
 * What an arrival did: `added` a new contact, `merged` into the contact with
 * that email, `duplicate` (the event was seen before), `off` (the workspace
 * has not turned this on), `limit` (a new contact would pass the plan's limit,
 * so none was added and the skip was counted), `gone` (the record was deleted
 * before it was read), `no_email` (nothing to match a contact on), or
 * `unconfirmed` (a sign-up nobody confirmed by email)
 */
export type ProductPersonOutcome =
  | "added"
  | "merged"
  | "duplicate"
  | "off"
  | "limit"
  | "gone"
  | "no_email"
  | "unconfirmed";

/** A plausible address; the sending product checked it already */
const EMAIL = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** Longest value kept per detail */
const LIMITS = { email: 254, name: 200, phone: 40, company: 200 } as const;

const cut = (value: string | undefined, max: number) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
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
 * Add someone who reached the workspace through Keystone or Blink to its
 * contacts, when the workspace turned that on in Workspace settings (each
 * source has its own switch, all off by default). Mantle owns people; the
 * record they came from stays in the product that owns it, so only a
 * reference is kept.
 *
 * Only ever inside `organizationId`: the contact with that email (matched
 * case-insensitively) is reused, so no duplicate is made, and a new one is
 * created only while the plan has room (a skip is counted per product on the
 * workspace's settings, so the app can say so). Either way the contact gets
 * the source's tag (`website`, `newsletter` or `blink`), an empty phone is
 * filled, and the arrival is recorded as a person activity referencing the
 * record (the Keystone submission, whose message the app reads live from
 * Keystone, or the Herald contact). A company named
 * in a form is linked when the workspace already has exactly one company by
 * that name; none is created from a visitor's input.
 *
 * Email consent mirrors Herald, which owns it: only a subscription (a Keystone
 * newsletter or Blink sign-up) confirmed by email grants it, and only when the confirmation is newer than
 * the contact's last consent change, so a late or replayed sign-up never
 * overrides a later unsubscribe. A form message is not consent to marketing,
 * so it never sets it, and never clears a consent the contact already gave.
 *
 * Idempotent: the event's key is kept as a receipt not tied to the contact,
 * and the change runs under the lock every contact creation in the workspace
 * takes, so a redelivered event, a replay, or a race never adds or changes
 * anything twice, and never brings back a deleted contact
 */
export const addProductPerson = async (
  arrival: ProductArrival,
  db: typeof dbPool = dbPool,
  { limitsFor = resolveLimits }: Deps = {},
): Promise<ProductPersonOutcome> => {
  const { organizationId } = arrival;
  const source = SOURCES[arrival.source];

  const [settings] = await db
    .select({ on: source.setting })
    .from(organizationSettingsTable)
    .where(eq(organizationSettingsTable.organizationId, organizationId))
    .limit(1);

  if (!settings?.on) return "off";
  if (source.subscription && !arrival.confirmedAt) return "unconfirmed";

  const seen = async (tx: typeof db | Tx) => {
    const [row] = await tx
      .select({ key: eventReceiptTable.eventKey })
      .from(eventReceiptTable)
      .where(
        and(
          eq(eventReceiptTable.organizationId, organizationId),
          eq(eventReceiptTable.eventKey, arrival.eventKey),
        ),
      )
      .limit(1);
    return Boolean(row);
  };

  // nothing is read from another product for an event already handled
  if (await seen(db)) return "duplicate";

  const sender = await arrival.sender();
  if (!sender) return "gone";

  const email = cut(sender.email, LIMITS.email)?.toLowerCase();
  if (!email || !EMAIL.test(email)) return "no_email";

  const name = cut(sender.name, LIMITS.name);
  const phone = cut(sender.phone, LIMITS.phone);
  const company = cut(sender.company, LIMITS.company);

  // network calls, so made before the transaction holds the lock
  const { limits } = await limitsFor(organizationId);
  const { tag } = source;
  const confirmedAt = source.subscription ? arrival.confirmedAt : undefined;

  return db.transaction(async (tx) => {
    // the lock PlanLimits takes for every contact creation in the workspace
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`contact_created:${organizationId}`}))`,
    );

    const [receipt] = await tx
      .insert(eventReceiptTable)
      .values({ organizationId, eventKey: arrival.eventKey })
      .onConflictDoNothing()
      .returning({ key: eventReceiptTable.eventKey });

    if (!receipt) return "duplicate";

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
    let outcome: ProductPersonOutcome;

    if (existing) {
      // a confirmation older than the last consent change (an unsubscribe
      // since, say) leaves consent as it is
      const newer = confirmedAt
        ? sql`(${personTable.emailConsentChangedAt} is null or ${personTable.emailConsentChangedAt} < ${confirmedAt}::timestamptz)`
        : null;

      await tx
        .update(personTable)
        .set({
          tags: sql`case when ${tag} = any(coalesce(${personTable.tags}, '{}')) then ${personTable.tags} else array_append(coalesce(${personTable.tags}, '{}'), ${tag}::text) end`,
          ...(phone
            ? {
                phone: sql`coalesce(nullif(${personTable.phone}, ''), ${phone})`,
              }
            : {}),
          ...(newer
            ? {
                emailConsent: sql`case when ${newer} then true else ${personTable.emailConsent} end`,
                emailConsentChangedAt: sql`case when ${newer} then ${confirmedAt}::timestamptz else ${personTable.emailConsentChangedAt} end`,
              }
            : {}),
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

      if (!hasRoomFor(limits.max_contacts, row?.n ?? 0)) {
        // the receipt stays, so a redelivery is not counted twice
        await tx
          .update(organizationSettingsTable)
          .set(SKIPPED[source.skipped]())
          .where(eq(organizationSettingsTable.organizationId, organizationId));

        return "limit";
      }

      const [created] = await tx
        .insert(personTable)
        .values({
          organizationId,
          ...splitName(name, email),
          emails: [email],
          phone: phone ?? null,
          tags: [tag],
          emailConsent: Boolean(confirmedAt),
          emailConsentChangedAt: confirmedAt ?? null,
        })
        .returning({ id: personTable.id });

      if (!created) throw new Error("contact not created");

      personId = created.id;
      outcome = "added";
    }

    if (company) await linkCompany(tx, organizationId, personId, company);

    await tx.insert(personActivityTable).values({
      organizationId,
      personId,
      source: arrival.source,
      sourceId: arrival.sourceId,
      siteId: arrival.siteId ?? null,
      formName: arrival.formName ?? null,
      occurredAt: arrival.occurredAt,
    });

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
 * after they unsubscribed from its Keystone newsletter or Blink sign-ups, or
 * the workspace removed them from that list (Herald, the source of truth for subscriptions, no longer mails
 * them). Records the event's time as the last consent change, so a sign-up
 * confirmed before it can never grant consent again. Only ever inside
 * `organizationId`. Returns how many contacts were stamped.
 *
 * By default it always withdraws: an unsubscribe suppresses the address for
 * the whole workspace in Herald. With `onlyIfNewer` (a removal, which takes
 * one Herald contact off one list) it skips a contact whose consent changed at
 * or after `at`, so a removal delivered late never undoes a newer confirmed
 * sign-up or a consent change made in the app.
 *
 * With `receiptKey` (the key the subscriber's sign-up arrives under,
 * `herald.contact:<contact id>`), it also records that sign-up as handled in
 * the same transaction, so a sign-up delivered late, after the opt-out and
 * before any contact existed, never adds them with consent
 */
export const withdrawConsentByEmail = async (
  organizationId: string,
  address: string,
  /** ISO time of the unsubscribe or removal */
  at: string,
  db: typeof dbPool = dbPool,
  {
    receiptKey,
    onlyIfNewer = false,
  }: { receiptKey?: string; onlyIfNewer?: boolean } = {},
): Promise<number> =>
  db.transaction(async (tx) => {
    if (receiptKey)
      await tx
        .insert(eventReceiptTable)
        .values({ organizationId, eventKey: receiptKey })
        .onConflictDoNothing();

    const changed = await tx
      .update(personTable)
      .set({
        emailConsent: false,
        emailConsentChangedAt: sql`greatest(coalesce(${personTable.emailConsentChangedAt}, ${at}::timestamptz), ${at}::timestamptz)`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(personTable.organizationId, organizationId),
          sql`exists (select 1 from unnest(${personTable.emails}) as e(address) where lower(e.address) = ${address.trim().toLowerCase()})`,
          onlyIfNewer
            ? sql`(${personTable.emailConsentChangedAt} is null or ${personTable.emailConsentChangedAt} < ${at}::timestamptz)`
            : undefined,
        ),
      )
      .returning({ id: personTable.id });

    return changed.length;
  });
