import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import {
  CIT_TURNOVER_THRESHOLD_NGN,
  PERCENT,
  WHT_RATE_SERVICES_PERCENT,
} from "../../constants/percentages";
import { ASSET_ON_BOOKS_STATUSES } from "../../constants/assets";
import { isContractorEmployment } from "../../constants/employmentTypes";
import {
  isEmployeeActiveInPayrollPeriod,
  payrollPeriodKey,
  payrollPeriodKeyFromDate,
} from "../../constants/payrollObligations";
import { payeFilingDueDateUtc } from "../../constants/taxPayable";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import type { FullReportData } from "../../services/template/pdfTemplates";
import { mergePdfBuffers } from "../../utils/mergePdfBuffers";
import type { ParsedDateRange } from "../../utils/dateRangeQuery";

const MAX_EXPORT_SECTIONS = 48;

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

export async function getTaxesSummary(
  linkedUserId: string,
  range?: { start: Date; end: Date; period: { from: string; to: string; label: string } },
) {
  const payables = await prisma.taxPayable.findMany({
    where: {
      userId: linkedUserId,
      ...(range
        ? { filingDueDate: { gte: range.start, lte: range.end } }
        : {}),
    },
    include: { payments: { where: { status: "completed" } } },
  });
  let totalTaxLiability = 0;
  let vatPayable = 0;
  let citPayable = 0;
  let whtCollected = 0;
  const breakdown: Record<string, number> = {
    "Value Added Tax": 0,
    "Companies Income Tax": 0,
    "Withholding Tax": 0,
    "Personal Income Tax": 0,
    PAYE: 0,
  };
  for (const p of payables) {
    const amt = decimalToNumber(p.totalPayable);
    totalTaxLiability += amt;
    if (p.taxType === "VAT") {
      vatPayable += amt;
      breakdown["Value Added Tax"] += amt;
    } else if (p.taxType === "CIT") {
      citPayable += amt;
      breakdown["Companies Income Tax"] += amt;
    } else if (p.taxType === "WHT") {
      whtCollected += amt;
      breakdown["Withholding Tax"] += amt;
    } else if (p.taxType === "PIT") {
      breakdown["Personal Income Tax"] += amt;
    } else if (p.taxType === "PAYE") {
      breakdown.PAYE += amt;
    }
  }
  return {
    totalTaxLiability,
    vatPayable,
    citPayable,
    whtCollected,
    breakdown,
    period: range?.period ?? null,
  };
}

export async function getVatPaymentReport(
  linkedUserId: string,
  range?: { start: Date; end: Date; period: { from: string; to: string; label: string } },
) {
  const payables = await prisma.taxPayable.findMany({
    where: {
      userId: linkedUserId,
      taxType: "VAT",
      ...(range ? { filingDueDate: { gte: range.start, lte: range.end } } : {}),
    },
    include: { payments: { where: { status: "completed" } } },
  });
  let totalVatCollected = 0;
  let totalVatPaid = 0;
  for (const p of payables) {
    totalVatCollected += decimalToNumber(p.totalPayable);
    totalVatPaid += p.payments.reduce(
      (s, r) => s + decimalToNumber(r.amountPaid),
      0,
    );
  }
  return {
    totalVatCollected,
    totalVatPaid,
    netVatPayable: totalVatCollected - totalVatPaid,
    filingStatus: payables.length > 0 ? "Filed" : "Not Filed",
    breakdown: {
      outputVatOnSales: totalVatCollected - totalVatPaid,
      inputVatOnPurchases: totalVatPaid,
      vatOnImportedServices: 0,
      vatAdjustment: 0,
    },
    period: range?.period ?? null,
  };
}

/**
 * Same definition as `cit.fixedAssetsProxy` in the mobile taxComputationService:
 * year classification inputs, then the eligibility profile, then the cost of
 * assets on the books.
 */
