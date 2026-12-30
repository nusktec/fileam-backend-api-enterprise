import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import {
  isLiveBookStatus,
  liveExpenseWhere,
  liveSaleWhere,
} from "../../utils/liveBookQuery";
import {
  expenseMissingProofWhere,
  saleMissingProofWhere,
} from "../../utils/missingProof";
import { PERCENT, KPI_PERCENT_ROUNDING_FACTOR } from "../../constants/percentages";
import { getClientBooks } from "./clientBooksService";
import { incomeTaxForYear } from "./clientTaxProfile";
import { mapTransactionReview } from "./transactionDetailService";

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

export const CLIENT_TRANSACTION_STAGES = [
  "imported",
  "reviewed",
  "adjusted",
  "finalized",
] as const;
export type ClientTransactionStage = (typeof CLIENT_TRANSACTION_STAGES)[number];

export type ClientTransactionSortBy = "date" | "amount" | "counterparty";

export async function getClientTransactions(
  userId: string,
  opts?: {
    limit?: number;
    page?: number;
    sortOrder?: "asc" | "desc";
    sortBy?: ClientTransactionSortBy;
    dateFrom?: Date;
    dateTo?: Date;
    /** Case-insensitive match on description, counterparty, category. */
    q?: string;
    type?: "income" | "expense";
    stage?: ClientTransactionStage;
    review?: string;
  },
) {
  const limit = opts?.limit ?? 10;
  const page = opts?.page ?? 1;
  const order = opts?.sortOrder === "asc" ? "asc" : "desc";
  const sortBy: ClientTransactionSortBy = opts?.sortBy ?? "date";

  const dateRange =
    opts?.dateFrom || opts?.dateTo
      ? { gte: opts.dateFrom ?? new Date(0), lte: opts.dateTo ?? new Date() }
      : undefined;
  const saleWhere = liveSaleWhere(userId, dateRange);
  const expenseWhere = liveExpenseWhere(userId, dateRange);

  const [sales, expenses, pipelineRows] = await Promise.all([
    prisma.sale.findMany({
      where: saleWhere,
      include: { createdBy: { select: { id: true, firstName: true, lastName: true } } },
    }),
    prisma.expense.findMany({
      where: expenseWhere,
      include: { createdBy: { select: { id: true, firstName: true, lastName: true } } },
    }),
    prisma.enterprisePipelineStage.findMany({
      where: { clientUserId: userId },
      select: { recordType: true, recordId: true, pipelineStage: true },
    }),
  ]);

  const stageByKey = new Map(
    pipelineRows.map((r) => [`${r.recordType}:${r.recordId}`, r.pipelineStage]),
  );

  type Item = {
    row: Record<string, unknown>;
    date: Date;
    amount: number;
    type: "income" | "expense";
    stage: string;
    counterparty: string;
    searchText: string;
    reviewStatus: string;
  };

  const items: Item[] = [
    ...sales.map((s): Item => {
      const description = `Invoice ${s.invoiceNumber}${s.customerName ? ` - ${s.customerName}` : ""}`;
      const stage = stageByKey.get(`sale:${s.id}`) ?? "IMPORTED";
      const amount = decimalToNumber(s.totalAmount);
      const vatAmount = decimalToNumber(s.vatAmount);
      const baseAmount = decimalToNumber(s.amount);
      return {
        row: {
          id: `sale-${s.id}`,
          date: s.saleDate,
          description,
          amount,
          vatAmount,
          baseAmount,
          category: s.category ?? null,
          status: s.status,
          type: "income",
          pipelineStage: stage,
          customerName: s.customerName ?? null,
          customerId: s.customerId ?? null,
          review: mapTransactionReview(s),
          createdById: s.createdById ?? s.userId,
          createdBy: s.createdBy
            ? { id: s.createdBy.id, name: `${s.createdBy.firstName} ${s.createdBy.lastName}`.trim() }
            : null,
        },
        date: s.saleDate,
        amount,
        type: "income",
        stage,
        counterparty: s.customerName ?? "",
        reviewStatus: s.reviewStatus,
        searchText: [description, s.customerName, s.category, s.invoiceNumber]
          .filter(Boolean)
          .join(" ")
          .toLowerCase(),
      };
    }),
    ...expenses.map((e): Item => {
      const description = `${e.category}: ${e.description}`;
      const stage = stageByKey.get(`expense:${e.id}`) ?? "IMPORTED";
      const total = decimalToNumber(e.totalAmount);
      const vatAmount = decimalToNumber(e.vatAmount);
      const baseAmount = decimalToNumber(e.amount);
      return {
        row: {
          id: `expense-${e.id}`,
          date: e.expenseDate,
          description,
          amount: -total,
          vatAmount,
          baseAmount,
          category: e.category ?? null,
          status: e.status,
          type: "expense",
          pipelineStage: stage,
          supplierName: e.supplierName ?? null,
          supplierId: e.supplierId ?? null,
          review: mapTransactionReview(e),
          createdById: e.createdById ?? e.userId,
          createdBy: e.createdBy
            ? { id: e.createdBy.id, name: `${e.createdBy.firstName} ${e.createdBy.lastName}`.trim() }
            : null,
        },
        date: e.expenseDate,
        amount: -total,
        type: "expense",
        stage,
        counterparty: e.supplierName ?? "",
        reviewStatus: e.reviewStatus,
        searchText: [description, e.category, e.description, e.supplierName]
          .filter(Boolean)
          .join(" ")
          .toLowerCase(),
      };
    }),
  ];

  // Type and search narrow the set; stage is applied after the header counts are taken.
  const q = opts?.q?.trim().toLowerCase() ?? "";
  const reviewFilter = (opts?.review ?? "").trim().toLowerCase();
  const narrowed = items.filter(
    (i) =>
      (!opts?.type || i.type === opts.type) &&
      (!q || i.searchText.includes(q)) &&
      (!reviewFilter ||
        String(i.reviewStatus ?? "").toLowerCase() === reviewFilter ||
        String((i.row.review as { status?: string } | null)?.status ?? "").toLowerCase() ===
          reviewFilter),
  );

  const stageCounts: Record<ClientTransactionStage, number> = {
    imported: 0,
    reviewed: 0,
    adjusted: 0,
    finalized: 0,
  };
  const stageTotals: Record<ClientTransactionStage, { count: number; netAmount: number }> = {
    imported: { count: 0, netAmount: 0 },
    reviewed: { count: 0, netAmount: 0 },
    adjusted: { count: 0, netAmount: 0 },
    finalized: { count: 0, netAmount: 0 },
  };
  for (const i of narrowed) {
    const key = i.stage.toLowerCase() as ClientTransactionStage;
    if (key in stageCounts) {
      stageCounts[key] += 1;
      stageTotals[key].count += 1;
      const base = Number((i.row as { baseAmount?: number }).baseAmount ?? Math.abs(i.amount));
      stageTotals[key].netAmount += i.type === "expense" ? -base : base;
    }
  }

  const stageUpper = opts?.stage?.toUpperCase();
  const filtered = narrowed.filter((i) => !stageUpper || i.stage === stageUpper);

  const dir = order === "asc" ? 1 : -1;
  filtered.sort((a, b) => {
    let diff: number;
    if (sortBy === "amount") {
      diff = Math.abs(a.amount) - Math.abs(b.amount);
    } else if (sortBy === "counterparty") {
      diff = a.counterparty.localeCompare(b.counterparty);
    } else {
      diff = a.date.getTime() - b.date.getTime();
    }
    return diff * dir;
  });

  const total = filtered.length;
  const start = (page - 1) * limit;
  const data = filtered.slice(start, start + limit).map((i) => i.row);

  return { data, total, page, limit, stageCounts, stageTotals };
}

