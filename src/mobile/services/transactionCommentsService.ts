import { prisma } from "../../config/database";
import {
  DEFAULT_MESSAGES_LIMIT,
  DEFAULT_THREAD_LIST_LIMIT,
  PHOTO_ONLY_PREVIEW,
  TRANSACTION_COMMENT_KIND,
  TRANSACTION_COMMENT_SENDER,
  TRANSACTION_COMMENT_STATUS,
  type TransactionCommentKind,
  type TransactionCommentSender,
  type TransactionCommentStatus,
} from "../../constants/transactionComments";
import { HttpReplyError } from "../../utils/httpReplyError";
import { HttpStatusCode } from "../../interfaces/system";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import { notifyClientConsultants } from "../../enterprise/features/services/notificationService";
import { flaggedTransactionsService } from "../../enterprise/features/services/flaggedTransactionsService";

function formatYmd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

type Party = { id: string; name: string } | null;

type TxSnapshot = {
  kind: TransactionCommentKind;
  transactionId: string;
  reference: string;
  amount: number;
  date: string;
  customer: Party;
  supplier: Party;
};

function normalizeKind(raw: string): TransactionCommentKind {
  const k = raw.trim().toLowerCase();
  if (k === TRANSACTION_COMMENT_KIND.SALE) return TRANSACTION_COMMENT_KIND.SALE;
  if (k === TRANSACTION_COMMENT_KIND.EXPENSE) {
    return TRANSACTION_COMMENT_KIND.EXPENSE;
  }
  throw new HttpReplyError(HttpStatusCode.BAD_REQUEST, "Invalid thread kind");
}

function party(id: string | null | undefined, name: string | null | undefined): Party {
  if (!id && !name) return null;
  return { id: id ?? "", name: name ?? "" };
}

function previewFromMessage(msg: {
  text: string | null;
  imageUrl: string | null;
}): string {
  const text = msg.text?.trim() ?? "";
  if (text) return text;
  return PHOTO_ONLY_PREVIEW;
}

async function loadTransactionSnapshot(
  userId: string,
  kind: TransactionCommentKind,
  transactionId: string,
): Promise<TxSnapshot | null> {
  if (kind === TRANSACTION_COMMENT_KIND.SALE) {
    const sale = await prisma.sale.findFirst({
      where: { id: transactionId, userId },
      select: {
        id: true,
        invoiceNumber: true,
        totalAmount: true,
        saleDate: true,
        customerId: true,
        customerName: true,
      },
    });
    if (!sale) return null;
    return {
      kind,
      transactionId: sale.id,
      reference: sale.invoiceNumber,
      amount: normalizeMoneyAmount(Number(sale.totalAmount)),
      date: formatYmd(sale.saleDate),
      customer: party(sale.customerId, sale.customerName),
      supplier: null,
    };
  }

  const expense = await prisma.expense.findFirst({
    where: { id: transactionId, userId },
    select: {
      id: true,
      expenseNumber: true,
      totalAmount: true,
      expenseDate: true,
      supplierId: true,
      supplierName: true,
    },
  });
  if (!expense) return null;
  return {
    kind,
    transactionId: expense.id,
    reference: expense.expenseNumber,
    amount: normalizeMoneyAmount(Number(expense.totalAmount)),
    date: formatYmd(expense.expenseDate),
    customer: null,
    supplier: party(expense.supplierId, expense.supplierName),
  };
}

function mapListItem(
  thread: {
    id: string;
    kind: string;
    transactionId: string;
    status: string;
  },
  snapshot: TxSnapshot,
  last: {
    text: string | null;
    imageUrl: string | null;
    sender: string;
    createdAt: Date;
  } | null,
) {
  return {
    id: thread.id,
    kind: thread.kind,
    transactionId: thread.transactionId,
    reference: snapshot.reference,
    amount: snapshot.amount,
    date: snapshot.date,
    customer: snapshot.customer,
    supplier: snapshot.supplier,
    preview: last ? previewFromMessage(last) : "",
    previewSender: (last?.sender ??
      TRANSACTION_COMMENT_SENDER.CONSULTANT) as TransactionCommentSender,
    status: thread.status as TransactionCommentStatus,
    updatedAt: (last?.createdAt ?? new Date()).toISOString(),
  };
}

