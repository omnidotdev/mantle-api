---
"@omnidotdev/mantle-api": patch
---

`markOrderShipped` now sends each shipment to the sales channel once, even when it is called twice at the same time or retried, so the buyer gets one shipping email. When the channel refuses a shipment outright (an unknown carrier or receipt), the error now says why instead of asking you to try again later. Tracking numbers and carriers are now sent to Etsy in the format it documents, so the tracking code and carrier show on the Etsy order.
