import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  companyMemberTable,
  companyTable,
  eventReceiptTable,
  organizationSettingsTable,
  personActivityTable,
  personTable,
} from "lib/db/schema";
import { formSubmissions } from "lib/keystone/formSubmissions";
import { createHeraldOptOutWebhook } from "lib/people/heraldOptOutWebhook";
import { createKeystoneEventsWebhook } from "lib/people/keystoneEventsWebhook";
import { setupTestContext } from "test/setup/testContext";

import type { ResolvedLimits } from "lib/entitlements";
import type {
  FormMessageRead,
  FormSender,
  FormSubmissionRead,
  ReadFormMessage,
  ReadFormSubmission,
} from "lib/keystone/formSubmissions";

const KEYSTONE_SECRET = "test-keystone-events-secret";
const HERALD_SECRET = "test-herald-events-secret";
const ORG = "org-keystone";
const OTHER_ORG = "org-elsewhere";

const sign = (body: string, secret: string) =>
  createHmac("sha256", secret).update(body).digest("hex");

const unlimited = async (): Promise<ResolvedLimits> => ({
  tier: "unlimited",
  limits: {
    max_contacts: -1,
    max_invoices_per_month: -1,
    max_partner_programs: -1,
    max_partners: -1,
  },
  source: "unconfigured",
});

const limitedTo = (max: number) => async (): Promise<ResolvedLimits> => ({
  ...(await unlimited()),
  limits: { ...(await unlimited()).limits, max_contacts: max },
});

/**
 * A stand-in for the Keystone site inbox: submissions by id, each in one
 * workspace, read the way Keystone answers (another workspace's is gone)
 */
const inbox = new Map<
  string,
  {
    organizationId: string;
    contact: FormSender & { message?: string };
    siteName: string;
  }
>();
let inboxReads = 0;
let keystoneDown = false;

const readInbox: ReadFormSubmission = async (
  organizationId,
  submissionId,
): Promise<FormSubmissionRead> => {
  inboxReads += 1;
  if (keystoneDown) throw new Error("Keystone answered 503");

  const entry = inbox.get(submissionId);
  if (!entry || entry.organizationId !== organizationId)
    return { status: "gone" };

  return {
    status: "found",
    submission: {
      submissionId,
      siteId: "site-1",
      siteName: entry.siteName,
      formName: "contact",
      submittedAt: "2026-12-16T12:00:00.000Z",
      // Keystone's default read leaves the message out
      contact: {
        email: entry.contact.email,
        name: entry.contact.name,
        phone: entry.contact.phone,
        company: entry.contact.company,
      },
    },
  };
};

let messageReads = 0;

/** The fake inbox's message-only read (`?part=message`), no sender details */
const readInboxMessage: ReadFormMessage = async (
  organizationId,
  submissionId,
): Promise<FormMessageRead> => {
  messageReads += 1;
  if (keystoneDown) throw new Error("Keystone answered 503");

  const entry = inbox.get(submissionId);
  if (!entry || entry.organizationId !== organizationId)
    return { status: "gone" };

  return {
    status: "found",
    message: {
      siteName: entry.siteName,
      formName: "contact",
      submittedAt: "2026-12-16T12:00:00.000Z",
      message: entry.contact.message,
    },
  };
};

/**
 * A `keystone.form.submitted` event (ids only) for a submission put in the
 * inbox with these details
 */
const formSubmitted = (
  contact: FormSender & { message?: string } = {},
  {
    inboxOrganizationId = ORG,
    eventOrganizationId = ORG,
  }: { inboxOrganizationId?: string; eventOrganizationId?: string } = {},
) => {
  const submissionId = crypto.randomUUID();
  inbox.set(submissionId, {
    organizationId: inboxOrganizationId,
    siteName: "Ada's Bakery",
    contact: {
      email: "visitor@example.com",
      name: "Vera Visitor",
      phone: "+1 555 0100",
      message: "Do you cater weddings?",
      ...contact,
    },
  });

  return {
    specversion: "1.0",
    type: "keystone.form.submitted",
    source: "omni.keystone",
    id: crypto.randomUUID(),
    time: "2026-12-16T12:00:00.000Z",
    data: {
      organizationId: eventOrganizationId,
      siteId: "site-1",
      formName: "contact",
      submissionId,
      submittedAt: "2026-12-16T12:00:00.000Z",
    },
  };
};

const heraldEvent = (
  type: string,
  data: Record<string, unknown>,
  time = "2026-12-16T13:00:00.000Z",
) => ({
  specversion: "1.0",
  type,
  source: "omni.herald",
  id: crypto.randomUUID(),
  time,
  data: {
    tenantId: "tenant-1",
    organizationId: ORG,
    audienceId: "aud-keystone",
    contactId: "contact-1",
    address: "reader@example.com",
    signupIntegration: "keystone",
    ...data,
  },
});

/** A confirmed sign-up to the workspace's Keystone newsletter */
const created = (data: Record<string, unknown> = {}) =>
  heraldEvent("herald.contact.created", {
    consentMethod: "double_opt_in",
    confirmedAt: "2026-12-16T12:30:00.000Z",
    ...data,
  });

const unsubscribed = (time = "2026-12-16T13:00:00.000Z") =>
  heraldEvent("herald.contact.unsubscribed", {}, time);

/** The workspace took the subscriber off its Keystone newsletter */
const removed = (
  time = "2026-12-16T13:00:00.000Z",
  data: Record<string, unknown> = {},
) =>
  heraldEvent(
    "herald.contact.removed",
    { externalId: null, removedAt: time, ...data },
    time,
  );

