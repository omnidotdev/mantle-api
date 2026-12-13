---
"@omnidotdev/mantle-api": minor
---

Create and update products from a file. `bun import:products <organizationId> <manifest.json>` reads a JSON manifest of products and their variants (matched by SKU and by options), with shared `defaults`, a listing template by name, and optional `skuCodes` that build each variant's SKU from its options (`3DP-FIG-FOX-S-BLK`). It changes only the fields the manifest sets, never deletes, checks that every product fills its listing template, warns when a channel product has no price, no quantity, or a SKU too long for Etsy, and writes nothing until run with `--apply`, in one transaction.
