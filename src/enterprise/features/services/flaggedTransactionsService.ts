import type { Prisma } from "@prisma/client";
import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import {
  FLAGGED_STATUS,
  FLAGGED_TAGS,
  type FlaggedStatus,
  type FlaggedTag,
} from "../../../constants/flaggedTransactions";
import { clientDisplayName, notifyClientConsultants } from "./notificationService";

export type IngestItem = {
  transactionId: string;
  name: string;
  description: string | null;
  date: string;
  amount: number;
  type: "debit" | "credit";
  tags: FlaggedTag[];
  clientNote: string | null;
  sentAt: Date;
};

export type ListQuery = {
  clientId?: string;
  status?: FlaggedStatus;
  tag?: FlaggedTag;
  q?: string;
  page?: number;
  limit?: number;
};

async function consultantScope(consultantUserId: string): Promise<string[]> {
  const rows = await prisma.consultantConnection.findMany({
    where: { consultantUserId, status: "active" },
    select: { userId: true },
  });
  return [...new Set(rows.map((r) => r.userId))];
}

async function userName(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { firstName: true, lastName: true, organizationName: true, email: true },
  });
  const name = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim();
  return name || user?.organizationName || user?.email || "Consultant";
}

function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

type FlaggedRow = Prisma.EnterpriseFlaggedTransactionGetPayload<object>;

function toItem(row: FlaggedRow, clientName: string) {
  return {
    id: row.id,
    clientId: row.clientUserId,
    clientName,
    transactionId: row.transactionId,
    name: row.name,
    description: row.description,
    date: ymd(row.date),
    amount: Number(row.amount),
    type: row.type,
    tags: Array.isArray(row.tags) ? row.tags : [],
    clientNote: row.clientNote,
    status: row.status,
    read: row.read,
    sentAt: row.sentAt.toISOString(),
    resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
    resolvedBy: row.resolvedBy,
    resolutionNote: row.resolutionNote,
  };
}

