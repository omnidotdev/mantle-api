/**
 * Partner ledger operations: importing Etsy Orders exports and resolving
 * conversions held for review. Each runs in one transaction under the
 * workspace's partner lock (./store), and returns the commission events to
 * emit once it commits. Callers check who may run them
 */

import { and, eq, sql } from "drizzle-orm";

import { conversionTable, partnerProgramTable } from "lib/db/schema";
import { events as eventsProvider } from "lib/providers";
import { disputeHold } from "./disputes";
import { parseCsv, readEtsyOrders, toIsoDate } from "./etsyCsv";
import { planEtsyImport } from "./importPlan";
import {
  PartnerLedgerError,
  REVERSAL_REASON,
  applyImportPlan,
  commissionCentsByPartner,
  fromCents,
  hasRule,
  loadExistingConversions,
  loadProgramContext,
  loadSyncedOrders,
  rebaseFrozenCommission,
  recordLateUses,
  reratePartner,
  restoreCommission,
  reverseCommission,
  toCents,
  withPartnersLock,
} from "./store";

import type { ChannelDb } from "lib/channels/store";
import type { EtsyOrder } from "./etsyCsv";
import type { ImportPlan, ReviewReason } from "./importPlan";
import type { CommissionEvent } from "./store";

/** Largest total size of the exports in one import */
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

interface EtsyImportInput {
  organizationId: string;
  programId: string;
  /** Etsy Orders exports, as CSV text */
  files: string[];
  /** Report what the import would do and change nothing */
  dryRun: boolean;
}

/** What an import did (or, on a dry run, would do). Never holds buyer data */
export interface EtsyImportResult {
  dryRun: boolean;
  /** Rows read across every file */
  parsedRows: number;
  /** Distinct orders with a coupon code */
  codedRows: number;
  newConversions: number;
  updatedConversions: number;
  unchangedConversions: number;
  /** Orders with a partner's code from before that partner's start date */
  beforeStart: number;
  /**
   * Codes used after they stopped earning (switched off, or after their
   * partner's end date), per code: not credited, so turn the Etsy coupon off
   */
  usedAfterEnd: {
    code: string;
    partnerId: string;
    partnerName: string;
    orders: number;
    /** YYYY-MM-DD of the latest such order in this import */
    latestOn: string;
  }[];
  /** Orders already attributed in another of the workspace's programs, left alone */
  otherProgramOrders: number;
  /** Orders Etsy shows fully refunded or cancelled: recorded, never counted */
  refundedConversions: number;
  /** Partly refunded orders counted on their reduced item total */
  reducedConversions: number;
  /** Codes that are no partner's (shop-wide promos), never stored */
  unmatchedCodes: { code: string; orders: number }[];
  /** Orders this import holds for review */
  review: {
    externalOrderId: string;
    partnerId: string;
    partnerName: string;
    reason: ReviewReason;
  }[];
  perPartner: {
    partnerId: string;
    partnerName: string;
    newCount: number;
    newBase: string;
    newCommission: string;
  }[];
  /** Attributed orders whose receipt matched an order synced from Etsy */
  verifiedAgainstSync: number;
  /** The program has no commission rule, so orders earn nothing yet */
  missingCommissionRule: boolean;
}

/** Late code uses per code, most used first */
const lateUseSummary = (
  lateUses: ImportPlan["lateUses"],
  names: Map<string, string>,
): EtsyImportResult["usedAfterEnd"] => {
  const byCode = new Map<string, EtsyImportResult["usedAfterEnd"][number]>();

  for (const use of lateUses) {
    const entry = byCode.get(use.code) ?? {
      code: use.code,
      partnerId: use.partnerId,
      partnerName: names.get(use.partnerId) ?? "",
      orders: 0,
      latestOn: use.saleDate,
    };
    entry.orders++;
    if (use.saleDate > entry.latestOn) entry.latestOn = use.saleDate;
    byCode.set(use.code, entry);
  }

  return [...byCode.values()].sort(
    (a, b) => b.orders - a.orders || a.code.localeCompare(b.code),
  );
};

/** Carries a dry run's result out of the transaction it rolls back */
class DryRunRollback extends Error {
  readonly result: EtsyImportResult;

  constructor(result: EtsyImportResult) {
    super("dry run");
    this.result = result;
  }
}

/** A row's sale date, null when it has none Etsy's way (never fails the import) */
const saleDateOf = (row: Record<string, string>): string | null => {
  try {
    return row["Sale Date"] ? toIsoDate(row["Sale Date"]) : null;
  } catch {
    return null;
  }
};

