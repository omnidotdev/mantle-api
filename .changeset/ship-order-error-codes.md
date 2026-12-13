---
"@omnidotdev/mantle-api": patch
---

`markOrderShipped` errors now carry `extensions.code`: `SHIP_REJECTED` when retrying cannot help (a cancelled order, the channel refusing the shipment), `SHIP_IN_PROGRESS` while another call is marking the order shipped, and `CHANNEL_UNAVAILABLE` for failures a retry or a channel reconnect can fix
