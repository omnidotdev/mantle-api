---
"@omnidotdev/mantle-api": minor
---

Add manual orders. `createManualOrder` records a paid order entered by hand (a direct sale, gift or replacement) with its items and shipping address, so fulfillment picks it up the same way as a channel order. `cancelManualOrder` cancels one that has not shipped, and `markOrderShipped` on a manual order records the tracking without calling a sales channel.
