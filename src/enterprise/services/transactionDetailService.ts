import { prisma } from "../../config/database";
import { HttpReplyError } from "../../utils/httpReplyError";
import { HttpStatusCode } from "../../interfaces/system";
import {
  PIPELINE_STAGES,
  RECORD_TYPES,
} from "../features/constants";
import { decimalToNumber, formatYmd } from "../features/utils";
import { TRANSACTION_COMMENT_KIND } from "../../constants/transactionComments";
import { transactionCommentsService } from "../../mobile/services/transactionCommentsService";

type EvidenceItem = {
  id: string;
  fileName: string;
  fileUrl: string | null;
  uploadedAt: string;
  uploadedBy: string | null;
};

function parseTransactionId(id: string): {
  recordType: string;
  recordId: string;
  transactionId: string;
} | null {
  const raw = id.trim();
  if (!raw) return null;
  if (raw.startsWith("sale-")) {
    return {
      recordType: RECORD_TYPES.SALE,
      recordId: raw.slice("sale-".length),
      transactionId: `sale-${raw.slice("sale-".length)}`,
    };
  }
  if (raw.startsWith("expense-")) {
    return {
      recordType: RECORD_TYPES.EXPENSE,
      recordId: raw.slice("expense-".length),
      transactionId: `expense-${raw.slice("expense-".length)}`,
    };
  }
  return {
    recordType: RECORD_TYPES.SALE,
    recordId: raw,
    transactionId: `sale-${raw}`,
  };
}

async function userDisplayName(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      firstName: true,
      lastName: true,
      organizationName: true,
      email: true,
    },
  });
  const name = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim();
  return name || user?.organizationName || user?.email || "Consultant";
}

