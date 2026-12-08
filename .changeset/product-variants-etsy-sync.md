---
"@omnidotdev/mantle-api": minor
---

Products can have variants: each combination of options (such as color and size) gets its own SKU, price, cost, quantity, and active state. A variant without its own price or cost uses the product's, so changing the product price moves every variant that follows it. Products also take a new `made_to_order` fulfillment type alongside `stocked` and `dropship`.

Etsy sync now works at the variant level and makes Mantle the source of truth for the catalog. `bun import:etsy` pulls Etsy listings and their inventory into Mantle (real SKUs, sizes, and colors as variants, and Etsy-only listing fields such as the search title, tags, and shipping profile kept on the listing link), and `bun sync:channels` pushes prices, SKUs, quantities, titles, descriptions, and tags back to Etsy and creates listings for new products as unpublished drafts. Both show the planned changes as a dry run first and write only with `--apply`. Etsy calls now send the full API key Etsy requires, connecting a channel no longer prints its tokens when saving fails, and Etsy's rate limit is retried instead of failing the run.
