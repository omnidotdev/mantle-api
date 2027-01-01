import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import {
  assertSchemaSurface,
  findTableReadFields,
  listRootFields,
  loadSchema,
} from "@omnidotdev/providers/graphql-surface";

import { ORG_SCOPED_QUERY_FIELDS } from "lib/graphql/plugins/authorization/OrganizationScope.plugin";

import type { SchemaSurfacePolicy } from "@omnidotdev/providers/graphql-surface";

/**
 * Reviewed GraphQL surface.
 *
 * Table reads are filtered by OrganizationScopePlugin (root) and
 * OrganizationScopeNestedPlugin (relations). Every generated create, update and
 * delete goes through OrgMutationGuardPlugin, matched by the generated-mutation
 * scope: the caller must belong to the row's workspace, to the workspace it
 * creates into, and every row it references must be in that same workspace
 * (a record's workspace is set once). The Relay node-id
 * variants and root `node` are removed. A new root field fails here until it
 * is reviewed
 */
const schema = loadSchema(
  join(import.meta.dir, "../../generated/graphql/schema.graphql"),
);
const { Query, Mutation } = listRootFields(schema);

const POLICY: SchemaSurfacePolicy = {
  Query: {
    ...Object.fromEntries(
      Query.filter((field) => ORG_SCOPED_QUERY_FIELDS.has(field)).map(
        (field) => [field, "caller's workspaces via OrganizationScopePlugin"],
      ),
    ),
    id: "Relay node id of the root query (no data)",
    mantleCallingCode: "pure function over its arguments (no data)",
    mantleRegionFromCountry: "pure function over its arguments (no data)",
    mantleNormalizePhone: "pure function over its arguments (no data)",
    defaultPartnerWelcome: "Mantle's built-in welcome template (no data)",
    invoiceHtml: "invoice's workspace membership (invoicePdf plugin)",
    workspacePlan: "member of the workspace (assertWorkspaceAccess)",
    workspaceModules: "member of the workspace (assertWorkspaceAccess)",
    partnerStatements:
      "member of the workspace (assertWorkspaceAccess); readable with Partners off",
    partnerCodeAlerts:
      "member of the workspace (assertWorkspaceAccess); readable with Partners off",
    partnerImportStatus:
      "member of the workspace (assertWorkspaceAccess); readable with Partners off",
    emailSending: "member of the workspace (assertWorkspaceAccess)",
    heraldEmailActivity:
      "member of the workspace (assertWorkspaceAccess); read from Herald with that workspace's key",
    partnerFeed:
      "a partner's site key reads its own partner only; else member of the partner's workspace (assertWorkspaceAccess)",
    partnerGuide:
      "member of the partner's workspace (assertWorkspaceAccess), with Partners on",
    keystoneFormMessage:
      "member of the workspace (assertWorkspaceAccess); the activity must be the workspace's, read live from Keystone scoped to that workspace",
  },
  Mutation: {
    ...Object.fromEntries(
      Mutation.filter((field) => /^(create|update|delete)[A-Z]/.test(field)).map(
        (field) => [field, "workspace membership via OrgMutationGuardPlugin"],
      ),
    ),
    reviewPartnerCodeRequest:
      "owner or admin of the request's workspace (assertWorkspaceAdmin), with Partners on",
    issueCredit: "member of the credited workspace (assertWorkspaceAccess)",
    connectHerald: "owner or admin of the workspace (assertWorkspaceAdmin)",
    linkHeraldContacts: "owner or admin of the workspace (assertWorkspaceAdmin)",
    createApiKey: "owner or admin of the workspace (assertWorkspaceAdmin)",
    revokeApiKey: "owner or admin of the key's workspace (assertWorkspaceAdmin)",
    createPartnerSiteKey:
      "owner or admin of the partner's workspace (assertWorkspaceAdmin), Partners on",
    startHeraldEmail:
      "member of the workspace (assertWorkspaceAccess); the view must be one of its contact views",
    applyInvoiceCredit: "member of the invoice's workspace",
    generateDocumentNumber: "member of the workspace",
    convertQuoteToInvoice:
      "member of the quote's workspace (assertWorkspaceAccess), monthly invoice limit",
    markOrderShipped:
      "trusted service, or owner or admin of the order's workspace (assertWorkspaceAdmin)",
    createManualOrder:
      "trusted service, or owner or admin of the target workspace (assertWorkspaceAdmin); SKUs resolve only within it",
    cancelManualOrder:
      "trusted service, or owner or admin of the order's workspace (assertWorkspaceAdmin)",
    setWorkspaceModule:
      "owner or admin of the workspace (assertWorkspaceAdmin)",
    importEtsyPartnerOrders:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    resolvePartnerConversion:
      "owner or admin of the conversion's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    approvePartnerCommissions:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    recordPartnerPayout:
      "owner or admin of the partner's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    voidPartnerPayout:
      "owner or admin of the payout's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    reversePartnerCommission:
      "owner or admin of the commission's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    setCommissionRule:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    cancelCommissionRuleChange:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    resendPartnerStatement:
      "owner or admin of the payout's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    sendPartnerOnboarding:
      "owner or admin of the partner's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled), signed in as a person (Signet sends on their behalf)",
    submitPartnerApplication:
      "a workspace API key with partners:apply (its own workspace), or a trusted service or owner or admin of the workspace (assertWorkspaceAdmin); answers only that it was received",
    invitePartner:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled); sends nothing",
    approvePartnerApplication:
      "owner or admin of the application's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
    dispatchPartner:
      "owner or admin of the partner's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled), signed in as a person (Signet and the welcome send on their behalf)",
    confirmEtsyCoupon:
      "owner or admin of the code's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled); sending a held dispatch needs a signed-in person",
    preparePartnerInvite:
      "owner or admin of the workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled); readies a Herald template and audience, sends nothing",
    declinePartnerApplication:
      "owner or admin of the application's workspace (assertWorkspaceAdmin), Partners on (assertModuleEnabled)",
  },
};

describe("GraphQL schema surface", () => {
  test("matches the reviewed policy", () => {
    assertSchemaSurface(schema, POLICY);
  });

  test("every table read is workspace scoped", () => {
    const reads = findTableReadFields(schema);
    expect(reads.length).toBeGreaterThan(0);
    for (const field of reads) expect(ORG_SCOPED_QUERY_FIELDS).toContain(field);
  });

  test("no node-id write variants or root node lookup", () => {
    expect(Query).not.toContain("node");
    expect(Mutation.filter((field) => field.endsWith("ById"))).toEqual([]);
  });
});
