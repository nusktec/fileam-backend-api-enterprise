import { prisma } from "../../../config/database";
import { daysUntilAmendmentWindowCloses } from "../../services/amendmentWindow";
import { MONTH_NAMES } from "../constants";
import {
  clientDisplayName,
  notifyConsultant,
} from "./notificationService";

const DAY_MS = 86_400_000;
const FILING_DUE_REMINDER_DAYS = [7, 3, 1];
const AMENDMENT_CLOSING_DAYS = 30;
const COMPLIANCE_LOOKAHEAD_DAYS = 7;
const JOB_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 30_000;

type ClientMap = Map<string, string[]>;

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

function formatDate(d: Date): string {
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]!.slice(0, 3)} ${d.getUTCFullYear()}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** clientUserId → consultants with an active connection. */
async function loadClientMap(): Promise<ClientMap> {
  const rows = await prisma.consultantConnection.findMany({
    where: { status: "active" },
    select: { userId: true, consultantUserId: true },
  });
  const map: ClientMap = new Map();
  for (const r of rows) {
    const list = map.get(r.userId) ?? [];
    if (!list.includes(r.consultantUserId)) list.push(r.consultantUserId);
    map.set(r.userId, list);
  }
  return map;
}

function nameCache() {
  const cache = new Map<string, string>();
  return async (clientUserId: string): Promise<string> => {
    const hit = cache.get(clientUserId);
    if (hit) return hit;
    const name = await clientDisplayName(clientUserId);
    cache.set(clientUserId, name);
    return name;
  };
}

