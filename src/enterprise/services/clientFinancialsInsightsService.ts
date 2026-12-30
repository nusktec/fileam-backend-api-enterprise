import { prisma } from "../../config/database";
import { Decimal } from "@prisma/client/runtime/library";
import {
  PERCENT,
  WHT_RATE_SERVICES_PERCENT,
  VAT_TURNOVER_THRESHOLD_NGN,
} from "../../constants/percentages";
import { WHT_RATE_TABLE } from "../../constants/beneficiary";
import { citDueDateForYear, estimateCitFromBooks, roundCitNaira } from "../../constants/citFiling";
import { pitDueDateForYear } from "../../constants/pitFiling";
import {
  chartNetByCode,
  chartSum,
  ledgerCashFlow,
  ledgerNetByRawCode,
} from "./ledgerBalanceSheet";
import { storedClientCitRate } from "./clientCitRate";
import { ASSET_ON_BOOKS_STATUSES } from "../../constants/assets";
import { estimateAnnualPersonalIncomeTaxNg } from "../../constants/pitComputation";
import {
  computeLegacyPayeMonthlyFromProfileGross,
} from "../../constants/payroll";
import { computeTotalMonthlyPayeForUser } from "../../mobile/services/employeesService";
import { buildTaxPersonaGuidancePayload } from "../../constants/taxPersona";
import { VAT_FILING_DAY } from "../../constants/taxPayable";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import {
  resolvePlDateRange,
  type ProfitAndLossQueryOpts,
} from "./enterpriseFinancialsService";
import { liveExpenseWhere, liveSaleWhere } from "../../utils/liveBookQuery";

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

