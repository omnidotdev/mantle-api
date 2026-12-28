/**
 * Environment variables.
 */
const { NODE_ENV } = process.env;

export const {
  PORT = 4000,
  DATABASE_URL,
  CORS_ALLOWED_ORIGINS,
  AUTH_JWKS_URL,
  // Gatekeeper userinfo, for the caller's workspace roles (access tokens carry
  // workspace ids only). Defaults to /oauth2/userinfo on the JWKS host
  AUTH_USERINFO_URL,
  // Accepted access token audience(s), comma-separated: the API resource the
  // identity provider mints Mantle's tokens for (Omni: the Mantle API URL).
  // Unset accepts a token minted for any audience the provider signs
  AUTH_AUDIENCE,
  // Expected access token issuer. Unset accepts any issuer the JWKS signs for
  AUTH_ISSUER,
  // Unset uses the armor plugin default sized to the app's largest query
  GRAPHQL_MAX_COMPLEXITY_COST,
  UNLEASH_SERVER_API_URL,
  UNLEASH_SERVER_API_TOKEN,
  VORTEX_API_URL,
  VORTEX_API_KEY,
  SERVICE_KEY,
  // Billing/entitlements (Aether). Optional: when unset (self-hosting) no plan
  // limits apply
  BILLING_BASE_URL,
  // Service API key Aether requires on entitlement reads
  BILLING_SERVICE_API_KEY,
  // Comma-separated organization IDs exempt from plan limits (e.g. Omni's own)
  BILLING_BYPASS_ORG_IDS,
  // Authorization (Warden PDP). Optional: when unset Warden is not consulted
  // and the verified JWT organization claims are the only gate
  AUTHZ_API_URL,
  // Service key Warden requires on every /check call (X-Service-Key)
  AUTHZ_SERVICE_KEY,
  // Shared secret Vortex signs Gatekeeper identity events (workspace deletion)
  // with, for POST /webhooks/idp
  IDP_WEBHOOK_SECRET,
  // Shared secret Vortex signs Herald events with (opt-outs from Mantle-backed
  // audiences), for POST /webhooks/herald-events
  HERALD_EVENTS_WEBHOOK_SECRET,
  // Shared secret Vortex signs Keystone events with (site form messages), for
  // POST /webhooks/keystone-events
  KEYSTONE_EVENTS_WEBHOOK_SECRET,
  // Keystone's API, read for a site form sender's details and message (in
  // cluster in production)
  KEYSTONE_API_URL = "https://api.keystone.omni.dev",
  // Key Mantle presents to Keystone to read a site form submission
  KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY,
  // Key Keystone presents to connect a partner's site to a brand's picks
  // (/internal/keystone). Unset refuses every call
  KEYSTONE_PARTNER_CONNECT_KEY,
  // Audience of the access tokens Keystone's signed-in people carry
  KEYSTONE_TOKEN_AUDIENCE = "https://api.keystone.omni.dev",
  // Herald (Omni email) API, for workspaces that send email campaigns
  HERALD_API_URL = "https://api.herald.omni.dev",
  // This API's public URL, where Herald delivers campaign events. Defaults to
  // the token audience, which on Omni is the API URL
  API_PUBLIC_URL = process.env.AUTH_AUDIENCE,
  // Server secret workspace API keys are hashed with (HMAC-SHA256), so stored
  // hashes are useless without it. Unset disables API keys
  API_KEY_PEPPER,
  // Partner dashboards served on each company's own address, comma-separated
  // `host=programId` pairs, e.g. partners.example.com=<uuid>. Unset serves none
  PARTNER_PORTALS,
  // Bearer key the edge reads the dashboards' hosts with
  // (GET /internal/partner-portals)
  PARTNER_PORTALS_SOURCE_KEY,
  // Public OAuth client id the dashboards sign partners in with, at the
  // identity provider AUTH_JWKS_URL names. Unset signs them in with an emailed
  // code instead
  PARTNER_SIGN_IN_CLIENT_ID,
  // Variant print files bucket (TEMPORARY until Foundry, see lib/printFiles),
  // injected from the mantle-print-files FractalObjectStorage. Unset disables
  // variant print files
  PRINT_FILES_S3_ENDPOINT,
  PRINT_FILES_S3_BUCKET,
  PRINT_FILES_S3_ACCESS_KEY_ID,
  PRINT_FILES_S3_SECRET_ACCESS_KEY,
  PRINT_FILES_S3_REGION,
  // Signet (Omni e-signature), for sending a partner their agreement and a
  // W-9 in one signing request. Unset disables Send onboarding
  SIGNET_API_URL,
  // Signet's web app, where a signed document opens (for the tax form link)
  SIGNET_APP_URL,
  // Mantle's integration key in Signet (SIGNET_INTEGRATION_KEYS there)
  SIGNET_INTEGRATION_KEY,
  // Shared secret Vortex signs Signet document events with, for
  // POST /webhooks/signet
  SIGNET_EVENTS_WEBHOOK_SECRET,
  // The workspace that runs Omni's own partner program: customers referred
  // through its partners' links, and their paid Omni invoices, credit its
  // partners. Unset turns subscription referrals off
  OMNI_PARTNERS_ORGANIZATION_ID,
  // Shared secret Vortex signs referral and invoice events with
  // (gatekeeper.user.referred, aether.invoice.paid|refunded), for
  // POST /webhooks/omni-partners
  OMNI_PARTNERS_WEBHOOK_SECRET,
  // Shared secret Vortex signs Halo order events with (halo.order.confirmed,
  // halo.order.cancelled, halo.payment.refunded), for
  // POST /webhooks/halo-partners. Unset turns Halo partner orders off
  HALO_PARTNERS_WEBHOOK_SECRET,
} = process.env;

