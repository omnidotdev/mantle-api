/**
 * When a partner's payments for a year need a 1099-NEC (US). The threshold
 * follows the year of the payments, not the year the form is filed: $600
 * through 2025, $2,000 for payments made in 2026 (the One Big Beautiful Bill
 * Act), indexed for inflation after 2026. Add a row here when the IRS
 * publishes a later year's amount
 */

/** Each threshold in whole cents, by the first payment year it applies to, oldest first */
const FORM_1099_NEC_THRESHOLDS: readonly {
  fromYear: number;
  cents: number;
}[] = [
  { fromYear: 0, cents: 600_00 },
  { fromYear: 2026, cents: 2000_00 },
];

/** The 1099-NEC threshold for payments made in `year`, in whole cents */
export const form1099ThresholdCents = (year: number): number =>
  FORM_1099_NEC_THRESHOLDS.filter((t) => t.fromYear <= year).at(-1)?.cents ??
  600_00;