async function resolveFixedAssetsProxy(
  linkedUserId: string,
  year: number,
): Promise<{ fixedAssetsProxy: number; fixedAssetsSource: string }> {
  const { resolveCitClassificationInputsForYear } = await import(
    "../../mobile/services/citClassificationInputsService"
  );
  const inputs = await resolveCitClassificationInputsForYear(linkedUserId, year);
  if (inputs?.fixedAssets != null) {
    return {
      fixedAssetsProxy: inputs.fixedAssets,
      fixedAssetsSource: inputs.fixedAssetsSource ?? "profile",
    };
  }
  const { buildTaxEligibilityProfileForUser } = await import(
    "../../mobile/services/taxEligibilityService"
  );
  const taxProfile = await buildTaxEligibilityProfileForUser(linkedUserId);
  const profileAssets = taxProfile?.taxEligibility.inputs.totalFixedAssets;
  if (profileAssets != null) {
    return { fixedAssetsProxy: profileAssets, fixedAssetsSource: "profile" };
  }
  const rows = await prisma.asset.findMany({
    where: { userId: linkedUserId, status: { in: [...ASSET_ON_BOOKS_STATUSES] } },
    select: { purchaseCost: true },
  });
  return {
    fixedAssetsProxy: rows.reduce((s, a) => s + decimalToNumber(a.purchaseCost), 0),
    fixedAssetsSource: "profile",
  };
}

export async function getCitComputationReport(
  linkedUserId: string,
  range?: { start: Date; end: Date; year: number; period: { from: string; to: string; label: string } },
) {
  const { getClientBooks } = await import("./clientBooksService");
  const { resolveClientTaxProfile } = await import("./clientTaxProfile");
  const year = range?.year ?? new Date().getUTCFullYear();
  const books = range
    ? await getClientBooks(linkedUserId, { start: range.start, end: range.end })
    : await getClientBooks(linkedUserId, {
        start: new Date(Date.UTC(year, 0, 1)),
        end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
      });
  const profile = await resolveClientTaxProfile(linkedUserId);
  const { fixedAssetsProxy, fixedAssetsSource } = await resolveFixedAssetsProxy(
    linkedUserId,
    year,
  );
  const taxableProfit = Math.max(0, books.profit);
  const citRate = profile.citRate;
  const citPayable = profile.citApplicable
    ? taxableProfit * (citRate / PERCENT)
    : 0;
  return {
    netProfit: books.profit,
    taxAdjustments: 0,
    adjustedProfit: taxableProfit,
    citRate,
    citPayable,
    classification: profile.citClassification,
    fixedAssetsProxy,
    breakdown: {
      status: profile.citApplicable ? "APPLICABLE" : "NOT_APPLICABLE",
      citRate,
      citPayable,
      fixedAssetsProxy,
      fixedAssetsSource,
      citThreshold: CIT_TURNOVER_THRESHOLD_NGN,
      // This computation applies no allowances or losses (taxAdjustments is 0).
      capitalAllowances: 0,
      lossCarryForward: 0,
    },
    period: range?.period ?? { from: `${year}-01-01`, to: `${year}-12-31`, label: String(year) },
  };
}

export async function getWhtReport(
  linkedUserId: string,
  range?: { start: Date; end: Date; year: number; month: number | null; period: { from: string; to: string; label: string } },
) {
  const { computeWhtFigures } = await import("../../mobile/services/vatWhtOverviewService");
  const year = range?.year ?? new Date().getUTCFullYear();
  const months = range?.month
    ? [range.month]
    : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  let total = 0;
  const breakdown = [];
  for (const month of months) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    const figures = await computeWhtFigures(linkedUserId, key).catch(() => null);
    const amount = figures ? Number(figures.totalWht ?? 0) : 0;
    total += amount;
    breakdown.push({ period: `${month}/${year}`, amount });
  }
  return {
    totalWhtCollected: total,
    source: "vatWhtOverviewService.computeWhtFigures",
    covers: "WHT deducted on qualifying payments in the selected period",
    rateNote: "Service WHT uses the configured services rate",
    breakdown,
    period: range?.period ?? { from: `${year}-01-01`, to: `${year}-12-31`, label: String(year) },
  };
}

export async function getTaxWithholdingReport(
  linkedUserId: string,
  range?: { start: Date; end: Date; year: number; month: number | null; period: { from: string; to: string; label: string } },
) {
  return getWhtReport(linkedUserId, range);
}

