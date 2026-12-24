/**
 * Apply what was kept for an order (./pendingStore) once its sale is
 * recorded, inside the same partner ledger lock: a cancellation first, then
 * the latest refund, then each chargeback's latest status in the order they
 * were reported. Each goes through the same path as a report arriving after
 * the sale, so the sale's state, base and commission end as if the reports
 * had arrived in order
 */

import { and, eq } from "drizzle-orm";

import { conversionTable } from "lib/db/schema";
import { applyDispute } from "./disputes";
import { takePendingAdjustment } from "./pendingStore";
import { applyCancel, applyRefund } from "./refunds";

import type { PendingKey } from "./pendingStore";
import type { CommissionEvent, LedgerTx } from "./store";

/**
 * Apply and remove what was kept for the order `key` names, now recorded as
 * a sale. Returns the commission changes to announce
 */
export const applyPendingAdjustment = async (
  tx: LedgerTx,
  key: PendingKey,
): Promise<CommissionEvent[]> => {
  const { organizationId } = key;
  const pending = await takePendingAdjustment(tx, key);
  if (!pending) return [];

  const sale = async () => {
    const [conversion] = await tx
      .select()
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.organizationId, organizationId),
          eq(conversionTable.channel, key.channel),
          eq(conversionTable.externalOrderId, key.externalOrderId),
        ),
      );
    return conversion ?? null;
  };

  const events: CommissionEvent[] = [];
  const apply = async (
    step: (
      conversion: NonNullable<Awaited<ReturnType<typeof sale>>>,
    ) => Promise<{ events: CommissionEvent[] }>,
  ) => {
    const conversion = await sale();
    if (conversion) events.push(...(await step(conversion)).events);
  };

  if (pending.cancelledAt)
    await apply((conversion) => applyCancel(tx, organizationId, conversion));

  const { refund } = pending;
  if (refund)
    await apply((conversion) =>
      applyRefund(tx, organizationId, conversion, refund),
    );

  const disputes = Object.entries(pending.disputes).sort(
    ([, a], [, b]) => Date.parse(a.reportedAt) - Date.parse(b.reportedAt),
  );
  for (const [disputeId, dispute] of disputes)
    await apply((conversion) =>
      applyDispute(tx, organizationId, conversion, { disputeId, ...dispute }),
    );

  return events;
};