const readFiles = (files: string[]) => {
  if (!files.length)
    throw new PartnerLedgerError(
      "Add at least one Etsy Orders export",
      "INVALID_FILE",
    );

  const bytes = files.reduce((sum, f) => sum + Buffer.byteLength(f, "utf8"), 0);
  if (bytes > MAX_IMPORT_BYTES)
    throw new PartnerLedgerError(
      "These files are larger than 10 MB in total. Import fewer exports at a time",
      "PAYLOAD_TOO_LARGE",
    );

  let parsedRows = 0;
  let latestSaleDate: string | null = null;
  const orders: EtsyOrder[] = [];

  files.forEach((text, index) => {
    try {
      const rows = parseCsv(text);
      parsedRows += rows.length;
      orders.push(...readEtsyOrders(rows).filter((o) => o.externalOrderId));
      // Every order counts here, coded or not: the export covers them all
      for (const row of rows) {
        const sale = saleDateOf(row);
        if (sale && (!latestSaleDate || sale > latestSaleDate))
          latestSaleDate = sale;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : "unreadable file";
      throw new PartnerLedgerError(
        files.length > 1 ? `File ${index + 1}: ${reason}` : reason,
        "INVALID_FILE",
      );
    }
  });

  return { parsedRows, orders, latestSaleDate };
};

/**
 * Import Etsy Orders exports into a program: attribute coded orders to
 * partners, hold doubtful ones for review, and re-rate every partner's
 * pending commissions. Idempotent by Etsy order id: importing the same
 * orders again changes nothing. A dry run does the same work in a
 * transaction it rolls back, so its preview matches the real import
 */
export const importEtsyOrders = async (
  db: ChannelDb,
  input: EtsyImportInput,
): Promise<{ result: EtsyImportResult; events: CommissionEvent[] }> => {
  const { organizationId, programId } = input;
  const { parsedRows, orders, latestSaleDate } = readFiles(input.files);
  const orderIds = [...new Set(orders.map((o) => o.externalOrderId))];

  try {
    return await withPartnersLock(db, organizationId, async (tx) => {
      const context = await loadProgramContext(tx, organizationId, programId);
      const plan = planEtsyImport({
        programId,
        orders,
        codes: context.codes,
        otherProgramCodes: context.otherProgramCodes,
        partners: context.partners,
        existing: await loadExistingConversions(tx, organizationId, orderIds),
        syncedOrders: await loadSyncedOrders(tx, organizationId, orderIds),
        program: { currency: context.program.currency },
      });

      const applied = await applyImportPlan(tx, plan, context);
      await recordLateUses(tx, plan.lateUses);
      await tx
        .update(partnerProgramTable)
        .set({
          lastImportAt: sql`now()`,
          lastImportedOrderOn: sql`greatest(${partnerProgramTable.lastImportedOrderOn}, ${latestSaleDate}::date)`,
        })
        .where(eq(partnerProgramTable.id, programId));
      const events = [...applied.events];
      for (const partner of context.partners)
        events.push(...(await reratePartner(tx, context, partner.id)));

      const commissions = await commissionCentsByPartner(
        tx,
        applied.insertedIds,
      );
      const names = new Map(context.partners.map((p) => [p.id, p.name]));

      const result: EtsyImportResult = {
        dryRun: input.dryRun,
        parsedRows,
        codedRows: orderIds.length,
        newConversions: plan.inserts.length,
        updatedConversions: plan.updates.length,
        unchangedConversions: plan.unchanged.length,
        beforeStart: plan.beforeStart.length,
        usedAfterEnd: lateUseSummary(plan.lateUses, names),
        otherProgramOrders: plan.otherProgram.length,
        refundedConversions: plan.refunded.length,
        reducedConversions: plan.reduced.length,
        unmatchedCodes: plan.unmatchedCodes,
        review: plan.review.map((r) => ({
          ...r,
          partnerName: names.get(r.partnerId) ?? "",
        })),
        perPartner: plan.perPartner.map((p) => ({
          partnerId: p.partnerId,
          partnerName: names.get(p.partnerId) ?? "",
          newCount: p.newCount,
          newBase: fromCents(p.newBaseCents),
          newCommission: fromCents(commissions.get(p.partnerId) ?? 0),
        })),
        verifiedAgainstSync: plan.verifiedAgainstSync,
        missingCommissionRule: context.partners.some(
          (p) => !hasRule(context, p.id),
        ),
      };

      if (input.dryRun) throw new DryRunRollback(result);

      return { result, events };
    });
  } catch (err) {
    if (err instanceof DryRunRollback)
      return { result: err.result, events: [] };
    throw err;
  }
};

interface ResolveInput {
  conversionId: string;
  decision: "COUNT" | "EXCLUDE";
  /** Corrected base in dollars (COUNT only), e.g. "27.00" */
  baseAmount?: string | null;
  note?: string | null;
  /** User id of whoever decides */
  decidedBy: string | null;
}

/** The workspace a conversion belongs to, or null when there is none */
export const conversionOrganization = async (
  db: ChannelDb,
  conversionId: string,
): Promise<string | null> => {
  const [row] = await db
    .select({ organizationId: conversionTable.organizationId })
    .from(conversionTable)
    .where(eq(conversionTable.id, conversionId));

  return row?.organizationId ?? null;
};

const parseBase = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined || value === "") return null;
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(value.trim()))
    throw new PartnerLedgerError(
      "Enter the base amount in dollars and cents, 0 or more",
      "INVALID_AMOUNT",
    );

  return toCents(value.trim());
};

