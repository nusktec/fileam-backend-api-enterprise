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
  createdAt: Date;
}) {
  return {
    id: row.id,
    sender: row.sender as TransactionCommentSender,
    text: row.text,
    imageUrl: row.imageUrl,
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

    let status = thread.status;
    if (status === TRANSACTION_COMMENT_STATUS.UNREAD) {
      const updated = await prisma.transactionCommentThread.update({
        where: { id: thread.id },
        data: { status: TRANSACTION_COMMENT_STATUS.OPEN },
      });
      status = updated.status;
    }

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
    imageUrl?: string | null;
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
    const imageUrl = input.imageUrl?.trim() || null;
    if (!text && !imageUrl) {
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
      };
    });
  },
};