export async function getClientFinancialSummary(userId: string, year?: number) {
  const y = year ?? new Date().getUTCFullYear();
  const books = await getClientBooks(userId, {
    start: new Date(Date.UTC(y, 0, 1)),
    end: new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999)),
  });
  return {
    totalIncome: books.revenue,
    totalExpenses: books.expenses,
    netProfit: books.profit,
  };
}

export async function getClientExpenseBreakdown(userId: string, year?: number) {
  const y = year ?? new Date().getFullYear();
  const expenses = await prisma.expense.findMany({
    where: liveExpenseWhere(userId, {
      gte: new Date(y, 0, 1),
      lte: new Date(y, 11, 31),
    }),
  });
  const byCategory: Record<string, number> = {};
  for (const e of expenses) {
    if (!isLiveBookStatus(e.status)) continue;
    const cat = e.category || "Other";
    byCategory[cat] = (byCategory[cat] ?? 0) + Number(e.amount);
  }
  return Object.entries(byCategory).map(([category, total]) => ({
    category,
    total,
  }));
}

export async function getClientMonthlyCashFlow(userId: string, year: number) {
  const [sales, expenses] = await Promise.all([
    prisma.sale.findMany({ where: liveSaleWhere(userId) }),
    prisma.expense.findMany({ where: liveExpenseWhere(userId) }),
  ]);
  const byMonth: Record<number, number> = {};
  for (let m = 1; m <= 12; m++) byMonth[m] = 0;
  for (const s of sales) {
    if (!isLiveBookStatus(s.status)) continue;
    const d = new Date(s.saleDate);
    if (d.getFullYear() === year)
      byMonth[d.getMonth() + 1] += decimalToNumber(s.amount);
  }
  for (const e of expenses) {
    if (!isLiveBookStatus(e.status)) continue;
    const d = new Date(e.expenseDate);
    if (d.getFullYear() === year)
      byMonth[d.getMonth() + 1] -= decimalToNumber(e.amount);
  }
  return Object.entries(byMonth).map(([month, value]) => ({
    month: Number(month),
    year,
    value,
  }));
}

