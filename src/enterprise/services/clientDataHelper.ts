import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import {
  isLiveBookStatus,
  liveExpenseWhere,
  liveSaleWhere,
} from "../../utils/liveBookQuery";
import { PERCENT, KPI_PERCENT_ROUNDING_FACTOR } from "../../constants/percentages";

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
  },
) {
  const limit = opts?.limit ?? 10;
  const page = opts?.page ?? 1;
  const order = opts?.sortOrder === "asc" ? "asc" : "desc";
  const sortBy: ClientTransactionSortBy = opts?.sortBy ?? "date";

  const saleWhere: { userId: string; saleDate?: { gte?: Date; lte?: Date } } = {
    userId,
  };
  const expenseWhere: {
    userId: string;
    expenseDate?: { gte?: Date; lte?: Date };
  } = { userId };
  if (opts?.dateFrom || opts?.dateTo) {
    const r = { gte: opts.dateFrom, lte: opts.dateTo };
    saleWhere.saleDate = { ...r };
    expenseWhere.expenseDate = { ...r };
  }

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
  };

  const items: Item[] = [
    ...sales.map((s): Item => {
      const description = `Invoice ${s.invoiceNumber}${s.customerName ? ` - ${s.customerName}` : ""}`;
      const stage = stageByKey.get(`sale:${s.id}`) ?? "IMPORTED";
      const amount = decimalToNumber(s.totalAmount);
      return {
        row: {
          id: `sale-${s.id}`,
          date: s.saleDate,
          description,
          amount,
          status: s.status,
          type: "income",
          pipelineStage: stage,
          customerName: s.customerName ?? null,
          customerId: s.customerId ?? null,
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
      return {
        row: {
          id: `expense-${e.id}`,
          date: e.expenseDate,
          description,
          amount: -total,
          status: "Recorded",
          type: "expense",
          pipelineStage: stage,
          supplierName: e.supplierName ?? null,
          supplierId: e.supplierId ?? null,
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
        searchText: [description, e.category, e.description, e.supplierName]
          .filter(Boolean)
          .join(" ")
          .toLowerCase(),
      };
    }),
  ];

  // Type and search narrow the set; stage is applied after the header counts are taken.
  const q = opts?.q?.trim().toLowerCase() ?? "";
  const narrowed = items.filter(
    (i) =>
      (!opts?.type || i.type === opts.type) &&
      (!q || i.searchText.includes(q)),
  );

  const stageCounts: Record<ClientTransactionStage, number> = {
    imported: 0,
    reviewed: 0,
    adjusted: 0,
    finalized: 0,
  };
  for (const i of narrowed) {
    const key = i.stage.toLowerCase() as ClientTransactionStage;
    if (key in stageCounts) stageCounts[key] += 1;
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

  return { data, total, page, limit, stageCounts };
}

export async function getClientFinancialSummary(userId: string) {
  const [salesSum, expensesSum] = await Promise.all([
    prisma.sale.aggregate({
      where: liveSaleWhere(userId),
      _sum: { totalAmount: true },
    }),
    prisma.expense.aggregate({
      where: liveExpenseWhere(userId),
      _sum: { totalAmount: true },
    }),
  ]);
  const totalIncome = decimalToNumber(salesSum._sum.totalAmount);
  const totalExpenses = decimalToNumber(expensesSum._sum.totalAmount);
  return {
    totalIncome,
    totalExpenses,
    netProfit: totalIncome - totalExpenses,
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
    byCategory[cat] = (byCategory[cat] ?? 0) + Number(e.totalAmount);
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
      byMonth[d.getMonth() + 1] += decimalToNumber(s.totalAmount);
  }
  for (const e of expenses) {
    if (!isLiveBookStatus(e.status)) continue;
    const d = new Date(e.expenseDate);
    if (d.getFullYear() === year)
      byMonth[d.getMonth() + 1] -= decimalToNumber(e.totalAmount);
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
  const start = new Date(range.start);
  start.setHours(0, 0, 0, 0);
  const end = new Date(range.end);
  end.setHours(23, 59, 59, 999);

  const [sales, expenses] = await Promise.all([
    prisma.sale.findMany({
      where: liveSaleWhere(userId, { gte: start, lte: end }),
    }),
    prisma.expense.findMany({
      where: liveExpenseWhere(userId, { gte: start, lte: end }),
    }),
  ]);

  const revenueTotal = sales.reduce(
    (s, x) => s + decimalToNumber(x.totalAmount),
    0,
  );
  const expenseTotal = expenses.reduce(
    (s, x) => s + decimalToNumber(x.totalAmount),
    0,
  );
  const netProfit = revenueTotal - expenseTotal;

  const revenueByCategory: Record<string, number> = {};
  for (const s of sales) {
    const c = s.category?.trim() || "Uncategorized";
    revenueByCategory[c] =
      (revenueByCategory[c] ?? 0) + decimalToNumber(s.totalAmount);
  }
  const expensesByCategory: Record<string, number> = {};
  for (const e of expenses) {
    const c = e.category?.trim() || "Other";
    expensesByCategory[c] =
      (expensesByCategory[c] ?? 0) + decimalToNumber(e.totalAmount);
  }

  const byMonthKey = new Map<
    string,
    { revenue: number; expenses: number; net: number }
  >();
  for (const s of sales) {
    const d = new Date(s.saleDate);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const row = byMonthKey.get(key) ?? { revenue: 0, expenses: 0, net: 0 };
    row.revenue += decimalToNumber(s.totalAmount);
    row.net = row.revenue - row.expenses;
    byMonthKey.set(key, row);
  }
  for (const e of expenses) {
    const d = new Date(e.expenseDate);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const row = byMonthKey.get(key) ?? { revenue: 0, expenses: 0, net: 0 };
    row.expenses += decimalToNumber(e.totalAmount);
    row.net = row.revenue - row.expenses;
    byMonthKey.set(key, row);
  }

  const monthlyBreakdown = [...byMonthKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, v]) => ({
      period,
      revenue: v.revenue,
      expenses: v.expenses,
      netProfit: v.net,
    }));

  const profitMarginPercent =
    revenueTotal > 0
      ? Math.round(
          (netProfit / revenueTotal) *
            PERCENT *
            KPI_PERCENT_ROUNDING_FACTOR,
        ) / KPI_PERCENT_ROUNDING_FACTOR
      : 0;

  const formulas = {
    netProfit: "sum(sale.totalAmount for saleDate in range) − sum(expense.totalAmount for expenseDate in range)",
    profitMarginPercent:
      "round((netProfit ÷ revenueTotal) × 100, 1 decimal) or 0 if revenue is 0",
    revenueByCategory: "Per sale row: add totalAmount to bucket category || 'Uncategorized'",
    expensesByCategory: "Per expense row: add totalAmount to bucket category || 'Other'",
  };

  return {
    range: { start: start.toISOString(), end: end.toISOString() },
    revenueTotal,
    expenseTotal,
    netProfit,
    profitMarginPercent,
    revenueByCategory,
    expensesByCategory,
    monthlyBreakdown,
    formulas,
    recordCounts: {
      sales: sales.length,
      expenses: expenses.length,
    },
  };
}

/** Sales with no documentUrl, no evidenceVaultId, and no receiptUrl; expenses with no receiptUrl — in range. */
export async function getClientAttachmentGaps(userId: string, range: ClientPlRange) {
  const start = new Date(range.start);
  start.setHours(0, 0, 0, 0);
  const end = new Date(range.end);
  end.setHours(23, 59, 59, 999);

  const [salesMissing, expensesMissing] = await Promise.all([
    prisma.sale.count({
      where: {
        userId,
        saleDate: { gte: start, lte: end },
        documentUrl: null,
        evidenceVaultId: null,
        receiptUrl: null,
      },
    }),
    prisma.expense.count({
      where: {
        userId,
        expenseDate: { gte: start, lte: end },
        receiptUrl: null,
      },
    }),
  ]);

  return {
    salesWithoutInvoiceOrVaultAttachment: salesMissing,
    expensesWithoutReceipt: expensesMissing,
  };
}
