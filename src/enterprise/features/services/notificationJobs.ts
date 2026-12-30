import { prisma } from "../../../config/database";
import { daysUntilAmendmentWindowCloses } from "../../services/amendmentWindow";
import {
  clientDisplayName,
  notifyConsultant,
} from "./notificationService";
import {
  daysBetween,
  filingAlertSelect,
  filingSubject,
  obligationAlertSelect,
  obligationSubject,
  plural,
  reconcileDeadlineAlerts,
  relatedFilings,
  startOfUtcDay,
  upsertDeadlineAlert,
  type DeadlineSubject,
} from "./notificationContent";

const DAY_MS = 86_400_000;
const FILING_DUE_REMINDER_DAYS = 7;
const AMENDMENT_CLOSING_DAYS = 30;
const COMPLIANCE_LOOKAHEAD_DAYS = 7;
const JOB_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_RUN_DELAY_MS = 30_000;

type ClientMap = Map<string, string[]>;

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

/** One alert per return: filing_due (from 7 days out) that becomes filing_overdue. */
async function filingDeadlineNotifications(
  clients: ClientMap,
  today: Date,
): Promise<void> {
  if (clients.size === 0) return;
  const nameOf = nameCache();
  const horizon = new Date(today.getTime() + FILING_DUE_REMINDER_DAYS * DAY_MS);

  const filings = await prisma.taxPayable.findMany({
    where: {
      userId: { in: [...clients.keys()] },
      submittedAt: null,
      status: { notIn: ["submitted", "paid", "overpaid"] },
      filingDueDate: { lte: horizon },
    },
    select: filingAlertSelect,
  });

  // A PAYE obligation already paid in payroll settles the matching return.
  const paidObligations = await prisma.payrollObligation.findMany({
    where: { userId: { in: [...clients.keys()] }, status: "PAID" },
    select: obligationAlertSelect,
  });
  const paidInPayroll = new Set(
    [...(await relatedFilings(paidObligations)).values()].map((f) => f.id),
  );

  for (const f of filings) {
    if (paidInPayroll.has(f.id)) continue;
    const subject = filingSubject(f);
    if (subject.settled) continue;
    const clientName = await nameOf(f.userId);
    for (const consultantUserId of clients.get(f.userId) ?? []) {
      await upsertDeadlineAlert(consultantUserId, subject, clientName, today);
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
    select: obligationAlertSelect,
  });
  const related = await relatedFilings(obligations);

  for (const o of obligations) {
    const connected = clients.get(o.userId) ?? [];
    const recipients =
      o.assignedConsultantId && connected.includes(o.assignedConsultantId)
        ? [o.assignedConsultantId]
        : connected;
    const subject: DeadlineSubject = obligationSubject(o, related.get(o.id));
    if (subject.settled) continue;
    const clientName = await nameOf(o.userId);
    for (const consultantUserId of recipients) {
      await upsertDeadlineAlert(consultantUserId, subject, clientName, today);
    }
  }
}

let running = false;

export async function runNotificationJobs(now: Date = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const today = startOfUtcDay(now);
    const clients = await loadClientMap();
    await reconcileDeadlineAlerts({}, now);
    await filingDeadlineNotifications(clients, today);
    await amendmentClosingNotifications(clients, today);
    await complianceNotifications(clients, today);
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
