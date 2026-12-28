import { beforeEach, describe, expect, test } from "bun:test";

import { createApiKey, verifyApiKey } from "lib/apiKeys";
import { setModule } from "lib/modules";
import { createKeystoneConnectApi } from "lib/partners/keystoneConnect";
import { setupTestContext } from "test/setup/testContext";

import type { dbPool } from "lib/db/db";

/**
 * Keystone connecting a partner's own site: who is told of which
 * partnerships, and what the key it gets can do. Every name, address and key
 * is a placeholder
 */

const BRAND = "org-keystone-connect-brand";
const OTHER_BRAND = "org-keystone-connect-other";
const PEPPER = "pepper-for-tests";
const SERVICE_KEY = "keystone-service-key-for-tests";
const SITE = "11111111-2222-4333-8444-555555555555";
const PROVEN = "https://manifold.omni.dev/@omni/claims/email_verified_by_proof";

const claims: Record<string, Record<string, unknown>> = {
  ann: { sub: "ann", email: " Ann@Example.com ", [PROVEN]: true },
  unproven: { sub: "x", email: "ann@example.com", email_verified: true },
  falsely: { sub: "y", email: "ann@example.com", [PROVEN]: "true" },
  stranger: { sub: "z", email: "zed@example.com", [PROVEN]: true },
  blank: { sub: "b", email: "  ", [PROVEN]: true },
};

