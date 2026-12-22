import { prisma } from "../../config/database";
import { HttpReplyError } from "../../utils/httpReplyError";
import { HttpStatusCode } from "../../interfaces/system";
import {
  PIPELINE_STAGES,
  RECORD_TYPES,
} from "../features/constants";
import { decimalToNumber, formatYmd } from "../features/utils";
import {
  TRANSACTION_COMMENT_KIND,
  TRANSACTION_COMMENT_STATUS,
  type TransactionCommentKind,
} from "../../constants/transactionComments";
import { CONSULTANT_REVIEW_STATUS } from "../../constants/consultantReview";
import { transactionCommentsService } from "../../mobile/services/transactionCommentsService";
import { clientDisplayName } from "../features/services/notificationService";
import { flaggedTransactionsService } from "../features/services/flaggedTransactionsService";
import {
  ACTOR_TYPES,
  AUDIT_CATEGORIES,
} from "../features/constants";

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

type ReviewRow = {
  reviewStatus: string;
  reviewNote: string | null;
  reviewFlaggedAt: Date | null;
  reviewResolutionNote: string | null;
  reviewResolvedAt: Date | null;
};

/**
 * Client's "Flag for review" state. `pending` is the client's flag; `reviewed`
 * is the consultant's resolution. Null when the transaction was never flagged.
 */
export function mapTransactionReview(row: ReviewRow) {
  if (row.reviewStatus === CONSULTANT_REVIEW_STATUS.PENDING) {
    return {
      status: "pending" as const,
      note: row.reviewNote,
      flaggedAt: row.reviewFlaggedAt ? row.reviewFlaggedAt.toISOString() : null,
      resolutionNote: null,
      reviewedAt: null,
    };
  }
  if (row.reviewStatus === CONSULTANT_REVIEW_STATUS.RESOLVED) {
    return {
      status: "reviewed" as const,
      note: row.reviewNote,
      flaggedAt: row.reviewFlaggedAt ? row.reviewFlaggedAt.toISOString() : null,
      resolutionNote: row.reviewResolutionNote,
      reviewedAt: row.reviewResolvedAt ? row.reviewResolvedAt.toISOString() : null,
    };
  }
  return null;
}

function commentKindOf(parsed: { recordType: string }): TransactionCommentKind {
  return parsed.recordType === RECORD_TYPES.EXPENSE
    ? TRANSACTION_COMMENT_KIND.EXPENSE
    : TRANSACTION_COMMENT_KIND.SALE;
}