function mapMessage(row: {
  id: string;
  sender: string;
  text: string | null;
  imageUrl: string | null;
  attachmentUrl?: string | null;
  attachmentName?: string | null;
  attachmentType?: string | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    sender: row.sender as TransactionCommentSender,
    text: row.text,
    imageUrl: row.imageUrl,
    attachmentUrl: row.attachmentUrl ?? row.imageUrl ?? null,
    attachmentName: row.attachmentName ?? null,
    attachmentType: row.attachmentType ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function countsForUser(userId: string) {
  const [unread, open, resolved] = await Promise.all([
    prisma.transactionCommentThread.count({
      where: { userId, status: TRANSACTION_COMMENT_STATUS.UNREAD },
    }),
    prisma.transactionCommentThread.count({
      where: { userId, status: TRANSACTION_COMMENT_STATUS.OPEN },
    }),
    prisma.transactionCommentThread.count({
      where: { userId, status: TRANSACTION_COMMENT_STATUS.RESOLVED },
    }),
  ]);
  return {
    all: unread + open + resolved,
    unread,
    open,
    resolved,
  };
}

async function requireThread(userId: string, threadId: string) {
  const thread = await prisma.transactionCommentThread.findFirst({
    where: { id: threadId, userId },
  });
  if (!thread) {
    throw new HttpReplyError(
      HttpStatusCode.NOT_FOUND,
      "This comment could not be found.",
    );
  }
  return thread;
}

export const transactionCommentsService = {
  async list(
    userId: string,
    opts: { status?: string; page?: number; limit?: number },
  ) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(
      Math.max(1, opts.limit ?? DEFAULT_THREAD_LIST_LIMIT),
      100,
    );
    const statusRaw = (opts.status ?? "all").trim().toLowerCase();
    const statusFilter =
      statusRaw === "all"
        ? undefined
        : statusRaw === TRANSACTION_COMMENT_STATUS.UNREAD ||
            statusRaw === TRANSACTION_COMMENT_STATUS.OPEN ||
            statusRaw === TRANSACTION_COMMENT_STATUS.RESOLVED
          ? statusRaw
          : undefined;
    if (opts.status && statusRaw !== "all" && !statusFilter) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "status must be all, unread, open, or resolved",
      );
    }

    const where = {
      userId,
      ...(statusFilter ? { status: statusFilter } : {}),
    };

    const [counts, total, threads] = await Promise.all([
      countsForUser(userId),
      prisma.transactionCommentThread.count({ where }),
      prisma.transactionCommentThread.findMany({
        where,
        orderBy: { updatedAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          messages: {
            orderBy: { createdAt: "desc" },
            take: 1,
          },
        },
      }),
    ]);

    const comments = [];
    for (const thread of threads) {
      const snapshot = await loadTransactionSnapshot(
        userId,
        normalizeKind(thread.kind),
        thread.transactionId,
      );
      if (!snapshot) continue;
      comments.push(
        mapListItem(thread, snapshot, thread.messages[0] ?? null),
      );
    }

    const totalPages =
      total === 0 ? 0 : Math.max(1, Math.ceil(total / limit));

    return {
      counts,
      comments,
      total,
      page,
      limit,
      totalPages,
    };
  },

  async getThread(userId: string, threadId: string) {
    const thread = await requireThread(userId, threadId);

    // Opening the thread marks it read by the client (unread -> open) and
    // records clientReadAt for the consultant's "Seen by client" line.
    const openData: { status?: string; clientReadAt: Date } = {
      clientReadAt: new Date(),
    };
    if (thread.status === TRANSACTION_COMMENT_STATUS.UNREAD) {
      openData.status = TRANSACTION_COMMENT_STATUS.OPEN;
    }
    const opened = await prisma.transactionCommentThread.update({
      where: { id: thread.id },
      data: openData,
    });
    const status = opened.status;

    const snapshot = await loadTransactionSnapshot(
      userId,
      normalizeKind(thread.kind),
      thread.transactionId,
    );
    if (!snapshot) {
      throw new HttpReplyError(
        HttpStatusCode.NOT_FOUND,
        "This comment could not be found.",
      );
    }

    const limit = DEFAULT_MESSAGES_LIMIT;
    const messages = await prisma.transactionCommentMessage.findMany({
      where: { threadId: thread.id },
      orderBy: { createdAt: "desc" },
      take: limit + 1,
    });
    const hasMore = messages.length > limit;
    const pageMessages = hasMore ? messages.slice(0, limit) : messages;
    const last = pageMessages[0] ?? null;

    return {
      id: thread.id,
      kind: thread.kind,
      transactionId: thread.transactionId,
      reference: snapshot.reference,
      amount: snapshot.amount,
      date: snapshot.date,
      customer: snapshot.customer,
      supplier: snapshot.supplier,
      status: status as TransactionCommentStatus,
      updatedAt: (last?.createdAt ?? thread.updatedAt).toISOString(),
      messages: pageMessages.map(mapMessage),
      messagesPage: 1,
      messagesHasMore: hasMore,
    };
  },

  async listMessages(
    userId: string,
    threadId: string,
    opts: { page?: number; limit?: number },
  ) {
    await requireThread(userId, threadId);
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(
      Math.max(1, opts.limit ?? DEFAULT_MESSAGES_LIMIT),
      100,
    );
    const rows = await prisma.transactionCommentMessage.findMany({
      where: { threadId },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit + 1,
    });
    const hasMore = rows.length > limit;
    const messages = (hasMore ? rows.slice(0, limit) : rows).map(mapMessage);
    return {
      messages,
      page,
      limit,
      hasMore,
    };
  },

  async reply(
    userId: string,
    threadId: string,
    body: { text?: unknown; imageUrl?: unknown },
  ) {
    const thread = await requireThread(userId, threadId);
    if (thread.status === TRANSACTION_COMMENT_STATUS.RESOLVED) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "This comment is resolved.",
      );
    }

    const text =
      typeof body.text === "string" && body.text.trim()
        ? body.text.trim()
        : null;
    const imageUrl =
      typeof body.imageUrl === "string" && body.imageUrl.trim()
        ? body.imageUrl.trim()
        : null;
    if (!text && !imageUrl) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "Send a message text or a photo.",
      );
    }

    const message = await prisma.$transaction(async (tx) => {
      const created = await tx.transactionCommentMessage.create({
        data: {
          threadId: thread.id,
          sender: TRANSACTION_COMMENT_SENDER.USER,
          senderUserId: userId,
          text,
          imageUrl,
        },
      });
      await tx.transactionCommentThread.update({
        where: { id: thread.id },
        data: {
          status: TRANSACTION_COMMENT_STATUS.OPEN,
          updatedAt: created.createdAt,
        },
      });
      return created;
    });

    const txId = `${thread.kind}-${thread.transactionId}`;
    await flaggedTransactionsService.onClientReply(userId, txId);
    const preview = text ?? PHOTO_ONLY_PREVIEW;
    await notifyClientConsultants(userId, (clientName) => ({
      type: "transaction_comment_reply",
      title: "Client replied on a transaction",
      body: `${clientName}: ${preview}`,
      actionUrl: `/clients/${userId}/transactions/${txId}`,
    }));

    return mapMessage(message);
  },

  async resolve(userId: string, threadId: string) {
    const thread = await requireThread(userId, threadId);
    if (thread.status !== TRANSACTION_COMMENT_STATUS.RESOLVED) {
      await prisma.transactionCommentThread.update({
        where: { id: thread.id },
        data: { status: TRANSACTION_COMMENT_STATUS.RESOLVED },
      });
    }

    const fresh = await prisma.transactionCommentThread.findFirstOrThrow({
      where: { id: thread.id },
      include: {
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    });
    const snapshot = await loadTransactionSnapshot(
      userId,
      normalizeKind(fresh.kind),
      fresh.transactionId,
    );
    if (!snapshot) {
      throw new HttpReplyError(
        HttpStatusCode.NOT_FOUND,
        "This comment could not be found.",
      );
    }
    return mapListItem(fresh, snapshot, fresh.messages[0] ?? null);
  },

  /**
   * Consultant create/append. Upserts one thread per transaction and appends
   * a consultant message. Sets status to unread (including when reopening a
   * resolved thread).
   */
  async appendConsultantMessage(input: {
    clientUserId: string;
    kind: TransactionCommentKind;
    transactionId: string;
    consultantUserId: string;
    text: string;
    attachmentUrl?: string | null;
    attachmentName?: string | null;
    attachmentType?: string | null;
  }) {
    const snapshot = await loadTransactionSnapshot(
      input.clientUserId,
      input.kind,
      input.transactionId,
    );
    if (!snapshot) {
      throw new HttpReplyError(
        HttpStatusCode.NOT_FOUND,
        input.kind === TRANSACTION_COMMENT_KIND.SALE
          ? "Sale not found"
          : "Expense not found",
      );
    }

    const text = input.text.trim();
    const attachmentUrl = input.attachmentUrl?.trim() || null;
    const attachmentType = input.attachmentType?.trim() || null;
    // Images also go in imageUrl so the mobile thread shows them inline.
    const imageUrl =
      attachmentUrl && attachmentType?.startsWith("image/") ? attachmentUrl : null;
    if (!text && !attachmentUrl) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "Send a message text or a photo.",
      );
    }

    return prisma.$transaction(async (tx) => {
      const existing = await tx.transactionCommentThread.findUnique({
        where: {
          userId_kind_transactionId: {
            userId: input.clientUserId,
            kind: input.kind,
            transactionId: input.transactionId,
          },
        },
      });

      const thread =
        existing ??
        (await tx.transactionCommentThread.create({
          data: {
            userId: input.clientUserId,
            kind: input.kind,
            transactionId: input.transactionId,
            status: TRANSACTION_COMMENT_STATUS.UNREAD,
          },
        }));

      const message = await tx.transactionCommentMessage.create({
        data: {
          threadId: thread.id,
          sender: TRANSACTION_COMMENT_SENDER.CONSULTANT,
          senderUserId: input.consultantUserId,
          text: text || null,
          imageUrl,
          attachmentUrl,
          attachmentName: input.attachmentName?.trim() || null,
          attachmentType,
        },
      });

      await tx.transactionCommentThread.update({
        where: { id: thread.id },
        data: {
          status: TRANSACTION_COMMENT_STATUS.UNREAD,
          updatedAt: message.createdAt,
        },
      });

      return {
        threadId: thread.id,
        message: mapMessage(message),
        clientReadAt: thread.clientReadAt,
      };
    }).then(async (result) => {
      try {
        const user = await prisma.user.findUnique({
          where: { id: input.clientUserId },
          select: { email: true, firstName: true },
        });
        if (user?.email) {
          const { smtpTransporter, emailSender } = await import(
            "../../config/smtp"
          );
          await smtpTransporter.sendMail({
            from: emailSender.email
              ? `${emailSender.name} <${emailSender.email}>`
              : emailSender.email,
            to: user.email,
            subject: "Your consultant commented on a transaction",
            text: `${user.firstName ?? "Hello"}, your consultant left a comment on a transaction. Open FileAm to reply.`,
          });
        }
      } catch {
        /* never block the comment */
      }
      return result;
    });
  },
};
