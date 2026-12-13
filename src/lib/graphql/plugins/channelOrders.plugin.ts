import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, object, sideEffect } from "postgraphile/grafast";

import type { Step } from "postgraphile/grafast";

type MarkOrderShippedInput = {
  channelOrderId: string;
  carrier: string;
  trackingNumber: string;
};

type Caller = {
  observer?: { id?: string } | null;
  organizationIds?: string[];
  organizations?: Array<{ id: string; roles: string[] }>;
};

/** Longest carrier name or tracking number accepted */
const MAX_FIELD_LENGTH = 200;

/**
 * Authorize and mark one order shipped, returning its id. A trusted service
 * or an owner or admin of the order's workspace only; anyone else learns
 * nothing about whether the order exists
 */
const markOrderShipped = EXPORTABLE(
  () =>
    async (input: MarkOrderShippedInput, caller: Caller): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { ChannelScopeError, describeError } = await import(
        "lib/channels/errors"
      );
      const { ShipOrderError, loadOrder, shipOrder } = await import(
        "lib/channels/shipOrder"
      );

      // Signed-in callers only, before anything is read
      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const carrier = input.carrier.trim();
      const trackingNumber = input.trackingNumber.trim();
      if (
        !carrier ||
        !trackingNumber ||
        carrier.length > MAX_FIELD_LENGTH ||
        trackingNumber.length > MAX_FIELD_LENGTH
      ) {
        throw new GraphQLError(
          `Give a carrier and a tracking number of 1 to ${MAX_FIELD_LENGTH} characters`,
        );
      }

      const order = await loadOrder(dbPool, input.channelOrderId);
      if (!order) {
        // Only a trusted service learns that the order does not exist
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Order not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }
      assertWorkspaceAccess(caller, order.organizationId);
      await assertWorkspaceAdmin(caller, order.organizationId);

      try {
        await shipOrder(dbPool, order, { carrier, trackingNumber });
      } catch (err) {
        // `extensions.code` tells a retrying caller whether to try again
        if (err instanceof ShipOrderError) {
          throw new GraphQLError(err.message, {
            extensions: { code: err.code },
          });
        }
        if (err instanceof ChannelScopeError) {
          // Fixed by reconnecting the channel, after which a retry succeeds
          throw new GraphQLError(err.message, {
            extensions: { code: "CHANNEL_UNAVAILABLE" },
          });
        }
        console.warn(
          `[orders] marking order ${order.id} shipped failed: ${describeError(err)}`,
        );
        throw new GraphQLError(
          "The sales channel did not accept the shipment; try again later",
          { extensions: { code: "CHANNEL_UNAVAILABLE" } },
        );
      }

      return order.id;
    },
  [],
);

/**
 * `markOrderShipped`: record a channel order's shipment on its sales channel
 * (Etsy notifies the buyer) and mark it shipped with its carrier and tracking
 * number. Idempotent: the same tracking number again changes nothing. For
 * fulfillment services (service key) and workspace owners and admins
 */
const ChannelOrdersPlugin = makeExtendSchemaPlugin((build) => {
  const channelOrders = build.input.pgRegistry.pgResources.channel_order;
  if (!channelOrders) throw new Error("channel_order resource not found");

  return {
    typeDefs: gql`
			input MarkOrderShippedInput {
				channelOrderId: UUID!
				"""Carrier name as the sales channel knows it, e.g. usps"""
				carrier: String!
				trackingNumber: String!
			}

			type MarkOrderShippedPayload {
				"""The order, now shipped"""
				channelOrder: ChannelOrder
			}

			extend type Mutation {
				"""
				Record a channel order's shipment on its sales channel, which
				notifies the buyer, and mark it shipped. Repeating it with the same
				tracking number changes nothing.
				"""
				markOrderShipped(
					input: MarkOrderShippedInput!
				): MarkOrderShippedPayload
			}
		`,
    plans: {
      Mutation: {
        markOrderShipped: EXPORTABLE(
          (context, markOrderShipped, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  markOrderShipped(input as MarkOrderShippedInput, caller),
              );

              return object({ channelOrderId: $id });
            },
          [context, markOrderShipped, object, sideEffect],
        ),
      },
      MarkOrderShippedPayload: {
        channelOrder: EXPORTABLE(
          (channelOrders) => ($payload: { get: (key: string) => Step }) =>
            channelOrders.get({ id: $payload.get("channelOrderId") }),
          [channelOrders],
        ),
      },
    },
  };
});

export default ChannelOrdersPlugin;