/**
 * A human's decision on a conversion. EXCLUDE stops it counting, reverses
 * its commission (a paid one too, which lowers what is owed) and re-rates the
 * partner's pending commissions. COUNT counts it,
 * optionally with a corrected base, reopens a reversed commission that was
 * never paid, and re-rates the partner; a sale with a chargeback still open
 * or lost cannot be counted. A corrected base also reaches an approved or
 * paid commission (see rebaseFrozenCommission), so a sale held after a
 * partial refund (reason `refunded`) is counted on the base the owner says
 * is left, any difference already paid netted from the next payout. Deciding
 * the same way again changes nothing
 */
export const resolveConversion = (
  db: ChannelDb,
  organizationId: string,
  input: ResolveInput,
): Promise<CommissionEvent[]> =>
  withPartnersLock(db, organizationId, async (tx) => {
    const [row] = await tx
      .select({ conversion: conversionTable })
      .from(conversionTable)
      .where(
        and(
          eq(conversionTable.id, input.conversionId),
          eq(conversionTable.organizationId, organizationId),
        ),
      );

    if (!row) throw new PartnerLedgerError("Conversion not found", "NOT_FOUND");

    const conversion = row.conversion;
    const decidedAt = new Date().toISOString();
    const note = input.note?.trim() || conversion.note;

    if (input.decision === "EXCLUDE") {
      if (conversion.state === "excluded") return [];

      await tx
        .update(conversionTable)
        .set({
          state: "excluded",
          decidedBy: input.decidedBy,
          decidedAt,
          note,
          updatedAt: decidedAt,
        })
        .where(eq(conversionTable.id, conversion.id));

      const reversed = await reverseCommission(
        tx,
        conversion.id,
        conversion.reviewReason
          ? REVERSAL_REASON[conversion.reviewReason]
          : "other",
        ["pending", "approved", "paid"],
      );
      const context = await loadProgramContext(
        tx,
        organizationId,
        conversion.programId,
      );

      return [
        ...reversed,
        ...(await reratePartner(tx, context, conversion.partnerId)),
      ];
    }

    const hold = disputeHold(conversion.facts);
    if (hold)
      throw new PartnerLedgerError(
        hold === "lost"
          ? "This sale was lost to a chargeback, so it earns nothing"
          : "This sale has an open chargeback. It can be counted once the dispute closes",
        "DISPUTED",
      );

    const context = await loadProgramContext(
      tx,
      organizationId,
      conversion.programId,
    );
    const corrected = parseBase(input.baseAmount);
    const otherCurrency = conversion.currency !== context.program.currency;

    if (otherCurrency && corrected === null)
      throw new PartnerLedgerError(
        `This order is in ${conversion.currency}. Enter its base amount in ${context.program.currency} to count it`,
        "INVALID_AMOUNT",
      );

    // A partial refund that could not be priced leaves the base it was
    // credited with, which may include what was refunded
    const partlyRefunded =
      conversion.state === "review" &&
      conversion.reviewReason === "refunded" &&
      (conversion.facts.refunded ?? 0) > 0;
    if (partlyRefunded && corrected === null)
      throw new PartnerLedgerError(
        "This sale was partly refunded. Enter the base left after the refund (the covered items or plan, without shipping or tax) to count it",
        "INVALID_AMOUNT",
      );

    const baseCents = corrected ?? toCents(conversion.baseAmount);
    const unchanged =
      conversion.state === "counted" &&
      conversion.decidedAt !== null &&
      baseCents === toCents(conversion.baseAmount) &&
      note === conversion.note;

    if (unchanged) return [];

    await tx
      .update(conversionTable)
      .set({
        state: "counted",
        baseAmount: fromCents(baseCents),
        currency: context.program.currency,
        decidedBy: input.decidedBy,
        decidedAt,
        note,
        updatedAt: decidedAt,
      })
      .where(eq(conversionTable.id, conversion.id));

    // A frozen commission keeps its amount through re-rating, so a corrected
    // base is applied to it here
    const rebased =
      corrected !== null && corrected !== toCents(conversion.baseAmount)
        ? await rebaseFrozenCommission(
            tx,
            conversion.id,
            corrected,
            conversion.reviewReason
              ? REVERSAL_REASON[conversion.reviewReason]
              : "other",
          )
        : [];

    return [
      ...rebased,
      ...(await restoreCommission(tx, conversion.id, baseCents)),
      ...(await reratePartner(tx, context, conversion.partnerId)),
    ];
  });

/** Announce commission changes once their transaction committed; never throws */
export const emitCommissionEvents = (events: CommissionEvent[]): void => {
  for (const event of events)
    void eventsProvider
      .emit({ type: event.type, data: event.data, subject: event.data.id })
      .catch(() => {});
};
