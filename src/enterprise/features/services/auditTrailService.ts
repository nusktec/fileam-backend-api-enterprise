import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import {
  ACTOR_TYPES,
  AUDIT_CATEGORIES,
  AUDIT_EVENT_TYPES,
  HIGH_RISK_AMOUNT,
} from "../constants";
import { decimalToNumber, formatYmd, parsePositiveInt } from "../utils";
import { canAccessClient } from "../../services/enterpriseManagedEntitiesService";

function isHighRisk(input: {
  amount: number;
  category: string;
  type: string;
  priorCount: number;
}): boolean {
  if (input.amount > HIGH_RISK_AMOUNT) return true;
  if (
    input.category === AUDIT_CATEGORIES.INCOME &&
    input.type === AUDIT_EVENT_TYPES.DELETED
  ) {
    return true;
  }
  if (input.priorCount >= 1) return true;
  return false;
}

function emptyAuditResult(page: number, limit: number) {
  return {
    entries: [] as never[],
    total: 0,
    page,
    totalPages: 1,
    items: [] as never[],
    pagination: { total: 0, page, limit, totalPages: 1 },
    summary: {
      deletedCount: 0,
      highRiskCount: 0,
      resetCount: 0,
      totalDeletedValue: 0,
    },
  };
}

export const featuresAuditTrailService = {
  async list(
    consultantUserId: string,
    opts: {
      clientId?: string;
      type?: string;
      highRisk?: boolean;
      page?: unknown;
      limit?: unknown;
      search?: string;
      module?: string;
      actor?: string;
      dateFrom?: string;
      dateTo?: string;
    },
  ) {
    const page = parsePositiveInt(opts.page, 1);
    const limit = parsePositiveInt(opts.limit, 50);

    const clientFilter: string[] = [];
    if (opts.clientId) {
      const access = await canAccessClient(consultantUserId, opts.clientId);
      if (!access.allowed) {
        return emptyAuditResult(page, limit);
      }
      clientFilter.push(opts.clientId);
    } else {
      const connections = await prisma.consultantConnection.findMany({
        where: { consultantUserId, status: "active" },
        select: { userId: true },
      });
      clientFilter.push(...connections.map((c) => c.userId));
    }

    const where: {
      clientUserId: { in: string[] };
      type?: string;
      highRisk?: boolean;
      actor?: { contains: string; mode: "insensitive" };
      createdAt?: { gte?: Date; lte?: Date };
      OR?: Array<Record<string, unknown>>;
    } = {
      clientUserId: { in: clientFilter.length ? clientFilter : ["__none__"] },
    };
    // Exact type filter. Types not recorded by this module (login, modified)
    // match no rows rather than being ignored.
    if (opts.type?.trim()) {
      where.type = opts.type.trim();
    }
    if (opts.highRisk === true) where.highRisk = true;
    if (opts.module && opts.module !== "transactions") {
      return emptyAuditResult(page, limit);
    }
    if (opts.actor?.trim()) {
      where.actor = { contains: opts.actor.trim(), mode: "insensitive" };
    }
    if (opts.dateFrom || opts.dateTo) {
      where.createdAt = {
        ...(opts.dateFrom ? { gte: new Date(opts.dateFrom) } : {}),
        ...(opts.dateTo ? { lte: new Date(opts.dateTo) } : {}),
      };
    }
    if (opts.search?.trim()) {
      const q = opts.search.trim();
      where.OR = [
        { txId: { contains: q, mode: "insensitive" } },
        { clientName: { contains: q, mode: "insensitive" } },
        { actor: { contains: q, mode: "insensitive" } },
        { reason: { contains: q, mode: "insensitive" } },
      ];
    }

    // Summary covers the full filtered dataset (client, date, actor, search),
    // independent of the type filter and pagination.
    const summaryBase = { ...where };
    delete summaryBase.type;

    const [total, rows, deletedCount, resetCount, highRiskCount, deletedAgg] =
      await Promise.all([
      prisma.enterpriseAuditTrailEvent.count({ where }),
      prisma.enterpriseAuditTrailEvent.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.enterpriseAuditTrailEvent.count({
        where: { ...summaryBase, type: AUDIT_EVENT_TYPES.DELETED },
      }),
      prisma.enterpriseAuditTrailEvent.count({
        where: { ...summaryBase, type: AUDIT_EVENT_TYPES.RESET },
      }),
      prisma.enterpriseAuditTrailEvent.count({
        where: { ...summaryBase, highRisk: true },
      }),
      prisma.enterpriseAuditTrailEvent.aggregate({
        where: { ...summaryBase, type: AUDIT_EVENT_TYPES.DELETED },
        _sum: { amount: true },
      }),
    ]);

    const entries = rows.map((r) => ({
      id: r.id,
      type: r.type,
      action: r.reason ?? r.type,
      resourceId: r.txId,
      resourceLabel: r.reason ?? r.category,
      clientId: r.clientUserId,
      clientName: r.clientName,
      actor: r.actor,
      actorRole: r.actorType,
      actorType: r.actorType,
      ipAddress: null as string | null,
      createdAt: r.createdAt.toISOString(),
      flagged: r.flagged,
      reviewNote: r.reviewNote,
      txId: r.txId,
      amount: decimalToNumber(r.amount),
      highRisk: r.highRisk,
      reason: r.reason,
      category: r.category,
      module: "transactions",
      transactionDate: formatYmd(r.transactionDate),
      reviewed: r.reviewed,
      reviewedBy: r.reviewedBy,
      reviewedAt: r.reviewedAt?.toISOString() ?? null,
      actionUrl: r.type.startsWith("filing_")
        ? `/clients/${r.clientUserId}/filings/${r.txId}`
        : `/clients/${r.clientUserId}/transactions/${r.txId}`,
      highRiskRule:
        "High risk if amount > ₦500,000, an income record was deleted, or the same transaction already has a prior delete or reset.",
    }));
    const totalPages = Math.max(1, Math.ceil(total / limit));
    return {
      entries,
      total,
      page,
      totalPages,
      items: entries,
      pagination: { total, page, limit, totalPages },
      summary: {
        deletedCount,
        highRiskCount,
        resetCount,
        totalDeletedValue: decimalToNumber(deletedAgg._sum.amount),
      },
    };
  },

  async review(
    consultantUserId: string,
    eventId: string,
    note: string,
    reviewerName: string,
  ) {
    const event = await prisma.enterpriseAuditTrailEvent.findUnique({
      where: { id: eventId },
    });
    if (!event) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Audit item not found");
    }
    const access = await canAccessClient(consultantUserId, event.clientUserId);
    if (!access.allowed) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Audit item not found");
    }

    const updated = await prisma.enterpriseAuditTrailEvent.update({
      where: { id: eventId },
      data: {
        reviewed: true,
        reviewedBy: reviewerName,
        reviewNote: note,
        reviewedAt: new Date(),
      },
    });

    return {
      id: updated.id,
      reviewed: true,
      reviewedBy: updated.reviewedBy,
      reviewNote: updated.reviewNote,
      reviewedAt: updated.reviewedAt!.toISOString(),
    };
  },

  async flag(consultantUserId: string, eventId: string, _note: string) {
    const event = await prisma.enterpriseAuditTrailEvent.findUnique({
      where: { id: eventId },
    });
    if (!event) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Audit item not found");
    }
    const access = await canAccessClient(consultantUserId, event.clientUserId);
    if (!access.allowed) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Audit item not found");
    }

    const flaggedAt = new Date();
    const updated = await prisma.enterpriseAuditTrailEvent.update({
      where: { id: eventId },
      data: { flagged: true, flaggedAt },
    });

    return {
      id: updated.id,
      flagged: true,
      flaggedAt: flaggedAt.toISOString(),
    };
  },

  /** Helper for other services to record deleted/reset events with high-risk rules. */
  async recordEvent(input: {
    txId: string;
    clientUserId: string;
    clientName: string;
    amount: number;
    actor: string;
    actorType: typeof ACTOR_TYPES.MOBILE_USER | typeof ACTOR_TYPES.CONSULTANT;
    type: string;
    reason?: string;
    category: typeof AUDIT_CATEGORIES.INCOME | typeof AUDIT_CATEGORIES.EXPENSE;
    transactionDate: Date;
    /** Overrides the computed high-risk flag. */
    highRisk?: boolean;
  }) {
    const priorCount = await prisma.enterpriseAuditTrailEvent.count({
      where: {
        txId: input.txId,
        clientUserId: input.clientUserId,
        type: { in: [AUDIT_EVENT_TYPES.DELETED, AUDIT_EVENT_TYPES.RESET] },
      },
    });
    const highRisk = input.highRisk ?? isHighRisk({
      amount: input.amount,
      category: input.category,
      type: input.type,
      priorCount,
    });

    return prisma.enterpriseAuditTrailEvent.create({
      data: {
        txId: input.txId,
        clientUserId: input.clientUserId,
        clientName: input.clientName,
        amount: input.amount,
        actor: input.actor,
        actorType: input.actorType,
        type: input.type,
        highRisk,
        reason: input.reason,
        category: input.category,
        transactionDate: input.transactionDate,
      },
    });
  },
};
