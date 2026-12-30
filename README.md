# 🌋 Mantle API

GraphQL API for [Mantle](https://mantle.omni.dev), the Omni business operations suite. Built with [Elysia](https://elysiajs.com), [PostGraphile](https://postgraphile.org), and [Drizzle](https://orm.drizzle.team).

Product documentation lives at [docs.omni.dev](https://docs.omni.dev/products/mantle). To run the whole stack (database, API, and app) together, see the [Mantle metarepo](https://github.com/omnidotdev/mantle-stack).

## Prerequisites

- [Bun](https://bun.sh)
- [PostgreSQL](https://www.postgresql.org) (or [Docker](https://www.docker.com) to run it in a container)
- [mkcert](https://github.com/FiloSottile/mkcert), for the local TLS certificate the dev server serves over HTTPS

## Local Development

1. Copy the environment template and fill in the values:

   ```sh
   cp .env.local.template .env.local
   ```

   `DATABASE_URL` is required. `AUTH_JWKS_URL` points at the identity provider's JWKS endpoint; without it, every request is anonymous. Set `AUTH_AUDIENCE` to the resource the provider mints this API's tokens for, so a token minted for another API is refused. Optional integrations (billing, events, feature flags, workspace deletion, API keys, variant print files, Etsy order sync, partner onboarding through Signet) log a warning on boot and stay disabled when their variables are unset.

2. Generate the local TLS certificate (`key.pem` and `cert.pem` in the repository root):

   ```sh
   mkcert -key-file key.pem -cert-file cert.pem localhost
   ```

3. Install dependencies, create the database, and run migrations:

   ```sh
   bun install
   bun db:setup
   bun db:migrate
   ```

4. Start the dev server (or run `tilt up`):

   ```sh
   bun dev
   ```

The API serves GraphQL at `https://localhost:4000/graphql`.

## Modules

Mantle's modules are listed in `src/lib/modules/registry.ts`. Core modules (People, Invoices, Quotes & Contracts, Inventory, Campaigns) are always on. Optional modules (Partners) start off, and each workspace turns them on for itself.

- `workspaceModules(organizationId)` lists every module for any member of the workspace: whether it is on (`enabled`), whether the workspace can turn it on (`available`), and why not (`unavailableReason`: `plan` or `dependency`)
- `setWorkspaceModule(input: { organizationId, moduleId, enabled })` turns an optional module on or off, for workspace owners and admins only. It refuses core modules, modules the workspace's plan does not include, and modules whose dependencies are off

A module is included in a plan unless its plan limit is 0 (Partners: `max_partner_programs`). With billing not configured (self-hosting), every module is available. Turning a module off refuses new writes to its data and keeps everything it already has; reads stay open. The list of modules a workspace turned on is stored in `organization_settings.enabled_modules`, which only `setWorkspaceModule` writes.

### Partners

The Partners module (`partners`, off until a workspace turns it on) runs a creator partner program: partners earn commission on the sales their referral codes bring.

- `partnerPrograms`: a program's terms (status, currency, hold days, minimum payout, Etsy shop, buyer discount percent, agreement, `recurringMonths` for subscription referrals, and `linkSite`, the site partners link to with `?ref=<code>`). Owners and admins only
- `commissionRules`: how commission is figured, as a fixed `rate` (a fraction, `0.1500` for 15%) or `levels` (`[{ "from": 0, "rate": 0.1 }, ...]`, by approved sales in dollars). Each program has one default rule; a partner's own rule overrides it. Owners and admins only
- `partners`: a contact (person and/or company) in a program, with status (`applied`, `approved`, `paused`, `removed`), start and end dates, payout method label, tax form status and their own buyer ids. Any member
- `referralCodes`: a partner's codes, uppercase letters and digits (up to 20), unique in the workspace. Any member
- `partnerGuide(partnerId)`: a partner's guide as a PDF, made from their live code, rate and the program's `guide*` settings (site, color, PNG logo, example pages, notes, posting rules), plus their dashboard address. Any member
- `partnerCodeRequests`: codes partners asked for on their dashboard. `reviewPartnerCodeRequest` approves one (added beside the old code, which keeps earning) or declines it. Owners and admins

Partner dashboards: `PARTNER_PORTALS` maps a host to a program (`partners.example.com=<program id>`). That host serves only the partner's sign-in (their Omni account, on the email the program has for them; needs `PARTNER_SIGN_IN_CLIENT_ID`), sales, payments, agreement, link builder and guide PDF; no other API route answers there. The mapping lives in the environment, so no workspace can claim an address.

A partner's program, and a code's partner and value, are set once; switch a code off and add a new one instead. A contact who is a partner cannot be deleted. `partner.levelSales` (the highest approved sales the partner reached, which sets their level) is kept by the server only. Plan limits: `max_partner_programs` counts every program, `max_partners` counts partners who are not removed (re-activating a removed partner counts too). Creating, updating or deleting a partner emits `mantle.partner.created|updated|deleted`.

The money ledger is read-only over the generated CRUD and written only by the Partners mutations below, one workspace at a time (a transaction-scoped advisory lock):

- `conversions`: one sale attributed to a partner (an Etsy order that used their code, `channel: etsy`, `source: csv`, `attribution: code`; or a referred customer's paid Omni invoice, `channel: omni`, `source: event`, `attribution: link`): the code, Etsy order id, sale date, base (item total after the coupon, no shipping or tax), and `state`: `counted`, `review` (held, with `reviewReason`: `adjusted`, `cancelled`, `refunded`, `self_referral` or `currency`) or `excluded`. Its `facts` keep only order value, discount, order total and adjusted total; buyer names, emails, addresses and buyer ids are never stored
- `commissions`: what a counted conversion earns: `amount`, `rate`, `status` (`pending`, `approved`, `paid`, `reversed`), `holdUntil` (sale date plus the program's hold days), `payoutId` and `reversalReason`. Only pending commissions are re-rated; approved and paid ones keep their rate and amount
- `payouts`: payments made to a partner outside Mantle: `amount`, `paidOn`, `method`, `reference`, `note`, who recorded it, `disclosureChecked`, and `voidedAt`/`voidReason` once voided

`importEtsyPartnerOrders(input: { organizationId, programId, files, dryRun })` (owners and admins, Partners on) reads Etsy Orders exports (CSV text, at most 10 MB in total, parsed in memory and never kept). An order attributes when its coupon code is an active code of a partner in the program and its sale date is within the partner's dates; codes that are no partner's (shop-wide promos) are reported as unmatched and not stored, and other programs' partner codes are skipped. An order is held for review when Etsy's adjusted total differs from its total, when the order synced from Etsy (`channel_order`, same receipt id) is cancelled or refunded, when the buyer is one of the partner's own buyer ids, or when its currency is not the program's. Every partner's pending commissions are then re-rated by the program's rule (a partner's own rule in the same program overrides it): a flat rate, or levels by approved sales, never below the partner's `levelSales`. `dryRun: true` returns the same preview and changes nothing. Importing the same orders again changes nothing. A program without a commission rule records conversions without commissions and says so (`missingCommissionRule`).

`resolvePartnerConversion(input: { conversionId, decision: COUNT | EXCLUDE, baseAmount, note })` (owners and admins, Partners on) decides a conversion: `COUNT` counts it (optionally with a corrected base; required for an order in another currency) and reopens a reversed commission that was never paid; `EXCLUDE` reverses its commission. Both record who decided and when, and re-rate the partner. An exclusion always stands: a later export only refreshes the order's facts. A count stands until Etsy's facts for the order change. Commission changes emit `mantle.commission.created` and `mantle.commission.reversed` (no buyer data) after the change commits.

`approvePartnerCommissions(input: { organizationId, programId, asOf })` (owners and admins, Partners on) approves every pending commission whose hold has ended as of `asOf` (UTC, today when omitted), in sale order. Each takes the rate of the level its partner reached by the sales approved before it, never below `levelSales`, and keeps it from then on; `levelSales` then rises to the partner's approved and paid sales and never drops, even when a sale is later reversed. Remaining pending commissions are re-rated at the level reached. Approving again approves nothing new. Emits `mantle.commission.approved` per commission.

`partnerStatements(organizationId, programId, asOf)` (any member, also with Partners off) returns each partner's `lifetimeSales` (every counted sale), `levelSales`, `currentRate`, `earned` (approved and paid commissions), `paid` (payouts not voided), `owed` (earned less paid), `payNow` (owed reaches the program's minimum payout), `pendingCount`, `pendingAmount`, `dueCount` (pending past their hold, waiting to be approved), `reviewCount` and `conversionCount` (counted).

`recordPartnerPayout(input: { partnerId, paidOn, method, reference, note, amount, disclosureChecked })` (owners and admins, Partners on) records a payment made outside Mantle. It is refused until the partner's `taxFormStatus` is `received` and `disclosureChecked` is true (their recent posts say they earn from their code), and when nothing is owed. Without `amount` it pays the whole amount owed, which must reach the program's minimum (a smaller balance carries over); an amount entered by hand may be smaller, never more than owed. Approved commissions are marked paid oldest first while they fit in the payment (plus any earlier payment not matched to a commission), emitting `mantle.commission.paid`. `voidPartnerPayout(input: { payoutId, reason })` voids one recorded by mistake and returns its commissions to approved; voiding again changes nothing.

`reversePartnerCommission(input: { commissionId, reason: FRAUD | OTHER, note })` (owners and admins, Partners on) reverses a pending, approved or paid commission by hand and excludes its conversion. Reversing a paid commission lowers `owed`, below zero if need be, and the next payout nets it. Emits `mantle.commission.reversed`.

`sendPartnerOnboarding(input: { partnerId, agreement })` (owners and admins signed in as themselves, Partners on) asks Signet (Omni e-signature) to email the partner one signing request: the program's agreement followed by Signet's built-in W-9, with a one-time email code before signing. The request is signed in order: the partner signs the agreement and the W-9 first, then the person who sent it countersigns the agreement (never the W-9) on a line labeled with the workspace's company name, e.g. "MatterForge LLC, by Jane Doe". Signet emails them their signing link when it is their turn. `agreement` is the agreement as the partner page shows it; without it the program's `terms` are filled in with the partner's name, code, start date, payout method and discount. It is refused when the partner already signed, has a request out, was removed or has no email, when the program has no agreement, and when the agreement still has blanks such as `[CODE]`. Signet sends on behalf of the person who asked (their Gatekeeper user id and email) and checks that they belong to the workspace. The partner gets `onboardingDocumentId` and `onboardingSentOn`, and `taxFormStatus` becomes `requested` unless already `received`. The agreement sent is kept on the partner exactly as Signet received it: `agreementText`, its hex `agreementSha256`, `agreementVersion` (the rest of a line reading `Version ...` in it, else null) and `agreementSentAt`, so the partner page shows what they signed even after the program's terms change. Each send carries an `idempotency-key` that is kept until Signet confirms it: a send that timed out or failed in transit is retried with the same key and the same agreement, so Signet answers with the document it may already have created instead of emailing a second request. Nothing sends a request but this mutation: no migration, scheduler or webhook does.

`POST /webhooks/signet` takes Signet's document events from Vortex (HMAC-signed `x-vortex-signature`, refused without `SIGNET_EVENTS_WEBHOOK_SECRET`). `signet.signature.completed` for a partner's onboarding document in the same workspace sets `onboardingPartnerSignedOn`: the partner finished, and it waits for the countersignature (`onboardingSignUrl` is then the owner's signing page in Signet, `SIGNET_APP_URL/documents/<id>/sign`). `signet.document.completed`, once both have signed, sets `agreementSignedOn` and `taxFormReceivedOn` to the completion day, `taxFormStatus` to `received` and `taxFormUrl` to the signed document in Signet (`SIGNET_APP_URL/documents/<id>`, which only workspace members can open). The W-9 is only recorded as on file at completion, since until then the request can still be voided or declined. `signet.document.voided` for an unsigned request clears it (including a countersignature it was waiting for), and a W-9 only requested goes back to `missing`. All are safe to receive twice and send nothing. A voided request also clears the agreement kept with it. No value from the W-9, such as a TIN, is ever stored in Mantle. Send onboarding needs `SIGNET_API_URL` and `SIGNET_INTEGRATION_KEY`.

Vortex gives up on an event after a short while, so every hour the partner scheduler also reconciles each onboarding request still out with Signet (`GET /api/integrations/documents/:id`, read with the integration key alone) and records what it missed through the same updates as the webhook, logging a warning for each partner it changes. A send Signet never confirmed is found by its idempotency key (`GET /api/integrations/idempotency-keys/:key`) and tracked, or freed once Signet shows it voided or has not seen it for 24 hours. When Signet cannot be reached it tries again the next hour, and it never sends anything.

#### Omni subscription referrals

Omni's own partner program runs in one workspace, named by `OMNI_PARTNERS_ORGANIZATION_ID`. `POST /webhooks/omni-partners` takes these events from Vortex (HMAC-signed `x-vortex-signature`, refused without `OMNI_PARTNERS_WEBHOOK_SECRET` or the workspace):

- `gatekeeper.user.referred` (`{ userId, code, emailSha256, referredAt }`) records a `referral`: the user who signed up through a partner's `?ref=<code>` link, matched case-insensitively against the workspace's referral codes. Of the user's recent codes (`codes`, newest first), the latest partner link counts: the newest code a partner holds is recorded, even when it is switched off. A code no partner holds (a tag another site adds) is skipped, and when none is known nothing is kept. A known code is recorded with its partner, earning nothing (`uncreditedReason`) when the email hash matches one of the partner's own emails (`self_referral`), the code is switched off (`code_inactive`), the partner is paused (`partner_paused`), or they were not an approved partner that day (`partner_inactive`). One referral per user: the first stands. Only a hash of the email is kept, and it is hidden from GraphQL. `referrals` is read-only over the generated CRUD
- `aether.invoice.paid` (`{ invoiceId, ownerUserId, commissionableAmount, currency, paidAt, ... }`, amounts in minor units) credits a referred owner's invoice. The first invoice with a commissionable amount above 0 sets `firstPaidAt`; invoices paid before the same day `recurringMonths` later each become a conversion (external order id = invoice id) and the ledger commissions it at the partner's rate, held for the program's hold days. Without `recurringMonths` only the first paid invoice earns. An invoice in another currency, or paid while the partner is paused, waits for review; one after the partner's end date earns nothing. An invoice whose owner has no referral yet (the sign-up event can arrive after the first paid invoice) is kept for 10 days, by a hash of the owner's id and only what crediting it needs, and credited as above when the referral arrives; it is discarded if the referral earns nothing or the account is deleted. These kept invoices are hidden from GraphQL
- `aether.invoice.refunded` (`{ invoiceId, amountRefunded, amountCharged, currency, fullyRefunded, ... }`): a full refund excludes the conversion and reverses its commission, a paid one too (the next payout nets it); a partial refund of a charge that paid for the commissionable lines alone earns on what is left (a paid or approved commission lowered, the difference netted); one whose charge also paid for other lines or tax holds it for review with `refunded`, reverses a pending or approved commission, and waits for the owner to count it on the base that is left (`resolvePartnerConversion` with `baseAmount`, required there; an approved or paid commission is lowered to it, the difference netted from the next payout)

Every event is safe to receive twice. Commission changes emit the usual `mantle.commission.*` events.

## Machine API

Services that read a workspace's people (e.g. Herald resolving an audience at send time) or fulfill its orders use a workspace API key instead of a user token or the all-workspaces service key. A workspace owner or admin creates one with the `createApiKey` mutation, which returns the `mk_...` secret once; `revokeApiKey` refuses it from then on, and any member can list keys (never their secrets) with `apiKeys`. Keys need `API_KEY_PEPPER` set.

`GET /v1/people` with `Authorization: Bearer mk_...` returns `{ data, nextCursor }`: the key's workspace's people, ordered by id. Query params:

- `view`: a saved people view's id, to apply its filters (omit for everyone)
- `cursor`: the previous page's `nextCursor`
- `limit`: page size (default 100, at most 500)
- `require_email`, `require_consent`, `exclude_internal`: `true` to skip people without an email, without email consent, or on the workspace's own team

Each person carries `id`, `email` (their first), `firstName`, `lastName`, `fullName`, `company` (primary company name), `tags`, `emailConsent` and `internal`.

`GET /v1/views` with the same key returns `{ data: [{ id, name }] }`: the workspace's saved people views, by position then name, to pass as `view`.

### Keys on GraphQL

A key also reaches GraphQL (`Authorization: Bearer mk_...`), acting in its own workspace only and only on what its scopes grant. Each operation is checked before it runs: every field it selects, and every relation it filters on, must belong to one of the key's scopes, or the whole operation is refused with `FORBIDDEN`. Introspection and subscriptions are refused. Routes outside GraphQL (print file downloads) treat a key as anonymous.

| Scope           | Grants                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `people:read`   | `GET /v1/people` and `GET /v1/views` only (nothing on GraphQL)                                                  |
| `catalog:read`  | `products`, `productVariants`, `listingTemplates`, `productExternalLinks` and their single-row lookups |
| `channels:read` | `channelConnections` (provider and status, never credentials)                                                   |
| `orders:read`   | `channelOrders`, `channelOrder` and their lines, shipping addresses included                                    |
| `orders:write`  | `markOrderShipped`, `createManualOrder`, `cancelManualOrder` (reading the returned order needs `orders:read`)    |
| `partners:read` | `partnerPrograms`, `partners`, `referralCodes`, `partnerStatements`, `partnerImportStatus`, `partnerCodeAlerts` |
| `partners:apply` | `submitPartnerApplication` only |
| `partners:feed` | `partnerFeed` only, for one partner (a site key, below) |

Reaching an order's variant needs `catalog:read` as well as `orders:read`. Give a key only the scopes its service uses; the scope map lives in `src/lib/apiKeys/graphqlAccess.ts`.

### Partner product feed

A partner's own site can show the brand's products, live from the catalog. The brand picks them on the partner's page by rule (`partnerProductPick` rows): a `collection` (the product's `collections`, workspace groupings that never reach a sales channel), a `category` (either `category1` or `category2`), or a single `product`. Collections and categories match without regard to case.

`createPartnerSiteKey(input: { partnerId })` (owners and admins, Partners on) mints a site key: `partners:feed` alone, tied to that partner, shown once, revoked with `revokeApiKey`. The site's server reads the feed with it:

```http
POST https://api.mantle.omni.dev/graphql
Authorization: Bearer mk_...
Content-Type: application/json

{"query": "{ partnerFeed { live items { name imageUrl price fromPrice currency etsyUrl category collections } } }"}
```

`items` holds active, unrestricted products with an active Etsy listing that a pick matches, by name, at most 200. `price` is a decimal string in `currency` (the lowest active option's price; `fromPrice` is true when options differ), and `etsyUrl` is the Etsy listing with `?coupon=<CODE>`. `collections` lists the picked collections the product is in. No cost, supplier, stock, print file or record id is ever returned. While the partner is not approved, has not started or has ended, is paused, the program is paused, Partners is off, or the partner has no live Etsy code, a site key reads `{ "live": false, "offReason": null, "items": [] }`. Workspace members read `partnerFeed(partnerId: ...)` as a preview, with the items either way and `offReason` saying why the feed is off.

### Herald

Connecting Herald (`connectHerald`) also mints a `people:read` key named "Herald" and registers it with Herald (`PUT /integrations/mantle` with `API_PUBLIC_URL` and the key), so Herald audiences read the workspace's people live. Reconnecting rotates the key and revokes the old one. If `API_KEY_PEPPER` is unset or Herald cannot be reached, email sending still connects and `emailSending.contactsLinked` is `false`; owners and admins retry with `linkHeraldContacts`.

## Sales Channels

Mantle is the source of truth for a workspace's Etsy catalog. With `ETSY_API_KEY` (`keystring:shared_secret`) in `.env.local`:

- `bun channel:connect <organizationId> etsy` runs the OAuth flow and saves the shop connection
- `bun import:products <organizationId> <manifest.json>` creates and updates products and their variants from a JSON manifest (see Product Manifests)
- `bun import:etsy <organizationId>` reconciles the shop's active listings and their inventory into products, variants and listing links
- `bun sync:orders <organizationId>` pulls the shop's paid orders (see Channel Orders)
- `bun sync:channels <organizationId>` pushes products to their listings (price, SKU and quantity per variant; title, description, tags, materials and shop section per listing) and creates drafts, never published, for active products flagged for a channel with no listing yet

`import:products`, `import:etsy` and `sync:channels` print the planned changes and write nothing until run with `--apply`. Providers live in `src/lib/channels`; a new channel implements `ChannelProvider` and registers in `src/lib/channels/index.ts`.

### Product Manifests

`bun import:products` keeps a catalog as code. A manifest is `{ "defaults": {...}, "skuCodes": {...}, "products": [...] }`:

```json
{
  "defaults": {
    "fulfillmentType": "made_to_order",
    "channels": ["etsy"],
    "unitPrice": 14,
    "listingTemplate": "Zodiac Keychains",
    "variants": [
      { "options": { "color": "Black" }, "quantity": 10 },
      { "options": { "color": "White" }, "quantity": 10 }
    ]
  },
  "skuCodes": { "color": { "Black": "BLK", "White": "WHT" } },
  "products": [
    {
      "sku": "3DP-KEY-ZOD-LEO",
      "name": "Leo Keychain",
      "description": "Bold and bright.",
      "templateFields": { "sign": "Leo" }
    }
  ]
}
```

- Keys are the product and variant column names (`unitPrice`, `costPrice`, `weight`, `fulfillmentType`, `channels`, `templateFields`, `tags`, `isActive`, ...; per variant `options`, `sku`, `price`, `costPrice`, `supplierSku`, `quantity`, `isActive`), plus `listingTemplate` (a template's name). An unknown key is an error, so a typo never passes silently
- `defaults` merges into every product, the product's own keys winning
- Products match by SKU and variants by options. Only the fields the manifest sets are compared and written, so edits made in the app to other fields stay. Nothing is deleted: a variant the manifest does not list is reported and kept. A variant's position is its order in the manifest
- A variant without its own `sku` gets one from `skuCodes`: the product's SKU plus the code of each option it has, in `skuCodes` order (`size` before `color` gives `3DP-FIG-FOX-S-BLK`). An option value with no code is an error. Without codes, a variant uses the product's SKU
- Every product must fill its listing template's placeholders. A channel product warns when a variant has no price, quantity 0, or a SKU over Etsy's 32 characters
- Any error fails the run (exit 1) and nothing is written; `--apply` writes the whole manifest in one transaction. Push new products to their channels afterwards with `sync:channels`

### Listing Templates

A listing template (`listing_template`) holds the copy a group of similar products shares, such as 12 zodiac keychains or 8 wall art pieces. Change the template, run `sync:channels`, and every listing that uses it updates.

- `description` is the listing body, with `{{placeholders}}`: `{{name}}` (the product's name), `{{description}}` (the product's own description, its product-specific intro) and any key the product sets in `templateFields`. Keys match exactly; whitespace inside the braces is allowed (`{{ sign }}`). There are no conditionals or loops: use one template per kind of product
- `tags` are rendered the same way. A listing gets the product's own `tags` first, then the template's, trimmed and deduplicated ignoring case, capped to the channel's limit (13 on Etsy; the plan warns which tags were dropped)
- `materials`, when set, replace the listing's materials
- `channelDefaults` holds channel-specific fields by provider, e.g. `{ "etsy": { "taxonomyId": 1027, "shippingProfileId": 195041399355, "shopSection": "Wall Art" } }`. New drafts use them over the connection's `syncConfig.listingDefaults`; `shopSection` names the shop section listings belong in

A product uses a template through `listingTemplateId` (a template in its own workspace) and fills its placeholders through `templateFields`; `renderedListingDescription` on `Product` returns the full copy. A placeholder the product does not fill fails that product's sync (the rest of the run goes on), so a listing never ships with a hole. For a templated product, `sync:channels` ignores the tags and materials stored on its listing link, and `import:etsy` never overwrites its description with the channel's (rendered) copy. Products without a template sync exactly as before.

A shop section the shop does not have yet is created on `--apply` when the connection was granted `shops_w`; otherwise, and on every dry run, the plan shows a warning and the listing's other fields still sync. Connections made before `shops_w` was requested need `bun channel:connect` again to create sections.

### Channel Orders

Mantle pulls paid orders from connected channels that have them (Etsy) and stores each as a `channel_order` with its `channel_order_line`s. With `ETSY_API_KEY` set, the server does this every 5 minutes for every workspace with an active Etsy connection (`CHANNEL_ORDER_SYNC_DISABLED=true` turns it off); `bun sync:orders <organizationId>` does one pass by hand, printing what it would store and writing nothing until run with `--apply`.

- A pull reads receipts changed since a day before the newest stored order (30 days back on the first run), so a later cancellation, refund or shipment of an older order is picked up too. Storing is idempotent: an order is keyed by its channel id and a line by its order and channel line id, so a repeated pull inserts nothing, and every replica may poll
- Each line's `productVariant` is the one variant in the workspace with exactly its SKU; a SKU no variant (or several) holds leaves it null, and the pull logs the SKU, never the address. A later pull fills it in once the SKU resolves
- An order moves from `paid` to `shipped` or `cancelled` and never back; one first seen cancelled is not stored. `updatedAt` moves on every change, so consumers poll `channelOrders(filter: { updatedAt: { greaterThan: ... }, status: { equalTo: "paid" } }, orderBy: UPDATED_AT_ASC)`
- A newly stored order emits `mantle.order.created` (`id`, `organizationId`, `connectionId`, `provider`, `externalId`, `placedAt`; never the address)
- Orders are read-only over GraphQL for workspace members. `shippingAddress` resolves only for the service key and workspace owners and admins (null for other members), and cannot be filtered or sorted on
- `markOrderShipped(input: { channelOrderId, carrier, trackingNumber })` (service key, or a workspace owner or admin) sends the tracking to the channel, which notifies the buyer, then marks the order `shipped`. The same tracking number again is a no-op. It needs the `transactions_w` scope: connections made before it was requested must run `bun channel:connect` again

## Variant Print Files (temporary)

> **Temporary until Foundry.** Foundry becomes the home for model files. Once it can hold them, the files move there, each variant references a Foundry model version instead, and everything in this section is removed (see `plans/2026-12-10-matterforge-model-files-roadmap.md`, phase 1).

A product variant can carry the print file (STL) it is manufactured from, stored in a private bucket (`PRINT_FILES_S3_*`, injected on Omni from the `mantle-print-files` Fractal object storage; unset disables the feature). Keys are workspace-scoped: `<organizationId>/variants/<variantId>/<sha256>.stl`.

- `bun print-files:upload <organizationId> <dir> [<dir>...] [--supplier-file-ids <file.jsonl>]... [--apply]` finds every `<SKU>.stl` under each directory and gives it to every variant of the workspace with that SKU (variants sharing a SKU share the file). A later directory overrides an earlier one for the same SKU. It prints the plan and writes nothing until run with `--apply`, and is idempotent by SHA-256: unchanged files are skipped, a changed file is uploaded under a new key and the old object deleted
- `--supplier-file-ids` reads JSON lines (`{"sku": "...", "fileId": "..."}`, later wins) and records the manufacturing supplier's file id (the Slant 3D file id) as `supplierFileId`; a new or changed file without one clears it. It is a separate column from `supplierSku`, which names the variant in the supplier's catalog and does not change with the file
- `ProductVariant` exposes `printFileSha256`, `printFileSizeBytes`, `printFileName`, `printFileUploadedAt` (read-only) and `supplierFileId`. `GET /print-files/:variantId` streams the file to members of the variant's workspace, authenticated like GraphQL (`Authorization: Bearer <access token>` or the service key header); no token or signature ever goes in the URL. No credentials is a `401`, and another workspace's variant, or one without a file, is a `404`. The bucket is in-cluster only, so the API streams the bytes
- Deleting a workspace deletes its print files; deleting a single variant leaves its object behind until the workspace is deleted or the files move to Foundry

Follow-up to check (unverified, found while building this): crystal-api serves digital downloads as a 302 to a presigned URL, and Fractal object storage injects the in-cluster RustFS address (`s3-rustfs.fractal-system.svc.cluster.local:9000`) as the endpoint, so those redirects may point buyers at an address they cannot reach.

## Diagnostics

- `GET /health` reports liveness and the running commit
- `GET /ready` checks the database connection and returns `503` when it is unreachable
- Missing optional configuration is reported on boot as `<VAR> not set, <feature> disabled`

## Common Commands

| Command | Description |
|---------|-------------|
| `bun dev` | Start the dev server with hot reloading |
| `bun test` | Run the test suite (starts a disposable PostgreSQL container) |
| `bun check` | Lint and format check with Biome |
| `bun knip` | Find unused files, exports, and dependencies |
| `bun db:generate` | Generate a migration from schema changes |
| `bun db:migrate` | Apply pending migrations and regenerate the GraphQL schema |
| `bun db:studio` | Open Drizzle Studio |
| `bun graphql:generate` | Regenerate `schema.graphql` from the database |

## Docker

```sh
docker build -t mantle-api .
docker run -p 4000:4000 -e DATABASE_URL=... mantle-api
```

Migrations run on boot.

## License

The code in this repository is licensed under Apache 2.0, &copy; [Omni LLC](https://omni.dev). See [LICENSE.md](LICENSE.md) for more information.
