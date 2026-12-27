import { EXPORTABLE } from "graphile-export";
import { gql, makeExtendSchemaPlugin } from "graphile-utils";
import { context, object, sideEffect } from "postgraphile/grafast";

import type { ManualOrderInput } from "lib/channels/manualOrder";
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
      const { ChannelScopeError } = await import("lib/channels/errors");
      const { default: describeError } = await import(
        "lib/logging/describeError"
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
 * Authorize and create one hand-entered order, returning its id. A trusted
 * service or an owner or admin of the workspace only
 */
const createManualOrder = EXPORTABLE(
  () =>
    async (
      input: { organizationId: string } & Record<string, unknown>,
      caller: Caller,
    ): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { ManualOrderError, createManualOrder } = await import(
        "lib/channels/manualOrder"
      );

      assertWorkspaceAccess(caller, input.organizationId);
      await assertWorkspaceAdmin(caller, input.organizationId);

      const { organizationId, ...order } = input;
      try {
        return await createManualOrder(
          dbPool,
          organizationId,
          order as unknown as ManualOrderInput,
          { createdBy: caller.observer?.id ?? null },
        );
      } catch (err) {
        if (err instanceof ManualOrderError) {
          throw new GraphQLError(err.message, {
            extensions: { code: "INVALID_ORDER" },
          });
        }
        throw err;
      }
    },
  [],
);

/**
 * Authorize and cancel one hand-entered order that has not shipped,
 * returning its id. Orders from a sales channel are cancelled there
 */
const cancelManualOrder = EXPORTABLE(
  () =>
    async (
      input: { channelOrderId: string },
      caller: Caller,
    ): Promise<string> => {
      const { GraphQLError } = await import("graphql");
      const { dbPool } = await import("lib/db/db");
      const { assertWorkspaceAdmin } = await import("lib/authz");
      const { assertWorkspaceAccess } = await import(
        "lib/graphql/workspaceAccess"
      );
      const { ManualOrderError, cancelManualOrder } = await import(
        "lib/channels/manualOrder"
      );
      const { loadOrder } = await import("lib/channels/shipOrder");

      if (!caller.observer) assertWorkspaceAccess(caller, null);

      const order = await loadOrder(dbPool, input.channelOrderId);
      if (!order) {
        assertWorkspaceAccess(caller, null);
        throw new GraphQLError("Order not found", {
          extensions: { code: "NOT_FOUND" },
        });
      }
      assertWorkspaceAccess(caller, order.organizationId);
      await assertWorkspaceAdmin(caller, order.organizationId);

      try {
        await cancelManualOrder(dbPool, order.id);
      } catch (err) {
        if (err instanceof ManualOrderError) {
          throw new GraphQLError(err.message, {
            extensions: { code: "INVALID_ORDER" },
          });
        }
        throw err;
      }
      return order.id;
    },
  [],
);

/**
 * `markOrderShipped`: record a channel order's shipment on its sales channel
 * (Etsy notifies the buyer) and mark it shipped with its carrier and tracking
 * number. Idempotent: the same tracking number again changes nothing.
 * `createManualOrder` and `cancelManualOrder`: orders entered by hand (direct
 * sales, gifts, replacements), which fulfillment picks up like channel
 * orders. For fulfillment services (service key) and workspace owners and
 * admins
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

			input ManualOrderLineInput {
				"""SKU of exactly one product variant in the workspace"""
				sku: String!
				quantity: Int!
				"""Price the buyer paid per unit; 0 or omitted for a gift"""
				unitPrice: Float
			}

			input ManualOrderAddressInput {
				name: String!
				"""Street lines, in order (1 to 3)"""
				lines: [String!]!
				city: String!
				state: String
				zip: String!
				"""ISO 3166-1 alpha-2 country code, e.g. US"""
				country: String!
				phone: String
			}

			input CreateManualOrderInput {
				organizationId: String!
				lines: [ManualOrderLineInput!]!
				shippingAddress: ManualOrderAddressInput!
				"""Why the order exists, for the people fulfilling it"""
				note: String
			}

			type CreateManualOrderPayload {
				"""The new order, paid and ready to fulfill"""
				channelOrder: ChannelOrder
			}

			input CancelManualOrderInput {
				channelOrderId: UUID!
			}

			type CancelManualOrderPayload {
				"""The order, now cancelled"""
				channelOrder: ChannelOrder
			}

			extend type Mutation {
				"""
				Create a paid order entered by hand (provider manual), with no
				sales channel behind it. Every SKU must belong to exactly one
				product variant of the workspace.
				"""
				createManualOrder(
					input: CreateManualOrderInput!
				): CreateManualOrderPayload

				"""
				Cancel a hand-entered order that has not shipped. Repeating it
				changes nothing.
				"""
				cancelManualOrder(
					input: CancelManualOrderInput!
				): CancelManualOrderPayload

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
        createManualOrder: EXPORTABLE(
          (context, createManualOrder, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  createManualOrder(
                    input as { organizationId: string },
                    caller,
                  ),
              );

              return object({ channelOrderId: $id });
            },
          [context, createManualOrder, object, sideEffect],
        ),
        cancelManualOrder: EXPORTABLE(
          (cancelManualOrder, context, object, sideEffect) =>
            (_: unknown, fieldArgs: { getRaw: (name: string) => Step }) => {
              const $caller = object({
                observer: context().get("observer"),
                organizationIds: context().get("organizationIds"),
                organizations: context().get("organizations"),
              }) as Step<Caller>;
              const $id = sideEffect(
                [fieldArgs.getRaw("input"), $caller],
                ([input, caller]) =>
                  cancelManualOrder(
                    input as { channelOrderId: string },
                    caller,
                  ),
              );

              return object({ channelOrderId: $id });
            },
          [cancelManualOrder, context, object, sideEffect],
        ),
      },
      CreateManualOrderPayload: {
        channelOrder: EXPORTABLE(
          (channelOrders) => ($payload: { get: (key: string) => Step }) =>
            channelOrders.get({ id: $payload.get("channelOrderId") }),
          [channelOrders],
        ),
      },
      CancelManualOrderPayload: {
        channelOrder: EXPORTABLE(
          (channelOrders) => ($payload: { get: (key: string) => Step }) =>
            channelOrders.get({ id: $payload.get("channelOrderId") }),
          [channelOrders],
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
