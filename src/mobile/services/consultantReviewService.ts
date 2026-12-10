import { prisma } from "../../config/database";
import {
  CONSULTANT_REVIEW_STATUS,
  normalizeConsultantReviewStatus,
} from "../../constants/consultantReview";
import { isUndoneStatus } from "../../constants/recordUndo";
import { HttpReplyError } from "../../utils/httpReplyError";
import { HttpStatusCode } from "../../interfaces/system";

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
export async function flagRecordForConsultantReview(input: {
  kind: "sale" | "expense";
  userId: string;
  recordId: string;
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
    return { message: successMessage };
  }

  if (input.kind === "sale") {
    await prisma.sale.update({
      where: { id: record.id },
      data: { reviewStatus: CONSULTANT_REVIEW_STATUS.PENDING },
    });
  } else {
    await prisma.expense.update({
      where: { id: record.id },
      data: { reviewStatus: CONSULTANT_REVIEW_STATUS.PENDING },
    });
  }

  return { message: successMessage };
}
