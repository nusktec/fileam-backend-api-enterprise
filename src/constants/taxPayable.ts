export const TAX_TYPES = ["VAT", "WHT", "CIT", "PIT", "PAYE"] as const;
export type TaxType = (typeof TAX_TYPES)[number];

export const PAYABLE_STATUS = [
  "pending",
  "paid",
  "overpaid",
  "partially_paid",
] as const;
export type PayableStatus = (typeof PAYABLE_STATUS)[number];

export const PAYMENT_RECORD_STATUS = [
  "pending",
  "completed",
  "failed",
  "refunded",
] as const;
export type PaymentRecordStatus = (typeof PAYMENT_RECORD_STATUS)[number];

export const PAYMENT_METHODS = ["card", "bank_transfer", "cash"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** VAT filing due: 21st of the month following the tax period (e.g. Feb period -> due Mar 21) */
export const VAT_FILING_DAY = 21;

/** PAYE filing due: 10th of the month following the tax period. */
export const PAYE_FILING_DAY = 10;

/** Filing due date for a monthly book period (VAT/WHT). Uses UTC calendar dates. */
export function monthlyFilingDueDateUtc(year: number, month: number): Date {
  const dueMonth = month === 12 ? 1 : month + 1;
  const dueYear = month === 12 ? year + 1 : year;
  return new Date(Date.UTC(dueYear, dueMonth - 1, VAT_FILING_DAY));
}

/** PAYE due date: 10th of the following month. */
export function payeFilingDueDateUtc(year: number, month: number): Date {
  const dueMonth = month === 12 ? 1 : month + 1;
  const dueYear = month === 12 ? year + 1 : year;
  return new Date(Date.UTC(dueYear, dueMonth - 1, PAYE_FILING_DAY));
}

/**
 * Explains book-sync vs PAYE when salary is captured on the user profile.
 */
export const TAX_PAYABLES_SCOPE_NOTE =
  "VAT, WHT, and PAYE sync per book month. CIT and PIT sync once per calendar year (periodMonth 12) using the same annual figures as filing. totals.cit / totals.pit are full-year liabilities; VAT/WHT/PAYE totals match the selected period filter.";
