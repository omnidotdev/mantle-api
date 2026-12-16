import { registerSchemas } from "@omnidotdev/providers/events";

import { ORDER_CREATED_EVENT } from "lib/channels/orders";
import { VORTEX_API_KEY, VORTEX_API_URL } from "lib/config/env.config";

/** A partner commission, as its events carry it (no buyer data) */
const COMMISSION_PAYLOAD = {
  type: "object",
  required: [
    "id",
    "organizationId",
    "partnerId",
    "conversionId",
    "amount",
    "currency",
    "rate",
    "status",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    organizationId: { type: "string" },
    partnerId: { type: "string", format: "uuid" },
    conversionId: { type: "string", format: "uuid" },
    payoutId: { type: ["string", "null"], format: "uuid" },
    /** Dollars and cents, e.g. "4.05" */
    amount: { type: "string" },
    currency: { type: "string" },
    /** Fraction, e.g. "0.1500" */
    rate: { type: "string" },
    status: {
      type: "string",
      enum: ["pending", "approved", "paid", "reversed"],
    },
    reversalReason: { type: ["string", "null"] },
  },
};

const COMMISSION_EVENTS = [
  [
    "mantle.commission.created",
    "A partner earned a pending commission on a sale, or a reversed one was reopened",
  ],
  [
    "mantle.commission.approved",
    "A partner's commission cleared its hold and was approved, or its payout was voided",
  ],
  [
    "mantle.commission.paid",
    "A partner's approved commission was paid by a recorded payout",
  ],
  [
    "mantle.commission.reversed",
    "A partner's commission was reversed (refund, adjustment, self-referral, fraud, or a human's exclusion or reversal)",
  ],
] as const;

/**
 * Register the payload schemas of events Mantle emits outside the generated
 * CRUD mutations with Vortex. Idempotent, and a failure is only logged, so
 * boot never waits on Vortex
 */
const registerEventSchemas = () => {
  if (!VORTEX_API_URL || !VORTEX_API_KEY) return;

  void registerSchemas(VORTEX_API_URL, VORTEX_API_KEY, [
    {
      name: ORDER_CREATED_EVENT,
      source: "omni.mantle",
      description:
        "A paid order was pulled from a sales channel (no shipping address; read it from the channelOrder query)",
      payloadSchema: {
        type: "object",
        required: [
          "id",
          "organizationId",
          "connectionId",
          "provider",
          "externalId",
          "placedAt",
        ],
        properties: {
          id: { type: "string", format: "uuid" },
          organizationId: { type: "string" },
          connectionId: { type: "string", format: "uuid" },
          provider: { type: "string" },
          externalId: { type: "string" },
          placedAt: { type: "string", format: "date-time" },
        },
      },
    },
    ...COMMISSION_EVENTS.map(([name, description]) => ({
      name,
      source: "omni.mantle",
      description,
      payloadSchema: COMMISSION_PAYLOAD,
    })),
  ]).catch(() => {});
};

export default registerEventSchemas;