type PayrollTermsRow = {
  basicSalary: Decimal;
  housingAllowance: Decimal;
  transportAllowance: Decimal;
  mealAllowance: Decimal;
  otherAllowances: Decimal;
  stateOfResidence: string | null;
  employmentType: string;
  annualHouseRent: Decimal;
  nhf: boolean;
  nhisHealthInsuranceMonthly: Decimal;
  lifeAssurancePremiumMonthly: Decimal;
  mortgageInterestMonthly: Decimal;
};

function payrollTerms(row: PayrollTermsRow) {
  return {
    basicSalary: decimalToNumber(row.basicSalary),
    housingAllowance: decimalToNumber(row.housingAllowance),
    transportAllowance: decimalToNumber(row.transportAllowance),
    mealAllowance: decimalToNumber(row.mealAllowance),
    otherAllowances: decimalToNumber(row.otherAllowances),
    stateOfResidence: row.stateOfResidence,
    employmentType: row.employmentType,
    annualHouseRent: decimalToNumber(row.annualHouseRent),
    nhf: row.nhf,
    nhisHealthInsuranceMonthly: decimalToNumber(row.nhisHealthInsuranceMonthly),
    lifeAssurancePremiumMonthly: decimalToNumber(row.lifeAssurancePremiumMonthly),
    mortgageInterestMonthly: decimalToNumber(row.mortgageInterestMonthly),
  };
}

/** Upper bound on payroll months summed for one custom date range. */
const MAX_PAYE_REPORT_MONTHS = 240;

/**
 * Totals payroll obligations for every payroll month in the requested range.
 * Read-only: frozen snapshots are reused and other months are computed from
 * the terms in effect, without freezing new snapshots.
 */
export async function getPayeComputationReport(
  linkedUserId: string,
  range?: {
    start?: Date;
    end?: Date;
    year?: number;
    month?: number | null;
    period: { from: string; to: string; label: string };
  },
) {
  const { computeEmployeePeriodAmounts } = await import(
    "../../mobile/services/prospectiveTermsService"
  );
  const fallbackYear = range?.year ?? new Date().getUTCFullYear();
  const start = range?.start ?? new Date(Date.UTC(fallbackYear, 0, 1));
  const end = range?.end ?? new Date(Date.UTC(fallbackYear, 11, 31));
  const startKey = payrollPeriodKey(start.getUTCFullYear(), start.getUTCMonth() + 1);
  const endYear = end.getUTCFullYear();
  const endMonth = end.getUTCMonth() + 1;
  const endKey = payrollPeriodKey(endYear, endMonth);

  const [employees, settings] = await Promise.all([
    prisma.employee.findMany({
      where: { userId: linkedUserId },
      include: {
        termsHistory: { orderBy: { effectiveFrom: "desc" } },
        payrollSnapshots: { where: { periodKey: { gte: startKey, lte: endKey } } },
      },
    }),
    prisma.payrollSettings.findUnique({
      where: { userId: linkedUserId },
      select: { isNhfApplicable: true },
    }),
  ]);
  const nhfApplicable = settings?.isNhfApplicable !== false;

  let totalPaye = 0;
  let totalPension = 0;
  let totalContractorWht = 0;
  for (const e of employees) {
    const hiredKey = payrollPeriodKeyFromDate(e.startDate);
    const firstKey = hiredKey > startKey ? hiredKey : startKey;
    if (firstKey > endKey) continue;
    const snapshots = new Map(e.payrollSnapshots.map((s) => [s.periodKey, s]));
    let [y, m] = firstKey.split("-").map(Number) as [number, number];
    for (let i = 0; i < MAX_PAYE_REPORT_MONTHS; i++) {
      const key = payrollPeriodKey(y, m);
      if (key > endKey) break;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
      if (!isEmployeeActiveInPayrollPeriod(e.startDate, key)) continue;

      const terms = payrollTerms(
        e.termsHistory.find((t) => t.effectiveFrom <= key) ?? e,
      );
      const frozen = snapshots.get(key);
      const amounts = frozen
        ? {
            gross: decimalToNumber(frozen.gross),
            paye: decimalToNumber(frozen.paye),
            pensionEmployee: decimalToNumber(frozen.pensionEmployee),
            pensionEmployer: decimalToNumber(frozen.pensionEmployer),
          }
        : computeEmployeePeriodAmounts(terms, nhfApplicable);

      if (isContractorEmployment(terms.employmentType)) {
        totalContractorWht += (amounts.gross * WHT_RATE_SERVICES_PERCENT) / PERCENT;
        continue;
      }
      totalPaye += amounts.paye;
      totalPension += amounts.pensionEmployee + amounts.pensionEmployer;
    }
  }

  const obligations = {
    paye: {
      amount: normalizeMoneyAmount(totalPaye),
      status: "Pending",
      dueDate: payeFilingDueDateUtc(endYear, endMonth),
      note: "Universal Nigeria PAYE 2026: AGI from salary components; pension on basic+housing+transport; NHF 2.5% of basic; NHIS monthly×12; rent relief min(20%×rent, ₦500k). Contractors excluded.",
    },
    contractorWht: {
      amount: normalizeMoneyAmount(totalContractorWht),
      status: "Pending",
      note: `Estimated WHT on professional fees at ${WHT_RATE_SERVICES_PERCENT}% of gross (Contract employment).`,
    },
    pension: {
      amount: normalizeMoneyAmount(totalPension),
      status: "Pending",
      note: "Employee (8%) + Employer (10%); contractors excluded from pension totals here.",
    },
  };
  return {
    payeAmount: obligations.paye.amount,
    dueDate: obligations.paye.dueDate,
    note: obligations.paye.note,
    breakdown: obligations,
    period: range?.period ?? null,
  };
}

