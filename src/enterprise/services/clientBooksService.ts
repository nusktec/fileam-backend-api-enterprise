import { prisma } from "../../config/database";
import { expenseBalanceSheetKind } from "../../constants/ledgerPostingRules";
import { CONSULTANT_REVIEW_STATUS, ASSET_STATUS } from "../../constants/assets";
import { computeAssetDepreciation } from "../../constants/assetDepreciation";
import { LEDGER_BOOKS_STATUSES } from "../../constants/ledger";
import { liveExpenseWhere, liveSaleWhere } from "../../utils/liveBookQuery";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import { resolveChartAccountCode } from "../../constants/chartOfAccounts";

export type BooksRange = { start: Date; end: Date };

export type ClientBooks = {
  revenue: number;
  costOfSales: number;
  operatingExpenses: number;
  payroll: number;
  depreciation: number;
  otherIncome: number;
  expenses: number;
  profit: number;
  vatExcluded: true;
  saleCount: number;
  expenseCount: number;
  monthly: Array<{
    period: string;
    revenue: number;
    costOfSales: number;
    payroll: number;
    depreciation: number;
    expenses: number;
    otherIncome: number;
    profit: number;
  }>;
  revenueByCategory: Record<string, number>;
  expensesByCategory: Record<string, number>;
};

function n(v: unknown): number {
  if (v == null) return 0;
  return Number(v);
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function isOperatingExpense(e: {
  category?: string | null;
  expenseType?: string | null;
  purchaseKind?: string | null;
}): boolean {
  return expenseBalanceSheetKind(e) == null;
}

async function payrollForRange(userId: string, range: BooksRange): Promise<number> {
  const rows = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        userId,
        status: { in: [...LEDGER_BOOKS_STATUSES] },
        transactionDate: { gte: range.start, lte: range.end },
      },
    },
    select: {
      accountCode: true,
      debit: true,
      credit: true,
      transaction: { select: { transactionDate: true } },
    },
  });
  let total = 0;
  for (const row of rows) {
    const code = resolveChartAccountCode(row.accountCode);
    if (code === "6110" || code === "6120") {
      total += n(row.debit) - n(row.credit);
    }
  }
  return normalizeMoneyAmount(Math.max(0, total));
}

async function payrollByMonth(
  userId: string,
  range: BooksRange,
): Promise<Map<string, number>> {
  const rows = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        userId,
        status: { in: [...LEDGER_BOOKS_STATUSES] },
        transactionDate: { gte: range.start, lte: range.end },
      },
    },
    select: {
      accountCode: true,
      debit: true,
      credit: true,
      transaction: { select: { transactionDate: true } },
    },
  });
  const byMonth = new Map<string, number>();
  for (const row of rows) {
    const code = resolveChartAccountCode(row.accountCode);
    if (code !== "6110" && code !== "6120") continue;
    const d = row.transaction.transactionDate;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    byMonth.set(key, (byMonth.get(key) ?? 0) + n(row.debit) - n(row.credit));
  }
  return byMonth;
}

async function depreciationForRange(
  userId: string,
  range: BooksRange,
): Promise<number> {
  const assets = await prisma.asset.findMany({
    where: {
      userId,
      consultantReviewStatus: CONSULTANT_REVIEW_STATUS.APPROVED,
      status: ASSET_STATUS.ACTIVE,
    },
  });
  const dayBefore = new Date(range.start.getTime() - 1);
  let total = 0;
  for (const asset of assets) {
    const input = {
      purchaseCost: n(asset.purchaseCost),
      purchaseDate: asset.purchaseDate,
      depreciationMethod: asset.depreciationMethod,
      usefulLife: asset.usefulLife,
      residualValue: asset.residualValue != null ? n(asset.residualValue) : null,
      depreciationRate:
        asset.depreciationRate != null ? n(asset.depreciationRate) : null,
      totalEstimatedUnit:
        asset.totalEstimatedUnit != null ? n(asset.totalEstimatedUnit) : null,
      unitProduced: asset.unitProduced != null ? n(asset.unitProduced) : null,
    };
    const endDep = computeAssetDepreciation({ ...input, asOf: range.end });
    const startDep = computeAssetDepreciation({ ...input, asOf: dayBefore });
    total += Math.max(
      0,
      endDep.accumulatedDepreciation - startDep.accumulatedDepreciation,
    );
  }
  return normalizeMoneyAmount(total);
}

