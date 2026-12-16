import { describe, expect, test } from "bun:test";
import { HttpResponse, http } from "msw";

import { createBillingProvider } from "@omnidotdev/providers/billing";

import { clearLimitsCache, resolveLimits } from "lib/entitlements";
import {
  ModuleChangeError,
  assertModuleEnabled,
  enabledModules,
  moduleStatus,
  setModule,
} from "lib/modules";
import { APP_ID, providers } from "lib/providers";
import { mswServer } from "test/setup/mswServer";
import { setupTestContext } from "test/setup/testContext";

/**
 * Workspace modules: core modules are always on, optional ones (Partners)
 * start off and an owner or admin switches them on, when the plan offers them
 */

const AETHER_URL = "http://aether.test";
const ORG = "org-modules";

const entitlementsUrl = (org: string) =>
  `${AETHER_URL}/entitlements/${APP_ID}/organization/${org}`;

/** A fresh Aether client against the mock */
const useAether = () => {
  providers.billing = createBillingProvider({
    provider: "aether",
    baseUrl: AETHER_URL,
    serviceApiKey: "test-billing-key",
    appId: APP_ID,
  });
};

const answer = (org: string, values: Record<string, string | number>) =>
  mswServer.use(
    http.get(entitlementsUrl(org), () =>
      HttpResponse.json({
        billingAccountId: "ba-1",
        entityType: "organization",
        entityId: org,
        entitlementVersion: 1,
        entitlements: Object.entries(values).map(([featureKey, value], i) => ({
          id: `e-${i}`,
          productId: APP_ID,
          featureKey,
          value,
          source: "subscription",
          validFrom: "2026-01-01T00:00:00Z",
          validUntil: null,
        })),
      }),
    ),
  );

const CORE = ["people", "invoices", "quotes", "inventory", "campaigns"];