export type ReportDownloadResult =
  | { kind: "pdf"; buffer: Buffer; filename: string }
  | { kind: "url"; documentUrl: string; format: string };

/**
 * Resolves report download: generates PDF on the fly (same as mobile) for any stored report row.
 * Falls back to documentUrl when present if PDF generation is unavailable.
 */
export async function getReportDownload(
  linkedUserId: string,
  reportId: string,
): Promise<ReportDownloadResult | null> {
  const report = await prisma.report.findFirst({
    where: { id: reportId, userId: linkedUserId },
  });
  if (!report) return null;

  const { generatePdfForDocument } = await import(
    "../../mobile/services/evidenceVaultPdfService"
  );
  const pdf = await generatePdfForDocument(
    linkedUserId,
    `report-${reportId}`,
  );
  if (pdf) {
    return { kind: "pdf", buffer: pdf.buffer, filename: pdf.filename };
  }

  if (report.documentUrl) {
    return {
      kind: "url",
      documentUrl: report.documentUrl,
      format: report.format,
    };
  }

  return null;
}

export async function listReports(
  linkedUserId: string,
  opts?: {
    page?: number;
    limit?: number;
    reportType?: string;
    dateFrom?: Date;
    dateTo?: Date;
  },
) {
  const where: {
    userId: string;
    reportType?: string;
    generatedAt?: { gte?: Date; lte?: Date };
  } = {
    userId: linkedUserId,
  };
  if (opts?.reportType) where.reportType = opts.reportType;
  if (opts?.dateFrom || opts?.dateTo) {
    where.generatedAt = {};
    if (opts.dateFrom) where.generatedAt.gte = opts.dateFrom;
    if (opts.dateTo) where.generatedAt.lte = opts.dateTo;
  }
  const page = opts?.page ?? 1;
  const limit = Math.min(Math.max(1, opts?.limit ?? 20), 100);
  const [reports, total] = await Promise.all([
    prisma.report.findMany({
      where,
      orderBy: { generatedAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.report.count({ where }),
  ]);
  return {
    data: reports.map((r) => ({
      id: r.id,
      reportType: r.reportType,
      periodLabel: r.periodLabel,
      periodYear: r.periodYear,
      periodMonth: r.periodMonth,
      generatedAt: r.generatedAt,
      format: r.format,
      status: r.status,
    })),
    total,
    page,
    limit,
  };
}

function monthsInRangeInclusive(
  from: Date,
  to: Date,
  max: number,
): Array<{ year: number; month: number }> {
  const out: Array<{ year: number; month: number }> = [];
  let y = from.getFullYear();
  let m = from.getMonth() + 1;
  const endY = to.getFullYear();
  const endM = to.getMonth() + 1;
  while ((y < endY || (y === endY && m <= endM)) && out.length < max) {
    out.push({ year: y, month: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

async function buildFullReportDataForPeriod(
  linkedUserId: string,
  meta: {
    reportType: string;
    periodLabel: string;
    periodYear: number;
    periodMonth: number;
    generatedAt: Date;
    format: string;
    status: string;
  },
): Promise<FullReportData> {
  const { getReportDataForPeriod } = await import(
    "../../mobile/services/reportDataService"
  );
  const periodData = await getReportDataForPeriod(
    linkedUserId,
    meta.periodYear,
    meta.periodMonth,
  );
  return {
    ...periodData,
    reportType: meta.reportType,
    periodLabel: meta.periodLabel,
    periodYear: meta.periodYear,
    periodMonth: meta.periodMonth,
    generatedAt: meta.generatedAt,
    format: meta.format,
    status: meta.status,
  };
}

/**
 * One long PDF: each stored report (or each month in range) becomes its own
 * multi-page section (full summary tax report for that period), merged in order.
 */
export async function exportAllReportsPdf(
  linkedUserId: string,
  opts?: {
    dateRange?: ParsedDateRange;
    reportType?: string;
  },
): Promise<{ buffer: Buffer; filename: string; sectionCount: number } | null> {
  const where: {
    userId: string;
    reportType?: string;
    generatedAt?: { gte?: Date; lte?: Date };
  } = { userId: linkedUserId };
  if (opts?.reportType) where.reportType = opts.reportType;
  const r = opts?.dateRange;
  if (r?.dateFrom || r?.dateTo) {
    where.generatedAt = {};
    if (r.dateFrom) where.generatedAt.gte = r.dateFrom;
    if (r.dateTo) where.generatedAt.lte = r.dateTo;
  }

  const reportRows = await prisma.report.findMany({
    where,
    orderBy: [
      { periodYear: "asc" },
      { periodMonth: "asc" },
      { generatedAt: "asc" },
    ],
    take: MAX_EXPORT_SECTIONS,
  });

  type SectionMeta = {
    reportType: string;
    periodLabel: string;
    periodYear: number;
    periodMonth: number;
    generatedAt: Date;
    format: string;
    status: string;
  };

  let sections: SectionMeta[];

  {
    const now = new Date();
    const from =
      r?.dateFrom ??
      new Date(now.getFullYear(), now.getMonth() - 11, 1, 0, 0, 0, 0);
    const to = r?.dateTo ?? now;
    const months = monthsInRangeInclusive(from, to, MAX_EXPORT_SECTIONS);
    if (months.length === 0) return null;
    const rt = opts?.reportType ?? "Summary Tax Report";
    sections = months.map(({ year, month }) => ({
      reportType: rt,
      periodLabel: `${new Date(year, month - 1).toLocaleString("default", { month: "long" })} ${year}`,
      periodYear: year,
      periodMonth: month,
      generatedAt: new Date(),
      format: "PDF",
      status: "exported",
    }));
  }

  const { generateFullReportPdf } = await import(
    "../../services/template/pdfTemplates"
  );
  const { fetchLogoBuffer } = await import(
    "../../mobile/services/reportDataService"
  );
  const logoBuffer = await fetchLogoBuffer();

  const buffers: Buffer[] = [];
  for (const meta of sections) {
    const full = await buildFullReportDataForPeriod(linkedUserId, meta);
    buffers.push(await generateFullReportPdf(full, logoBuffer));
  }

  const merged = await mergePdfBuffers(buffers);
  const stamp = new Date().toISOString().slice(0, 10);
  return {
    buffer: merged,
    filename: `fileam-all-reports-${stamp}.pdf`,
    sectionCount: sections.length,
  };
}
