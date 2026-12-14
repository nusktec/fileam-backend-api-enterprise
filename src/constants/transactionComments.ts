export const TRANSACTION_COMMENT_KIND = {
  SALE: "sale",
  EXPENSE: "expense",
} as const;

export type TransactionCommentKind =
  (typeof TRANSACTION_COMMENT_KIND)[keyof typeof TRANSACTION_COMMENT_KIND];

export const TRANSACTION_COMMENT_STATUS = {
  UNREAD: "unread",
  OPEN: "open",
  RESOLVED: "resolved",
} as const;

export type TransactionCommentStatus =
  (typeof TRANSACTION_COMMENT_STATUS)[keyof typeof TRANSACTION_COMMENT_STATUS];

export const TRANSACTION_COMMENT_SENDER = {
  USER: "user",
  CONSULTANT: "consultant",
} as const;

export type TransactionCommentSender =
  (typeof TRANSACTION_COMMENT_SENDER)[keyof typeof TRANSACTION_COMMENT_SENDER];

export const PHOTO_ONLY_PREVIEW = "Sent a photo";

export const DEFAULT_THREAD_LIST_LIMIT = 20;
export const DEFAULT_MESSAGES_LIMIT = 30;