describe("workspace module helpers", () => {
  const ctx = setupTestContext();

  const settingsRows = async (org = ORG) =>
    (
      await ctx.pool.query<{ enabled_modules: string[]; company_name: string }>(
        "select enabled_modules, company_name from organization_settings where organization_id = $1",
        [org],
      )
    ).rows;

  const refusal = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      return err as ModuleChangeError;
    }
    throw new Error("expected a refusal");
  };

  test("core modules are on and partners starts off", async () => {
    expect(await enabledModules(ctx.db, ORG)).toEqual(CORE);

    const status = await moduleStatus(ctx.db, ORG);
    expect(status.map((m) => m.id)).toEqual([...CORE, "partners"]);
    for (const m of status.filter((s) => s.mode === "core"))
      expect(m.enabled).toBe(true);
    expect(status.find((m) => m.id === "partners")).toEqual({
      id: "partners",
      label: "Partners",
      mode: "optional",
      enabled: false,
      // billing is not configured in tests (self-hosting): every module is offered
      available: true,
      unavailableReason: null,
    });
  });

  test("assertModuleEnabled refuses an optional module that is off", async () => {
    await assertModuleEnabled(ctx.db, ORG, "people");

    const err = await refusal(() =>
      assertModuleEnabled(ctx.db, ORG, "partners"),
    );
    expect(err.message).toBe(
      "Partners is turned off for this workspace. An owner or admin can turn it on in Settings",
    );
    expect(
      (err as unknown as { extensions: { code: string } }).extensions.code,
    ).toBe("MODULE_DISABLED");

    await setModule(ctx.db, ORG, "partners", true);
    await assertModuleEnabled(ctx.db, ORG, "partners");
  });

  test("turning a module on creates the settings row, and repeating it changes nothing", async () => {
    expect(await settingsRows()).toHaveLength(0);

    const status = await setModule(ctx.db, ORG, "partners", true);
    expect(status.enabled).toBe(true);
    expect((await settingsRows())[0]?.enabled_modules).toEqual(["partners"]);

    await setModule(ctx.db, ORG, "partners", true);
    expect((await settingsRows())[0]?.enabled_modules).toEqual(["partners"]);
    expect(await enabledModules(ctx.db, ORG)).toEqual([...CORE, "partners"]);
  });

  test("turning a module on keeps the existing settings", async () => {
    await ctx.pool.query(
      "insert into organization_settings (organization_id, company_name) values ($1, 'Acme')",
      [ORG],
    );

    await setModule(ctx.db, ORG, "partners", true);
    const [row] = await settingsRows();
    expect(row?.company_name).toBe("Acme");
    expect(row?.enabled_modules).toEqual(["partners"]);
  });

  test("turning a module off keeps the settings row", async () => {
    await setModule(ctx.db, ORG, "partners", true);
    const status = await setModule(ctx.db, ORG, "partners", false);
    expect(status.enabled).toBe(false);
    expect((await settingsRows())[0]?.enabled_modules).toEqual([]);

    // Off again, or off with no settings row at all, changes nothing
    await setModule(ctx.db, ORG, "partners", false);
    await setModule(ctx.db, "org-modules-none", "partners", false);
    expect(await settingsRows("org-modules-none")).toHaveLength(0);
  });

  test("a core module is always on", async () => {
    const err = await refusal(() => setModule(ctx.db, ORG, "people", false));
    expect(err).toBeInstanceOf(ModuleChangeError);
    expect(err.message).toBe("People is always on");
    expect(err.code).toBe("MODULE_ALWAYS_ON");
  });

  test("an unknown module is refused", async () => {
    const err = await refusal(() => setModule(ctx.db, ORG, "nope", true));
    expect(err.code).toBe("NOT_FOUND");
  });

  test("a plan without partner programs does not offer Partners", async () => {
    useAether();
    answer(ORG, { tier: "free", max_partner_programs: 0 });

    const partners = (await moduleStatus(ctx.db, ORG)).find(
      (m) => m.id === "partners",
    );
    expect(partners?.available).toBe(false);
    expect(partners?.unavailableReason).toBe("plan");

    const err = await refusal(() => setModule(ctx.db, ORG, "partners", true));
    expect(err.code).toBe("PLAN_LIMIT_REACHED");
    expect(err.limit).toBe("max_partner_programs");
    expect(err.message).toBe(
      "Partners is not included in your plan. Upgrade to a paid plan to turn it on",
    );
    expect(await settingsRows()).toHaveLength(0);
  });

  test("a module stays off-able when the plan stops offering it", async () => {
    await setModule(ctx.db, ORG, "partners", true);

    useAether();
    answer(ORG, { tier: "free", max_partner_programs: 0 });
    const partners = (await moduleStatus(ctx.db, ORG)).find(
      (m) => m.id === "partners",
    );
    // Still on: a plan change never hides what the workspace has
    expect(partners?.enabled).toBe(true);
    expect(partners?.available).toBe(false);

    expect((await setModule(ctx.db, ORG, "partners", false)).enabled).toBe(
      false,
    );
  });

  test("a persisted plan from before the partner limits offers Partners by its tier", async () => {
    await ctx.pool.query(
      `insert into entitlement_snapshot (organization_id, tier, limits, fetched_at)
       values ($1, 'free', '{"max_contacts": 100, "max_invoices_per_month": 10}', now())`,
      [ORG],
    );
    clearLimitsCache();
    useAether();
    mswServer.use(
      http.get(entitlementsUrl(ORG), () =>
        HttpResponse.json({ error: "down" }, { status: 503 }),
      ),
    );

    const { source, limits } = await resolveLimits(ORG);
    expect(source).toBe("cached");
    expect(limits.max_partner_programs).toBe(1);
    expect(limits.max_partners).toBe(5);

    const partners = (await moduleStatus(ctx.db, ORG)).find(
      (m) => m.id === "partners",
    );
    expect(partners?.available).toBe(true);
  });
});

const MODULES_QUERY = /* GraphQL */ `
  query ($organizationId: String!) {
    workspaceModules(organizationId: $organizationId) {
      id
      label
      mode
      enabled
      available
      unavailableReason
    }
  }
`;

const SET_MODULE = /* GraphQL */ `
  mutation ($input: SetWorkspaceModuleInput!) {
    setWorkspaceModule(input: $input) {
      module { id enabled available }
    }
  }
`;

