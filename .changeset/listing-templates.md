---
"@omnidotdev/mantle-api": minor
---

Workspaces can share listing copy across similar products with listing templates. A template holds a description with `{{placeholders}}` (the product's name, its own intro, and any field the product sets in `templateFields`), tags, optional materials, and per-channel defaults such as the Etsy taxonomy, shipping profile, and shop section. Products pick a template with `listingTemplateId` and gain their own channel-agnostic `tags`; `renderedListingDescription` on a product returns its full copy.

`bun sync:channels` pushes each templated product's rendered description, tags (the product's first, capped to Etsy's 13 with a warning naming any dropped), and the template's materials, and moves the listing into the template's shop section, so changing a template and syncing updates every listing that uses it. New drafts take the template's channel defaults over the connection's. A product that leaves a placeholder unfilled fails on its own instead of shipping a listing with a hole, and `bun import:etsy` no longer overwrites a templated product's description with the channel copy. A missing Etsy shop section is created on `--apply` when the connection allows it; connecting Etsy now asks for the `shops_w` scope, so connections made earlier need `bun channel:connect` again to create sections.
