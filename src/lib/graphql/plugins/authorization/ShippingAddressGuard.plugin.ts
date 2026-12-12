import { EXPORTABLE } from "graphile-export";
import { context, lambda } from "postgraphile/grafast";
import { wrapPlans } from "postgraphile/utils";

import type { Step } from "postgraphile/grafast";
import type { PlanWrapperFn } from "postgraphile/utils";

type Claim = { id: string; roles: string[] };

/** Whether the caller may read a workspace's shipping addresses */
const canReadAddresses = EXPORTABLE(
  () =>
    (
      organizationId: unknown,
      organizationIds: unknown,
      organizations: unknown,
    ): boolean => {
      const ids = Array.isArray(organizationIds) ? organizationIds : [];
      // Trusted services (the service key) read every workspace's
      if (ids.includes("*")) return true;
      if (typeof organizationId !== "string" || !ids.includes(organizationId))
        return false;

      const claim = (Array.isArray(organizations) ? organizations : []).find(
        (org: Claim) => org?.id === organizationId,
      ) as Claim | undefined;
      return !!claim?.roles?.some(
        (role) => role === "owner" || role === "admin",
      );
    },
  [],
);

/**
 * `ChannelOrder.shippingAddress` is a buyer's personal data: it resolves only
 * for trusted services and owners and admins of the order's workspace, and is
 * null for every other member, wherever the order is reached from. Members
 * cannot filter or sort on it either (HideInternalDataPlugin)
 */
const ShippingAddressGuardPlugin = wrapPlans({
  ChannelOrder: {
    shippingAddress: EXPORTABLE(
      (canReadAddresses, context, lambda): PlanWrapperFn =>
        (plan, $order) => {
          const $address = plan();
          if (!$address) return $address;
          const $organizationId = (
            $order as unknown as {
              get: (attr: string) => Step;
            }
          ).get("organization_id");

          return lambda(
            [
              $address,
              $organizationId,
              context().get("organizationIds"),
              context().get("organizations"),
            ],
            ([address, organizationId, organizationIds, organizations]) =>
              canReadAddresses(organizationId, organizationIds, organizations)
                ? address
                : null,
            true,
          );
        },
      [canReadAddresses, context, lambda],
    ),
  },
});

export default ShippingAddressGuardPlugin;
