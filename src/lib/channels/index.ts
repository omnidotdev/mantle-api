import etsyProvider from "./etsy";

import type { ChannelProvider } from "./types";

/**
 * Registered sales channel providers by name (the `provider` of a channel
 * connection and of a product's external link). A new channel implements
 * ChannelProvider and registers here
 */
const providers = new Map<string, ChannelProvider>([
  [etsyProvider.name, etsyProvider],
]);

export const getProvider = (name: string): ChannelProvider | undefined =>
  providers.get(name);

/** Names of the providers that have orders to sync */
export const orderProviderNames = (): string[] =>
  [...providers.values()]
    .filter((provider) => !!provider.listOrders)
    .map((provider) => provider.name);