function findCommentThread(
  clientUserId: string,
  parsed: { recordType: string; recordId: string },
) {
  return prisma.transactionCommentThread.findUnique({
    where: {
      userId_kind_transactionId: {
        userId: clientUserId,
        kind: commentKindOf(parsed),
        transactionId: parsed.recordId,
      },
    },
  });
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
        review: mapTransactionReview(sale),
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
      review: mapTransactionReview(expense),
      createdAt: expense.createdAt.toISOString(),
      updatedAt: expense.updatedAt.toISOString(),
    };
  },

  /**
   * Full mobile thread for the consultant: status, unread count for the
   * consultant, when the client last opened it, and messages oldest first.
   * Legacy consultant notes (written before threads were unified) are merged in.
   */
  async getComments(clientUserId: string, transactionId: string) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const thread = await findCommentThread(clientUserId, parsed);

    const [messageRows, unreadCount, legacyRows] = await Promise.all([
      thread
        ? prisma.transactionCommentMessage.findMany({
            where: { threadId: thread.id },
            orderBy: { createdAt: "desc" },
            take: 200,
          })
        : Promise.resolve([]),
      thread
        ? prisma.transactionCommentMessage.count({
            where: {
              threadId: thread.id,
              sender: "user",
              ...(thread.consultantReadAt
                ? { createdAt: { gt: thread.consultantReadAt } }
                : {}),
            },
          })
        : Promise.resolve(0),
      prisma.enterpriseTransactionComment.findMany({
        where: { clientUserId, transactionId: parsed.transactionId },
        orderBy: { createdAt: "asc" },
      }),
    ]);

    const authorNames = new Map<string, string>();
    const nameFor = async (userId: string) => {
      if (!authorNames.has(userId)) {
        authorNames.set(userId, await userDisplayName(userId));
      }
      return authorNames.get(userId)!;
    };
    const clientName = await clientDisplayName(clientUserId);

    const messages = [];
    for (const m of [...messageRows].reverse()) {
      const isConsultant = m.sender === "consultant";
      messages.push({
        id: m.id,
        sender: isConsultant ? ("consultant" as const) : ("user" as const),
        author: isConsultant ? await nameFor(m.senderUserId) : clientName,
        text: m.text,
        imageUrl: m.imageUrl,
        attachmentUrl: m.attachmentUrl ?? m.imageUrl ?? null,
        attachmentName: m.attachmentName ?? null,
        attachmentType: m.attachmentType ?? null,
        createdAt: m.createdAt.toISOString(),
      });
    }
    for (const r of legacyRows) {
      messages.push({
        id: `legacy-${r.id}`,
        sender: "consultant" as const,
        author: r.author,
        text: r.text,
        imageUrl: null,
        attachmentUrl: null,
        attachmentName: null,
        attachmentType: null,
        createdAt: r.createdAt.toISOString(),
      });
    }
    messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return {
      status:
        thread?.status === TRANSACTION_COMMENT_STATUS.RESOLVED ? "resolved" : "open",
      unreadCount,
      clientReadAt: thread?.clientReadAt ? thread.clientReadAt.toISOString() : null,
      messages,
    };
  },

  async addComment(
    clientUserId: string,
    transactionId: string,
    authorUserId: string,
    input: {
      text?: string | null;
      attachmentUrl?: string | null;
      attachmentName?: string | null;
      attachmentType?: string | null;
    },
  ) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const result = await transactionCommentsService.appendConsultantMessage({
      clientUserId,
      kind: commentKindOf(parsed),
      transactionId: parsed.recordId,
      consultantUserId: authorUserId,
      text: input.text ?? "",
      attachmentUrl: input.attachmentUrl ?? null,
      attachmentName: input.attachmentName ?? null,
      attachmentType: input.attachmentType ?? null,
    });
    await flaggedTransactionsService.onConsultantComment(clientUserId, parsed.transactionId);

    const m = result.message;
    return {
      id: m.id,
      sender: "consultant" as const,
      author: await userDisplayName(authorUserId),
      text: m.text,
      imageUrl: m.imageUrl,
      attachmentUrl: m.attachmentUrl,
      attachmentName: m.attachmentName,
      attachmentType: m.attachmentType,
      createdAt: m.createdAt,
    };
  },

  async setCommentStatus(clientUserId: string, transactionId: string, status: "open" | "resolved") {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const thread = await findCommentThread(clientUserId, parsed);
    if (!thread) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "No comments on this transaction yet");
    }
    const updated = await prisma.transactionCommentThread.update({
      where: { id: thread.id },
      data: {
        status:
          status === "resolved"
            ? TRANSACTION_COMMENT_STATUS.RESOLVED
            : TRANSACTION_COMMENT_STATUS.OPEN,
      },
    });
    return {
      status: updated.status === TRANSACTION_COMMENT_STATUS.RESOLVED ? "resolved" : "open",
    };
  },

  async markCommentsRead(clientUserId: string, transactionId: string) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const thread = await findCommentThread(clientUserId, parsed);
    if (!thread) {
      return { unreadCount: 0, consultantReadAt: null };
    }
    const now = new Date();
    await prisma.transactionCommentThread.update({
      where: { id: thread.id },
      data: { consultantReadAt: now },
    });
    return { unreadCount: 0, consultantReadAt: now.toISOString() };
  },

  /** Consultants can delete only their own comments. Logged in the audit trail. */
  async deleteComment(
    clientUserId: string,
    transactionId: string,
    consultantUserId: string,
    commentId: string,
  ) {
    const detail = await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;

    if (commentId.startsWith("legacy-")) {
      const legacy = await prisma.enterpriseTransactionComment.findFirst({
        where: {
          id: commentId.slice("legacy-".length),
          clientUserId,
          transactionId: parsed.transactionId,
        },
      });
      if (!legacy) {
        throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Comment not found");
      }
      if (legacy.authorUserId !== consultantUserId) {
        throw new HttpReplyError(HttpStatusCode.FORBIDDEN, "You can only delete your own comments.");
      }
      await prisma.enterpriseTransactionComment.delete({ where: { id: legacy.id } });
    } else {
      const thread = await findCommentThread(clientUserId, parsed);
      const message = thread
        ? await prisma.transactionCommentMessage.findFirst({
            where: { id: commentId, threadId: thread.id },
          })
        : null;
      if (!message) {
        throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Comment not found");
      }
      if (message.sender !== "consultant" || message.senderUserId !== consultantUserId) {
        throw new HttpReplyError(HttpStatusCode.FORBIDDEN, "You can only delete your own comments.");
      }
      await prisma.transactionCommentMessage.delete({ where: { id: message.id } });
    }

    await prisma.enterpriseAuditTrailEvent.create({
      data: {
        txId: parsed.transactionId,
        clientUserId,
        clientName: await clientDisplayName(clientUserId),
        amount: detail.amount,
        actor: await userDisplayName(consultantUserId),
        actorType: ACTOR_TYPES.CONSULTANT,
        type: "comment_deleted",
        highRisk: false,
        reason: "Consultant comment deleted",
        category:
          detail.type === "Income" ? AUDIT_CATEGORIES.INCOME : AUDIT_CATEGORIES.EXPENSE,
        transactionDate: new Date(`${detail.date}T00:00:00.000Z`),
      },
    });
    return { id: commentId, deleted: true };
  },

  /** Consultant marks a client's flagged transaction reviewed. */
  async markReviewed(
    clientUserId: string,
    transactionId: string,
    consultantUserId: string,
    note: string | null | undefined,
  ) {
    await this.getDetail(clientUserId, transactionId);
    const parsed = parseTransactionId(transactionId)!;
    const isSale = parsed.recordType === RECORD_TYPES.SALE;
    const row = isSale
      ? await prisma.sale.findFirst({ where: { id: parsed.recordId, userId: clientUserId } })
      : await prisma.expense.findFirst({ where: { id: parsed.recordId, userId: clientUserId } });
    if (!row) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Transaction not found");
    }
    if (row.reviewStatus === CONSULTANT_REVIEW_STATUS.UNSENT) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "The client has not flagged this transaction for review.",
      );
    }
    const data = {
      reviewStatus: CONSULTANT_REVIEW_STATUS.RESOLVED,
      reviewResolvedAt: row.reviewResolvedAt ?? new Date(),
      reviewResolvedBy: row.reviewResolvedBy ?? consultantUserId,
      ...(note !== undefined ? { reviewResolutionNote: note } : {}),
    };
    const updated = isSale
      ? await prisma.sale.update({ where: { id: row.id }, data })
      : await prisma.expense.update({ where: { id: row.id }, data });
    return { id: parsed.transactionId, review: mapTransactionReview(updated) };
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
