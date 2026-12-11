---
"@omnidotdev/mantle-api": patch
---

Support a SKU per color or size on Etsy. Pushing a listing with two options (such as size and color) no longer fails when the SKU varies by both, and the Etsy import keeps the design's parent SKU (`3DP-WALL-HUMBRD` for `3DP-WALL-HUMBRD-BLK`) instead of clearing it