/**
 * One set of books for every profit, revenue and expense figure.
 * Live (non-reversed) records only. VAT is excluded. Payroll (6110/6120) and
 * book depreciation are included. Asset purchases stay on the balance sheet.
 */
export async function getClientBooks(
  userId: string,
  range: BooksRange,
): Promise<ClientBooks> {
  const start = new Date(range.start);
  const end = new Date(range.end);
  await repairMissingJournals(userId).catch(() => undefined);
  await repairExpenseDebits(userId).catch(() => undefined);

  const [sales, expenses, payroll, depreciation] = await Promise.all([
    prisma.sale.findMany({
      where: liveSaleWhere(userId, { gte: start, lte: end }),
    }),
    prisma.expense.findMany({
      where: liveExpenseWhere(userId, { gte: start, lte: end }),
    }),
    payrollForRange(userId, { start, end }),
    depreciationForRange(userId, { start, end }),
  ]);

  const operating = expenses.filter(isOperatingExpense);
  const revenue = normalizeMoneyAmount(sales.reduce((s, x) => s + n(x.amount), 0));
  const costOfSales = normalizeMoneyAmount(
    operating
      .filter((e) => (e.expenseType ?? "").toUpperCase() === "COGS")
      .reduce((s, e) => s + n(e.amount), 0),
  );
  const operatingExpenses = normalizeMoneyAmount(
    operating
      .filter((e) => (e.expenseType ?? "").toUpperCase() !== "COGS")
      .reduce((s, e) => s + n(e.amount), 0),
  );
  const otherIncome = 0;
  const expensesTotal = normalizeMoneyAmount(
    costOfSales + operatingExpenses + payroll + depreciation,
  );
  const profit = normalizeMoneyAmount(revenue + otherIncome - expensesTotal);

  const revenueByCategory: Record<string, number> = {};
  for (const s of sales) {
    const c = s.category?.trim() || "Uncategorized";
    revenueByCategory[c] = (revenueByCategory[c] ?? 0) + n(s.amount);
  }
  const expensesByCategory: Record<string, number> = {};
  for (const e of operating) {
    const c = e.category?.trim() || "Other";
    expensesByCategory[c] = (expensesByCategory[c] ?? 0) + n(e.amount);
  }
  if (payroll > 0) {
    expensesByCategory["Payroll"] = (expensesByCategory["Payroll"] ?? 0) + payroll;
  }
  if (depreciation > 0) {
    expensesByCategory["Depreciation"] =
      (expensesByCategory["Depreciation"] ?? 0) + depreciation;
  }

  const months = new Map<
    string,
    {
      revenue: number;
      costOfSales: number;
      payroll: number;
      depreciation: number;
      expenses: number;
      otherIncome: number;
    }
  >();
  const ensure = (key: string) => {
    const row = months.get(key) ?? {
      revenue: 0,
      costOfSales: 0,
      payroll: 0,
      depreciation: 0,
      expenses: 0,
      otherIncome: 0,
    };
    months.set(key, row);
    return row;
  };
  for (const s of sales) {
    ensure(monthKey(s.saleDate)).revenue += n(s.amount);
  }
  for (const e of operating) {
    const row = ensure(monthKey(e.expenseDate));
    const amt = n(e.amount);
    row.expenses += amt;
    if ((e.expenseType ?? "").toUpperCase() === "COGS") row.costOfSales += amt;
  }

  const payrollMonths = await payrollByMonth(userId, range);
  for (const [key, amount] of payrollMonths) {
    const row = ensure(key);
    row.payroll += amount;
    row.expenses += amount;
  }
  const monthCount = Math.max(1, months.size);
  const depPerMonth = depreciation / monthCount;
  for (const row of months.values()) {
    row.depreciation += depPerMonth;
    row.expenses += depPerMonth;
  }

  const monthly = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, v]) => {
      const expensesM = normalizeMoneyAmount(v.expenses);
      const revenueM = normalizeMoneyAmount(v.revenue);
      return {
        period,
        revenue: revenueM,
        costOfSales: normalizeMoneyAmount(v.costOfSales),
        payroll: normalizeMoneyAmount(v.payroll),
        depreciation: normalizeMoneyAmount(v.depreciation),
        expenses: expensesM,
        otherIncome: 0,
        profit: normalizeMoneyAmount(revenueM - expensesM),
      };
    });

  return {
    revenue,
    costOfSales,
    operatingExpenses,
    payroll,
    depreciation,
    otherIncome,
    expenses: expensesTotal,
    profit,
    vatExcluded: true,
    saleCount: sales.length,
    expenseCount: operating.length,
    monthly,
    revenueByCategory,
    expensesByCategory,
  };
}

