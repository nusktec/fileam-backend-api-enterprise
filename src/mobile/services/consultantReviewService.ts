import { prisma } from "../../config/database";
import {
  CONSULTANT_REVIEW_STATUS,
  normalizeConsultantReviewStatus,
} from "../../constants/consultantReview";
import { isUndoneStatus } from "../../constants/recordUndo";
import { HttpReplyError } from "../../utils/httpReplyError";
import { HttpStatusCode } from "../../interfaces/system";
import { notifyClientConsultants } from "../../enterprise/features/services/notificationService";

async function hasActiveConsultant(userId: string): Promise<boolean> {
  const conn = await prisma.consultantConnection.findFirst({
    where: { userId, status: "active" },
    select: { id: true },
  });
  return conn != null;
}

/**
 * Flag a sale or expense for consultant review.
 * Sets review.status to pending. Idempotent when already pending.
 * Does not demote resolved → pending.
 */
/** Optional client note from the flag request body, trimmed and capped at 500. */
export function readFlagNote(body: unknown): string | null | undefined {
  const raw = (body as { note?: unknown } | undefined)?.note;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return t ? t.slice(0, 500) : null;
}

export async function flagRecordForConsultantReview(input: {
  kind: "sale" | "expense";
  userId: string;
  recordId: string;
  note?: string | null;
}): Promise<{ message: string }> {
  const record =
    input.kind === "sale"
      ? await prisma.sale.findFirst({
          where: { id: input.recordId, userId: input.userId },
          select: { id: true, status: true, reviewStatus: true },
        })
      : await prisma.expense.findFirst({
          where: { id: input.recordId, userId: input.userId },
          select: { id: true, status: true, reviewStatus: true },
        });

  if (!record) {
    throw new HttpReplyError(
      HttpStatusCode.NOT_FOUND,
      input.kind === "sale" ? "Sale not found" : "Expense not found",
    );
  }

  if (isUndoneStatus(record.status)) {
    throw new HttpReplyError(
      HttpStatusCode.BAD_REQUEST,
      "Voided and reversed transactions cannot be flagged for review.",
    );
  }

  if (!(await hasActiveConsultant(input.userId))) {
    throw new HttpReplyError(
      HttpStatusCode.BAD_REQUEST,
      "Connect a consultant before flagging a transaction for review.",
    );
  }

  const current = normalizeConsultantReviewStatus(record.reviewStatus);
  const successMessage =
    input.kind === "sale"
      ? "Sale flagged for review"
      : "Expense flagged for review";

  if (current === CONSULTANT_REVIEW_STATUS.RESOLVED) {
    throw new HttpReplyError(
      HttpStatusCode.BAD_REQUEST,
      "This transaction is already resolved.",
    );
  }

  if (current === CONSULTANT_REVIEW_STATUS.PENDING) {
    if (input.note !== undefined) {
      await updateReviewRow(input.kind, record.id, { reviewNote: input.note });
      if (input.note) {
        const ref = `${input.kind}-${record.id}`;
        const { clientDisplayName } = await import(
          "../../enterprise/features/services/notificationService"
        );
        await prisma.enterpriseNotification
          .updateMany({
            where: {
              type: "transaction_flagged",
              clientId: input.userId,
              read: false,
              OR: [
                { dedupeKey: { startsWith: `transaction_flagged:${ref}:` } },
                { actionUrl: { endsWith: `/transactions/${ref}` } },
              ],
            },
            data: {
              body: `${await clientDisplayName(input.userId)} flagged ${input.kind === "sale" ? "a sale" : "an expense"} for review: ${input.note}`,
            },
          })
          .catch(() => undefined);
      }
    }
    return { message: successMessage };
  }

  await updateReviewRow(input.kind, record.id, {
    reviewStatus: CONSULTANT_REVIEW_STATUS.PENDING,
    reviewFlaggedAt: new Date(),
    reviewNote: input.note ?? null,
    reviewResolutionNote: null,
    reviewResolvedAt: null,
    reviewResolvedBy: null,
  });

  const label = input.kind === "sale" ? "sale" : "expense";
  const txId = `${input.kind}-${record.id}`;
  await notifyClientConsultants(input.userId, (clientName) => ({
    type: "transaction_flagged",
    title: "Transaction flagged for review",
    body: `${clientName} flagged ${label === "sale" ? "a" : "an"} ${label} for review${input.note ? `: ${input.note}` : "."}`,
    actionUrl: `/clients/${input.userId}/transactions/${txId}`,
  }));

  return { message: successMessage };
}

async function updateReviewRow(
  kind: "sale" | "expense",
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  if (kind === "sale") {
    await prisma.sale.update({ where: { id }, data });
  } else {
    await prisma.expense.update({ where: { id }, data });
  }
}
