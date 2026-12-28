import { prisma } from "../config/database";
import { liveExpenseWhere, liveSaleWhere } from "./liveBookQuery";

/** Live sales with no invoice file, vault link, or receipt. */
export function saleMissingProofWhere(
  userId: string,
  dateRange?: { gte: Date; lte: Date },
) {
  return {
    ...liveSaleWhere(userId, dateRange),
    documentUrl: null,
    evidenceVaultId: null,
    receiptUrl: null,
  };
}

/** Live expenses with no receipt. */
export function expenseMissingProofWhere(
  userId: string,
  dateRange?: { gte: Date; lte: Date },
) {
  return {
    ...liveExpenseWhere(userId, dateRange),
    receiptUrl: null,
  };
}

/** Same missing-proof total used by compliance, ledger, filings, and the AI vault. */
export async function countRecordsWithoutProof(
  userId: string,
  dateRange?: { gte: Date; lte: Date },
) {
  const [salesWithoutProof, expensesWithoutProof] = await Promise.all([
    prisma.sale.count({ where: saleMissingProofWhere(userId, dateRange) }),
    prisma.expense.count({ where: expenseMissingProofWhere(userId, dateRange) }),
  ]);
  return {
    salesWithoutProof,
    expensesWithoutProof,
    recordsWithoutProof: salesWithoutProof + expensesWithoutProof,
  };
}