export type ClientPlRange = { start: Date; end: Date };

/** Profit & loss for a client in [start, end] (inclusive by date). */
export async function getClientPlBreakdown(userId: string, range: ClientPlRange) {
  // Callers pass either UTC or server-local day boundaries.
  const calendarDay = (d: Date, endOfDay: boolean) => {
    const utc =
      (d.getUTCHours() === 0 && d.getUTCMinutes() === 0) ||
      (d.getUTCHours() === 23 && d.getUTCMinutes() === 59);
    const [y, m, dd] = utc
      ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]
      : [d.getFullYear(), d.getMonth(), d.getDate()];
    return endOfDay ? new Date(Date.UTC(y, m, dd, 23, 59, 59, 999)) : new Date(Date.UTC(y, m, dd));
  };
  const start = calendarDay(new Date(range.start), false);
  const end = calendarDay(new Date(range.end), true);

  const books = await getClientBooks(userId, { start, end });
  const year = start.getUTCFullYear();
  const incomeTax = await incomeTaxForYear(userId, year);
  const profitBeforeTax = books.profit;
  const profitAfterTax = profitBeforeTax - incomeTax.amount;
  const grossProfit = books.revenue - books.costOfSales;
  const ebitda = grossProfit - books.operatingExpenses - books.payroll;
  const monthTaxRate = incomeTax.type === "CIT" ? incomeTax.rate / PERCENT : 0;

  const monthlyBreakdown = books.monthly.map((m) => {
    const monthProfitBeforeTax = m.profit;
    const monthTaxAmount =
      incomeTax.type === "CIT"
        ? Math.max(0, monthProfitBeforeTax) * monthTaxRate
        : 0;
    return {
      period: m.period,
      revenue: m.revenue,
      costOfSales: m.costOfSales,
      grossProfit: m.revenue - m.costOfSales,
      payroll: m.payroll,
      depreciation: m.depreciation,
      ebitda: m.revenue - (m.expenses - m.depreciation),
      otherIncome: m.otherIncome,
      expenses: m.expenses,
      profitBeforeTax: monthProfitBeforeTax,
      incomeTax: { type: incomeTax.type, amount: monthTaxAmount },
      profitAfterTax: monthProfitBeforeTax - monthTaxAmount,
      vatExcluded: true,
      netProfit: m.profit,
    };
  });

  const profitMarginPercent =
    books.revenue > 0
      ? Math.round(
          (books.profit / books.revenue) *
            PERCENT *
            KPI_PERCENT_ROUNDING_FACTOR,
        ) / KPI_PERCENT_ROUNDING_FACTOR
      : 0;

  const formulas = {
    netProfit:
      "revenue excluding VAT + other income − cost of sales − operating expenses excluding VAT − payroll (6110/6120) − depreciation; same journals as the trial balance; asset purchases excluded",
    profitMarginPercent:
      "round((netProfit ÷ revenueTotal) × 100, 1 decimal) or 0 if revenue is 0",
    revenueByCategory: "Per live sale: add amount (ex VAT) to bucket category || 'Uncategorized'",
    expensesByCategory: "Per live operating expense: add amount (ex VAT); cost of stock sold, payroll and depreciation added",
  };

  return {
    range: { start: start.toISOString(), end: end.toISOString() },
    revenueTotal: books.revenue,
    expenseTotal: books.expenses,
    netProfit: books.profit,
    costOfSales: books.costOfSales,
    grossProfit,
    payroll: books.payroll,
    depreciation: books.depreciation,
    ebitda,
    otherIncome: books.otherIncome,
    profitBeforeTax,
    incomeTax: { type: incomeTax.type, amount: incomeTax.amount },
    profitAfterTax,
    vatExcluded: true,
    profitMarginPercent,
    revenueByCategory: books.revenueByCategory,
    expensesByCategory: books.expensesByCategory,
    monthlyBreakdown,
    formulas,
    recordCounts: {
      sales: books.saleCount,
      expenses: books.expenseCount,
    },
  };
}

/** Sales with no invoice, vault link, or receipt; expenses with no receipt. Same rules as filings and compliance. */
export async function getClientAttachmentGaps(userId: string, range: ClientPlRange) {
  const period = { gte: new Date(range.start), lte: new Date(range.end) };

  const [salesMissing, expensesMissing] = await Promise.all([
    prisma.sale.count({ where: saleMissingProofWhere(userId, period) }),
    prisma.expense.count({ where: expenseMissingProofWhere(userId, period) }),
  ]);

  return {
    salesWithoutInvoiceOrVaultAttachment: salesMissing,
    expensesWithoutReceipt: expensesMissing,
  };
}
