/**
 * Partner commission engine. Pure functions over conversions, rates and
 * payouts; every ledger write in Mantle persists what these decide. Ported
 * from MatterForge's spreadsheet program (phase 0), with one rule changed:
 * level progress counts only approved sales, and a level once reached is kept
 * (a high-water mark), so a refund never lowers it
 */

/** A commission level: `rate` applies once approved sales reach `from` dollars */
export interface Level {
  from: number;
  rate: number;
}

export interface Settings {
  holdDays: number;
  minimumPayoutCents: number;
  /** Lowest first, starting at 0 */
  levels: Level[];
}

export interface EngineConversion {
  id: string;
  externalOrderId: string;
  /** YYYY-MM-DD */
  occurredOn: string;
  baseCents: number;
  /** False for review and excluded conversions, which never count */
  counted: boolean;
  /** Whether its commission is approved or paid; ignored when not counted */
  approved?: boolean;
}

/** How one sale is rated: a fixed rate, or levels when there is none */
interface RuleTerms {
  fixedRate: number | null;
  levels: Level[];
}

export interface RateOptions {
  /** A partner's fixed rate (a custom deal), overriding the levels */
  fixedRate?: number | null;
  /**
   * The terms in force on a sale date (YYYY-MM-DD), so a rule change never
   * reaches sales made before it. Without it every sale is rated with
   * `fixedRate` and the levels given
   */
  ruleOn?: (occurredOn: string) => RuleTerms;
  /** Rates of approved or paid commissions by conversion id, which never change */
  frozenRates?: ReadonlyMap<string, number>;
  /** Highest approved sales ever reached in cents, so a level is never lost */
  floorSalesCents?: number;
}

interface RatedConversion extends EngineConversion {
  rate: number;
  commissionCents: number;
}

export interface RatedConversions {
  conversions: RatedConversion[];
  /** Every counted sale, for display */
  lifetimeSalesCents: number;
  /**
   * Sales that set the level: the larger of the floor and approved sales. This
   * is the high-water mark to keep as the next floor
   */
  levelSalesCents: number;
  /** The rate the partner's next order earns */
  currentRate: number;
}

/** The rate an order earns once `salesCents` of sales count toward its level */
export const rateFor = (salesCents: number, levels: Level[]): number => {
  const reached = [...levels]
    .sort((a, b) => a.from - b.from)
    .filter((l) => salesCents >= Math.round(l.from * 100))
    .at(-1);

  if (!reached) throw new Error("Levels must start at 0");

  return reached.rate;
};

/**
 * Commission in whole cents, rounded half up. Rates are stored to 4 decimals,
 * so the product is taken in integers to avoid float drift at the half cent
 */
export const commissionCents = (baseCents: number, rate: number): number =>
  Math.round((baseCents * Math.round(rate * 10_000)) / 10_000);

const byOccurrence = (a: EngineConversion, b: EngineConversion) =>
  a.occurredOn.localeCompare(b.occurredOn) ||
  a.externalOrderId.localeCompare(b.externalOrderId);

// The same order can arrive twice (overlapping exports); the last one wins
const dedupe = (conversions: EngineConversion[]) => [
  ...new Map(conversions.map((c) => [c.externalOrderId, c])).values(),
];

/**
 * Rate a partner's counted conversions in sale order. Each earns under the
 * terms in force on its sale date (see `ruleOn`): a fixed rate, or the level
 * reached so far by approved sales (never below the floor), so a level-up
 * applies from the next order; frozen (approved or paid) rates are kept
 */
export const rateConversions = (
  conversions: EngineConversion[],
  options: RateOptions,
  levels: Level[],
): RatedConversions => {
  const floor = options.floorSalesCents ?? 0;
  let lifetimeSalesCents = 0;
  let approvedCents = 0;

  const rated = dedupe(conversions)
    .filter((c) => c.counted)
    .sort(byOccurrence)
    .map((c) => {
      const terms = options.ruleOn?.(c.occurredOn) ?? {
        fixedRate: options.fixedRate ?? null,
        levels,
      };
      const rate =
        options.frozenRates?.get(c.id) ??
        terms.fixedRate ??
        rateFor(Math.max(floor, approvedCents), terms.levels);

      lifetimeSalesCents += c.baseCents;
      if (c.approved) approvedCents += c.baseCents;

      return {
        ...c,
        rate,
        commissionCents: commissionCents(c.baseCents, rate),
      };
    });

  const levelSalesCents = Math.max(floor, approvedCents);

  return {
    conversions: rated,
    lifetimeSalesCents,
    levelSalesCents,
    currentRate: options.fixedRate ?? rateFor(levelSalesCents, levels),
  };
};

const DAY_MS = 86_400_000;

/** Whether a sale on `occurredOn` has cleared a hold of `holdDays` by `asOf` (UTC dates) */
export const isDue = (
  occurredOn: string,
  asOf: string,
  holdDays: number,
): boolean =>
  (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${occurredOn}T00:00:00Z`)) /
    DAY_MS >=
  holdDays;

/**
 * Phase 0's statement for one partner as of a date, from all of its
 * conversions and payouts. A counted sale is approved when its `approved`
 * flag says so (the ledger's commission status), else once it is past its
 * hold as of `asOf` (phase 0)
 */
export const buildStatement = (
  conversions: EngineConversion[],
  options: RateOptions,
  payoutsCents: number[],
  settings: Settings,
  asOf: string,
) => {
  const unique = dedupe(conversions).map((c) => ({
    ...c,
    approved: c.approved ?? isDue(c.occurredOn, asOf, settings.holdDays),
  }));
  const { conversions: rated, ...level } = rateConversions(
    unique,
    options,
    settings.levels,
  );
  const eligible = rated.filter((c) => c.approved);
  const pending = rated.filter((c) => !c.approved);
  const earnedCents = eligible.reduce((sum, c) => sum + c.commissionCents, 0);
  const paidCents = payoutsCents.reduce((sum, p) => sum + p, 0);
  const owedCents = earnedCents - paidCents;

  return {
    eligible,
    pending,
    review: unique.filter((c) => !c.counted),
    earnedCents,
    paidCents,
    owedCents,
    payNow: owedCents >= settings.minimumPayoutCents,
    ...level,
  };
};