type ModuleRow = {
  id: string;
  label: string;
  mode: string;
  enabled: boolean;
  available: boolean;
  unavailableReason: string | null;
};

describe("workspaceModules and setWorkspaceModule", () => {
  const ctx = setupTestContext();
  const owner = { id: "user-modules-owner", name: "Owner" };
  const member = { id: "user-modules-member", name: "Member" };
  const asOwner = () => ctx.graphqlAs(owner, [ORG]);
  const asMember = () => ctx.graphqlAs(member, [ORG], ["member"]);

  const list = async (client = asOwner()) =>
    client.execute<{ workspaceModules: ModuleRow[] }>(MODULES_QUERY, {
      organizationId: ORG,
    });

  const set = (moduleId: string, enabled: boolean, client = asOwner()) =>
    client.execute<{
      setWorkspaceModule: {
        module: { id: string; enabled: boolean; available: boolean };
      };
    }>(SET_MODULE, { input: { organizationId: ORG, moduleId, enabled } });

  const code = (result: { errors?: readonly unknown[] }) =>
    (result.errors?.[0] as { extensions?: { code?: string } } | undefined)
      ?.extensions?.code;

  test("lists every module; core ones on, partners off and available without billing", async () => {
    const result = await list(asMember());
    expect(result.errors).toBeUndefined();
    const modules = result.data?.workspaceModules ?? [];
    expect(modules).toHaveLength(6);
    for (const m of modules.filter((m) => m.mode === "core"))
      expect(m.enabled).toBe(true);
    expect(modules.find((m) => m.id === "partners")).toEqual({
      id: "partners",
      label: "Partners",
      mode: "optional",
      enabled: false,
      available: true,
      unavailableReason: null,
    });
  });

  test("an outsider cannot list a workspace's modules", async () => {
    const result = await list(
      ctx.graphqlAs({ id: "x", name: "X" }, ["elsewhere"]),
    );
    expect(code(result)).toBe("FORBIDDEN");
  });

  test("a member cannot switch a module", async () => {
    const result = await set("partners", true, asMember());
    expect(code(result)).toBe("FORBIDDEN");
    expect(
      (await list()).data?.workspaceModules.find((m) => m.id === "partners")
        ?.enabled,
    ).toBe(false);
  });

  test("an owner turns partners on and off, and the list reflects it", async () => {
    const on = await set("partners", true);
    expect(on.errors).toBeUndefined();
    expect(on.data?.setWorkspaceModule.module).toEqual({
      id: "partners",
      enabled: true,
      available: true,
    });
    expect(
      (await list()).data?.workspaceModules.find((m) => m.id === "partners")
        ?.enabled,
    ).toBe(true);

    const off = await set("partners", false);
    expect(off.data?.setWorkspaceModule.module.enabled).toBe(false);
  });

  test("a core module cannot be turned off", async () => {
    const result = await set("people", false);
    expect(result.errors?.[0]?.message).toBe("People is always on");
    expect(code(result)).toBe("MODULE_ALWAYS_ON");
  });

  test("an unknown module is refused", async () => {
    expect(code(await set("nope", true))).toBe("NOT_FOUND");
  });

  test("a plan without partner programs refuses Partners", async () => {
    useAether();
    answer(ORG, { tier: "free", max_partner_programs: 0 });

    const partners = (await list()).data?.workspaceModules.find(
      (m) => m.id === "partners",
    );
    expect(partners?.available).toBe(false);
    expect(partners?.unavailableReason).toBe("plan");

    const result = await set("partners", true);
    expect(code(result)).toBe("PLAN_LIMIT_REACHED");
    expect(result.errors?.[0]?.message).toContain("paid plan");
  });

  test("the generated settings mutations cannot write the enabled modules", async () => {
    const result = await asOwner().execute(
      /* GraphQL */ `
        mutation ($input: CreateOrganizationSettingInput!) {
          createOrganizationSetting(input: $input) { organizationSetting { rowId } }
        }
      `,
      {
        input: {
          organizationSetting: {
            organizationId: ORG,
            enabledModules: ["partners"],
          },
        },
      },
    );
    expect(result.errors).toBeDefined();
  });
});
