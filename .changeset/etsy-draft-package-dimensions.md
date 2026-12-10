---
"@omnidotdev/mantle-api": patch
---

New Etsy drafts can now use shops with calculated shipping. Set the package weight and size in a listing template's Etsy channel defaults (`itemWeight`, `itemWeightUnit`, `itemLength`, `itemWidth`, `itemHeight`, `itemDimensionsUnit`) or the connection's listing defaults, and `bun sync:channels` sends them when it creates the draft. They are never copied from other listings, since package sizes differ per design.
