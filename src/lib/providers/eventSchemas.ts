import { registerSchemas } from "@omnidotdev/providers/events";

import { ORDER_CREATED_EVENT } from "lib/channels/orders";
import { VORTEX_API_KEY, VORTEX_API_URL } from "lib/config/env.config";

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
  ]).catch(() => {});
};

export default registerEventSchemas;
