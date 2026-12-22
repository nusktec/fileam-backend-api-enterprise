export const FLAGGED_STATUS = {
  OPEN: "open",
  AWAITING_CLIENT: "awaiting_client",
  RESOLVED: "resolved",
} as const;

export type FlaggedStatus = (typeof FLAGGED_STATUS)[keyof typeof FLAGGED_STATUS];

/** Reasons on mobile (Transaction Assistant). */
export const FLAGGED_TAGS = [
  "missingEvidence",
  "uncategorised",
  "unknownCounterparty",
  "unusualAmounts",
  "unmatchedPayments",
] as const;

export type FlaggedTag = (typeof FLAGGED_TAGS)[number];

/** File types a consultant may attach to a transaction comment (10 MB max). */
export const COMMENT_ATTACHMENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

export const COMMENT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
