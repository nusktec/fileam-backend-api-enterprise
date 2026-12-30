import type { EnterpriseNotification as NotificationRow } from "@prisma/client";
import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import { parsePositiveInt } from "../utils";
import {
  DEADLINE_ALERT_TYPES,
  OLDER_ALERT_DAYS,
  clearAlertsForFiling,
  daysBetween,
  formatMoney,
  normalizeActionUrl,
  normalizeNotifications,
  reconcileDeadlineAlerts,
  storedBody,
  transactionDedupeKey,
  type LiveAlert,
} from "./notificationContent";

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
    message: row.body,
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
        body: storedBody(input),
        clientId: input.clientId ?? null,
        clientName: input.clientName ?? null,
        actionUrl: normalizeActionUrl(input),
        dedupeKey:
          input.dedupeKey ??
          transactionDedupeKey(input.type, input.actionUrl, input.consultantUserId),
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

type FeedItem = NotificationRow & { memberIds: string[]; grouped: boolean };

function isOlderAlert(a: LiveAlert, now: Date): boolean {
  return a.subject != null && daysBetween(a.subject.dueDate, now) > OLDER_ALERT_DAYS;
}

function groupAlerts(clientId: string, alerts: LiveAlert[]): FeedItem {
  const sorted = [...alerts].sort(
    (a, b) => b.subject!.dueDate.getTime() - a.subject!.dueDate.getTime(),
  );
  const lead = sorted[0]!;
  const subjects = sorted.map((a) => a.subject!);
  const total = subjects.reduce((s, x) => s + x.amount, 0);
  const labels = [...new Set(subjects.map((s) => s.label))].join(", ");
  const newest = subjects[0]!.period;
  const oldest = subjects[subjects.length - 1]!.period;
  const span = newest === oldest ? newest : `${oldest} to ${newest}`;
  const noun = subjects.every((s) => s.kind === "remittance")
    ? "remittances"
    : subjects.every((s) => s.kind === "return")
      ? "returns"
      : "returns and remittances";
  const name = lead.row.clientName?.trim();
  const linked = sorted.find((a) => a.subject!.kind === "return") ?? lead;
  return {
    ...lead.row,
    type: lead.subject!.kind === "return" ? "filing_overdue" : lead.row.type,
    title: `${sorted.length} older ${noun} overdue`,
    body: `${name ? `${name} has` : "There are"} ${sorted.length} older overdue ${noun} (${labels}) for ${span}, totalling ${formatMoney(total, lead.subject!.currency)}.`,
    actionUrl: linked.subject!.actionUrl,
    read: sorted.every((a) => a.row.read),
    createdAt: new Date(Math.max(...sorted.map((a) => a.row.createdAt.getTime()))),
    clientId,
    memberIds: sorted.map((a) => a.row.id),
    grouped: true,
  };
}

function feedFromAlerts(alerts: LiveAlert[], now: Date): FeedItem[] {
  const single = (row: NotificationRow): FeedItem => ({ ...row, memberIds: [row.id], grouped: false });
  const older = new Map<string, LiveAlert[]>();
  const items: FeedItem[] = [];
  for (const a of alerts) {
    if (isOlderAlert(a, now)) {
      const id = a.subject!.clientId;
      older.set(id, [...(older.get(id) ?? []), a]);
    } else {
      items.push(single(a.row));
    }
  }
  for (const [clientId, list] of older) {
    items.push(list.length > 1 ? groupAlerts(clientId, list) : single(list[0]!.row));
  }
  return items;
}

async function alertFeed(consultantUserId: string): Promise<FeedItem[]> {
  const now = new Date();
  return feedFromAlerts(await reconcileDeadlineAlerts({ consultantUserId }, now), now);
}

/** Removes alerts for a return once it has been filed or paid. */
export async function clearFilingAlerts(filingId: string): Promise<void> {
  await clearAlertsForFiling(filingId);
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

    const alerts = await alertFeed(consultantUserId);
    const othersWhere = {
      consultantUserId,
      type: { notIn: DEADLINE_ALERT_TYPES },
      ...(unreadOnly ? { read: false } : {}),
    };
    const [others, otherTotal, otherUnread] = await Promise.all([
      prisma.enterpriseNotification.findMany({
        where: othersWhere,
        orderBy: { createdAt: "desc" },
        take: page * limit,
      }),
      prisma.enterpriseNotification.count({ where: othersWhere }),
      prisma.enterpriseNotification.count({
        where: { consultantUserId, type: { notIn: DEADLINE_ALERT_TYPES }, read: false },
      }),
    ]);

    const unreadAlerts = alerts.filter((a) => !a.read);
    const visibleAlerts = unreadOnly ? unreadAlerts : alerts;
    const merged: FeedItem[] = [
      ...visibleAlerts,
      ...others.map((o) => ({ ...o, memberIds: [o.id], grouped: false })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const pageItems = merged.slice((page - 1) * limit, page * limit);
    const normalized = await normalizeNotifications(pageItems);
    const total = otherTotal + visibleAlerts.length;

    return {
      notifications: normalized.map((row, i) => {
        const item = pageItems[i]!;
        return item.grouped
          ? {
              ...mapRow({ ...row, body: item.body, actionUrl: item.actionUrl }),
              groupedCount: item.memberIds.length,
              notificationIds: item.memberIds,
            }
          : mapRow(row);
      }),
      unreadCount: otherUnread + unreadAlerts.length,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  },

  async unreadCount(consultantUserId: string) {
    const alerts = await alertFeed(consultantUserId);
    const otherUnread = await prisma.enterpriseNotification.count({
      where: { consultantUserId, type: { notIn: DEADLINE_ALERT_TYPES }, read: false },
    });
    return { unreadCount: otherUnread + alerts.filter((a) => !a.read).length };
  },

  async markRead(consultantUserId: string, notificationId: string) {
    const row = await prisma.enterpriseNotification.findFirst({
      where: { id: notificationId, consultantUserId },
      select: { id: true, read: true, type: true },
    });
    if (!row) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Notification not found");
    }
    if (DEADLINE_ALERT_TYPES.includes(row.type)) {
      const group = (await alertFeed(consultantUserId)).find(
        (a) => a.grouped && a.memberIds.includes(row.id),
      );
      if (group) {
        await prisma.enterpriseNotification.updateMany({
          where: { id: { in: group.memberIds }, consultantUserId, read: false },
          data: { read: true, readAt: new Date() },
        });
        return;
      }
    }
    if (!row.read) {
      await prisma.enterpriseNotification.updateMany({
        where: { id: row.id },
        data: { read: true, readAt: new Date() },
      });
    }
  },

  async markAllRead(consultantUserId: string) {
    const { unreadCount } = await this.unreadCount(consultantUserId);
    await prisma.enterpriseNotification.updateMany({
      where: { consultantUserId, read: false },
      data: { read: true, readAt: new Date() },
    });
    return { updatedCount: unreadCount };
  },
};