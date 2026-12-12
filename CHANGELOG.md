# @omnidotdev/mantle-api

## 0.3.1

### Patch Changes

- [#77](https://github.com/omnidotdev/mantle-api/pull/77) [`3b276bc`](https://github.com/omnidotdev/mantle-api/commit/3b276bcb9c661b690985abf64ff63f057bfc2376) Thanks [@coopbri](https://github.com/coopbri)! - Hold other Omni products to a workspace's plan limits. Contacts and invoices created on a workspace's behalf by a trusted service (for example, contacts added from Omni Channel) now count against that workspace's `max_contacts` and monthly invoice limits, and are refused with `PLAN_LIMIT_REACHED` once the limit is reached, the same as a member creating them directly.

## 0.3.0

### Minor Changes

- [#73](https://github.com/omnidotdev/mantle-api/pull/73) [`b395eb7`](https://github.com/omnidotdev/mantle-api/commit/b395eb735e56bd43ddbbd26f6b894c7e52e48101) Thanks [@coopbri](https://github.com/coopbri)! - Workspaces can share listing copy across similar products with listing templates. A template holds a description with `{{placeholders}}` (the product's name, its own intro, and any field the product sets in `templateFields`), tags, optional materials, and per-channel defaults such as the Etsy taxonomy, shipping profile, and shop section. Products pick a template with `listingTemplateId` and gain their own channel-agnostic `tags`; `renderedListingDescription` on a product returns its full copy.

  `bun sync:channels` pushes each templated product's rendered description, tags (the product's first, capped to Etsy's 13 with a warning naming any dropped), and the template's materials, and moves the listing into the template's shop section, so changing a template and syncing updates every listing that uses it. New drafts take the template's channel defaults over the connection's. A product that leaves a placeholder unfilled fails on its own instead of shipping a listing with a hole, and `bun import:etsy` no longer overwrites a templated product's description with the channel copy. A missing Etsy shop section is created on `--apply` when the connection allows it; connecting Etsy now asks for the `shops_w` scope, so connections made earlier need `bun channel:connect` again to create sections.

- [#75](https://github.com/omnidotdev/mantle-api/pull/75) [`9379e1e`](https://github.com/omnidotdev/mantle-api/commit/9379e1e2af876af869cd418c7c4aa8c0366834f6) Thanks [@coopbri](https://github.com/coopbri)! - Contacts can record who referred them. A person's `referredBy` points at another contact in the same workspace, and `peopleByReferredById` lists the contacts they brought in. Deleting the referrer keeps the referred contact and clears the link, and a contact cannot refer themselves.

- [#70](https://github.com/omnidotdev/mantle-api/pull/70) [`d7fb475`](https://github.com/omnidotdev/mantle-api/commit/d7fb4752864b4243c3f30d1247b59092b4ea3f94) Thanks [@coopbri](https://github.com/coopbri)! - Products can have variants: each combination of options (such as color and size) gets its own SKU, price, cost, quantity, and active state. A variant without its own price or cost uses the product's, so changing the product price moves every variant that follows it. Products also take a new `made_to_order` fulfillment type alongside `stocked` and `dropship`.

  Etsy sync now works at the variant level and makes Mantle the source of truth for the catalog. `bun import:etsy` pulls Etsy listings and their inventory into Mantle (real SKUs, sizes, and colors as variants, and Etsy-only listing fields such as the search title, tags, and shipping profile kept on the listing link), and `bun sync:channels` pushes prices, SKUs, quantities, titles, descriptions, and tags back to Etsy and creates listings for new products as unpublished drafts. Both show the planned changes as a dry run first and write only with `--apply`. Etsy calls now send the full API key Etsy requires, connecting a channel no longer prints its tokens when saving fails, and Etsy's rate limit is retried instead of failing the run.

- [#71](https://github.com/omnidotdev/mantle-api/pull/71) [`32bf84e`](https://github.com/omnidotdev/mantle-api/commit/32bf84ecf2e80b15a2a2ffa50e46160a4a8d84ac) Thanks [@coopbri](https://github.com/coopbri)! - Product variants can carry the print file (STL) they are manufactured from. `bun print-files:upload <organizationId> <dir>` matches files named `<SKU>.stl` to variants by SKU, uploads them to private object storage, and records each file's SHA-256, size, name and upload time; it is a dry run unless given `--apply`, and running it again only uploads files that changed. Variants also get a `supplierFileId` for the manufacturing supplier's copy of the file (such as the Slant 3D file id), which the script can fill from `--supplier-file-ids` and clears whenever the file changes. Workspace members read the new fields on `ProductVariant` and download the file from `GET /print-files/:variantId` with their access token in the `Authorization` header. A deleted workspace's print files are deleted with it.

  This is temporary until Foundry, which becomes the home for model files: the files will move there and variants will reference a Foundry model version instead (see plans/2026-12-10-matterforge-model-files-roadmap.md).

### Patch Changes

- [#74](https://github.com/omnidotdev/mantle-api/pull/74) [`9601318`](https://github.com/omnidotdev/mantle-api/commit/9601318704e0b6d9cf21f0f1463e5630102cc833) Thanks [@coopbri](https://github.com/coopbri)! - New Etsy drafts can now use shops with calculated shipping. Set the package weight and size in a listing template's Etsy channel defaults (`itemWeight`, `itemWeightUnit`, `itemLength`, `itemWidth`, `itemHeight`, `itemDimensionsUnit`) or the connection's listing defaults, and `bun sync:channels` sends them when it creates the draft. They are never copied from other listings, since package sizes differ per design.

## 0.2.0

### Minor Changes

- [#46](https://github.com/omnidotdev/mantle-api/pull/46) [`3cbae9d`](https://github.com/omnidotdev/mantle-api/commit/3cbae9d71e8ffa01870b2545a6f20ac47415c5d5) Thanks [@coopbri](https://github.com/coopbri)! - Workspaces can add custom fields to people and companies: text, number, date, checkbox, select, and multi-select. Workspace owners and admins define the fields; any member fills them in. Values are checked against the field's type and options on every save. Removing an option or deleting a field clears it from the records that used it.

- [#56](https://github.com/omnidotdev/mantle-api/pull/56) [`ec7952f`](https://github.com/omnidotdev/mantle-api/commit/ec7952fd18d508751973e53020064ecd8da37791) Thanks [@coopbri](https://github.com/coopbri)! - Email campaigns: connect a workspace's Herald account, put contacts on a campaign, send a test copy, then send personalized emails (each contact's first name and company merged in). Every recipient's delivery, bounce, first open and open count come back from Herald automatically, and replies can be marked on the recipient

- [#67](https://github.com/omnidotdev/mantle-api/pull/67) [`f5ceb7f`](https://github.com/omnidotdev/mantle-api/commit/f5ceb7f4f9254ce5efc73c93760c4594c06391c9) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. The query cost limit now prices every list at the rows it reads, including a `first` passed as a variable, which it used to count as one row; the default limit, previously unset (no cost limit when the env var is missing), is now 1,700,000.

- [#61](https://github.com/omnidotdev/mantle-api/pull/61) [`7a565bd`](https://github.com/omnidotdev/mantle-api/commit/7a565bd7d5396359c3934d807038ab75bd56669c) Thanks [@coopbri](https://github.com/coopbri)! - Connecting Herald now makes the workspace's contacts available to Herald audiences, read live from Mantle instead of copied. Mantle gives Herald its own read-only key, replacing (and revoking) it on every reconnect. Email sending status reports whether contacts are linked, and owners and admins can retry linking without entering the Herald key again. A new `GET /v1/views` lists the workspace's saved people views for API keys that read people

- [#62](https://github.com/omnidotdev/mantle-api/pull/62) [`0dd360b`](https://github.com/omnidotdev/mantle-api/commit/0dd360be30ecce4d3b4ffd6c0dae7b349ab8b0a8) Thanks [@coopbri](https://github.com/coopbri)! - Unsubscribing from a Herald broadcast sent to a Mantle-backed audience now turns off that person's email consent in Mantle, so they drop out of every Mantle-backed audience

- [`b34c9bb`](https://github.com/omnidotdev/mantle-api/commit/b34c9bb915520dd7d385577b8c1cc420c99684db) Thanks [@coopbri](https://github.com/coopbri)! - Workspace settings can list the built-in contact and company fields the workspace does not collect, such as phone, so the app can hide them

- [`f3b2450`](https://github.com/omnidotdev/mantle-api/commit/f3b2450eb908e421846c8a6e9e3058f6e76013c3) Thanks [@coopbri](https://github.com/coopbri)! - A contact's last name is now optional, so people who go by one name and shared inboxes such as a newsroom tips desk can be saved with a first name only

- [#63](https://github.com/omnidotdev/mantle-api/pull/63) [`1f842e8`](https://github.com/omnidotdev/mantle-api/commit/1f842e8d87335b33cc7957e5f04fa8966c49f2cf) Thanks [@coopbri](https://github.com/coopbri)! - Saved views can filter people by email consent (`consent`: `yes` or `no`), and Herald audiences and the people API apply it

- [#60](https://github.com/omnidotdev/mantle-api/pull/60) [`e83ad97`](https://github.com/omnidotdev/mantle-api/commit/e83ad97e5224168980d3fd36eea2971340e06b8a) Thanks [@coopbri](https://github.com/coopbri)! - Workspace API keys let another service read a workspace's people live instead of copying them. Owners and admins create a key (shown once) and can revoke it; any member sees the workspace's keys, never their secrets. `GET /v1/people` returns the key's workspace's people, optionally narrowed by a saved view, paged, and filtered to people with an email, email consent, or outside the team. Saved view filters now also run on the server, matching the people list exactly. Needs `API_KEY_PEPPER`; without it API keys stay disabled

- [#57](https://github.com/omnidotdev/mantle-api/pull/57) [`4f55b35`](https://github.com/omnidotdev/mantle-api/commit/4f55b35e06412ef95668e3736ede31ca8011aa51) Thanks [@coopbri](https://github.com/coopbri)! - Campaign replies are tracked: connect the mailbox replies land in (IMAP), and recipients who write back after their email went out are marked replied automatically every 10 minutes, or on demand per campaign

- [`e2f072d`](https://github.com/omnidotdev/mantle-api/commit/e2f072d58e40b14f05ba973e7cf1c80b94d90e4a) Thanks [@coopbri](https://github.com/coopbri)! - Workspaces can save named views of their people and companies, such as "Press" or "Investors": a view keeps the list's search, filters, and sort, so any member can reopen the same slice of contacts in one click

- [#58](https://github.com/omnidotdev/mantle-api/pull/58) [`ab64e50`](https://github.com/omnidotdev/mantle-api/commit/ab64e5017b8212f6b4d8410c1f5a95e8d56d31d0) Thanks [@coopbri](https://github.com/coopbri)! - Campaigns can be scheduled: choose a send time and the campaign waits as scheduled, then goes out on its own at that time with the same per-recipient tracking. A scheduled campaign can be cancelled back to a draft or rescheduled

### Patch Changes

- [#48](https://github.com/omnidotdev/mantle-api/pull/48) [`42494d2`](https://github.com/omnidotdev/mantle-api/commit/42494d26f9ca366347a9cde57a51a46da1af0796) Thanks [@coopbri](https://github.com/coopbri)! - The production build now runs in production mode, so API errors no longer include internal details and GraphQL runs without development overhead

- [#69](https://github.com/omnidotdev/mantle-api/pull/69) [`747db61`](https://github.com/omnidotdev/mantle-api/commit/747db61cf9c1afebd396ca93935e4475927d0fa0) Thanks [@coopbri](https://github.com/coopbri)! - Fix lists failing to load: the GraphQL cost limit fell back to 5,000 instead of the intended 1,700,000 when `GRAPHQL_MAX_COMPLEXITY_COST` is unset, so companies, invoices, quotes and campaigns were refused once lists were priced by the rows they read

- [#66](https://github.com/omnidotdev/mantle-api/pull/66) [`24d9c54`](https://github.com/omnidotdev/mantle-api/commit/24d9c548dc4267523841434901f05a2f38f0c856) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL queries are no longer rejected as too expensive or too deep just for being written with fragments: a fragment now counts the same as the fields it selects

- [#59](https://github.com/omnidotdev/mantle-api/pull/59) [`e66c262`](https://github.com/omnidotdev/mantle-api/commit/e66c262c90d103465cdd22cf845f3568d3d6f059) Thanks [@coopbri](https://github.com/coopbri)! - Campaign sends can never email the same person twice: every recipient's email carries a one-time key Herald honors on retries, and a scheduled send interrupted by a restart is finished automatically without resending to anyone already emailed

- [#51](https://github.com/omnidotdev/mantle-api/pull/51) [`107bcac`](https://github.com/omnidotdev/mantle-api/commit/107bcacd065f7207fcd6c46ed809afdca88e57ac) Thanks [@coopbri](https://github.com/coopbri)! - Internal: auth helpers are imported from the providers auth entry again now that it no longer needs better-auth.

- [#50](https://github.com/omnidotdev/mantle-api/pull/50) [`ce41d3f`](https://github.com/omnidotdev/mantle-api/commit/ce41d3f71591a4865f27b5d3f629c25778c9ddc7) Thanks [@coopbri](https://github.com/coopbri)! - Plan limits are read correctly whatever form the billing service sends them in, and a plan limit of zero is enforced instead of falling back to the plan's default.

- [#65](https://github.com/omnidotdev/mantle-api/pull/65) [`dc7d52b`](https://github.com/omnidotdev/mantle-api/commit/dc7d52b0454086515396d1f09527a4984cb7138e) Thanks [@coopbri](https://github.com/coopbri)! - Campaign recipients whose email bounced after it was accepted are now marked bounced, from the bounce notices that arrive in the connected reply mailbox, instead of staying "delivered"

- [#64](https://github.com/omnidotdev/mantle-api/pull/64) [`2254dd2`](https://github.com/omnidotdev/mantle-api/commit/2254dd247d495a50c92eb72afe77727e0b3cc07d) Thanks [@coopbri](https://github.com/coopbri)! - Reply tracking no longer counts out-of-office notices and other automatic replies as replies

- [#68](https://github.com/omnidotdev/mantle-api/pull/68) [`6bc9b5a`](https://github.com/omnidotdev/mantle-api/commit/6bc9b5ae96be8b4f7c18c2b8a34d2e2b5d64b4a6) Thanks [@coopbri](https://github.com/coopbri)! - Stop recording GraphQL inputs and results in traces and logs

## 0.1.0

### Minor Changes

- [#40](https://github.com/omnidotdev/mantle-api/pull/40) [`3e06bdb`](https://github.com/omnidotdev/mantle-api/commit/3e06bdbb917b2b1c332a80d30775e32b3523ec09) Thanks [@coopbri](https://github.com/coopbri)! - Plan limits are now enforced for every workspace from its Omni plan: up to the plan's number of contacts (internal team members count too) and invoices created per month (deleting an invoice does not free a slot). A billing outage never blocks reading or editing existing records: the workspace's last known plan applies, and with none known nothing is blocked. Self-hosted deployments without billing configured have no plan limits. A new `workspacePlan` query reports a workspace's plan, limits and usage.

  Security: a signed-in user could read another workspace's record by its id; every lookup is now limited to the caller's workspaces. Workspace settings, document numbering and sales channel connections can only be changed by workspace owners and admins, and stored sales channel credentials are never returned.

- [#41](https://github.com/omnidotdev/mantle-api/pull/41) [`05e1382`](https://github.com/omnidotdev/mantle-api/commit/05e13827874127018124f30ccdc14d1d902b579c) Thanks [@coopbri](https://github.com/coopbri)! - Turning a quote into an invoice is now a single `convertQuoteToInvoice` mutation: the invoice, its line items and the quote's converted status are saved together or not at all, a quote can only be invoiced once even from two tabs at the same time, and the conversion counts toward the plan's monthly invoice limit. Deleting an invoice made from a quote no longer fails; the quote goes back to accepted, ready to invoice again.

- [#39](https://github.com/omnidotdev/mantle-api/pull/39) [`01e88cb`](https://github.com/omnidotdev/mantle-api/commit/01e88cbeeebe8d62af8fffe7c5977444772ae3c3) Thanks [@coopbri](https://github.com/coopbri)! - Self-hosted instances can sign in through any OpenID Connect provider. With `PERSONAL_WORKSPACE_FALLBACK=true`, a caller whose token carries no workspace claims gets a personal workspace derived from their subject, so subjects that are not UUIDs (emails, `provider|id` pairs) work. Workspace ids now reach the database scope check as a properly quoted list, so an id containing a comma or brace can never grant access to another workspace.

- [#37](https://github.com/omnidotdev/mantle-api/pull/37) [`3e52a3b`](https://github.com/omnidotdev/mantle-api/commit/3e52a3b674c2973193feadf0692474c1051002b3) Thanks [@coopbri](https://github.com/coopbri)! - Deleting a workspace now deletes its Mantle data: people, companies, suppliers, products, quotes, invoices with their payments, the credit ledger, document numbering, sales channel connections, and settings

- [#40](https://github.com/omnidotdev/mantle-api/pull/40) [`3e06bdb`](https://github.com/omnidotdev/mantle-api/commit/3e06bdbb917b2b1c332a80d30775e32b3523ec09) Thanks [@coopbri](https://github.com/coopbri)! - Workspace settings now store the workspace profile shown on invoices, quotes and contracts (company name, contact, email, phone, website, address, logo and registration state), so it follows the workspace across browsers and devices.

### Patch Changes

- [#43](https://github.com/omnidotdev/mantle-api/pull/43) [`2179502`](https://github.com/omnidotdev/mantle-api/commit/21795023ee7812c6f1f4679fcceddbb1006e70ee) Thanks [@coopbri](https://github.com/coopbri)! - Fix invoice, payment, quote, product, company, person, and document numbering changes never publishing their events, so invoices and payments now reach your books in MyFi and products reach Halo's catalog. Invoice events carry the total after recomputation

- [#40](https://github.com/omnidotdev/mantle-api/pull/40) [`3e06bdb`](https://github.com/omnidotdev/mantle-api/commit/3e06bdbb917b2b1c332a80d30775e32b3523ec09) Thanks [@coopbri](https://github.com/coopbri)! - Recording a stock adjustment now updates the product's on-hand quantity, and deleting an adjustment reverses it.

- [#41](https://github.com/omnidotdev/mantle-api/pull/41) [`05e1382`](https://github.com/omnidotdev/mantle-api/commit/05e13827874127018124f30ccdc14d1d902b579c) Thanks [@coopbri](https://github.com/coopbri)! - Invoice payment links must be a full https link (up to 2048 characters, without a username or password in it); anything else is refused when the invoice is saved, and the printable invoice only ever links to an https address. A workspace's plan is now remembered across restarts, so a restart during a billing outage keeps the workspace on its last known plan instead of lifting its limits.

- [#44](https://github.com/omnidotdev/mantle-api/pull/44) [`823d09b`](https://github.com/omnidotdev/mantle-api/commit/823d09b1d4a76c3f15d7bd034fdd509b4debc651) Thanks [@coopbri](https://github.com/coopbri)! - When a plan's limits can't be read, the free plan now falls back to its advertised limits (100 contacts and 10 invoices a month), and workspace seats are no longer reported as capped, since every plan includes unlimited team members.

- [#38](https://github.com/omnidotdev/mantle-api/pull/38) [`034de42`](https://github.com/omnidotdev/mantle-api/commit/034de423fcc0561a08fd8dbb5fdb4c9751e765ff) Thanks [@coopbri](https://github.com/coopbri)! - Move to the `@omnidotdev/providers` v0.2.0 release.

- [#42](https://github.com/omnidotdev/mantle-api/pull/42) [`ee694c4`](https://github.com/omnidotdev/mantle-api/commit/ee694c479c7e505d40061f1f36bed170065e41f0) Thanks [@coopbri](https://github.com/coopbri)! - Security: plan limits now hold when many contacts or invoices are created at once, including quote conversions racing with new invoices (parallel requests could previously all get through). A record's workspace can no longer be changed after it is created, and a record can only link to records in its own workspace; the invoice document and quote conversion only use the workspace's own company, contact and products. The credit ledger is append-only: credit is issued with `issueCredit` and applied with `applyInvoiceCredit`, and the generic create, update and delete operations for credit entries are removed. Access tokens can be pinned to this API with the new `AUTH_AUDIENCE` setting (and optionally `AUTH_ISSUER`), so a token issued for another product is refused.

- [#39](https://github.com/omnidotdev/mantle-api/pull/39) [`01e88cb`](https://github.com/omnidotdev/mantle-api/commit/01e88cbeeebe8d62af8fffe7c5977444772ae3c3) Thanks [@coopbri](https://github.com/coopbri)! - Each release now publishes a self-host container image to `api.manifold.omni.dev/omnidotdev/mantle-api`, tagged with the version and `latest`.

- [#40](https://github.com/omnidotdev/mantle-api/pull/40) [`3e06bdb`](https://github.com/omnidotdev/mantle-api/commit/3e06bdbb917b2b1c332a80d30775e32b3523ec09) Thanks [@coopbri](https://github.com/coopbri)! - Security: the API no longer turns off TLS certificate verification for its outgoing requests. A local development stack with self-signed certificates can opt out with `NODE_TLS_REJECT_UNAUTHORIZED=0`, which production ignores.

- [#36](https://github.com/omnidotdev/mantle-api/pull/36) [`95a09b3`](https://github.com/omnidotdev/mantle-api/commit/95a09b345af8b854e0a92b05e2b98cc98820971e) Thanks [@coopbri](https://github.com/coopbri)! - Security: every create, update and delete now requires you to belong to the workspace that owns the record (and to any record it links to). Issuing or applying credit and generating document numbers require workspace membership, payments and credit history are visible only to their workspace, and signed-out requests can no longer read records by id.