/**
 * Self-host with a non-Omni OpenID Connect provider: give a caller whose token
 * carries no workspace claims a personal workspace ("true" to enable)
 */
export const personalWorkspaceFallback =
  process.env.PERSONAL_WORKSPACE_FALLBACK === "true";

/**
 * Stop the in-process channel order sync ("true" to disable), e.g. while
 * another deployment pulls the same shop's orders
 */
export const CHANNEL_ORDER_SYNC_DISABLED =
  process.env.CHANNEL_ORDER_SYNC_DISABLED === "true";

export const isDevEnv = NODE_ENV === "development",
  isProdEnv = NODE_ENV === "production";

// TLS certificate verification stays on outside development. A local stack
// with self-signed certificates opts out explicitly with
// NODE_TLS_REJECT_UNAUTHORIZED=0 in .env.local; production never honors it
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
  if (isDevEnv) {
    console.warn(
      "NODE_TLS_REJECT_UNAUTHORIZED=0, TLS certificate verification disabled (development only)",
    );
  } else {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    console.warn(
      "NODE_TLS_REJECT_UNAUTHORIZED=0 ignored outside development, TLS certificate verification stays on",
    );
  }
}

// Startup warnings for optional integrations
if (AUTH_JWKS_URL && !AUTH_AUDIENCE)
  console.warn(
    "AUTH_AUDIENCE not set, access tokens minted for any audience are accepted (set it to this API's resource)",
  );
if (!BILLING_BASE_URL)
  console.warn(
    "BILLING_BASE_URL not set, billing disabled (no plan limits apply)",
  );
if (BILLING_BASE_URL && !BILLING_SERVICE_API_KEY)
  console.warn(
    "BILLING_SERVICE_API_KEY not set, entitlement reads will be rejected and fall back to the last known plan (or no limits)",
  );
if (!AUTHZ_API_URL)
  console.warn(
    "AUTHZ_API_URL not set, Warden role checks disabled (JWT workspace claims only)",
  );
if (AUTHZ_API_URL && !AUTHZ_SERVICE_KEY)
  console.warn(
    "AUTHZ_SERVICE_KEY not set, Warden checks will be rejected and fall back to JWT workspace claims",
  );
if (AUTHZ_API_URL && process.env.WARDEN_ENFORCE !== "true")
  console.warn(
    "WARDEN_ENFORCE not set, Warden runs in shadow mode (denials logged, not enforced)",
  );
