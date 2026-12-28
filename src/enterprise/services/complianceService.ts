import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import { countRecordsWithoutProof } from "../../utils/missingProof";

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

function periodLabel(year: number, month: number): string {
  return `${new Date(year, month - 1).toLocaleString("default", { month: "long" })} ${year}`;
}

const DAY_MS = 86_400_000;
export const UPCOMING_DEFAULT_DAYS = 90;

export type DeadlinePageQuery = {
  /** Upcoming only: deadlines within the next N days. 0 = all future deadlines. */
  days?: number;
  page?: number;
  limit?: number;
};

/** Start of the given local day as a UTC-midnight Date (filingDueDate is a DATE column). */
function utcDayStart(d: Date): Date {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

export async function getComplianceStats(
  consultantUserId: string,
  clientUserId?: string,
) {
  const connections = await prisma.consultantConnection.findMany({
    where: {
      consultantUserId,
      status: "active",
      ...(clientUserId ? { userId: clientUserId } : {}),
    },
    select: { userId: true },
  });
  const clientUserIds = connections.map((c) => c.userId);
  if (clientUserIds.length === 0) {
    return {
      pendingFilings: 0,
      paymentDues: 0,
      completedFilings: 0,
      overdueCount: 0,
      dueThisWeek: 0,
      amountDue: 0,
      recordsWithoutProof: 0,
    };
  }

  const { taxPayablesService } = await import(
    "../../mobile/services/taxPayablesService"
  );
  for (const id of clientUserIds) {
    await taxPayablesService.ensurePayablesForUser(id, 1).catch(() => undefined);
  }

  const payables = await prisma.taxPayable.findMany({
    where: { userId: { in: clientUserIds } },
    include: { payments: { where: { status: "completed" } } },
  });

  let pendingFilings = 0;
  let paymentDues = 0;
  let completedFilings = 0;
  let overdueCount = 0;
  let dueThisWeek = 0;
  let amountDue = 0;
  const now = new Date();
  const weekEnd = new Date(now);
  weekEnd.setDate(weekEnd.getDate() + 7);

  for (const p of payables) {
    const totalPayable = decimalToNumber(p.totalPayable);
    const totalPaid = p.payments.reduce(
      (s, r) => s + decimalToNumber(r.amountPaid),
      0,
    );

    if (p.status === "paid" || totalPaid >= totalPayable) {
      completedFilings++;
    } else if (p.submittedAt) {
      paymentDues++;
      amountDue += Math.max(0, totalPayable - totalPaid);
    } else {
      pendingFilings++;
      amountDue += Math.max(0, totalPayable - totalPaid);
    }
    const due = new Date(p.filingDueDate);
    if (p.status !== "paid" && totalPaid < totalPayable) {
      if (due < now) overdueCount++;
      else if (due <= weekEnd) dueThisWeek++;
    }
  }

  const proof = await Promise.all(
    clientUserIds.map((id) => countRecordsWithoutProof(id)),
  );
  const recordsWithoutProof = proof.reduce(
    (sum, row) => sum + row.recordsWithoutProof,
    0,
  );

  return {
    pendingFilings,
    paymentDues,
    completedFilings,
    overdueCount,
    dueThisWeek,
    amountDue: Math.round(amountDue),
    recordsWithoutProof,
  };
}

/**
 * Unresolved filings (not submitted, not paid) for the consultant's active
 * clients whose deadline falls in [from, to). Date filtering happens in the
 * database; the paid-in-full check needs payment totals so it runs in memory.
 */
async function unresolvedFilingDeadlines(
  consultantUserId: string,
  range: { gte?: Date; lt?: Date },
  status: "Pending" | "Overdue",
) {
  const connections = await prisma.consultantConnection.findMany({
    where: { consultantUserId, status: "active" },
    include: {
      user: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          organizationName: true,
          email: true,
        },
      },
    },
  });
  const clientUserIds = connections.map((c) => c.userId);
  if (clientUserIds.length === 0) return [];

  const payables = await prisma.taxPayable.findMany({
    where: {
      userId: { in: clientUserIds },
      submittedAt: null,
      status: { notIn: ["paid"] },
      filingDueDate: range,
    },
    orderBy: { filingDueDate: "asc" },
    include: { payments: { where: { status: "completed" } } },
  });

  const userById = new Map(connections.map((c) => [c.userId, c.user]));

  return payables
    .filter((p) => {
      const totalPaid = p.payments.reduce(
        (s, r) => s + decimalToNumber(r.amountPaid),
        0,
      );
      return totalPaid < decimalToNumber(p.totalPayable);
    })
    .map((p) => {
      const user = userById.get(p.userId);
      const personName = [user?.firstName, user?.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();
      const clientName =
        user?.organizationName || personName || user?.email || "Unknown";

      return {
        id: p.id,
        filingId: p.id,
        clientId: p.userId,
        client: clientName,
        taxType: p.taxType,
        periodLabel: periodLabel(p.periodYear, p.periodMonth),
        deadline: p.filingDueDate,
        status,
        action: "view",
      };
    });
}

function paginate<T>(rows: T[], page: number, limit: number) {
  const total = rows.length;
  const start = (page - 1) * limit;
  return {
    items: rows.slice(start, start + limit),
    total,
    page,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

/**
 * Unresolved filings with deadline today or later. `days` limits the window
 * to the next N days (0 = no upper bound).
 */
export async function getUpcomingDeadlines(
  consultantUserId: string,
  opts: DeadlinePageQuery = {},
) {
  const days = opts.days ?? UPCOMING_DEFAULT_DAYS;
  const page = Math.max(1, opts.page ?? 1);
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);

  const today = utcDayStart(new Date());
  const range: { gte: Date; lt?: Date } = { gte: today };
  if (days > 0) {
    range.lt = new Date(today.getTime() + days * DAY_MS + DAY_MS);
  }

  const rows = await unresolvedFilingDeadlines(consultantUserId, range, "Pending");
  const { items, total, totalPages } = paginate(rows, page, limit);
  return { deadlines: items, total, page, totalPages };
}

/** Unresolved filings whose deadline has already passed. */
export async function getOverdueDeadlines(
  consultantUserId: string,
  opts: { page?: number; limit?: number } = {},
) {
  const page = Math.max(1, opts.page ?? 1);
  const limit = Math.min(Math.max(1, opts.limit ?? 20), 100);
  const today = utcDayStart(new Date());

  const rows = await unresolvedFilingDeadlines(
    consultantUserId,
    { lt: today },
    "Overdue",
  );
  const { items, total, totalPages } = paginate(rows, page, limit);
  return { deadlines: items, total, page, totalPages };
}