function formatNgnShort(n: number): string {
  const v = Math.abs(n);
  if (v >= 1_000_000_000) return `₦${(n / 1_000_000_000).toFixed(1)}B`;
  if (v >= 1_000_000) return `₦${(n / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `₦${(n / 1_000).toFixed(0)}K`;
  return `₦${normalizeMoneyAmount(n).toLocaleString("en-NG", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function norm(s: string | null | undefined): string {
  return (s ?? "").trim().toLowerCase();
}

function vatFilingDueIso(periodYear: number, periodMonth1Based: number): string {
  const dueMonth = periodMonth1Based === 12 ? 1 : periodMonth1Based + 1;
  const dueYear = periodMonth1Based === 12 ? periodYear + 1 : periodYear;
  return new Date(Date.UTC(dueYear, dueMonth - 1, VAT_FILING_DAY))
    .toISOString()
    .slice(0, 10);
}

function dueDateStatus(isoDate: string): "overdue" | "upcoming" | "future" {
  const due = new Date(`${isoDate}T23:59:59.000Z`);
  const now = new Date();
  const diffDays = Math.ceil(
    (due.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
  );
  if (diffDays < 0) return "overdue";
  if (diffDays <= 30) return "upcoming";
  return "future";
}

type SectionStatus =
  | "current_year"
  | "partially_applied"
  | "computed"
  | "filed"
  | "overdue";

function payableSectionStatus(
  rows: { status: string; filingDueDate: Date; submittedAt: Date | null }[],
): SectionStatus {
  if (rows.length === 0) return "current_year";
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const pendingPast = rows.some((r) => {
    if (r.status === "paid" || r.status === "overpaid") return false;
    const d = new Date(r.filingDueDate);
    d.setHours(0, 0, 0, 0);
    return d < now;
  });
  if (pendingPast) return "overdue";
  const submitted = rows.filter((r) => r.submittedAt != null).length;
  if (submitted === 0) return "current_year";
  if (submitted >= rows.length && rows.length > 0) return "filed";
  return "partially_applied";
}

export function resolveInsightsDateRange(query: {
  dateFrom?: string;
  dateTo?: string;
  preset?: string;
  year?: number;
  month?: number;
}): { start: Date; end: Date } {
  const opts: ProfitAndLossQueryOpts = {
    dateFrom: query.dateFrom,
    dateTo: query.dateTo,
    preset: query.preset,
    year: query.year,
    month: query.month,
    linkedClientContext: true,
  };
  const { start, end } = resolvePlDateRange(opts);
  return { start, end };
}

export async function getClientCashFlow(
  linkedUserId: string,
  query: { dateFrom?: string; dateTo?: string; preset?: string },
) {
  const { start, end } = resolveInsightsDateRange(query);
  const dayBeforeStart = new Date(
    Date.UTC(start.getFullYear(), start.getMonth(), start.getDate() - 1),
  );
  const endDay = new Date(
    Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()),
  );
  const flowStart = new Date(
    Date.UTC(start.getFullYear(), start.getMonth(), start.getDate()),
  );

  const [openingRaw, closingRaw, periodRaw, movements, sales, expenses] =
    await Promise.all([
      ledgerNetByRawCode(linkedUserId, { to: dayBeforeStart }),
      ledgerNetByRawCode(linkedUserId, { to: endDay }),
      ledgerNetByRawCode(linkedUserId, { from: flowStart, to: endDay }),
      ledgerCashFlow(linkedUserId, flowStart, endDay),
      prisma.sale.findMany({
        where: liveSaleWhere(linkedUserId, { gte: start, lte: end }),
        select: { amount: true },
      }),
      prisma.expense.findMany({
        where: liveExpenseWhere(linkedUserId, { gte: start, lte: end }),
        select: { amount: true },
      }),
    ]);

  const cashAt = (raw: Map<string, number>) => {
    const { chart } = chartNetByCode(raw);
    return normalizeMoneyAmount(chartSum(chart, ["1110", "1120"]));
  };
  const openingCash = cashAt(openingRaw);
  const closingCash = cashAt(closingRaw);
  const openingChart = chartNetByCode(openingRaw).chart;
  const closingChart = chartNetByCode(closingRaw).chart;
  const periodChart = chartNetByCode(periodRaw).chart;

  const assetChange = (codes: string[]) =>
    normalizeMoneyAmount(chartSum(closingChart, codes) - chartSum(openingChart, codes));
  /** Liability balances are credit-normal (debit−credit is negative). Increase in liability = cash in. */
  const liabilityIncrease = (codes: string[]) =>
    normalizeMoneyAmount(
      -chartSum(closingChart, codes) - -chartSum(openingChart, codes),
    );

  const revenue = sales.reduce((s, r) => s + decimalToNumber(r.amount), 0);
  const expenseTotal = expenses.reduce(
    (s, r) => s + decimalToNumber(r.amount),
    0,
  );
  const netProfit = normalizeMoneyAmount(revenue - expenseTotal);
  const depreciation = normalizeMoneyAmount(
    chartSum(periodChart, ["6240", "6250"]),
  );

  const adjustments: Array<{ name: string; amount: number }> = [];
  if (depreciation !== 0) {
    adjustments.push({ name: "Depreciation", amount: depreciation });
  }
  const arChange = assetChange(["1130", "1140", "1150", "1160", "1170", "1180", "1190"]);
  if (arChange !== 0) {
    adjustments.push({
      name:
        arChange > 0
          ? "Increase in Accounts Receivable"
          : "Decrease in Accounts Receivable",
      amount: normalizeMoneyAmount(-arChange),
    });
  }
  const inventoryChange = assetChange(["1200"]);
  if (inventoryChange !== 0) {
    adjustments.push({
      name:
        inventoryChange > 0
          ? "Increase in Inventory"
          : "Decrease in Inventory",
      amount: normalizeMoneyAmount(-inventoryChange),
    });
  }
  const apChange = liabilityIncrease(["2110", "2120"]);
  if (apChange !== 0) {
    adjustments.push({
      name:
        apChange > 0
          ? "Increase in Accounts Payable"
          : "Decrease in Accounts Payable",
      amount: apChange,
    });
  }

  let netCashFromOperating = normalizeMoneyAmount(
    netProfit + adjustments.reduce((s, a) => s + a.amount, 0),
  );

  const investingItems = movements.investing.map((item) => ({
    name: item.label,
    amount: item.amount,
  }));
  const financingItems = movements.financing.map((item) => ({
    name: item.label,
    amount: item.amount,
  }));
  const netCashFromInvesting = normalizeMoneyAmount(
    investingItems.reduce((s, i) => s + i.amount, 0),
  );
  const netCashFromFinancing = normalizeMoneyAmount(
    financingItems.reduce((s, i) => s + i.amount, 0),
  );

  const netChangeInCash = normalizeMoneyAmount(closingCash - openingCash);
  const explained = normalizeMoneyAmount(
    netCashFromOperating + netCashFromInvesting + netCashFromFinancing,
  );
  const plug = normalizeMoneyAmount(netChangeInCash - explained);
  if (plug !== 0) {
    adjustments.push({
      name: "Other operating cash movements",
      amount: plug,
    });
    netCashFromOperating = normalizeMoneyAmount(netCashFromOperating + plug);
  }

  const periodLabel = start.toLocaleString("en-GB", {
    month: "long",
    year: "numeric",
  });
  const insight = `Operating cash flow of ${formatNgnShort(netCashFromOperating)} for ${periodLabel}; cash moved from ${formatNgnShort(openingCash)} to ${formatNgnShort(closingCash)}.`;

  return {
    insight,
    period: periodLabel,
    operating: {
      netProfit,
      adjustments,
      netCashFromOperating,
      total: netCashFromOperating,
      items: adjustments.map((a) => ({
        label: a.name,
        description: "Indirect method adjustment",
        amount: a.amount,
      })),
    },
    investing: {
      items: investingItems,
      netCashFromInvesting,
      total: netCashFromInvesting,
    },
    financing: {
      items: financingItems,
      netCashFromFinancing,
      total: netCashFromFinancing,
    },
    netCashPosition: netChangeInCash,
    netChangeInCash,
    openingCash,
    closingCash,
    cashSource: "ledger" as const,
    method: "indirect" as const,
    taxgptInsights: [{ type: "insight" as const, text: insight }],
  };
}

export async function getClientTaxLiability(linkedUserId: string, year: number) {
  const y = Number.isFinite(year) ? year : new Date().getFullYear();

  const { getClientBooksForYear } = await import("./clientBooksService");
  const {
    resolveClientTaxProfile,
    mobilePitFigures,
    incomeTaxForYear,
  } = await import("./clientTaxProfile");
  const { computeWhtFigures } = await import(
    "../../mobile/services/vatWhtOverviewService"
  );
  const { payeFilingDueDateUtc } = await import("../../constants/taxPayable");

  const [books, profile, payables] = await Promise.all([
    getClientBooksForYear(linkedUserId, y),
    resolveClientTaxProfile(linkedUserId),
    prisma.taxPayable.findMany({
      where: { userId: linkedUserId, periodYear: y },
    }),
  ]);
  const flags = profile.applicableTaxes;

  const { taxComputationService } = await import(
    "../../mobile/services/taxComputationService"
  );
  let outputVat = 0;
  let inputVat = 0;
  let netVat = 0;
  let totalIncomeExVat = 0;
  for (let month = 1; month <= 12; month++) {
    const comp = await taxComputationService.getForPeriod(linkedUserId, y, month);
    outputVat += comp.vat.outputVat;
    inputVat += comp.vat.inputVatClaimable;
    netVat += comp.vat.netVatPayable;
    totalIncomeExVat += comp.overview.totalIncome;
  }
  outputVat = normalizeMoneyAmount(outputVat);
  inputVat = normalizeMoneyAmount(inputVat);
  netVat = normalizeMoneyAmount(netVat);
  totalIncomeExVat = normalizeMoneyAmount(totalIncomeExVat);

  const taxableProfit = Math.max(0, Math.round(books.profit));
  const incomeTax = await incomeTaxForYear(linkedUserId, y);
  const citRate = profile.citRate;
  const citLiability = profile.citApplicable ? incomeTax.amount : 0;
  const citEstimate = {
    taxClassLabel: profile.citClassification,
    citRate,
    estimatedAnnualCit: citLiability,
    developmentLevy: 0,
    totalCitLiability: citLiability,
  };

  let whtTotal = 0;
  const whtItems: Array<{ label: string; amount: number }> = [];
  for (let month = 1; month <= 12; month++) {
    const key = `${y}-${String(month).padStart(2, "0")}`;
    const figures = await computeWhtFigures(linkedUserId, key).catch(() => null);
    if (!figures) continue;
    whtTotal += figures.totalWht;
  }
  whtTotal = normalizeMoneyAmount(whtTotal);
  if (whtTotal > 0) {
    whtItems.push({
      label: "Withholding Tax (vatWhtOverviewService.computeWhtFigures)",
      amount: whtTotal,
    });
  }

  let payeAnnual = 0;
  if (flags.paye) {
    const employeePayeMonthly = await computeTotalMonthlyPayeForUser(linkedUserId);
    payeAnnual = Math.round(employeePayeMonthly * 12);
  }

  const pit = profile.pitApplicable
    ? await mobilePitFigures(linkedUserId, y)
    : null;

  const vatRows = payables.filter((p) => p.taxType === "VAT");
  const whtRows = payables.filter((p) => p.taxType === "WHT");
  const payeRows = payables.filter((p) => p.taxType === "PAYE");
  const citRows = payables.filter((p) => p.taxType === "CIT");

  const vatDue = vatFilingDueIso(y, 12);
  const whtDue = vatFilingDueIso(y, 12);
  const payeDue = payeFilingDueDateUtc(y, 12).toISOString().slice(0, 10);
  const citDue = citDueDateForYear(y);

  const sections: Array<{
    id: string;
    label: string;
    status: SectionStatus;
    total: number;
    items: Array<{
      label: string;
      amount: number | null;
      isRate?: boolean;
      rateValue?: string;
    }>;
    dueDate: string;
    dueDateStatus: "overdue" | "upcoming" | "future";
  }> = [];

  sections.push({
    id: "vat",
    label: "Value Added Tax (VAT)",
    status:
      totalIncomeExVat < VAT_TURNOVER_THRESHOLD_NGN
        ? "computed"
        : payableSectionStatus(vatRows),
    total: netVat,
    items: [
      { label: "Output VAT on Sales", amount: outputVat },
      { label: "Input VAT on Purchases", amount: -inputVat },
    ],
    dueDate: vatDue,
    dueDateStatus: dueDateStatus(vatDue),
  });

  if (flags.paye) {
    sections.push({
      id: "paye",
      label: "Pay As You Earn (PAYE)",
      status: payableSectionStatus(payeRows),
      total: payeAnnual,
      items: [
        {
          label: "Employee tax (estimated from profile salary)",
          amount: payeAnnual,
        },
      ],
      dueDate: payeDue,
      dueDateStatus: dueDateStatus(payeDue),
    });
  }

  sections.push({
    id: "wht",
    label: "Withholding Tax (WHT)",
    status: payableSectionStatus(whtRows),
    total: whtTotal,
    items: whtItems.length ? whtItems : [{ label: "WHT (no base)", amount: 0 }],
    dueDate: whtDue,
    dueDateStatus: dueDateStatus(whtDue),
  });

  if (flags.cit) {
    sections.push({
      id: "cit",
      label: "Companies Income Tax (CIT)",
      status: citRows.length
        ? payableSectionStatus(
            citRows.map((r) => ({ ...r, filingDueDate: new Date(citDue) })),
          )
        : "computed",
      total: citLiability,
      items: [
        { label: "Taxable Profit", amount: taxableProfit },
        {
          label: "Tax Class",
          amount: null,
          isRate: true,
          rateValue: citEstimate.taxClassLabel,
        },
        {
          label: "CIT Rate",
          amount: null,
          isRate: true,
          rateValue: `${citEstimate.citRate}%`,
        },
        { label: "CIT Liability", amount: citLiability },
      ],
      dueDate: citDue,
      dueDateStatus: dueDateStatus(citDue),
    });
  }

  if (flags.pit && pit) {
    const pitDue = pit.dueDate ?? pitDueDateForYear(y);
    sections.push({
      id: "pit",
      label: "Personal Income Tax (PIT)",
      status: "computed",
      total: Math.round(pit.remainingPayable),
      items: [
        { label: "Gross income", amount: Math.round(pit.grossIncome) },
        { label: "Capital allowance", amount: Math.round(pit.capitalAllowance) },
        { label: "Total reliefs", amount: Math.round(pit.totalReliefs) },
        { label: "Chargeable income", amount: Math.round(pit.chargeableIncome) },
        { label: "PIT liability", amount: Math.round(pit.pitLiability) },
        { label: "PAYE credits", amount: Math.round(pit.payeCredits) },
        { label: "WHT credits", amount: Math.round(pit.whtCredits) },
        { label: "Remaining payable", amount: Math.round(pit.remainingPayable) },
      ],
      dueDate: pitDue,
      dueDateStatus: dueDateStatus(pitDue),
    });
  }

  const total = sections.reduce((s, sec) => s + sec.total, 0);

  const deductibleApprox = Math.round(books.expenses);
  const insight =
    deductibleApprox > 0
      ? `Book expenses of about ${formatNgnShort(deductibleApprox)} reduce taxable profit before CIT/PIT estimates. VAT/WHT follow sales and service bases in-range.`
      : `Limited expense records in ${y}; tax estimates lean on declared revenue and defaults — add categorized expenses for tighter liability views.`;

  const breakdown = sections.map((sec) => ({
    taxType: sec.label.split("(")[1]?.replace(")", "").trim() || sec.label,
    description: sec.label,
    amount: sec.total,
    dueDate: sec.dueDate,
    status: sec.dueDateStatus === "overdue" ? "overdue" : "pending",
  }));
  const soon = breakdown.find((row) => row.status === "pending" && row.dueDate);
  return {
    insight,
    total,
    totalLiability: total,
    period: String(y),
    breakdown,
    sections,
    taxgptInsights: [
      {
        type: (soon ? "alert" : "insight") as "alert" | "insight",
        text: soon
          ? `${soon.description} of ₦${soon.amount.toLocaleString("en-NG")} is due ${soon.dueDate}. Ensure remittance is initiated.`
          : insight,
      },
    ],
    note: "All tax calculations are indicative estimates from mobile sales and expense books (FIRS-aligned rates where modeled). Reconcile filings, thresholds, and exemptions with a tax adviser before payment.",
  };
}

function previousRange(start: Date, end: Date): { prevStart: Date; prevEnd: Date } {
  const ms = end.getTime() - start.getTime() + 1;
  const prevEnd = new Date(start.getTime() - 1);
  prevEnd.setHours(23, 59, 59, 999);
  const prevStart = new Date(prevEnd.getTime() - ms + 1);
  prevStart.setHours(0, 0, 0, 0);
  return { prevStart, prevEnd };
}

function changePercent(curr: number, prev: number): number | null {
  if (prev <= 0) return null;
  return Math.round(((curr - prev) / prev) * 1000) / 10;
}

export async function getClientRevenueAnalytics(
  linkedUserId: string,
  query: { dateFrom?: string; dateTo?: string; preset?: string },
) {
  const { start, end } = resolveInsightsDateRange(query);
  const { prevStart, prevEnd } = previousRange(start, end);

  const [sales, prevSales] = await Promise.all([
    prisma.sale.findMany({
      where: liveSaleWhere(linkedUserId, { gte: start, lte: end }),
    }),
    prisma.sale.findMany({
      where: liveSaleWhere(linkedUserId, { gte: prevStart, lte: prevEnd }),
    }),
  ]);

  const total = Math.round(
    sales.reduce((s, x) => s + decimalToNumber(x.amount), 0),
  );

  const byCat: Record<string, number> = {};
  const prevByCat: Record<string, number> = {};
  for (const s of sales) {
    const c = s.category?.trim() || "Uncategorized";
    byCat[c] = (byCat[c] ?? 0) + decimalToNumber(s.amount);
  }
  for (const s of prevSales) {
    const c = s.category?.trim() || "Uncategorized";
    prevByCat[c] = (prevByCat[c] ?? 0) + decimalToNumber(s.amount);
  }

  const categories = Object.entries(byCat)
    .map(([label, amount]) => ({
      label,
      amount: Math.round(amount),
      changePercent: changePercent(
        amount,
        prevByCat[label] ?? 0,
      ),
    }))
    .sort((a, b) => b.amount - a.amount);

  const byCustomer = new Map<
    string,
    { revenue: number; transactions: number }
  >();
  for (const s of sales) {
    const name = s.customerName?.trim() || "Walk-in / unnamed";
    const cur = byCustomer.get(name) ?? { revenue: 0, transactions: 0 };
    cur.revenue += decimalToNumber(s.amount);
    cur.transactions += 1;
    byCustomer.set(name, cur);
  }
  const topCustomers = [...byCustomer.entries()]
    .map(([name, v]) => ({
      name,
      revenue: Math.round(v.revenue),
      transactions: v.transactions,
    }))
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, 5);

  const byStream = new Map<string, number>();
  for (const s of sales) {
    const label =
      s.itemName?.trim() || s.description?.trim() || "Sale";
    byStream.set(label, (byStream.get(label) ?? 0) + decimalToNumber(s.amount));
  }
  const topStreams = [...byStream.entries()]
    .map(([label, amount]) => ({ label, amount: Math.round(amount) }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);

  const topLabel = topCustomers[0]?.name ?? "your customers";
  const topShare =
    total > 0 && topCustomers[0]
      ? Math.round((topCustomers[0].revenue / total) * 1000) / 10
      : 0;
  const insight =
    total > 0
      ? `${topLabel} represents about ${topShare}% of revenue in this range; category mix below shows where growth is concentrated.`
      : "No sales in this period — widen the date range or record income to populate revenue analytics.";

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const trendEnd = new Date(end);
  const trend: Array<{ month: string; revenue: number }> = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(trendEnd.getFullYear(), trendEnd.getMonth() - i, 1);
    const mStart = new Date(d.getFullYear(), d.getMonth(), 1);
    const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
    const revenue = Math.round(
      sales
        .filter((s) => {
          const t = s.saleDate.getTime();
          return t >= mStart.getTime() && t <= mEnd.getTime();
        })
        .reduce((sum, s) => sum + decimalToNumber(s.amount), 0),
    );
    trend.push({
      month: `${monthNames[d.getMonth()]} ${d.getFullYear()}`,
      revenue,
    });
  }

  return {
    insight,
    total,
    period: end.toLocaleString("en-GB", { month: "long", year: "numeric" }),
    totalRevenue: total,
    bySource: categories.map((c) => ({
      source: c.label,
      amount: c.amount,
      percent: total > 0 ? Math.round((c.amount / total) * 1000) / 10 : 0,
    })),
    trend,
    categories,
    topCustomers: topCustomers.map((c) => ({
      ...c,
      name: c.name,
      amount: c.revenue,
      invoiceCount: c.transactions,
    })),
    topStreams,
  };
}

export async function getClientExpenseIntelligence(
  linkedUserId: string,
  query: { dateFrom?: string; dateTo?: string; preset?: string },
) {
  const { start, end } = resolveInsightsDateRange(query);
  const { prevStart, prevEnd } = previousRange(start, end);

  const trendStart = new Date(end);
  trendStart.setMonth(trendStart.getMonth() - 5);
  trendStart.setDate(1);
  trendStart.setHours(0, 0, 0, 0);

  const [expenses, prevExpenses, trendExpenses] = await Promise.all([
    prisma.expense.findMany({
      where: liveExpenseWhere(linkedUserId, { gte: start, lte: end }),
    }),
    prisma.expense.findMany({
      where: liveExpenseWhere(linkedUserId, { gte: prevStart, lte: prevEnd }),
    }),
    prisma.expense.findMany({
      where: liveExpenseWhere(linkedUserId, { gte: trendStart, lte: end }),
    }),
  ]);

  const total = Math.round(
    expenses.reduce((s, e) => s + decimalToNumber(e.amount), 0),
  );
  const prevTotal = prevExpenses.reduce(
    (s, e) => s + decimalToNumber(e.amount),
    0,
  );

  const byCat: Record<string, number> = {};
  const prevByCat: Record<string, number> = {};
  for (const e of expenses) {
    const c = e.category?.trim() || "Other";
    byCat[c] = (byCat[c] ?? 0) + decimalToNumber(e.amount);
  }
  for (const e of prevExpenses) {
    const c = e.category?.trim() || "Other";
    prevByCat[c] = (prevByCat[c] ?? 0) + decimalToNumber(e.amount);
  }

  const nonDeductibleCats = new Set<string>();
  for (const e of expenses) {
    const label = `${e.category} ${e.description}`.toLowerCase();
    if (/penalt|fine|non-deduct/.test(label)) {
      nonDeductibleCats.add(e.category?.trim() || "Other");
    }
  }
  const categories = Object.entries(byCat)
    .map(([label, amount]) => ({
      label,
      category: label,
      amount: Math.round(amount),
      percent: total > 0 ? Math.round((amount / total) * 1000) / 10 : 0,
      deductible: !nonDeductibleCats.has(label),
      changePercent: changePercent(amount, prevByCat[label] ?? 0),
    }))
    .sort((a, b) => b.amount - a.amount);

  const monthlyTrend: Array<{ month: string; amount: number }> = [];
  const trendEnd = new Date(end);
  for (let i = 5; i >= 0; i--) {
    const d = new Date(
      trendEnd.getFullYear(),
      trendEnd.getMonth() - i,
      1,
    );
    const mStart = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0);
    const mEnd = new Date(
      d.getFullYear(),
      d.getMonth() + 1,
      0,
      23,
      59,
      59,
      999,
    );
    const monthTotal = trendExpenses
      .filter((e) => {
        const t = e.expenseDate.getTime();
        return t >= mStart.getTime() && t <= mEnd.getTime();
      })
      .reduce((s, e) => s + decimalToNumber(e.amount), 0);
    monthlyTrend.push({
      month: d.toLocaleString("en-US", { month: "short" }),
      amount: Math.round(monthTotal),
    });
  }

  const byVendor = new Map<
    string,
    { category: string; amount: number; transactions: number }
  >();
  for (const e of expenses) {
    const name = e.supplierName?.trim() || "Unspecified vendor";
    const cat = e.category?.trim() || "Other";
    const cur = byVendor.get(name) ?? {
      category: cat,
      amount: 0,
      transactions: 0,
    };
    cur.amount += decimalToNumber(e.amount);
    cur.transactions += 1;
    cur.category = cat;
    byVendor.set(name, cur);
  }
  const topVendors = [...byVendor.entries()]
    .map(([name, v]) => ({
      name,
      category: v.category,
      amount: Math.round(v.amount),
      transactions: v.transactions,
    }))
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);

  let maxCatDelta = 0;
  let maxCatLabel = "";
  for (const c of categories) {
    const p = c.changePercent;
    if (p != null && p > maxCatDelta) {
      maxCatDelta = p;
      maxCatLabel = c.label;
    }
  }
  const revDelta = changePercent(total, prevTotal);
  const alert =
    total > 0 && maxCatDelta > 12 && revDelta != null && maxCatDelta > revDelta + 15
      ? `${maxCatLabel} expenses moved about ${maxCatDelta}% vs the prior window while overall spend changed ${revDelta}%; review vendor contracts and category budgets.`
      : total > 0
        ? `Total expenses ${formatNgnShort(total)} in range; largest categories are listed below with period-over-period change where a prior window exists.`
        : "No expenses in this period — widen the date range to see trends.";

  const nonDeductibleTotal = categories
    .filter((c) => !c.deductible)
    .reduce((s, c) => s + c.amount, 0);
  return {
    alert,
    total,
    period: end.toLocaleString("en-GB", { month: "long", year: "numeric" }),
    totalExpenses: total,
    byCategory: categories,
    nonDeductibleTotal,
    nonDeductiblePercent:
      total > 0 ? Math.round((nonDeductibleTotal / total) * 1000) / 10 : 0,
    trend: monthlyTrend.map((row) => ({
      month: row.month,
      expenses: row.amount,
    })),
    taxgptAlerts:
      nonDeductibleTotal > 0
        ? [
            {
              type: "alert" as const,
              headline: `Non-deductible items at ${total > 0 ? Math.round((nonDeductibleTotal / total) * 1000) / 10 : 0}% of expenses`,
              body: `Non-deductible amounts of ₦${nonDeductibleTotal.toLocaleString("en-NG")} are not deductible under CITA and inflate the effective tax rate.`,
              suggestedAction:
                "Review underlying notices and consider an adjustment in Tax Computation.",
            },
          ]
        : [],
    categories,
    monthlyTrend,
    topVendors,
  };
}
