---
"@omnidotdev/mantle-api": minor
---

Pull orders from connected sales channels. Mantle checks a connected Etsy shop for new paid orders every 5 minutes and stores each one with its lines, matched to your product variants by SKU, so fulfillment can work from Mantle instead of the channel. Orders are readable through `channelOrders` (read-only), a new order emits `mantle.order.created`, and `markOrderShipped` sends the carrier and tracking number to the channel, which notifies the buyer. Shipping addresses are visible only to workspace owners and admins and to trusted services. Reconnect Etsy (`bun channel:connect`) to grant the new `transactions_w` scope that marking orders shipped needs; run `bun sync:orders` to pull orders by hand.