export const transactionDetailService = {
  async getDetail(clientUserId: string, transactionId: string) {
    const parsed = parseTransactionId(transactionId);
    if (!parsed) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Transaction not found");
    }

    const stageRow = await prisma.enterprisePipelineStage.findUnique({
      where: {
        recordType_recordId: {
          recordType: parsed.recordType,
          recordId: parsed.recordId,
        },
      },
    });

    if (parsed.recordType === RECORD_TYPES.SALE) {
      const sale = await prisma.sale.findFirst({
        where: { id: parsed.recordId, userId: clientUserId, undoAt: null },
      });
      if (!sale) {
        throw new HttpReplyError(
          HttpStatusCode.NOT_FOUND,
          "Transaction not found",
        );
      }
      return {
        id: parsed.transactionId,
        date: formatYmd(sale.saleDate),
        description: sale.description,
        amount: decimalToNumber(sale.totalAmount),
        type: "Income" as const,
        status: sale.status,
        category: sale.category,
        paymentType: sale.paymentType,
        pipelineStage: stageRow?.pipelineStage ?? PIPELINE_STAGES.IMPORTED,
        evidenceMatched: Boolean(sale.evidenceVaultId),
        ledgerConfirmed: stageRow?.ledgerConfirmed ?? false,
        customerName: sale.customerName ?? null,
        createdAt: sale.createdAt.toISOString(),
        updatedAt: sale.updatedAt.toISOString(),
      };
    }

    const expense = await prisma.expense.findFirst({
      where: { id: parsed.recordId, userId: clientUserId, undoAt: null },
    });
    if (!expense) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Transaction not found");
    }
    return {
      id: parsed.transactionId,
      date: formatYmd(expense.expenseDate),
      description: expense.description,
      amount: decimalToNumber(expense.totalAmount),
      type: "Expense" as const,
      status: expense.status,
      category: expense.category,
      expenseType: expense.expenseType,
      paymentType: expense.paymentType,
      pipelineStage: stageRow?.pipelineStage ?? PIPELINE_STAGES.IMPORTED,
      evidenceMatched: Boolean(expense.receiptUrl),
      ledgerConfirmed: stageRow?.ledgerConfirmed ?? false,
      supplierName: expense.supplierName ?? null,
      createdAt: expense.createdAt.toISOString(),
      updatedAt: expense.updatedAt.toISOString(),
    };
  },

  async getComments(clientUserId: string, transactionId: string) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const rows = await prisma.enterpriseTransactionComment.findMany({
      where: {
        clientUserId,
        transactionId: parsed.transactionId,
      },
      orderBy: { createdAt: "asc" },
    });
    return rows.map((r) => ({
      id: r.id,
      author: r.author,
      text: r.text,
      createdAt: r.createdAt.toISOString(),
    }));
  },

  async addComment(
    clientUserId: string,
    transactionId: string,
    authorUserId: string,
    text: string,
  ) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const author = await userDisplayName(authorUserId);
    const row = await prisma.enterpriseTransactionComment.create({
      data: {
        clientUserId,
        transactionId: parsed.transactionId,
        authorUserId,
        author,
        text,
      },
    });

    // Also upsert the mobile transaction-comment thread so the business
    // owner sees the consultant message in Transaction Comments.
    const kind =
      parsed.recordType === RECORD_TYPES.EXPENSE
        ? TRANSACTION_COMMENT_KIND.EXPENSE
        : TRANSACTION_COMMENT_KIND.SALE;
    await transactionCommentsService.appendConsultantMessage({
      clientUserId,
      kind,
      transactionId: parsed.recordId,
      consultantUserId: authorUserId,
      text,
    });

    return {
      id: row.id,
      text: row.text,
      authorName: row.author,
      createdAt: row.createdAt.toISOString(),
    };
  },

  async getEvidence(
    clientUserId: string,
    transactionId: string,
  ): Promise<EvidenceItem[]> {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const items: EvidenceItem[] = [];
    const seen = new Set<string>();

    const push = (item: EvidenceItem) => {
      const key = item.id || item.fileUrl || item.fileName;
      if (seen.has(key)) return;
      seen.add(key);
      items.push(item);
    };

    const docs = await prisma.evidenceVaultDocument.findMany({
      where: {
        userId: clientUserId,
        OR: [
          { linkedRecord: parsed.transactionId },
          { linkedRecord: parsed.recordId },
          { linkedRecordDocumentId: parsed.recordId },
          { linkedRecordDocumentId: parsed.transactionId },
        ],
      },
      orderBy: { uploadedDate: "desc" },
    });
    for (const d of docs) {
      push({
        id: d.id,
        fileName: d.name,
        fileUrl: d.documentUrl,
        uploadedAt: d.uploadedDate.toISOString(),
        uploadedBy: d.uploadedBy,
      });
    }

    if (parsed.recordType === RECORD_TYPES.SALE) {
      const sale = await prisma.sale.findFirst({
        where: { id: parsed.recordId, userId: clientUserId },
        select: {
          evidenceVaultId: true,
          documentUrl: true,
          createdAt: true,
        },
      });
      if (sale?.evidenceVaultId) {
        const byId = await prisma.evidenceVaultDocument.findFirst({
          where: {
            userId: clientUserId,
            OR: [
              { id: sale.evidenceVaultId },
              { documentId: sale.evidenceVaultId },
              { evidenceVaultId: sale.evidenceVaultId },
            ],
          },
        });
        if (byId) {
          push({
            id: byId.id,
            fileName: byId.name,
            fileUrl: byId.documentUrl,
            uploadedAt: byId.uploadedDate.toISOString(),
            uploadedBy: byId.uploadedBy,
          });
        }
      }
      if (sale?.documentUrl) {
        push({
          id: `sale-doc-${parsed.recordId}`,
          fileName: "Sale document",
          fileUrl: sale.documentUrl,
          uploadedAt: sale.createdAt.toISOString(),
          uploadedBy: null,
        });
      }
    } else {
      const expense = await prisma.expense.findFirst({
        where: { id: parsed.recordId, userId: clientUserId },
        select: { receiptUrl: true, createdAt: true },
      });
      if (expense?.receiptUrl) {
        push({
          id: `expense-doc-${parsed.recordId}`,
          fileName: "Expense receipt",
          fileUrl: expense.receiptUrl,
          uploadedAt: expense.createdAt.toISOString(),
          uploadedBy: null,
        });
      }
    }

    return items;
  },

  async getAuditLog(clientUserId: string, transactionId: string) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const rows = await prisma.enterpriseAuditTrailEvent.findMany({
      where: {
        clientUserId,
        OR: [{ txId: parsed.transactionId }, { txId: parsed.recordId }],
      },
      orderBy: { createdAt: "desc" },
    });

    const stage = await prisma.enterprisePipelineStage.findUnique({
      where: {
        recordType_recordId: {
          recordType: parsed.recordType,
          recordId: parsed.recordId,
        },
      },
    });

    const events = rows.map((r) => ({
      id: r.id,
      action: r.reason ?? r.type,
      actor: r.actor,
      before: null as string | null,
      after: null as string | null,
      createdAt: r.createdAt.toISOString(),
    }));

    if (stage) {
      events.unshift({
        id: `stage-${stage.id}`,
        action: `Pipeline stage: ${stage.pipelineStage}`,
        actor: "system",
        before: null,
        after: stage.pipelineStage,
        createdAt: stage.updatedAt.toISOString(),
      });
    }

    return events;
  },
};
