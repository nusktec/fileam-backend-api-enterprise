import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import { parsePositiveInt } from "../utils";

export const NOTIFICATION_TYPES = [
  "filing_due",
  "filing_overdue",
  "client_joined",
  "client_request_received",
  "consultant_revoked",
  "obligation_assigned",
  "sync_alert",
  "amendment_closing",
  "asset_review",
  "payment_confirmed",
  "compliance_alert",
  "flagged_transactions_received",
  "transaction_comment_reply",
  "transaction_flagged",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type NotifyInput = {
  consultantUserId: string;
  type: NotificationType;
  title: string;
  body: string;
  clientId?: string | null;
  clientName?: string | null;
  actionUrl?: string | null;
  /** Same key is only ever stored once (cron re-runs, retries). */
  dedupeKey?: string | null;
};

function mapRow(row: {
  id: string;
  type: string;
  title: string;
  body: string;
  clientId: string | null;
  clientName: string | null;
  read: boolean;
  actionUrl: string | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    clientId: row.clientId,
    clientName: row.clientName,
    read: row.read,
    actionUrl: row.actionUrl,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Display name for a client (mobile user): business name, organisation, person, then email. */
export async function clientDisplayName(clientUserId: string): Promise<string> {
  const [user, business] = await Promise.all([
    prisma.user.findUnique({
      where: { id: clientUserId },
      select: {
        organizationName: true,
        firstName: true,
        lastName: true,
        email: true,
      },
    }),
    prisma.business.findFirst({
      where: { userId: clientUserId },
      select: { name: true },
    }),
  ]);
  const person = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim();
  return (
    business?.name?.trim() ||
    user?.organizationName?.trim() ||
    person ||
    user?.email ||
    "Client"
  );
}

/** Consultants with an active connection to the client. */
export async function activeConsultantIds(
  clientUserId: string,
): Promise<string[]> {
  const rows = await prisma.consultantConnection.findMany({
    where: { userId: clientUserId, status: "active" },
    select: { consultantUserId: true },
  });
  return [...new Set(rows.map((r) => r.consultantUserId))];
}

/**
 * Stores a notification for one consultant. Never throws: notification
 * failures must not break the mobile or webhook write that triggered them.
 */
export async function notifyConsultant(input: NotifyInput): Promise<void> {
  try {
    const exists = await prisma.user.findUnique({
      where: { id: input.consultantUserId },
      select: { id: true },
    });
    if (!exists) return;

    if (input.dedupeKey) {
      const dup = await prisma.enterpriseNotification.findUnique({
        where: { dedupeKey: input.dedupeKey },
        select: { id: true },
      });
      if (dup) return;
    }

    await prisma.enterpriseNotification.create({
      data: {
        consultantUserId: input.consultantUserId,
        type: input.type,
        title: input.title,
        body: input.body,
        clientId: input.clientId ?? null,
        clientName: input.clientName ?? null,
        actionUrl: input.actionUrl ?? null,
        dedupeKey: input.dedupeKey ?? null,
      },
    });
  } catch {
    /* duplicate dedupeKey race or transient failure — ignore */
  }
}

/** Notifies every active consultant of a client. Never throws. */
export async function notifyClientConsultants(
  clientUserId: string,
  build: (
    clientName: string,
  ) => Omit<NotifyInput, "consultantUserId" | "clientId" | "clientName" | "dedupeKey"> & {
    dedupeKeyPrefix?: string;
  },
): Promise<void> {
  try {
    const [consultants, clientName] = await Promise.all([
      activeConsultantIds(clientUserId),
      clientDisplayName(clientUserId),
    ]);
    if (consultants.length === 0) return;
    const { dedupeKeyPrefix, ...rest } = build(clientName);
    await Promise.all(
      consultants.map((consultantUserId) =>
        notifyConsultant({
          ...rest,
          consultantUserId,
          clientId: clientUserId,
          clientName,
          dedupeKey: dedupeKeyPrefix
            ? `${dedupeKeyPrefix}:${consultantUserId}`
            : null,
        }),
      ),
    );
  } catch {
    /* never block the caller */
  }
}

export const featuresNotificationService = {
  async list(
    consultantUserId: string,
    query: { page?: unknown; limit?: unknown; unreadOnly?: unknown },
  ) {
    const page = parsePositiveInt(query.page, 1);
    const limit = Math.min(parsePositiveInt(query.limit, 20), 100);
    const unreadOnly =
      query.unreadOnly === true ||
      String(query.unreadOnly ?? "").toLowerCase() === "true";

    const where = {
      consultantUserId,
      ...(unreadOnly ? { read: false } : {}),
    };

    const [rows, total, unreadCount] = await Promise.all([
      prisma.enterpriseNotification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.enterpriseNotification.count({ where }),
      prisma.enterpriseNotification.count({
        where: { consultantUserId, read: false },
      }),
    ]);

    return {
      notifications: rows.map(mapRow),
      unreadCount,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  },

  async unreadCount(consultantUserId: string) {
    const unreadCount = await prisma.enterpriseNotification.count({
      where: { consultantUserId, read: false },
    });
    return { unreadCount };
  },

  async markRead(consultantUserId: string, notificationId: string) {
    const row = await prisma.enterpriseNotification.findFirst({
      where: { id: notificationId, consultantUserId },
      select: { id: true, read: true },
    });
    if (!row) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Notification not found");
    }
    if (!row.read) {
      await prisma.enterpriseNotification.update({
        where: { id: row.id },
        data: { read: true, readAt: new Date() },
      });
    }
  },

  async markAllRead(consultantUserId: string) {
    const result = await prisma.enterpriseNotification.updateMany({
      where: { consultantUserId, read: false },
      data: { read: true, readAt: new Date() },
    });
    return { updatedCount: result.count };
  },
};