export async function getClientBooksForYear(
  userId: string,
  year: number,
): Promise<ClientBooks> {
  return getClientBooks(userId, {
    start: new Date(Date.UTC(year, 0, 1)),
    end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
  });
}

export async function monthlySalesExVat(
  userId: string,
  year: number,
  month: number,
): Promise<number> {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  const sales = await prisma.sale.findMany({
    where: liveSaleWhere(userId, { gte: start, lte: end }),
    select: { amount: true },
  });
  return normalizeMoneyAmount(sales.reduce((s, x) => s + n(x.amount), 0));
}

export async function last12MonthSalesExVat(userId: string): Promise<{
  months: Array<{ month: number; year: number; sales: number }>;
  total: number;
}> {
  const now = new Date();
  const months: Array<{ month: number; year: number; sales: number }> = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    months.push({
      month,
      year,
      sales: await monthlySalesExVat(userId, year, month),
    });
  }
  return {
    months,
    total: normalizeMoneyAmount(months.reduce((s, m) => s + m.sales, 0)),
  };
}

/** Post recognition journals for live sales and expenses that have none. */
export async function repairMissingJournals(userId: string): Promise<void> {
  const { ledgerPostingService } = await import("../../services/ledgerPostingService");
  const [sales, expenses, posted] = await Promise.all([
    prisma.sale.findMany({ where: liveSaleWhere(userId) }),
    prisma.expense.findMany({ where: liveExpenseWhere(userId) }),
    prisma.ledgerTransaction.findMany({
      where: {
        userId,
        referenceType: { in: ["SALE_RECOGNITION", "EXPENSE_RECOGNITION"] },
        status: { in: [...LEDGER_BOOKS_STATUSES] },
      },
      select: { referenceType: true, referenceId: true },
    }),
  ]);
  const postedSales = new Set(
    posted
      .filter((r) => r.referenceType === "SALE_RECOGNITION" && r.referenceId)
      .map((r) => String(r.referenceId).split(":")[0]),
  );
  const postedExpenses = new Set(
    posted
      .filter((r) => r.referenceType === "EXPENSE_RECOGNITION" && r.referenceId)
      .map((r) => String(r.referenceId).split(":")[0]),
  );
  for (const sale of sales) {
    if (postedSales.has(sale.id)) continue;
    await ledgerPostingService.postSaleRecognition(userId, sale);
  }
  for (const expense of expenses) {
    if (postedExpenses.has(expense.id)) continue;
    if (expenseBalanceSheetKind(expense) != null) continue;
    await ledgerPostingService.postExpenseRecognition(userId, expense);
  }
}

/** Repair expense recognition journals that credited the expense account. */
export async function repairExpenseDebits(userId: string): Promise<void> {
  const rows = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        userId,
        referenceType: "EXPENSE_RECOGNITION",
        status: { in: [...LEDGER_BOOKS_STATUSES] },
      },
    },
    select: { id: true, accountCode: true, debit: true, credit: true },
  });
  for (const row of rows) {
    const code = resolveChartAccountCode(row.accountCode);
    if (code !== "6290") continue;
    const debit = n(row.debit);
    const credit = n(row.credit);
    if (credit > 0 && debit === 0) {
      await prisma.ledgerEntry.update({
        where: { id: row.id },
        data: { debit: credit, credit: 0 },
      });
    }
  }
}
