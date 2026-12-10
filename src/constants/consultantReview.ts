/** Consultant review flag on a sale or expense. Spec: unsent | pending | resolved. */
export const CONSULTANT_REVIEW_STATUS = {
  UNSENT: "unsent",
  PENDING: "pending",
  RESOLVED: "resolved",
} as const;

export type ConsultantReviewStatus =
  (typeof CONSULTANT_REVIEW_STATUS)[keyof typeof CONSULTANT_REVIEW_STATUS];

const ALLOWED = new Set<string>(Object.values(CONSULTANT_REVIEW_STATUS));

/** Normalize stored value; anything unknown is treated as unsent. */
export function normalizeConsultantReviewStatus(
  raw: string | null | undefined,
): ConsultantReviewStatus {
  const s = (raw ?? "").trim().toLowerCase();
  if (ALLOWED.has(s)) return s as ConsultantReviewStatus;
  return CONSULTANT_REVIEW_STATUS.UNSENT;
}

export function mapConsultantReview(raw: string | null | undefined): {
  status: ConsultantReviewStatus;
} {
  return { status: normalizeConsultantReviewStatus(raw) };
}
