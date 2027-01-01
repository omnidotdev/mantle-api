import { PgSimplifyInflectionPreset } from "@graphile/simplify-inflection";
import { makePgService } from "postgraphile/adaptors/pg";
import { PostGraphileAmberPreset } from "postgraphile/presets/amber";
import { PostGraphileConnectionFilterPreset } from "postgraphile-plugin-connection-filter";

import ApiKeysPlugin from "lib/graphql/plugins/apiKeys.plugin";
import ApplyInvoiceCreditPlugin from "lib/graphql/plugins/applyInvoiceCredit.plugin";
import {
  ModuleGatePlugin,
  OrgMutationGuardPlugin,
  OrganizationScopeNestedPlugin,
  OrganizationScopePlugin,
  PlanLimitsPlugin,
  RemoveQueryNodePlugin,
  ShippingAddressGuardPlugin,
} from "lib/graphql/plugins/authorization";
import ChannelOrdersPlugin from "lib/graphql/plugins/channelOrders.plugin";
import ConvertQuoteToInvoicePlugin from "lib/graphql/plugins/convertQuoteToInvoice.plugin";
import CustomFieldsPlugin from "lib/graphql/plugins/customFields.plugin";
import EmailCampaignsPlugin from "lib/graphql/plugins/emailCampaigns.plugin";
import EmailConsentStampPlugin from "lib/graphql/plugins/emailConsentStamp.plugin";
import { EventEmissionPlugin } from "lib/graphql/plugins/events";
import GenerateDocumentNumberPlugin from "lib/graphql/plugins/generateDocumentNumber.plugin";
import HeraldEmailActivityPlugin from "lib/graphql/plugins/heraldEmailActivity.plugin";
import HeraldOutreachPlugin from "lib/graphql/plugins/heraldOutreach.plugin";
import HideInternalDataPlugin from "lib/graphql/plugins/hideInternalData.plugin";
import InventoryAdjustmentPlugin from "lib/graphql/plugins/inventoryAdjustment.plugin";
import InvoicePdfPlugin from "lib/graphql/plugins/invoicePdf.plugin";
import IssueCreditPlugin from "lib/graphql/plugins/issueCredit.plugin";
import KeystoneFormMessagePlugin from "lib/graphql/plugins/keystoneFormMessage.plugin";
import ListingTemplatesPlugin from "lib/graphql/plugins/listingTemplates.plugin";
import PartnerApplicationsPlugin from "lib/graphql/plugins/partnerApplications.plugin";
import PartnerDashboardPlugin from "lib/graphql/plugins/partnerDashboard.plugin";
import PartnerDispatchPlugin from "lib/graphql/plugins/partnerDispatch.plugin";
import PartnerFeedPlugin from "lib/graphql/plugins/partnerFeed.plugin";
import PartnerInvitesPlugin from "lib/graphql/plugins/partnerInvites.plugin";
import PartnerLifecyclePlugin from "lib/graphql/plugins/partnerLifecycle.plugin";
import PartnerOnboardingPlugin from "lib/graphql/plugins/partnerOnboarding.plugin";
import PartnerProspectsPlugin from "lib/graphql/plugins/partnerProspects.plugin";
import PartnersPlugin from "lib/graphql/plugins/partners.plugin";
import RecomputeInvoiceTotalsPlugin from "lib/graphql/plugins/recomputeInvoiceTotals.plugin";
import RecordOverpaymentCreditPlugin from "lib/graphql/plugins/recordOverpaymentCredit.plugin";
import ReleaseConvertedQuotePlugin from "lib/graphql/plugins/releaseConvertedQuote.plugin";
import ValidatePaymentLinkPlugin from "lib/graphql/plugins/validatePaymentLink.plugin";
import ValidateTimeZonePlugin from "lib/graphql/plugins/validateTimeZone.plugin";
import VariantPrintFileTagsPlugin from "lib/graphql/plugins/variantPrintFiles.plugin";
import WorkspaceModulesPlugin from "lib/graphql/plugins/workspaceModules.plugin";
import WorkspacePlanPlugin from "lib/graphql/plugins/workspacePlan.plugin";
import { DATABASE_URL, isDevEnv } from "./env.config";

/**
 * Graphile preset for Mantle.
 */
const graphilePreset: GraphileConfig.Preset = {
  extends: [
    PostGraphileAmberPreset,
    PgSimplifyInflectionPreset,
    PostGraphileConnectionFilterPreset,
  ],
  pgServices: [makePgService({ connectionString: DATABASE_URL })],
  grafast: { explain: isDevEnv },
  plugins: [
    HideInternalDataPlugin,
    // TEMPORARY until Foundry (variant print files)
    VariantPrintFileTagsPlugin,
    OrganizationScopePlugin,
    OrganizationScopeNestedPlugin,
    RemoveQueryNodePlugin,
    ShippingAddressGuardPlugin,
    OrgMutationGuardPlugin,
    ModuleGatePlugin,
    PlanLimitsPlugin,
    PartnerLifecyclePlugin,
    ValidatePaymentLinkPlugin,
    ValidateTimeZonePlugin,
    CustomFieldsPlugin,
    EmailConsentStampPlugin,
    EmailCampaignsPlugin,
    HeraldEmailActivityPlugin,
    KeystoneFormMessagePlugin,
    HeraldOutreachPlugin,
    ApiKeysPlugin,
    GenerateDocumentNumberPlugin,
    InvoicePdfPlugin,
    ListingTemplatesPlugin,
    InventoryAdjustmentPlugin,
    RecomputeInvoiceTotalsPlugin,
    ReleaseConvertedQuotePlugin,
    RecordOverpaymentCreditPlugin,
    ApplyInvoiceCreditPlugin,
    IssueCreditPlugin,
    ConvertQuoteToInvoicePlugin,
    ChannelOrdersPlugin,
    WorkspacePlanPlugin,
    WorkspaceModulesPlugin,
    PartnersPlugin,
    PartnerOnboardingPlugin,
    PartnerApplicationsPlugin,
    PartnerInvitesPlugin,
    PartnerDashboardPlugin,
    PartnerDispatchPlugin,
    PartnerProspectsPlugin,
    PartnerFeedPlugin,
    // Last, so it wraps every other mutation plugin: events are emitted only
    // after all of their side effects succeed, with the final row state
    EventEmissionPlugin,
  ],
  schema: {
    // Relay node-id update/delete variants have no rowId for the mutation
    // guard to resolve; only the primary-key variants are exposed
    defaultBehavior:
      "+manyRelation:resource:connection -nodeId:resource:update -nodeId:resource:delete",
  },
};

export default graphilePreset;
