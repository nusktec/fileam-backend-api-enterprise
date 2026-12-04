/**
 * The amendment window for a tax year closes on 31 December of (taxYear + 2).
 */
export function amendmentWindowCloses(taxYear: number): string {
  return `${taxYear + 2}-12-31`;
}

export function isAmendmentWindowOpen(
  taxYear: number,
  now: Date = new Date(),
): boolean {
  const closesEnd = Date.UTC(taxYear + 2, 11, 31, 23, 59, 59, 999);
  return now.getTime() <= closesEnd;
}

/** Whole days from `now` until the window closes (negative once closed). */
export function daysUntilAmendmentWindowCloses(
  taxYear: number,
  now: Date = new Date(),
): number {
  const closes = Date.UTC(taxYear + 2, 11, 31);
  const today = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return Math.round((closes - today) / 86_400_000);
}
