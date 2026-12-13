---
"@omnidotdev/mantle-api": patch
---

`markOrderShipped` now sends each tracking number to the sales channel once, so the buyer gets one shipping email per shipment. While one call is sending a shipment, a second call for the same order fails with "already being marked shipped; try again in a few minutes" instead of sending it again. Repeating any tracking number already sent for an order, including an earlier one of a split shipment, changes nothing and keeps the latest tracking number on the order. The new `shippedTrackingNumbers` field lists every tracking number sent for an order. When the channel refuses a shipment outright (an unknown carrier or receipt), the error now says why instead of asking you to try again later. Tracking numbers and carriers are now sent to Etsy in the format it documents, so the tracking code and carrier show on the Etsy order.
