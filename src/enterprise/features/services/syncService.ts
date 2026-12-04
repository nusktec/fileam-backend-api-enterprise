import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import { canAccessClient } from "../../services/enterpriseManagedEntitiesService";
import { PIPELINE_STAGES, RECORD_TYPES } from "../constants";
import { parsePositiveInt } from "../utils";

const SYNC_RESOLUTIONS = ["merge", "keep_enterprise"] as const;
type SyncResolution = (typeof SYNC_RESOLUTIONS)[number];

function startOfUtcDay(d = new Date()): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

async function ensureSyncState(clientUserId: string) {
  return prisma.enterpriseSyncState.upsert({
    where: { clientUserId },
    create: { clientUserId, syncStatus: "active", lastSyncAt: new Date() },
    update: {},
  });
}

export const featuresSyncService = {
  async getStatus(clientUserId: string) {
    const state = await ensureSyncState(clientUserId);
    const today = startOfUtcDay();

    const [
      salesToday,
      expensesToday,
      pendingReview,
      conflicts,
      salesEvidence,
      salesTotal,
      expensesEvidence,
      expensesTotal,
    ] = await Promise.all([
      prisma.sale.count({
        where: { userId: clientUserId, createdAt: { gte: today }, undoAt: null },
      }),
      prisma.expense.count({
        where: { userId: clientUserId, createdAt: { gte: today }, undoAt: null },
      }),
      prisma.enterprisePipelineStage.count({
        where: {
          clientUserId,
          pipelineStage: { not: PIPELINE_STAGES.FINALIZED },
        },
      }),
      prisma.enterpriseSyncConflict.count({
        where: { clientUserId, status: "unresolved" },
      }),
      prisma.sale.count({
        where: {
          userId: clientUserId,
          undoAt: null,
          evidenceVaultId: { not: null },
        },
      }),
      prisma.sale.count({ where: { userId: clientUserId, undoAt: null } }),
      prisma.expense.count({
        where: {
          userId: clientUserId,
          undoAt: null,
          receiptUrl: { not: null },
        },
      }),
      prisma.expense.count({ where: { userId: clientUserId, undoAt: null } }),
    ]);

    const modules = new Set<string>();
    if (salesToday > 0) modules.add("Sales");
    if (expensesToday > 0) modules.add("Expenses");

    const unstagedSales = await prisma.sale.count({
      where: {
        userId: clientUserId,
        undoAt: null,
        NOT: {
          id: {
            in: (
              await prisma.enterprisePipelineStage.findMany({
                where: { clientUserId, recordType: RECORD_TYPES.SALE },
                select: { recordId: true },
              })
            ).map((r) => r.recordId),
          },
        },
      },
    });
    const unstagedExpenses = await prisma.expense.count({
      where: {
        userId: clientUserId,
        undoAt: null,
        NOT: {
          id: {
            in: (
              await prisma.enterprisePipelineStage.findMany({
                where: { clientUserId, recordType: RECORD_TYPES.EXPENSE },
                select: { recordId: true },
              })
            ).map((r) => r.recordId),
          },
        },
      },
    });

    return {
      lastSyncAt: (state.lastSyncAt ?? state.updatedAt).toISOString(),
      syncStatus: state.syncStatus,
      receivedToday: salesToday + expensesToday,
      receivedModules: modules.size,
      pendingReview: pendingReview + unstagedSales + unstagedExpenses,
      conflicts,
      evidenceMatchedCount: salesEvidence + expensesEvidence,
      evidenceTotal: salesTotal + expensesTotal,
    };
  },

  async getActivity(
    clientUserId: string,
    pageRaw?: unknown,
    limitRaw?: unknown,
  ) {
    const page = parsePositiveInt(pageRaw, 1);
    const limit = parsePositiveInt(limitRaw, 20);
    const [total, rows] = await Promise.all([
      prisma.enterpriseSyncActivity.count({ where: { clientUserId } }),
      prisma.enterpriseSyncActivity.findMany({
        where: { clientUserId },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return {
      activity: rows.map((r) => ({
        id: r.id,
        module: r.module,
        description: r.description,
        createdAt: r.createdAt.toISOString(),
        recordCount: r.recordCount,
        hasConflict: r.hasConflict,
        badge: r.badge,
      })),
      pagination: { total, page, limit },
    };
  },

  async getConflicts(clientUserId: string) {
    const rows = await prisma.enterpriseSyncConflict.findMany({
      where: { clientUserId, status: "unresolved" },
      orderBy: { createdAt: "desc" },
    });
    return {
      conflicts: rows.map((r) => ({
        id: r.id,
        module: r.module,
        recordId: r.recordId,
        description: r.description,
        createdAt: r.createdAt.toISOString(),
        mobileValue: r.mobileValue,
        enterpriseValue: r.enterpriseValue,
        status: r.status,
      })),
    };
  },

  /**
   * Resolves one conflict. 404 when it does not exist or is already resolved;
   * 403 when it belongs to a client outside the consultant's scope.
   * merge: keeps both sides and logs that duplicates need review.
   * keep_enterprise: discards the mobile update and keeps the ledger entry.
   */
  async resolveConflict(
    consultantUserId: string,
    conflictId: string,
    resolutionRaw: unknown,
    bodyClientId?: string,
  ) {
    const resolution = String(resolutionRaw ?? "").trim();
    if (!SYNC_RESOLUTIONS.includes(resolution as SyncResolution)) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "resolution must be merge or keep_enterprise",
      );
    }

    const row = await prisma.enterpriseSyncConflict.findUnique({
      where: { id: conflictId },
    });
    if (!row) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Conflict not found");
    }

    const access = await canAccessClient(consultantUserId, row.clientUserId);
    if (
      !access.allowed ||
      (bodyClientId && bodyClientId.trim() !== row.clientUserId)
    ) {
      throw new HttpReplyError(
        HttpStatusCode.FORBIDDEN,
        "Conflict is outside your client scope",
      );
    }
    if (row.status !== "unresolved") {
      throw new HttpReplyError(
        HttpStatusCode.NOT_FOUND,
        "Conflict has already been resolved",
      );
    }

    const resolvedAt = new Date();
    const claimed = await prisma.enterpriseSyncConflict.updateMany({
      where: { id: row.id, status: "unresolved" },
      data: { status: "resolved", resolution, resolvedAt },
    });
    if (claimed.count === 0) {
      throw new HttpReplyError(
        HttpStatusCode.NOT_FOUND,
        "Conflict has already been resolved",
      );
    }

    await prisma.enterpriseSyncActivity.create({
      data: {
        clientUserId: row.clientUserId,
        module: row.module,
        description:
          resolution === "merge"
            ? `Conflict merged on ${row.recordId}; duplicates flagged for review`
            : `Conflict on ${row.recordId} resolved; enterprise entry kept`,
        recordCount: 1,
        hasConflict: resolution === "merge",
        badge: resolution === "merge" ? "Review duplicates" : "Resolved",
      },
    });

    return {
      conflictId: row.id,
      resolution,
      resolvedAt: resolvedAt.toISOString(),
    };
  },

  async pull(clientUserId: string) {
    const today = startOfUtcDay();
    const [sales, expenses] = await Promise.all([
      prisma.sale.findMany({
        where: { userId: clientUserId, createdAt: { gte: today }, undoAt: null },
        select: { id: true },
      }),
      prisma.expense.findMany({
        where: {
          userId: clientUserId,
          createdAt: { gte: today },
          undoAt: null,
        },
        select: { id: true },
      }),
    ]);

    const newRecords = sales.length + expenses.length;
    const pulledAt = new Date();

    await prisma.enterpriseSyncState.upsert({
      where: { clientUserId },
      create: {
        clientUserId,
        lastSyncAt: pulledAt,
        syncStatus: "active",
      },
      update: { lastSyncAt: pulledAt, syncStatus: "active" },
    });

    if (newRecords > 0) {
      const modules: string[] = [];
      if (sales.length) modules.push("Sales");
      if (expenses.length) modules.push("Expenses");
      await prisma.enterpriseSyncActivity.create({
        data: {
          clientUserId,
          module: modules.join(", ") || "Sync",
          description: `${newRecords} record${newRecords === 1 ? "" : "s"} received from mobile`,
          recordCount: newRecords,
          hasConflict: false,
          badge: `${newRecords} record${newRecords === 1 ? "" : "s"}`,
        },
      });
    }

    return {
      pulledAt: pulledAt.toISOString(),
      newRecords,
    };
  },
};