if (!VORTEX_API_URL)
  console.warn("VORTEX_API_URL not set, event streaming disabled");
if (!IDP_WEBHOOK_SECRET)
  console.warn(
    "IDP_WEBHOOK_SECRET not set, deleting a deleted workspace's data disabled",
  );
if (!HERALD_EVENTS_WEBHOOK_SECRET)
  console.warn(
    "HERALD_EVENTS_WEBHOOK_SECRET not set, Herald unsubscribes do not withdraw email consent",
  );
if (!KEYSTONE_EVENTS_WEBHOOK_SECRET)
  console.warn(
    "KEYSTONE_EVENTS_WEBHOOK_SECRET not set, Keystone form senders are not added to people",
  );
if (!KEYSTONE_PARTNER_CONNECT_KEY)
  console.warn(
    "KEYSTONE_PARTNER_CONNECT_KEY not set, connecting Keystone sites to partner programs disabled",
  );
if (!KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY)
  console.warn(
    "KEYSTONE_FORM_SUBMISSIONS_SERVICE_KEY not set, Keystone form senders are not added to people and their messages are not shown",
  );
if (!SIGNET_API_URL)
  console.warn(
    "SIGNET_API_URL not set, partner onboarding through Signet disabled",
  );
if (!SIGNET_INTEGRATION_KEY)
  console.warn(
    "SIGNET_INTEGRATION_KEY not set, partner onboarding through Signet disabled",
  );
if (!SIGNET_APP_URL)
  console.warn("SIGNET_APP_URL not set, links to signed tax forms disabled");
if (!SIGNET_EVENTS_WEBHOOK_SECRET)
  console.warn(
    "SIGNET_EVENTS_WEBHOOK_SECRET not set, signed partner onboarding is not recorded",
  );
if (!OMNI_PARTNERS_ORGANIZATION_ID)
  console.warn(
    "OMNI_PARTNERS_ORGANIZATION_ID not set, Omni subscription referrals disabled",
  );
else if (!OMNI_PARTNERS_WEBHOOK_SECRET)
  console.warn(
    "OMNI_PARTNERS_WEBHOOK_SECRET not set, Omni subscription referrals are not recorded",
  );
if (!HALO_PARTNERS_WEBHOOK_SECRET)
  console.warn(
    "HALO_PARTNERS_WEBHOOK_SECRET not set, partner codes used on Halo orders are not credited",
  );
if (!PARTNER_PORTALS)
  console.warn("PARTNER_PORTALS not set, partner dashboards disabled");
else if (!PARTNER_SIGN_IN_CLIENT_ID)
  console.warn(
    "PARTNER_SIGN_IN_CLIENT_ID not set, partners sign in to their dashboard with an emailed code",
  );

if (!API_KEY_PEPPER)
  console.warn("API_KEY_PEPPER not set, Mantle API keys disabled");
if (!PRINT_FILES_S3_ENDPOINT)
  console.warn("PRINT_FILES_S3_ENDPOINT not set, variant print files disabled");
else if (
  !PRINT_FILES_S3_BUCKET ||
  !PRINT_FILES_S3_ACCESS_KEY_ID ||
  !PRINT_FILES_S3_SECRET_ACCESS_KEY
)
  console.warn(
    "PRINT_FILES_S3_BUCKET, PRINT_FILES_S3_ACCESS_KEY_ID or PRINT_FILES_S3_SECRET_ACCESS_KEY not set, variant print files disabled",
  );
if (!process.env.ETSY_API_KEY)
  console.warn("ETSY_API_KEY not set, Etsy channel order sync disabled");
else if (CHANNEL_ORDER_SYNC_DISABLED)
  console.warn("CHANNEL_ORDER_SYNC_DISABLED=true, channel order sync disabled");
if (!UNLEASH_SERVER_API_URL)
  console.warn("UNLEASH_SERVER_API_URL not set, feature flags disabled");
if (personalWorkspaceFallback)
  console.warn(
    "PERSONAL_WORKSPACE_FALLBACK enabled, callers without workspace claims get a personal workspace",
  );