describe("connecting a Keystone site to a partner program", () => {
  const ctx = setupTestContext();
  const db = () => ctx.db as unknown as typeof dbPool;
  const one = async (text: string, values: unknown[] = []) =>
    (await ctx.pool.query<{ id: string }>(text, values)).rows[0]!.id;
  const keys = async () =>
    (
      await ctx.pool.query(
        "select name, scopes, partner_id, organization_id, revoked_at from api_key order by created_at",
      )
    ).rows;

  let ann: string;
  let annElsewhere: string;
  let bob: string;

  const seed = async (org: string, brand: string | null) => {
    await ctx.pool.query(
      "insert into organization_settings (organization_id, company_name) values ($1, $2)",
      [org, brand],
    );
    await setModule(db(), org, "partners", true);
    return one(
      "insert into partner_program (organization_id, name) values ($1, 'Friends') returning id",
      [org],
    );
  };
  const partner = async (org: string, program: string, email: string) => {
    const person = await one(
      "insert into person (organization_id, first_name, last_name, emails) values ($1, 'Pat', 'Example', $2) returning id",
      [org, [email]],
    );
    return one(
      "insert into partner (organization_id, program_id, person_id) values ($1, $2, $3) returning id",
      [org, program, person],
    );
  };

  beforeEach(async () => {
    const program = await seed(BRAND, "Example Goods");
    const other = await seed(OTHER_BRAND, null);
    ann = await partner(BRAND, program, "ANN@example.com");
    bob = await partner(BRAND, program, "bob@example.com");
    annElsewhere = await partner(OTHER_BRAND, other, "ann@example.com");
  });

  const call = async (
    method: string,
    path: string,
    headers: Record<string, string> = {},
    options: Parameters<typeof createKeystoneConnectApi>[0] = {},
  ) => {
    const api = createKeystoneConnectApi({
      db: db(),
      pepper: PEPPER,
      serviceKey: SERVICE_KEY,
      verifyToken: async (token) => {
        const known = claims[token];
        if (!known) throw new Error("not accepted");
        return known;
      },
      ...options,
    });
    const response = await api.handle(
      new Request(`http://localhost/internal/keystone${path}`, {
        method,
        headers: { "x-mantle-service-key": SERVICE_KEY, ...headers },
      }),
    );

    return {
      status: response.status,
      // biome-ignore lint/suspicious/noExplicitAny: test answers are read loosely
      body: (await response.json()) as any,
    };
  };
  const as = (who: string) => ({ authorization: `Bearer ${who}` });
  const connect = (who: string, id: string, site = SITE) =>
    call("POST", `/partner-programs/${id}/site-key`, {
      ...as(who),
      "x-keystone-site": site,
    });

  test("lists only the person's own partnerships, in every workspace", async () => {
    const { status, body } = await call("GET", "/partner-programs", as("ann"));

    expect(status).toBe(200);
    expect(body.programs).toEqual([
      { partnerId: ann, brand: "Example Goods", program: "Friends" },
      { partnerId: annElsewhere, brand: "Friends", program: "Friends" },
    ]);
    expect(
      (await call("GET", "/partner-programs", as("stranger"))).body,
    ).toEqual({ programs: [] });
  });

  test("tells nothing to an address that was never proven", async () => {
    for (const who of ["unproven", "falsely", "blank"]) {
      const { status, body } = await call("GET", "/partner-programs", as(who));

      expect(status).toBe(403);
      expect(body.code).toBe("email_unproven");
      expect((await connect(who, ann)).status).toBe(403);
    }
    expect(await keys()).toEqual([]);
  });

  test("makes a key for the person's own partnership that reads the feed only", async () => {
    const { status, body } = await connect("ann", ann.toUpperCase());

    expect(status).toBe(200);
    expect((await verifyApiKey(db(), PEPPER, body.key))?.scopes).toEqual([
      "partners:feed",
    ]);
    expect(await keys()).toEqual([
      {
        name: "Keystone site for Pat Example (11111111)",
        scopes: ["partners:feed"],
        partner_id: ann,
        organization_id: BRAND,
        revoked_at: null,
      },
    ]);
  });

  test("answers another person's partnership as not found", async () => {
    expect((await connect("ann", bob)).status).toBe(404);
    expect((await connect("ann", crypto.randomUUID())).status).toBe(404);
    expect((await connect("ann", "nope")).status).toBe(404);
    expect((await connect("ann", ann, "not-a-site")).status).toBe(400);
    expect(await keys()).toEqual([]);
  });

  test("leaves out a partnership that is not running", async () => {
    const mine = async () =>
      (await call("GET", "/partner-programs", as("ann"))).body.programs.map(
        (p: { partnerId: string }) => p.partnerId,
      );

    await ctx.pool.query(
      "update partner set status = 'removed', ended_on = current_date where id = $1",
      [ann],
    );
    expect(await mine()).toEqual([annElsewhere]);
    expect((await connect("ann", ann)).status).toBe(404);

    await setModule(db(), OTHER_BRAND, "partners", false);
    expect(await mine()).toEqual([]);

    await setModule(db(), OTHER_BRAND, "partners", true);
    await ctx.pool.query("update partner_program set status = 'paused'");
    expect(await mine()).toEqual([]);
  });

  test("refuses every caller but Keystone, and a token it can't verify", async () => {
    for (const [method, path] of [
      ["GET", "/partner-programs"],
      ["POST", `/partner-programs/${ann}/site-key`],
      ["DELETE", "/site-key"],
    ] as const) {
      const wrong = { ...as("ann"), "x-mantle-service-key": "wrong" };

      expect((await call(method, path, wrong)).status).toBe(401);
      expect(
        (await call(method, path, as("ann"), { serviceKey: "" })).status,
      ).toBe(503);
    }
    expect((await call("GET", "/partner-programs")).status).toBe(401);
    expect((await call("GET", "/partner-programs", as("forged"))).status).toBe(
      401,
    );
    expect(
      (await call("GET", "/partner-programs", as("ann"), { verifyToken: null }))
        .status,
    ).toBe(401);
    expect(await keys()).toEqual([]);
  });

  test("revokes a key made here, and never one the brand sent by hand", async () => {
    const made = (await connect("ann", ann)).body.key as string;
    const { secret: byHand } = await createApiKey(db(), PEPPER, {
      organizationId: BRAND,
      name: "Site key for Pat Example",
      scopes: ["partners:feed"],
      partnerId: ann,
    });
    const revoke = async (key: string) =>
      (await call("DELETE", "/site-key", { "x-mantle-site-key": key })).body;

    expect(await revoke(byHand)).toEqual({ revoked: false });
    expect(await revoke("mk_nope")).toEqual({ revoked: false });
    expect(await revoke(made)).toEqual({ revoked: true });
    expect(await revoke(made)).toEqual({ revoked: false });
    expect(await verifyApiKey(db(), PEPPER, made)).toBeNull();
    expect(await verifyApiKey(db(), PEPPER, byHand)).not.toBeNull();
  });
});