export const flaggedTransactionsService = {
  async list(consultantUserId: string, query: ListQuery) {
    const scope = await consultantScope(consultantUserId);
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(Math.max(1, query.limit ?? 20), 100);

    // A clientId outside the consultant's connections yields an empty inbox.
    const clientIds = query.clientId
      ? scope.includes(query.clientId)
        ? [query.clientId]
        : []
      : scope;

    const base: Prisma.EnterpriseFlaggedTransactionWhereInput = {
      clientUserId: { in: clientIds },
      ...(query.tag ? { tags: { array_contains: [query.tag] } } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: "insensitive" } },
              { description: { contains: query.q, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    // Counts follow clientId, tag and q, but ignore status so tabs stay right.
    const [unread, open, awaitingClient, resolved] = await Promise.all([
      prisma.enterpriseFlaggedTransaction.count({ where: { ...base, read: false } }),
      prisma.enterpriseFlaggedTransaction.count({
        where: { ...base, status: FLAGGED_STATUS.OPEN },
      }),
      prisma.enterpriseFlaggedTransaction.count({
        where: { ...base, status: FLAGGED_STATUS.AWAITING_CLIENT },
      }),
      prisma.enterpriseFlaggedTransaction.count({
        where: { ...base, status: FLAGGED_STATUS.RESOLVED },
      }),
    ]);

    const where: Prisma.EnterpriseFlaggedTransactionWhereInput = {
      ...base,
      ...(query.status ? { status: query.status } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.enterpriseFlaggedTransaction.count({ where }),
      prisma.enterpriseFlaggedTransaction.findMany({
        where,
        orderBy: { sentAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const names = new Map<string, string>();
    for (const id of new Set(rows.map((r) => r.clientUserId))) {
      names.set(id, await clientDisplayName(id));
    }

    return {
      items: rows.map((r) => toItem(r, names.get(r.clientUserId) ?? "Client")),
      counts: { unread, open, awaitingClient, resolved },
      total,
      page,
      limit,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    };
  },

  async update(
    consultantUserId: string,
    id: string,
    body: {
      status?: FlaggedStatus;
      resolutionNote?: string | null;
      read?: boolean;
    },
  ) {
    const scope = await consultantScope(consultantUserId);
    const row = await prisma.enterpriseFlaggedTransaction.findUnique({
      where: { id },
    });
    if (!row || !scope.includes(row.clientUserId)) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Flagged transaction not found");
    }
    if (body.status === FLAGGED_STATUS.AWAITING_CLIENT) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "awaiting_client is set when you comment on the transaction, not directly.",
      );
    }

    const data: Prisma.EnterpriseFlaggedTransactionUncheckedUpdateInput = {};
    if (body.read !== undefined) data.read = body.read;
    if (body.status === FLAGGED_STATUS.OPEN) {
      // Reopening clears the resolution fields.
      data.status = FLAGGED_STATUS.OPEN;
      data.resolvedAt = null;
      data.resolvedBy = null;
      data.resolutionNote = null;
    } else if (body.status === FLAGGED_STATUS.RESOLVED) {
      data.status = FLAGGED_STATUS.RESOLVED;
      data.resolvedAt = new Date();
      data.resolvedBy = await userName(consultantUserId);
      data.resolutionNote = body.resolutionNote ?? row.resolutionNote ?? null;
    } else if (body.resolutionNote !== undefined) {
      data.resolutionNote = body.resolutionNote;
    }

    const updated = await prisma.enterpriseFlaggedTransaction.update({
      where: { id: row.id },
      data,
    });
    return toItem(updated, await clientDisplayName(updated.clientUserId));
  },

  /** Consultant commented on a transaction with an unresolved flag. */
  async onConsultantComment(clientUserId: string, transactionId: string) {
    await prisma.enterpriseFlaggedTransaction.updateMany({
      where: {
        clientUserId,
        transactionId,
        status: { not: FLAGGED_STATUS.RESOLVED },
      },
      data: { status: FLAGGED_STATUS.AWAITING_CLIENT },
    });
  },

  /** Client replied on a transaction: unresolved flag goes back to open and unread. */
  async onClientReply(clientUserId: string, transactionId: string) {
    await prisma.enterpriseFlaggedTransaction.updateMany({
      where: {
        clientUserId,
        transactionId,
        status: { not: FLAGGED_STATUS.RESOLVED },
      },
      data: { status: FLAGGED_STATUS.OPEN, read: false },
    });
  },

  /**
   * Stores a batch sent by the AI service. Reopens an existing item for the
   * same transaction instead of creating a second one. Sends one notification
   * per batch to the client's active consultants.
   */
  async ingest(clientUserId: string, items: IngestItem[]) {
    let stored = 0;
    let skipped = 0;
    for (const item of items) {
      const kind = item.transactionId.startsWith("sale-")
        ? "sale"
        : item.transactionId.startsWith("expense-")
          ? "expense"
          : null;
      const rawId = kind ? item.transactionId.slice(kind.length + 1) : "";
      const owned = kind
        ? kind === "sale"
          ? await prisma.sale.findFirst({
              where: { id: rawId, userId: clientUserId, undoAt: null },
              select: { id: true },
            })
          : await prisma.expense.findFirst({
              where: { id: rawId, userId: clientUserId, undoAt: null },
              select: { id: true },
            })
        : null;
      if (!owned) {
        skipped++;
        continue;
      }

      const data = {
        name: item.name,
        description: item.description,
        date: new Date(`${item.date}T00:00:00.000Z`),
        amount: item.amount,
        type: item.type,
        tags: item.tags,
        clientNote: item.clientNote,
        sentAt: item.sentAt,
        status: FLAGGED_STATUS.OPEN,
        read: false,
        resolvedAt: null,
        resolvedBy: null,
        resolutionNote: null,
      };
      await prisma.enterpriseFlaggedTransaction.upsert({
        where: {
          clientUserId_transactionId: {
            clientUserId,
            transactionId: item.transactionId,
          },
        },
        create: { clientUserId, transactionId: item.transactionId, ...data },
        update: data,
      });
      stored++;
    }

    if (stored > 0) {
      await notifyClientConsultants(clientUserId, (clientName) => ({
        type: "flagged_transactions_received",
        title: "Transactions need your review",
        body: `${clientName} sent ${stored} flagged transaction${stored === 1 ? "" : "s"}`,
        actionUrl: `/flagged-transactions?clientId=${clientUserId}`,
      }));
    }

    return { received: items.length, stored, skipped };
  },
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates an AI batch. Throws 400 with the index of the first bad item. */
export function parseIngestBatch(raw: unknown): IngestItem[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpReplyError(HttpStatusCode.BAD_REQUEST, "items must be a non-empty array");
  }
  if (raw.length > 200) {
    throw new HttpReplyError(HttpStatusCode.BAD_REQUEST, "items may hold at most 200 entries");
  }
  return raw.map((entry, i) => {
    const fail = (msg: string): never => {
      throw new HttpReplyError(HttpStatusCode.BAD_REQUEST, `items[${i}]: ${msg}`);
    };
    if (!entry || typeof entry !== "object") fail("must be an object");
    const e = entry as Record<string, unknown>;
    if (typeof e.transactionId !== "string" || !/^(sale|expense)-.+$/.test(e.transactionId)) {
      fail("transactionId must start with sale- or expense-");
    }
    if (typeof e.name !== "string" || !e.name.trim()) fail("name is required");
    if (typeof e.date !== "string" || !ISO_DATE.test(e.date)) fail("date must be YYYY-MM-DD");
    if (typeof e.amount !== "number" || !Number.isFinite(e.amount) || e.amount <= 0) {
      fail("amount must be a positive number");
    }
    if (e.type !== "debit" && e.type !== "credit") fail("type must be debit or credit");
    const tags = e.tags ?? [];
    if (!Array.isArray(tags) || tags.some((t) => !(FLAGGED_TAGS as readonly string[]).includes(String(t)))) {
      fail("tags must be known reasons");
    }
    if (e.clientNote != null && (typeof e.clientNote !== "string" || e.clientNote.length > 1000)) {
      fail("clientNote must be a string up to 1000 characters");
    }
    const sentAt = e.sentAt ? new Date(String(e.sentAt)) : new Date();
    if (Number.isNaN(sentAt.getTime())) fail("sentAt must be an ISO date");
    return {
      transactionId: e.transactionId as string,
      name: (e.name as string).trim(),
      description: typeof e.description === "string" ? e.description.trim() || null : null,
      date: e.date as string,
      amount: e.amount as number,
      type: e.type as "debit" | "credit",
      tags: tags as FlaggedTag[],
      clientNote: typeof e.clientNote === "string" ? e.clientNote.trim() || null : null,
      sentAt,
    };
  });
}