/** A sign-up through an email signup block on the workspace's Blink pages */
const blinkEvent = (
  type: string,
  data: Record<string, unknown> = {},
  time = "2026-12-16T13:00:00.000Z",
) =>
  heraldEvent(
    type,
    {
      audienceId: "aud-blink",
      contactId: "blink-contact-1",
      address: "fan@example.com",
      signupIntegration: "blink",
      ...data,
    },
    time,
  );

/** A confirmed Blink sign-up */
const blinkCreated = (data: Record<string, unknown> = {}) =>
  blinkEvent("herald.contact.created", {
    consentMethod: "double_opt_in",
    confirmedAt: "2026-12-16T12:30:00.000Z",
    ...data,
  });

const blinkUnsubscribed = (time = "2026-12-16T13:00:00.000Z") =>
  blinkEvent("herald.contact.unsubscribed", {}, time);

/** The workspace took the subscriber off its Blink sign-ups */
const blinkRemoved = (
  time = "2026-12-16T13:00:00.000Z",
  data: Record<string, unknown> = {},
) =>
  blinkEvent(
    "herald.contact.removed",
    { externalId: null, removedAt: time, ...data },
    time,
  );

describe("people from Keystone and Blink", () => {
  const ctx = setupTestContext();

  afterEach(() => {
    inbox.clear();
    inboxReads = 0;
    keystoneDown = false;
    messageReads = 0;
    formSubmissions.read = original;
    formSubmissions.readMessage = originalMessage;
  });

  const original = formSubmissions.read;
  const originalMessage = formSubmissions.readMessage;

  const send = (
    path: "/webhooks/keystone-events" | "/webhooks/herald-events",
    body: unknown,
    {
      secret,
      signature,
      limitsFor = unlimited,
    }: {
      secret?: string;
      signature?: string | null;
      limitsFor?: () => Promise<ResolvedLimits>;
    } = {},
  ) => {
    const raw = JSON.stringify(body);
    const keystone = path === "/webhooks/keystone-events";
    const key = secret ?? (keystone ? KEYSTONE_SECRET : HERALD_SECRET);
    // biome-ignore lint/suspicious/noExplicitAny: test database client stands in for the pool
    const db = ctx.db as any;
    const app = keystone
      ? createKeystoneEventsWebhook({
          db,
          webhookSecret: key,
          limitsFor,
          readSubmission: readInbox,
        })
      : createHeraldOptOutWebhook({ db, webhookSecret: key, limitsFor });

    return app.handle(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(signature === null
            ? {}
            : { "x-vortex-signature": signature ?? sign(raw, key) }),
        },
        body: raw,
      }),
    );
  };

  const turnOn = async (
    organizationId: string,
    { forms = false, newsletter = false, blink = false } = {},
  ) => {
    const switches = {
      peopleFromKeystoneForms: forms,
      peopleFromKeystoneNewsletter: newsletter,
      peopleFromBlinkSignups: blink,
    };
    await ctx.db
      .insert(organizationSettingsTable)
      .values({ organizationId, ...switches })
      .onConflictDoUpdate({
        target: organizationSettingsTable.organizationId,
        set: switches,
      });
  };

  const peopleIn = (organizationId: string) =>
    ctx.db
      .select()
      .from(personTable)
      .where(eq(personTable.organizationId, organizationId));

  const activitiesIn = (organizationId: string) =>
    ctx.db
      .select()
      .from(personActivityTable)
      .where(eq(personActivityTable.organizationId, organizationId));

  const settingsOf = async (organizationId: string) => {
    const [row] = await ctx.db
      .select()
      .from(organizationSettingsTable)
      .where(eq(organizationSettingsTable.organizationId, organizationId));
    return row;
  };

  describe("site form messages", () => {
    test("are off by default, and Keystone is not read", async () => {
      const res = await send("/webhooks/keystone-events", formSubmitted());

      expect(res.status).toBe(200);
      expect(await peopleIn(ORG)).toHaveLength(0);
      expect(inboxReads).toBe(0);
    });

    test("stay off when only the newsletter is on", async () => {
      await turnOn(ORG, { newsletter: true });
      await send("/webhooks/keystone-events", formSubmitted());

      expect(await peopleIn(ORG)).toHaveLength(0);
      expect(inboxReads).toBe(0);
    });

    test("add the sender tagged website, without email consent, referencing the message", async () => {
      await turnOn(ORG, { forms: true });
      const event = formSubmitted();

      expect((await send("/webhooks/keystone-events", event)).status).toBe(200);

      const [person] = await peopleIn(ORG);
      expect(person).toMatchObject({
        firstName: "Vera",
        lastName: "Visitor",
        emails: ["visitor@example.com"],
        // stored normalized, as every phone is
        phone: "+15550100",
        tags: ["website"],
        emailConsent: false,
        emailConsentChangedAt: null,
      });

      const [activity] = await activitiesIn(ORG);
      expect(activity).toMatchObject({
        personId: person?.id,
        source: "keystone.form",
        sourceId: event.data.submissionId,
        siteId: "site-1",
        formName: "contact",
      });
      // the message stays in the site's inbox, never copied
      expect(JSON.stringify(activity)).not.toContain("weddings");
      expect(new Date(activity?.occurredAt ?? "").toISOString()).toBe(
        "2026-12-16T12:00:00.000Z",
      );
    });

    test("merge into the contact with that email, keeping what they have", async () => {
      await turnOn(ORG, { forms: true });
      const [existing] = await ctx.db
        .insert(personTable)
        .values({
          organizationId: ORG,
          firstName: "Vera",
          lastName: "Known",
          emails: ["work@example.com", "Visitor@Example.com"],
          tags: ["vip"],
          emailConsent: true,
        })
        .returning();

      await send("/webhooks/keystone-events", formSubmitted());

      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]).toMatchObject({
        id: existing?.id,
        lastName: "Known",
        tags: ["vip", "website"],
        // stored normalized, as every phone is
        phone: "+15550100",
        // a form message never clears consent the contact gave
        emailConsent: true,
      });
      expect(await activitiesIn(ORG)).toHaveLength(1);
    });

    test("are idempotent on redelivery and add one activity per message", async () => {
      await turnOn(ORG, { forms: true });
      const first = formSubmitted();

      await send("/webhooks/keystone-events", first);
      await send("/webhooks/keystone-events", first);
      const second = formSubmitted({ message: "Second question" });
      await send("/webhooks/keystone-events", second);

      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]?.tags).toEqual(["website"]);
      expect(
        (await activitiesIn(ORG)).map((activity) => activity.sourceId).sort(),
      ).toEqual([first.data.submissionId, second.data.submissionId].sort());
      // a redelivery is recognized before Keystone is read again
      expect(inboxReads).toBe(2);
    });

    test("never bring back a deleted contact when an event is replayed", async () => {
      await turnOn(ORG, { forms: true });
      const event = formSubmitted();

      await send("/webhooks/keystone-events", event);
      const [person] = await peopleIn(ORG);
      await ctx.db.delete(personTable).where(eq(personTable.id, person?.id ?? ""));
      expect(await activitiesIn(ORG)).toHaveLength(0);

      expect((await send("/webhooks/keystone-events", event)).status).toBe(200);

      expect(await peopleIn(ORG)).toHaveLength(0);
      const receipts = await ctx.db
        .select()
        .from(eventReceiptTable)
        .where(eq(eventReceiptTable.organizationId, ORG));
      expect(receipts.map((receipt) => receipt.eventKey)).toEqual([
        `keystone.form:${event.data.submissionId}`,
      ]);
    });

    test("stay inside the workspace the event names", async () => {
      await turnOn(ORG, { forms: true });
      await turnOn(OTHER_ORG, { forms: true });
      const [elsewhere] = await ctx.db
        .insert(personTable)
        .values({
          organizationId: OTHER_ORG,
          firstName: "Vera",
          emails: ["visitor@example.com"],
          tags: ["other"],
        })
        .returning();

      await send("/webhooks/keystone-events", formSubmitted());

      const [mine] = await peopleIn(ORG);
      expect(mine?.id).not.toBe(elsewhere?.id);
      const [theirs] = await peopleIn(OTHER_ORG);
      expect(theirs?.tags).toEqual(["other"]);
      expect(await activitiesIn(OTHER_ORG)).toHaveLength(0);
    });

    test("never read another workspace's submission", async () => {
      await turnOn(ORG, { forms: true });

      // an event naming this workspace for a submission Keystone holds for
      // another reads as gone
      await send(
        "/webhooks/keystone-events",
        formSubmitted({}, { inboxOrganizationId: OTHER_ORG }),
      );

      expect(await peopleIn(ORG)).toHaveLength(0);
      expect(await peopleIn(OTHER_ORG)).toHaveLength(0);
    });

    test("add no new contact past the plan's limit, count the skip once, and still merge", async () => {
      await turnOn(ORG, { forms: true });
      await ctx.db
        .insert(personTable)
        .values({ organizationId: ORG, firstName: "Only", emails: ["only@example.com"] });
      const full = limitedTo(1);
      const event = formSubmitted();

      await send("/webhooks/keystone-events", event, { limitsFor: full });
      await send("/webhooks/keystone-events", event, { limitsFor: full });
      expect(await peopleIn(ORG)).toHaveLength(1);
      expect(await activitiesIn(ORG)).toHaveLength(0);
      const settings = await settingsOf(ORG);
      expect(settings?.peopleFromKeystoneSkipped).toBe(1);
      expect(settings?.peopleFromKeystoneSkippedAt).not.toBeNull();

      await send(
        "/webhooks/keystone-events",
        formSubmitted({ email: "only@example.com" }),
        { limitsFor: full },
      );
      const [only] = await peopleIn(ORG);
      expect(only?.tags).toEqual(["website"]);
      expect((await settingsOf(ORG))?.peopleFromKeystoneSkipped).toBe(1);
    });

    test("link the one company the workspace has by that name", async () => {
      await turnOn(ORG, { forms: true });
      const [company] = await ctx.db
        .insert(companyTable)
        .values({ organizationId: ORG, name: "Analytical Engines" })
        .returning();
      await ctx.db
        .insert(companyTable)
        .values({ organizationId: OTHER_ORG, name: "Analytical Engines" });

      await send(
        "/webhooks/keystone-events",
        formSubmitted({ company: "analytical engines" }),
      );
      await send(
        "/webhooks/keystone-events",
        formSubmitted({ company: "Unknown Co" }),
      );

      const [person] = await peopleIn(ORG);
      const links = await ctx.db
        .select()
        .from(companyMemberTable)
        .where(eq(companyMemberTable.personId, person?.id ?? ""));
      expect(links.map((link) => link.companyId)).toEqual([company?.id ?? ""]);
    });

    test("ignore a message without an email address, or one deleted before it is read", async () => {
      await turnOn(ORG, { forms: true });

      expect(
        (await send("/webhooks/keystone-events", formSubmitted({ email: undefined })))
          .status,
      ).toBe(200);

      const deleted = formSubmitted();
      inbox.delete(deleted.data.submissionId);
      expect((await send("/webhooks/keystone-events", deleted)).status).toBe(200);

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("are retried when Keystone cannot answer", async () => {
      await turnOn(ORG, { forms: true });
      const event = formSubmitted();

      keystoneDown = true;
      expect((await send("/webhooks/keystone-events", event)).status).toBe(500);
      expect(await peopleIn(ORG)).toHaveLength(0);

      keystoneDown = false;
      expect((await send("/webhooks/keystone-events", event)).status).toBe(200);
      expect(await peopleIn(ORG)).toHaveLength(1);
    });

    test("refuse an unsigned, badly signed, or unverifiable delivery", async () => {
      await turnOn(ORG, { forms: true });

      expect(
        (await send("/webhooks/keystone-events", formSubmitted(), { signature: null }))
          .status,
      ).toBe(401);
      expect(
        (
          await send("/webhooks/keystone-events", formSubmitted(), {
            signature: "deadbeef",
          })
        ).status,
      ).toBe(401);
      expect(
        (await send("/webhooks/keystone-events", formSubmitted(), { secret: "" }))
          .status,
      ).toBe(503);
      expect(await peopleIn(ORG)).toHaveLength(0);
    });
  });

  describe("confirmed newsletter subscribers", () => {
    test("are off by default", async () => {
      await send("/webhooks/herald-events", created());

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("are added tagged newsletter, with email consent as of their confirmation", async () => {
      await turnOn(ORG, { newsletter: true });

      expect((await send("/webhooks/herald-events", created())).status).toBe(200);

      const [person] = await peopleIn(ORG);
      expect(person).toMatchObject({
        firstName: "reader",
        emails: ["reader@example.com"],
        tags: ["newsletter"],
        emailConsent: true,
      });
      expect(new Date(person?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T12:30:00.000Z",
      );
      const [activity] = await activitiesIn(ORG);
      expect(activity).toMatchObject({
        source: "keystone.newsletter",
        sourceId: "contact-1",
      });
    });

    test("are never added from a sign-up nobody confirmed by email", async () => {
      await turnOn(ORG, { newsletter: true });

      await send(
        "/webhooks/herald-events",
        created({ consentMethod: "single_opt_in", confirmedAt: null }),
      );
      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-2", consentMethod: "double_opt_in", confirmedAt: null }),
      );
      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-3", consentMethod: undefined }),
      );

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("give consent to a form sender who later subscribes", async () => {
      await turnOn(ORG, { forms: true, newsletter: true });
      await send(
        "/webhooks/keystone-events",
        formSubmitted({ email: "reader@example.com" }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      await send("/webhooks/herald-events", created());

      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]).toMatchObject({
        tags: ["website", "newsletter"],
        emailConsent: true,
      });
    });

    test("never come from a sign-up of another product or a manual add", async () => {
      await turnOn(ORG, { newsletter: true });

      await send("/webhooks/herald-events", created({ signupIntegration: "blink" }));
      await send("/webhooks/herald-events", created({ signupIntegration: null }));

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("a redelivered sign-up does not give back consent after an unsubscribe", async () => {
      await turnOn(ORG, { newsletter: true });
      const signup = created();

      await send("/webhooks/herald-events", signup);
      await send("/webhooks/herald-events", unsubscribed());
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      await send("/webhooks/herald-events", signup);
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);
    });

    test("a late sign-up confirmed before an unsubscribe never grants consent, a newer one does", async () => {
      await turnOn(ORG, { forms: true, newsletter: true });
      await send(
        "/webhooks/keystone-events",
        formSubmitted({ email: "reader@example.com" }),
      );

      // the unsubscribe lands first; the sign-up's first delivery failed
      await send("/webhooks/herald-events", unsubscribed("2026-12-16T13:00:00.000Z"));
      await send(
        "/webhooks/herald-events",
        created({ confirmedAt: "2026-12-16T12:30:00.000Z" }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-9", confirmedAt: "2026-12-16T14:00:00.000Z" }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(true);
    });

    test("never bring back a deleted contact when a sign-up is replayed", async () => {
      await turnOn(ORG, { newsletter: true });
      const signup = created();

      await send("/webhooks/herald-events", signup);
      const [person] = await peopleIn(ORG);
      await ctx.db.delete(personTable).where(eq(personTable.id, person?.id ?? ""));

      await send("/webhooks/herald-events", signup);
      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("a consent change made in the app outranks an older sign-up", async () => {
      await turnOn(ORG, { newsletter: true });
      const [person] = await ctx.db
        .insert(personTable)
        .values({
          organizationId: ORG,
          firstName: "Reader",
          emails: ["reader@example.com"],
          emailConsent: true,
        })
        .returning();

      const edit = await ctx
        .graphqlAs({ id: "user-m", name: "M" }, [ORG], ["member"])
        .execute(
          `mutation ($input: UpdatePersonInput!) { updatePerson(input: $input) { person { emailConsent } } }`,
          { input: { rowId: person?.id, patch: { emailConsent: false } } },
        );
      expect(edit.errors).toBeUndefined();
      const [edited] = await peopleIn(ORG);
      expect(edited?.emailConsentChangedAt).not.toBeNull();

      // confirmed long before the edit
      await send(
        "/webhooks/herald-events",
        created({ confirmedAt: "2020-01-01T00:00:00.000Z" }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);
    });

    test("nobody can set when consent changed through GraphQL", async () => {
      const [person] = await ctx.db
        .insert(personTable)
        .values({ organizationId: ORG, firstName: "Reader" })
        .returning();

      const res = await ctx
        .graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"])
        .execute(
          `mutation ($input: UpdatePersonInput!) { updatePerson(input: $input) { clientMutationId } }`,
          {
            input: {
              rowId: person?.id,
              patch: { emailConsentChangedAt: "2099-01-01T00:00:00Z" },
            },
          },
        );
      expect(res.errors).toBeDefined();
    });

    test("a removal from the newsletter withdraws consent only inside the workspace", async () => {
      await ctx.db.insert(personTable).values([
        {
          organizationId: ORG,
          firstName: "Reader",
          emails: ["Reader@example.com"],
          emailConsent: true,
        },
        {
          organizationId: OTHER_ORG,
          firstName: "Reader",
          emails: ["reader@example.com"],
          emailConsent: true,
        },
      ]);

      const res = await send("/webhooks/herald-events", removed());
      expect(res.status).toBe(200);

      const [mine] = await peopleIn(ORG);
      expect(mine?.emailConsent).toBe(false);
      expect(new Date(mine?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T13:00:00.000Z",
      );
      expect((await peopleIn(OTHER_ORG))[0]?.emailConsent).toBe(true);
    });

    test("after a removal an older sign-up never grants consent, a newer confirmed one does", async () => {
      await turnOn(ORG, { newsletter: true });
      const signup = created();

      await send("/webhooks/herald-events", signup);
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(true);

      await send("/webhooks/herald-events", removed("2026-12-16T13:00:00.000Z"));
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      // a late retry of the original sign-up
      await send("/webhooks/herald-events", signup);
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      // the person signs up again and confirms after the removal
      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-2", confirmedAt: "2026-12-16T14:00:00.000Z" }),
      );
      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]?.emailConsent).toBe(true);
    });

    describe("a removal delivered late, after the person signed up again", () => {
      // removed at 13:00, but Vortex delivers it at 15:00, after the person
      // signed up again as a new Herald contact and confirmed at 14:00
      const lateRemoval = () =>
        removed("2026-12-16T15:00:00.000Z", {
          removedAt: "2026-12-16T13:00:00.000Z",
          status: "subscribed",
        });
      const resignup = () =>
        created({ contactId: "contact-2", confirmedAt: "2026-12-16T14:00:00.000Z" });

      test("never takes back the newer consent when it lands after the sign-up", async () => {
        await turnOn(ORG, { newsletter: true });
        await send("/webhooks/herald-events", created());
        await send("/webhooks/herald-events", resignup());

        expect((await send("/webhooks/herald-events", lateRemoval())).status).toBe(
          200,
        );

        const people = await peopleIn(ORG);
        expect(people).toHaveLength(1);
        expect(people[0]?.emailConsent).toBe(true);
        expect(
          new Date(people[0]?.emailConsentChangedAt ?? "").toISOString(),
        ).toBe("2026-12-16T14:00:00.000Z");
      });

      test("ends with consent too when it lands before the sign-up, timed by removedAt", async () => {
        await turnOn(ORG, { newsletter: true });
        await send("/webhooks/herald-events", created());

        await send("/webhooks/herald-events", lateRemoval());
        const [withdrawn] = await peopleIn(ORG);
        expect(withdrawn?.emailConsent).toBe(false);
        // when Herald removed the contact, not when it was delivered
        expect(new Date(withdrawn?.emailConsentChangedAt ?? "").toISOString()).toBe(
          "2026-12-16T13:00:00.000Z",
        );

        await send("/webhooks/herald-events", resignup());
        const people = await peopleIn(ORG);
        expect(people).toHaveLength(1);
        expect(people[0]?.emailConsent).toBe(true);
      });

      test("an unsubscribe still always withdraws, even one older than the sign-up", async () => {
        await turnOn(ORG, { newsletter: true });
        await send("/webhooks/herald-events", resignup());

        await send(
          "/webhooks/herald-events",
          unsubscribed("2026-12-16T13:00:00.000Z"),
        );
        expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);
      });
    });

    test("a sign-up delivered after an unsubscribe or removal adds nobody when no contact existed", async () => {
      await turnOn(ORG, { newsletter: true });

      // the opt-outs land first; the sign-ups' first deliveries failed
      await send("/webhooks/herald-events", unsubscribed("2026-12-16T13:00:00.000Z"));
      await send(
        "/webhooks/herald-events",
        removed("2026-12-16T13:00:00.000Z", {
          contactId: "contact-2",
          address: "gone@example.com",
          status: "subscribed",
        }),
      );
      expect(await peopleIn(ORG)).toHaveLength(0);

      await send("/webhooks/herald-events", created());
      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-2", address: "gone@example.com" }),
      );
      expect(await peopleIn(ORG)).toHaveLength(0);

      // a later, separate sign-up is a new Herald contact and still counts
      await send(
        "/webhooks/herald-events",
        created({ contactId: "contact-3", confirmedAt: "2026-12-16T14:00:00.000Z" }),
      );
      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]?.emailConsent).toBe(true);
    });

    test("a subscriber removed before confirming changes nothing", async () => {
      await ctx.db.insert(personTable).values({
        organizationId: ORG,
        firstName: "Reader",
        emails: ["reader@example.com"],
        emailConsent: true,
      });

      const res = await send(
        "/webhooks/herald-events",
        removed(undefined, { status: "pending" }),
      );
      expect(res.status).toBe(200);
      const [person] = await peopleIn(ORG);
      expect(person?.emailConsent).toBe(true);
      expect(person?.emailConsentChangedAt).toBeNull();
    });

    test("opt-outs withdraw consent even while newsletter subscribers are off", async () => {
      await ctx.db.insert(personTable).values({
        organizationId: ORG,
        firstName: "Reader",
        emails: ["reader@example.com"],
        emailConsent: true,
      });

      await send(
        "/webhooks/herald-events",
        removed(undefined, { status: "subscribed" }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);
    });

    test("a removal from a list no mirrored product fills changes nothing", async () => {
      await ctx.db.insert(personTable).values({
        organizationId: ORG,
        firstName: "Reader",
        emails: ["reader@example.com"],
        emailConsent: true,
      });

      for (const signupIntegration of ["subprocessor-notices", null]) {
        const res = await send(
          "/webhooks/herald-events",
          removed(undefined, { signupIntegration }),
        );
        expect(res.status).toBe(200);
      }
      const [person] = await peopleIn(ORG);
      expect(person?.emailConsent).toBe(true);
      expect(person?.emailConsentChangedAt).toBeNull();
    });

    test("unsubscribing withdraws consent only inside the workspace", async () => {
      await ctx.db.insert(personTable).values([
        {
          organizationId: ORG,
          firstName: "Reader",
          emails: ["Reader@example.com"],
          emailConsent: true,
        },
        {
          organizationId: OTHER_ORG,
          firstName: "Reader",
          emails: ["reader@example.com"],
          emailConsent: true,
        },
      ]);

      await send("/webhooks/herald-events", unsubscribed());

      const [mine] = await peopleIn(ORG);
      expect(mine?.emailConsent).toBe(false);
      expect(new Date(mine?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T13:00:00.000Z",
      );
      expect((await peopleIn(OTHER_ORG))[0]?.emailConsent).toBe(true);
    });
  });

  describe("confirmed Blink sign-ups", () => {
    test("are off by default, even with the Keystone newsletter on", async () => {
      expect((await send("/webhooks/herald-events", blinkCreated())).status).toBe(
        200,
      );
      await turnOn(ORG, { forms: true, newsletter: true });
      await send(
        "/webhooks/herald-events",
        blinkCreated({ contactId: "blink-contact-2" }),
      );

      expect(await peopleIn(ORG)).toHaveLength(0);
      expect(await activitiesIn(ORG)).toHaveLength(0);
    });

    test("turning them on never adds Keystone newsletter subscribers", async () => {
      await turnOn(ORG, { blink: true });

      await send("/webhooks/herald-events", created());

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("are added tagged blink, with email consent as of their confirmation", async () => {
      await turnOn(ORG, { blink: true });

      expect((await send("/webhooks/herald-events", blinkCreated())).status).toBe(
        200,
      );

      const [person] = await peopleIn(ORG);
      expect(person).toMatchObject({
        firstName: "fan",
        emails: ["fan@example.com"],
        tags: ["blink"],
        emailConsent: true,
      });
      expect(new Date(person?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T12:30:00.000Z",
      );
      const activities = await activitiesIn(ORG);
      expect(activities).toHaveLength(1);
      expect(activities[0]).toMatchObject({
        source: "blink.signup",
        sourceId: "blink-contact-1",
      });
    });

    test("merge into the contact with that email, keeping what they have", async () => {
      await turnOn(ORG, { newsletter: true, blink: true });
      const [existing] = await ctx.db
        .insert(personTable)
        .values({
          organizationId: ORG,
          firstName: "Fran",
          lastName: "Known",
          emails: ["Fan@Example.com"],
          tags: ["vip"],
        })
        .returning();

      await send(
        "/webhooks/herald-events",
        created({ address: "fan@example.com" }),
      );
      await send(
        "/webhooks/herald-events",
        blinkCreated({ confirmedAt: "2026-12-16T12:45:00.000Z" }),
      );

      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]).toMatchObject({
        id: existing?.id,
        firstName: "Fran",
        lastName: "Known",
        tags: ["vip", "newsletter", "blink"],
        emailConsent: true,
      });
      expect(
        new Date(people[0]?.emailConsentChangedAt ?? "").toISOString(),
      ).toBe("2026-12-16T12:45:00.000Z");
      expect(
        (await activitiesIn(ORG)).map((activity) => activity.source).sort(),
      ).toEqual(["blink.signup", "keystone.newsletter"]);
    });

    test("are never added from a sign-up nobody confirmed by email", async () => {
      await turnOn(ORG, { blink: true });

      await send(
        "/webhooks/herald-events",
        blinkCreated({ consentMethod: "single_opt_in", confirmedAt: null }),
      );
      await send(
        "/webhooks/herald-events",
        blinkCreated({
          contactId: "blink-contact-2",
          consentMethod: "double_opt_in",
          confirmedAt: null,
        }),
      );
      await send(
        "/webhooks/herald-events",
        blinkCreated({ contactId: "blink-contact-3", confirmedAt: "not a date" }),
      );

      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("a redelivered sign-up changes nothing, and never brings back a deleted contact", async () => {
      await turnOn(ORG, { blink: true });
      const signup = blinkCreated();

      await send("/webhooks/herald-events", signup);
      await send("/webhooks/herald-events", signup);
      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]?.tags).toEqual(["blink"]);
      expect(await activitiesIn(ORG)).toHaveLength(1);

      await ctx.db
        .delete(personTable)
        .where(eq(personTable.id, people[0]?.id ?? ""));
      await send("/webhooks/herald-events", signup);
      expect(await peopleIn(ORG)).toHaveLength(0);
    });

    test("add no new contact past the plan's limit, counted apart from Keystone", async () => {
      await turnOn(ORG, { blink: true });
      await ctx.db
        .insert(personTable)
        .values({ organizationId: ORG, firstName: "Only", emails: ["only@example.com"] });
      const full = limitedTo(1);
      const signup = blinkCreated();

      await send("/webhooks/herald-events", signup, { limitsFor: full });
      await send("/webhooks/herald-events", signup, { limitsFor: full });
      expect(await peopleIn(ORG)).toHaveLength(1);
      const settings = await settingsOf(ORG);
      expect(settings?.peopleFromBlinkSkipped).toBe(1);
      expect(settings?.peopleFromBlinkSkippedAt).not.toBeNull();
      expect(settings?.peopleFromKeystoneSkipped).toBe(0);
      expect(settings?.peopleFromKeystoneSkippedAt).toBeNull();

      // someone already here is still updated
      await send(
        "/webhooks/herald-events",
        blinkCreated({ contactId: "blink-contact-2", address: "only@example.com" }),
        { limitsFor: full },
      );
      const [only] = await peopleIn(ORG);
      expect(only?.tags).toEqual(["blink"]);
      expect(only?.emailConsent).toBe(true);
    });

    test("unsubscribing withdraws consent only inside the workspace, even while off", async () => {
      await ctx.db.insert(personTable).values([
        {
          organizationId: ORG,
          firstName: "Fan",
          emails: ["Fan@example.com"],
          emailConsent: true,
        },
        {
          organizationId: OTHER_ORG,
          firstName: "Fan",
          emails: ["fan@example.com"],
          emailConsent: true,
        },
      ]);

      expect((await send("/webhooks/herald-events", blinkUnsubscribed())).status).toBe(
        200,
      );

      const [mine] = await peopleIn(ORG);
      expect(mine?.emailConsent).toBe(false);
      expect(new Date(mine?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T13:00:00.000Z",
      );
      expect((await peopleIn(OTHER_ORG))[0]?.emailConsent).toBe(true);
    });

    test("a redelivered sign-up does not give back consent after an unsubscribe", async () => {
      await turnOn(ORG, { blink: true });
      const signup = blinkCreated();

      await send("/webhooks/herald-events", signup);
      await send("/webhooks/herald-events", blinkUnsubscribed());
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);

      await send("/webhooks/herald-events", signup);
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(false);
    });

    test("a removal withdraws consent, and a newer confirmed sign-up grants it again", async () => {
      await turnOn(ORG, { blink: true });
      await send("/webhooks/herald-events", blinkCreated());
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(true);

      await send(
        "/webhooks/herald-events",
        blinkRemoved("2026-12-16T13:00:00.000Z", { status: "subscribed" }),
      );
      const [removed] = await peopleIn(ORG);
      expect(removed?.emailConsent).toBe(false);
      expect(new Date(removed?.emailConsentChangedAt ?? "").toISOString()).toBe(
        "2026-12-16T13:00:00.000Z",
      );

      await send(
        "/webhooks/herald-events",
        blinkCreated({
          contactId: "blink-contact-2",
          confirmedAt: "2026-12-16T14:00:00.000Z",
        }),
      );
      const people = await peopleIn(ORG);
      expect(people).toHaveLength(1);
      expect(people[0]?.emailConsent).toBe(true);
    });

    test("a late removal never takes back a newer consent", async () => {
      await turnOn(ORG, { blink: true });
      await send(
        "/webhooks/herald-events",
        blinkCreated({ confirmedAt: "2026-12-16T14:00:00.000Z" }),
      );

      await send(
        "/webhooks/herald-events",
        blinkRemoved("2026-12-16T15:00:00.000Z", {
          contactId: "blink-contact-0",
          removedAt: "2026-12-16T13:00:00.000Z",
          status: "subscribed",
        }),
      );
      expect((await peopleIn(ORG))[0]?.emailConsent).toBe(true);
    });

    test("a subscriber removed before confirming changes nothing", async () => {
      await ctx.db.insert(personTable).values({
        organizationId: ORG,
        firstName: "Fan",
        emails: ["fan@example.com"],
        emailConsent: true,
      });

      await send(
        "/webhooks/herald-events",
        blinkRemoved(undefined, { status: "pending" }),
      );
      const [person] = await peopleIn(ORG);
      expect(person?.emailConsent).toBe(true);
      expect(person?.emailConsentChangedAt).toBeNull();
    });

    test("a sign-up delivered after an unsubscribe adds nobody when no contact existed", async () => {
      await turnOn(ORG, { blink: true });

      await send("/webhooks/herald-events", blinkUnsubscribed());
      await send("/webhooks/herald-events", blinkCreated());

      expect(await peopleIn(ORG)).toHaveLength(0);
    });
  });

  describe("settings", () => {
    test("only workspace owners and admins turn it on", async () => {
      const [settings] = await ctx.db
        .insert(organizationSettingsTable)
        .values({ organizationId: ORG })
        .returning();
      const mutation = `mutation ($input: UpdateOrganizationSettingInput!) { updateOrganizationSetting(input: $input) { organizationSetting { peopleFromKeystoneForms } } }`;
      const input = {
        rowId: settings?.id,
        patch: { peopleFromKeystoneForms: true },
      };

      const member = await ctx
        .graphqlAs({ id: "user-m", name: "M" }, [ORG], ["member"])
        .execute(mutation, { input });
      expect(member.errors?.[0]?.message).toContain("owners and admins");

      const admin = await ctx
        .graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"])
        .execute(mutation, { input });
      expect(admin.errors).toBeUndefined();

      expect(await settingsOf(ORG)).toMatchObject({
        peopleFromKeystoneForms: true,
        peopleFromKeystoneNewsletter: false,
        peopleFromBlinkSignups: false,
      });
    });

    test("only workspace owners and admins turn on Blink sign-ups", async () => {
      const [settings] = await ctx.db
        .insert(organizationSettingsTable)
        .values({ organizationId: ORG })
        .returning();
      expect(settings?.peopleFromBlinkSignups).toBe(false);
      const mutation = `mutation ($input: UpdateOrganizationSettingInput!) { updateOrganizationSetting(input: $input) { organizationSetting { peopleFromBlinkSignups } } }`;
      const input = {
        rowId: settings?.id,
        patch: { peopleFromBlinkSignups: true },
      };

      const member = await ctx
        .graphqlAs({ id: "user-m", name: "M" }, [ORG], ["member"])
        .execute(mutation, { input });
      expect(member.errors?.[0]?.message).toContain("owners and admins");

      const admin = await ctx
        .graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"])
        .execute(mutation, { input });
      expect(admin.errors).toBeUndefined();

      expect(await settingsOf(ORG)).toMatchObject({
        peopleFromKeystoneForms: false,
        peopleFromKeystoneNewsletter: false,
        peopleFromBlinkSignups: true,
      });
    });

    test("the skipped count is read-only", async () => {
      const [settings] = await ctx.db
        .insert(organizationSettingsTable)
        .values({ organizationId: ORG, peopleFromKeystoneSkipped: 3 })
        .returning();
      const as = ctx.graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"]);

      const write = await as.execute(
        `mutation ($input: UpdateOrganizationSettingInput!) { updateOrganizationSetting(input: $input) { clientMutationId } }`,
        { input: { rowId: settings?.id, patch: { peopleFromKeystoneSkipped: 0 } } },
      );
      expect(write.errors).toBeDefined();

      const read = await as.execute<{
        organizationSettings: { nodes: { peopleFromKeystoneSkipped: number }[] };
      }>(`{ organizationSettings { nodes { peopleFromKeystoneSkipped } } }`);
      expect(read.data?.organizationSettings.nodes).toEqual([
        { peopleFromKeystoneSkipped: 3 },
      ]);
    });

    test("the Blink skipped count is read-only", async () => {
      const [settings] = await ctx.db
        .insert(organizationSettingsTable)
        .values({ organizationId: ORG, peopleFromBlinkSkipped: 2 })
        .returning();
      const as = ctx.graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"]);

      for (const patch of [
        { peopleFromBlinkSkipped: 0 },
        { peopleFromBlinkSkippedAt: null },
      ]) {
        const write = await as.execute(
          `mutation ($input: UpdateOrganizationSettingInput!) { updateOrganizationSetting(input: $input) { clientMutationId } }`,
          { input: { rowId: settings?.id, patch } },
        );
        expect(write.errors).toBeDefined();
      }

      const read = await as.execute<{
        organizationSettings: { nodes: { peopleFromBlinkSkipped: number }[] };
      }>(`{ organizationSettings { nodes { peopleFromBlinkSkipped } } }`);
      expect(read.data?.organizationSettings.nodes).toEqual([
        { peopleFromBlinkSkipped: 2 },
      ]);
    });
  });

  describe("where a contact came from", () => {
    test("activities are read through the contact, read-only", async () => {
      await turnOn(ORG, { forms: true });
      await send("/webhooks/keystone-events", formSubmitted());
      const [person] = await peopleIn(ORG);

      const read = await ctx
        .graphqlAs({ id: "user-a", name: "A" }, [ORG], ["member"])
        .execute<{
          person: {
            personActivities: { nodes: { source: string; formName: string }[] };
          };
        }>(
          `query ($rowId: UUID!) { person(rowId: $rowId) { personActivities { nodes { source formName } } } }`,
          { rowId: person?.id },
        );
      expect(read.errors).toBeUndefined();
      expect(read.data?.person.personActivities.nodes).toEqual([
        { source: "keystone.form", formName: "contact" },
      ]);

      const write = await ctx
        .graphqlAs({ id: "user-a", name: "A" }, [ORG], ["admin"])
        .execute(
          `mutation ($input: CreatePersonActivityInput!) { createPersonActivity(input: $input) { clientMutationId } }`,
          {
            input: {
              personActivity: {
                organizationId: ORG,
                personId: person?.id,
                source: "keystone.form",
                sourceId: "x",
                occurredAt: "2026-12-16T12:00:00Z",
              },
            },
          },
        );
      expect(write.errors).toBeDefined();
    });

    test("the message is read live from Keystone, and says when it was deleted", async () => {
      await turnOn(ORG, { forms: true });
      const event = formSubmitted();
      await send("/webhooks/keystone-events", event);
      const [activity] = await activitiesIn(ORG);
      // showing the message reads only the message, never the sender
      formSubmissions.readMessage = readInboxMessage;
      formSubmissions.read = async () => {
        throw new Error("the sender's details must not be read to show a message");
      };
      inboxReads = 0;

      const query = `query ($organizationId: String!, $activityId: UUID!) { keystoneFormMessage(organizationId: $organizationId, activityId: $activityId) { status siteName formName message } }`;
      const vars = { organizationId: ORG, activityId: activity?.id };
      const member = ctx.graphqlAs({ id: "user-m", name: "M" }, [ORG], ["member"]);

      const found = await member.execute<{
        keystoneFormMessage: Record<string, unknown>;
      }>(query, vars);
      expect(found.errors).toBeUndefined();
      expect(found.data?.keystoneFormMessage).toEqual({
        status: "found",
        siteName: "Ada's Bakery",
        formName: "contact",
        message: "Do you cater weddings?",
      });
      expect(messageReads).toBe(1);
      expect(inboxReads).toBe(0);

      keystoneDown = true;
      const unavailable = await member.execute<{
        keystoneFormMessage: { status: string; message: string | null };
      }>(query, vars);
      expect(unavailable.data?.keystoneFormMessage).toMatchObject({
        status: "unavailable",
        message: null,
      });
      keystoneDown = false;

      inbox.delete(event.data.submissionId);
      const deleted = await member.execute<{
        keystoneFormMessage: { status: string; message: string | null };
      }>(query, vars);
      expect(deleted.data?.keystoneFormMessage).toMatchObject({
        status: "deleted",
        message: null,
      });

      const outsider = await ctx
        .graphqlAs({ id: "user-o", name: "O" }, [OTHER_ORG], ["owner"])
        .execute(query, vars);
      expect(outsider.errors?.[0]?.message).toContain("Not authorized");
      const crossed = await ctx
        .graphqlAs({ id: "user-o", name: "O" }, [OTHER_ORG], ["owner"])
        .execute<{ keystoneFormMessage: { status: string } }>(query, {
          organizationId: OTHER_ORG,
          activityId: activity?.id,
        });
      expect(crossed.data?.keystoneFormMessage.status).toBe("deleted");
    });
  });
});