function filingPeriodLabel(taxType: string, year: number, month: number): string {
  if (taxType === "CIT" || month < 1 || month > 12) return String(year);
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

/** filing_due (7/3/1 days away) and filing_overdue (deadline passed, not submitted). */
async function filingDeadlineNotifications(
  clients: ClientMap,
  today: Date,
): Promise<void> {
  if (clients.size === 0) return;
  const nameOf = nameCache();
  const horizon = new Date(today.getTime() + 7 * DAY_MS);

  const filings = await prisma.taxPayable.findMany({
    where: {
      userId: { in: [...clients.keys()] },
      submittedAt: null,
      status: { notIn: ["submitted", "paid", "overpaid"] },
      filingDueDate: { lte: horizon },
    },
    select: {
      id: true,
      userId: true,
      taxType: true,
      periodYear: true,
      periodMonth: true,
      filingDueDate: true,
    },
  });

  for (const f of filings) {
    const days = daysBetween(today, startOfUtcDay(f.filingDueDate));
    const isOverdue = days < 0;
    if (!isOverdue && !FILING_DUE_REMINDER_DAYS.includes(days)) continue;

    const clientName = await nameOf(f.userId);
    const period = filingPeriodLabel(f.taxType, f.periodYear, f.periodMonth);
    const consultants = clients.get(f.userId) ?? [];

    for (const consultantUserId of consultants) {
      await notifyConsultant(
        isOverdue
          ? {
              consultantUserId,
              type: "filing_overdue",
              title: `${f.taxType} return overdue`,
              body: `${clientName} — ${period} ${f.taxType} return was due on ${formatDate(f.filingDueDate)} and has not been submitted.`,
              clientId: f.userId,
              clientName,
              actionUrl: `/clients/${f.userId}/transactions`,
              dedupeKey: `filing_overdue:${f.id}:${consultantUserId}`,
            }
          : {
              consultantUserId,
              type: "filing_due",
              title: `${f.taxType} return due in ${plural(days, "day")}`,
              body: `${clientName} — ${period} ${f.taxType} return is due on ${formatDate(f.filingDueDate)}.`,
              clientId: f.userId,
              clientName,
              actionUrl: `/clients/${f.userId}/transactions`,
              dedupeKey: `filing_due:${f.id}:${days}:${consultantUserId}`,
            },
      );
    }
  }
}

/** amendment_closing: a client's tax-year amendment window closes within 30 days. */
async function amendmentClosingNotifications(
  clients: ClientMap,
  today: Date,
): Promise<void> {
  if (clients.size === 0) return;
  const nameOf = nameCache();
  const currentYear = today.getUTCFullYear();

  for (let taxYear = currentYear - 3; taxYear <= currentYear; taxYear++) {
    const days = daysUntilAmendmentWindowCloses(taxYear, today);
    if (days < 0 || days > AMENDMENT_CLOSING_DAYS) continue;

    const rows = await prisma.taxPayable.findMany({
      where: { userId: { in: [...clients.keys()] }, periodYear: taxYear },
      select: { userId: true },
      distinct: ["userId"],
    });

    for (const { userId } of rows) {
      const clientName = await nameOf(userId);
      for (const consultantUserId of clients.get(userId) ?? []) {
        await notifyConsultant({
          consultantUserId,
          type: "amendment_closing",
          title: `Amendment window closing for ${taxYear}`,
          body: `${clientName} — the amendment window for tax year ${taxYear} closes on 31 Dec ${taxYear + 2} (${plural(days, "day")} left).`,
          clientId: userId,
          clientName,
          actionUrl: `/clients/${userId}`,
          dedupeKey: `amendment_closing:${userId}:${taxYear}:${consultantUserId}`,
        });
      }
    }
  }
}

/** compliance_alert: PAYE / NHF / pension obligations approaching or past due. */
async function complianceNotifications(
  clients: ClientMap,
  today: Date,
): Promise<void> {
  if (clients.size === 0) return;
  const nameOf = nameCache();
  const horizon = new Date(today.getTime() + COMPLIANCE_LOOKAHEAD_DAYS * DAY_MS);

  const obligations = await prisma.payrollObligation.findMany({
    where: {
      userId: { in: [...clients.keys()] },
      status: "PENDING",
      dueDate: { lte: horizon },
    },
    select: {
      id: true,
      userId: true,
      type: true,
      period: true,
      dueDate: true,
      assignedConsultantId: true,
    },
  });

  for (const o of obligations) {
    const connected = clients.get(o.userId) ?? [];
    const recipients =
      o.assignedConsultantId && connected.includes(o.assignedConsultantId)
        ? [o.assignedConsultantId]
        : connected;
    const days = daysBetween(today, startOfUtcDay(o.dueDate));
    const overdue = days < 0;
    const clientName = await nameOf(o.userId);

    for (const consultantUserId of recipients) {
      await notifyConsultant({
        consultantUserId,
        type: "compliance_alert",
        title: overdue
          ? `${o.type} remittance overdue`
          : `${o.type} remittance due in ${plural(days, "day")}`,
        body: overdue
          ? `${clientName} — ${o.type} remittance for ${o.period} was due on ${formatDate(o.dueDate)} and is unpaid.`
          : `${clientName} — ${o.type} remittance for ${o.period} is due on ${formatDate(o.dueDate)}.`,
        clientId: o.userId,
        clientName,
        actionUrl: `/clients/${o.userId}`,
        dedupeKey: `compliance_alert:${o.id}:${overdue ? "overdue" : "upcoming"}:${consultantUserId}`,
      });
    }
  }
}

async function groupAndClearFilingAlerts(): Promise<void> {
  const open = await prisma.enterpriseNotification.findMany({
    where: {
      read: false,
      type: { in: ["filing_due", "filing_overdue", "compliance_alert"] },
    },
    orderBy: { createdAt: "desc" },
  });
  const keep = new Set<string>();
  for (const row of open) {
    const filingId = (row.dedupeKey ?? "").split(":")[1];
    if (filingId) {
      const payable = await prisma.taxPayable.findUnique({
        where: { id: filingId },
        select: { submittedAt: true, status: true },
      });
      if (
        payable &&
        (payable.submittedAt ||
          payable.status === "paid" ||
          payable.status === "overpaid" ||
          payable.status === "submitted")
      ) {
        await prisma.enterpriseNotification.update({
          where: { id: row.id },
          data: { read: true },
        });
        continue;
      }
    }
    const groupKey = `${row.consultantUserId}:${row.clientId ?? ""}:${row.type}`;
    if (keep.has(groupKey) && row.createdAt.getTime() < Date.now() - 86_400_000) {
      await prisma.enterpriseNotification.update({
        where: { id: row.id },
        data: { read: true },
      });
      continue;
    }
    keep.add(groupKey);
  }
}

let running = false;

export async function runNotificationJobs(now: Date = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const today = startOfUtcDay(now);
    const clients = await loadClientMap();
    await filingDeadlineNotifications(clients, today);
    await amendmentClosingNotifications(clients, today);
    await complianceNotifications(clients, today);
    await groupAndClearFilingAlerts();
  } catch (error) {
    console.error("Notification jobs failed:", error);
  } finally {
    running = false;
  }
}

/**
 * Starts the in-process scheduler (hourly). Runs are idempotent through the
 * notification dedupe keys, so restarts and overlapping instances do not
 * create duplicates. Disable with NOTIFICATION_JOBS_ENABLED=false.
 */
export function startNotificationScheduler(): void {
  if (process.env.NOTIFICATION_JOBS_ENABLED === "false") return;
  setTimeout(() => void runNotificationJobs(), FIRST_RUN_DELAY_MS).unref();
  setInterval(() => void runNotificationJobs(), JOB_INTERVAL_MS).unref();
}
