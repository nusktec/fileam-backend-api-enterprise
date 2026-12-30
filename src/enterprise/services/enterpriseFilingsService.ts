import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import { genericTaxFilingService } from "../../services/genericTaxFilingService";
import { filingTaxTypeService } from "./filingTaxTypeService";
import { filingsService } from "../../mobile/services/filingsService";
import {
  deriveHubFilingStatus,
  isFilingCompliant,
} from "../../constants/filingStatusRules";
import {
  enterpriseFilingCompletion,
  toEnterpriseCompletion,
} from "../../constants/filingReadiness";
import { syncLegacyFilingSteps } from "../../services/filingProgressService";

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

function periodLabel(year: number, month: number): string {
  return `${new Date(year, month - 1).toLocaleString("default", { month: "long" })} ${year}`;
}

function daysUntil(d: Date): number {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(d);
  due.setHours(0, 0, 0, 0);
  return Math.ceil((due.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
}

export async function getFilingsSummary(linkedUserId: string) {
  const { reopenPrematurelyClosedFilings } = await import(
    "../../constants/filingStatusRules"
  );
  const { taxPayablesService } = await import("../../mobile/services/taxPayablesService");
  await taxPayablesService.ensurePayablesForUser(linkedUserId);
  await reopenPrematurelyClosedFilings(linkedUserId);
  const payables = await prisma.taxPayable.findMany({
    where: { userId: linkedUserId },
    include: { payments: { where: { status: "completed" } } },
  });
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  let submitted = 0;
  let inProgress = 0;
  let todayCount = 0;
  let overdue = 0;
  let submittedDays = 0;
  let inProgressDays = 0;
  let todayDays = 0;
  let overdueDays = 0;

  for (const p of payables) {
    const totalPayable = decimalToNumber(p.totalPayable);
    const totalPaid = p.payments.reduce(
      (s, r) => s + decimalToNumber(r.amountPaid),
      0,
    );
    const due = new Date(p.filingDueDate);
    due.setHours(0, 0, 0, 0);
    const days = daysUntil(p.filingDueDate);

    if (isFilingCompliant(p) || p.status === "paid" || totalPaid >= totalPayable) {
      submitted++;
      if (submittedDays === 0 || days < submittedDays) submittedDays = Math.abs(days);
    } else if (p.submittedAt) {
      submitted++;
      if (submittedDays === 0 || days < submittedDays) submittedDays = Math.abs(days);
    } else if (due < today) {
      overdue++;
      overdueDays = Math.max(overdueDays, Math.abs(days));
    } else if (days === 0) {
      todayCount++;
      todayDays = 0;
    } else {
      inProgress++;
      if (inProgressDays === 0 || days < inProgressDays) inProgressDays = days;
    }
  }

  const items = payables.map((p) => ({
    id: p.id,
    taxType: p.taxType,
    periodYear: p.periodYear,
    periodMonth: p.periodMonth,
    dueDate: p.filingDueDate,
    status: p.status,
    amount: decimalToNumber(p.totalPayable),
  }));

  return {
    submitted: { count: submitted, days: submittedDays },
    inProgress: { count: inProgress, days: inProgressDays },
    today: { count: todayCount, days: todayDays },
    overdue: { count: overdue, days: overdueDays },
    items,
  };
}

/** Aligns with mobile filing display: paid, submitted, overdue, pending. */
export type ConsultantFilingDisplayStatus =
  | "paid"
  | "submitted"
  | "overdue"
  | "pending";

export function deriveConsultantFilingDisplayStatus(p: {
  taxType?: string;
  status: string;
  submittedAt: Date | null;
  filingDueDate: Date;
  totalPayable: Decimal | null;
  payments: { amountPaid: Decimal }[];
  completedSteps?: unknown;
}): ConsultantFilingDisplayStatus {
  const totalPayable = decimalToNumber(p.totalPayable);
  const totalPaid = p.payments.reduce(
    (s, r) => s + decimalToNumber(r.amountPaid),
    0,
  );
  if (p.status === "paid" || p.status === "overpaid") return "paid";
  if (totalPayable > 0 && totalPaid >= totalPayable) return "paid";
  return deriveHubFilingStatus(p);
}

export type FilingsStatusCounts = {
  paid: number;
  submitted: number;
  overdue: number;
  pending: number;
};

/** Batch counts per client user (consultant clients list). */
export async function aggregateFilingsStatusCountsByUserIds(
  userIds: string[],
): Promise<Map<string, FilingsStatusCounts>> {
  const map = new Map<string, FilingsStatusCounts>();
  if (userIds.length === 0) return map;
  for (const id of userIds) {
    map.set(id, { paid: 0, submitted: 0, overdue: 0, pending: 0 });
  }
  const payables = await prisma.taxPayable.findMany({
    where: { userId: { in: userIds } },
    include: { payments: { where: { status: "completed" } } },
  });
  for (const p of payables) {
    const st = deriveConsultantFilingDisplayStatus(p);
    const row = map.get(p.userId);
    if (!row) continue;
    if (st === "paid") row.paid += 1;
    else if (st === "submitted") row.submitted += 1;
    else if (st === "overdue") row.overdue += 1;
    else row.pending += 1;
  }
  return map;
}

export async function getRecentFilingsForClientConsultant(
  linkedUserId: string,
  take = 15,
) {
  const payables = await prisma.taxPayable.findMany({
    where: { userId: linkedUserId },
    include: { payments: { where: { status: "completed" } } },
    orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    take,
  });
  return payables.map((p) => ({
    id: p.id,
    taxType: p.taxType,
    periodYear: p.periodYear,
    periodMonth: p.periodMonth,
    periodLabel: periodLabel(p.periodYear, p.periodMonth),
    dueDate: p.filingDueDate,
    amount: decimalToNumber(p.totalPayable),
    status: deriveConsultantFilingDisplayStatus(p),
    submittedAt: p.submittedAt ?? undefined,
  }));
}

function readinessForPayable(p: {
  status: string;
  submittedAt: Date | null;
  totalPayable: Decimal;
  payments: { amountPaid: Decimal }[];
}): number {
  const totalPayable = decimalToNumber(p.totalPayable);
  const totalPaid = p.payments.reduce(
    (s, r) => s + decimalToNumber(r.amountPaid),
    0,
  );
  if (p.status === "paid" || totalPaid >= totalPayable) return 100;
  if (p.submittedAt) return 90;
  if (totalPayable > 0)
    return Math.min(80, Math.round((totalPaid / totalPayable) * 80));
  return 0;
}

/** Optional taxType filters to that active tax code; omit for all tax types. */
export async function getTaxReturns(
  linkedUserId: string,
  taxTypeFilter?: string | null,
) {
  const where: { userId: string; taxType?: string } = {
    userId: linkedUserId,
  };
  const t = taxTypeFilter?.trim();
  if (t) where.taxType = t.toUpperCase();

  const payables = await prisma.taxPayable.findMany({
    where,
    orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    include: { payments: { where: { status: "completed" } } },
  });
  return payables.map((p) => ({
    id: p.id,
    taxType: p.taxType,
    periodLabel: periodLabel(p.periodYear, p.periodMonth),
    periodYear: p.periodYear,
    periodMonth: p.periodMonth,
    dueDate: p.filingDueDate,
    readiness: readinessForPayable(p),
  }));
}

export async function getVatReturns(linkedUserId: string) {
  return getTaxReturns(linkedUserId, "VAT");
}

export async function getUnfiledItems(linkedUserId: string) {
  const payables = await prisma.taxPayable.findMany({
    where: {
      userId: linkedUserId,
      status: { in: ["pending", "draft"] },
    },
    orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    include: {
      payments: { where: { status: "completed" } },
    },
  });
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return payables.map((p) => {
    const totalPayable = decimalToNumber(p.totalPayable);
    const totalPaid = p.payments.reduce(
      (s, r) => s + decimalToNumber(r.amountPaid),
      0,
    );
    const due = new Date(p.filingDueDate);
    due.setHours(0, 0, 0, 0);
    return {
      id: p.id,
      taxType: p.taxType,
      periodYear: p.periodYear,
      periodMonth: p.periodMonth,
      periodLabel: periodLabel(p.periodYear, p.periodMonth),
      amount: totalPayable,
      totalPaid,
      dueDate: p.filingDueDate,
      isOverdue: due < today,
    };
  });
}

export async function listFilings(
  linkedUserId: string,
  opts?: {
    page?: number;
    limit?: number;
    status?: string;
    dateFrom?: Date;
    dateTo?: Date;
    clientId?: string;
  },
) {
  const page = opts?.page ?? 1;
  const limit = Math.min(Math.max(1, opts?.limit ?? 20), 100);
  const result = await filingsService.list(
    linkedUserId,
    {
      dbStatus: opts?.status,
      taxType: undefined,
    },
    {
      page,
      limit,
      sortOrder: "DESC",
      dateFrom: opts?.dateFrom,
      dateTo: opts?.dateTo,
    },
  );
  const clientId = opts?.clientId || linkedUserId;
  return {
    ...result,
    data: result.data.map((row) => ({
      ...row,
      completion: toEnterpriseCompletion(row.completion, clientId, row.id),
    })),
  };
}

/** Adds shared step progress to rows of the other enterprise filing lists. */
export async function withFilingCompletion<T extends { id: string }>(
  linkedUserId: string,
  clientId: string,
  rows: T[],
) {
  if (rows.length === 0) return [];
  await syncLegacyFilingSteps(linkedUserId);
  const payables = await prisma.taxPayable.findMany({
    where: { userId: linkedUserId, id: { in: rows.map((r) => r.id) } },
    select: { id: true, taxType: true, status: true, currentStep: true, completedSteps: true },
  });
  const byId = new Map(payables.map((p) => [p.id, p]));
  return rows.map((row) => {
    const p = byId.get(row.id);
    return p ? { ...row, ...enterpriseFilingCompletion(p, clientId) } : row;
  });
}

export async function createFiling(
  linkedUserId: string,
  data: {
    taxType: string;
    periodYear: number;
    periodMonth: number;
    amount: number;
    paymentStatus?: "paid" | "not_paid";
    dueDate?: Date;
    receiptUrl?: string;
    documentUrl?: string;
    evidenceVaultId?: string;
    stateOfOperation?: string;
    vatRegistrationNumber?: string;
    submissionReference?: string;
  },
) {
  const taxType = data.taxType.trim().toUpperCase();
  const allowed = await filingTaxTypeService.isActiveCode(taxType);
  if (!allowed) return null;

  const dueDate =
    data.dueDate ??
    (taxType === "PAYE"
      ? new Date(Date.UTC(data.periodYear, data.periodMonth, 10))
      : new Date(data.periodYear, data.periodMonth, 21));
  const paid = data.paymentStatus === "paid";

  if (taxType === "VAT") {
    const { vatFilingService } = await import("../../mobile/services/vatFilingService");
    return vatFilingService.submit(linkedUserId, {
      periodYear: data.periodYear,
      periodMonth: data.periodMonth,
      amount: data.amount,
      dueDate,
      paymentStatus: paid ? "paid" : "not_paid",
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      stateOfOperation: data.stateOfOperation,
      vatRegistrationNumber: data.vatRegistrationNumber,
      submissionReference: data.submissionReference,
    });
  }

  if (taxType === "WHT") {
    const { whtFilingService } = await import("../../mobile/services/whtFilingService");
    return whtFilingService.submit(linkedUserId, {
      periodYear: data.periodYear,
      periodMonth: data.periodMonth,
      totalWht: data.amount,
      dueDate,
      paymentStatus: paid ? "paid" : "not_paid",
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      submissionReference: data.submissionReference,
    });
  }

  if (taxType === "CIT") {
    const { citFilingService } = await import("../../mobile/services/citFilingService");
    return citFilingService.submit(linkedUserId, {
      periodYear: data.periodYear,
      periodMonth: data.periodMonth,
      amount: data.amount,
      dueDate: dueDate.toISOString().slice(0, 10),
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      submissionReference: data.submissionReference,
    });
  }

  if (taxType === "PIT") {
    const { pitFilingService } = await import("../../mobile/services/pitFilingService");
    return pitFilingService.submit(linkedUserId, {
      periodYear: data.periodYear,
      periodMonth: data.periodMonth,
      amount: data.amount,
      dueDate: dueDate.toISOString().slice(0, 10),
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      submissionReference: data.submissionReference,
    });
  }

  return genericTaxFilingService.submit(linkedUserId, taxType, {
    periodYear: data.periodYear,
    periodMonth: data.periodMonth,
    amount: data.amount,
    dueDate,
    paymentStatus: paid ? "paid" : "not_paid",
    receiptUrl: data.receiptUrl,
    documentUrl: data.documentUrl,
    evidenceVaultId: data.evidenceVaultId,
    stateOfOperation: data.stateOfOperation,
    vatRegistrationNumber: data.vatRegistrationNumber,
  });
}

export async function submitClientVatReturn(
  linkedUserId: string,
  data: Omit<
    Parameters<typeof createFiling>[1],
    "taxType"
  >,
) {
  return createFiling(linkedUserId, { ...data, taxType: "VAT" });
}

export async function getFilingReport(
  linkedUserId: string,
  filingId: string,
  clientId = linkedUserId,
) {
  await syncLegacyFilingSteps(linkedUserId, filingId);
  const payable = await prisma.taxPayable.findFirst({
    where: { id: filingId, userId: linkedUserId },
  });
  if (!payable) return null;

  // Stored reports often use labels (e.g. "VAT Return Summary"), not raw taxType ("VAT").
  const report = await prisma.report.findFirst({
    where: {
      userId: linkedUserId,
      periodYear: payable.periodYear,
      periodMonth: payable.periodMonth,
      OR: [
        { reportType: payable.taxType },
        {
          reportType: {
            contains: payable.taxType,
            mode: "insensitive",
          },
        },
      ],
    },
    orderBy: { generatedAt: "desc" },
  });

  const fallbackReport =
    report ??
    (await prisma.report.findFirst({
      where: {
        userId: linkedUserId,
        periodYear: payable.periodYear,
        periodMonth: payable.periodMonth,
      },
      orderBy: { generatedAt: "desc" },
    }));

  const completion = enterpriseFilingCompletion(payable, clientId);

  if (fallbackReport) {
    return {
      id: fallbackReport.id,
      filingId: payable.id,
      reportType: fallbackReport.reportType,
      periodLabel: fallbackReport.periodLabel,
      periodYear: fallbackReport.periodYear,
      periodMonth: fallbackReport.periodMonth,
      generatedAt: fallbackReport.generatedAt,
      documentUrl:
        fallbackReport.documentUrl ?? payable.documentUrl ?? undefined,
      format: fallbackReport.format,
      taxType: payable.taxType,
      completionPercent: completion.completionPercent,
      completion: completion.completion,
    };
  }

  return {
    id: null,
    filingId: payable.id,
    reportType: payable.taxType,
    periodLabel: periodLabel(payable.periodYear, payable.periodMonth),
    periodYear: payable.periodYear,
    periodMonth: payable.periodMonth,
    generatedAt: null,
    documentUrl: payable.documentUrl ?? undefined,
    format: undefined,
    taxType: payable.taxType,
    hasGeneratedReport: false,
    completionPercent: completion.completionPercent,
    completion: completion.completion,
  };
}
