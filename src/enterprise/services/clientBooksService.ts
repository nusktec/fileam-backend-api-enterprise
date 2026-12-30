import { prisma } from "../../config/database";
import { expenseBalanceSheetKind } from "../../constants/ledgerPostingRules";
import { LEDGER_BOOKS_STATUSES, LEDGER_REFERENCE_TYPES } from "../../constants/ledger";
import { liveExpenseWhere, liveSaleWhere } from "../../utils/liveBookQuery";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import { CHART_BY_CODE, resolveChartAccountCode } from "../../constants/chartOfAccounts";
import { loadShadowRecords, syncBooksLedger } from "../../services/booksLedgerSync";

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

type Bucket = "revenue" | "otherIncome" | "costOfSales" | "operatingExpenses" | "payroll" | "depreciation";

function bucketFor(code: string): Bucket | null {
  const account = CHART_BY_CODE.get(code);
  if (!account || account.reportClass !== "profit_and_loss") return null;
  if (account.sectionType === "income") return "revenue";
  if (account.sectionType === "non_operating_income") return "otherIncome";
  if (account.sectionType === "cost_of_sales") return "costOfSales";
  if (code === "6110" || code === "6120") return "payroll";
  if (code === "6240" || code === "6250") return "depreciation";
  return "operatingExpenses";
}

const emptyTotals = (): Record<Bucket, number> => ({
  revenue: 0,
  otherIncome: 0,
  costOfSales: 0,
  operatingExpenses: 0,
  payroll: 0,
  depreciation: 0,
});

function summarize(t: Record<Bucket, number>) {
  const expenses = normalizeMoneyAmount(
    t.costOfSales + t.operatingExpenses + t.payroll + t.depreciation,
  );
  return {
    revenue: normalizeMoneyAmount(t.revenue),
    costOfSales: normalizeMoneyAmount(t.costOfSales),
    payroll: normalizeMoneyAmount(t.payroll),
    depreciation: normalizeMoneyAmount(t.depreciation),
    otherIncome: normalizeMoneyAmount(t.otherIncome),
    expenses,
    profit: normalizeMoneyAmount(t.revenue + t.otherIncome - expenses),
  };
}

function addTo(map: Record<string, number>, key: string, amount: number) {
  map[key] = normalizeMoneyAmount((map[key] ?? 0) + amount);
}

function nonZero(map: Record<string, number>) {
  return Object.fromEntries(Object.entries(map).filter(([, v]) => v !== 0));
}

/**
 * One set of books for every profit, revenue and expense figure. Reads the
 * same journals as the trial balance and general ledger, after syncing live
 * sales, expenses, stock sold and depreciation of approved assets.
 */
export async function getClientBooks(
  userId: string,
  range: BooksRange,
): Promise<ClientBooks> {
  const start = new Date(range.start);
  const end = new Date(range.end);
  await syncBooksLedger(userId);

  const window = { gte: start, lte: end };
  const [sales, expenses, journals] = await Promise.all([
    prisma.sale.findMany({ where: liveSaleWhere(userId, window) }),
    prisma.expense.findMany({ where: liveExpenseWhere(userId, window) }),
    prisma.ledgerTransaction.findMany({
      where: {
        userId,
        status: { in: [...LEDGER_BOOKS_STATUSES] },
        transactionDate: window,
      },
      include: { entries: true },
    }),
  ]);

  const saleById = new Map(sales.map((s) => [s.id, s]));
  const expenseById = new Map(expenses.map((e) => [e.id, e]));
  const shadows = await loadShadowRecords(userId, sales, expenses);
  const typeById = new Map(journals.map((j) => [j.id, j.referenceType]));
  const missing = journals
    .map((j) => j.reversalOfId)
    .filter((id): id is string => !!id && !typeById.has(id));
  if (missing.length) {
    const originals = await prisma.ledgerTransaction.findMany({
      where: { id: { in: missing } },
      select: { id: true, referenceType: true },
    });
    for (const o of originals) typeById.set(o.id, o.referenceType);
  }

  const totals = emptyTotals();
  const months = new Map<string, Record<Bucket, number>>();
  const revenueByCategory: Record<string, number> = {};
  const expensesByCategory: Record<string, number> = {};

  for (const j of journals) {
    const type = (j.reversalOfId && typeById.get(j.reversalOfId)) || j.referenceType;
    const ref = j.referenceId ?? "";
    const shadow = shadows.byJournal.get(`${type}|${ref}`);
    const sale =
      type === LEDGER_REFERENCE_TYPES.SALE_RECOGNITION
        ? saleById.get(ref.split(":")[0]!)
        : shadow?.kind === "sale"
          ? saleById.get(shadow.id)
          : undefined;
    const expense =
      type === LEDGER_REFERENCE_TYPES.EXPENSE_RECOGNITION
        ? expenseById.get(ref.split(":")[0]!)
        : shadow?.kind === "expense"
          ? expenseById.get(shadow.id)
          : undefined;

    for (const e of j.entries) {
      const code = resolveChartAccountCode(e.accountCode);
      const bucket = code ? bucketFor(code) : null;
      if (!code || !bucket) continue;
      const income = bucket === "revenue" || bucket === "otherIncome";
      const amount = income ? n(e.credit) - n(e.debit) : n(e.debit) - n(e.credit);
      const key = monthKey(j.transactionDate);
      const month = months.get(key) ?? emptyTotals();
      months.set(key, month);
      totals[bucket] += amount;
      month[bucket] += amount;

      const accountName = CHART_BY_CODE.get(code)!.name;
      if (bucket === "revenue") {
        addTo(revenueByCategory, sale ? sale.category?.trim() || "Uncategorized" : accountName, amount);
      } else if (bucket === "payroll") {
        addTo(expensesByCategory, "Payroll", amount);
      } else if (bucket === "depreciation") {
        addTo(expensesByCategory, "Depreciation", amount);
      } else if (!income) {
        addTo(expensesByCategory, expense ? expense.category?.trim() || "Other" : accountName, amount);
      }
    }
  }

  const monthly = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .filter(([, t]) => Object.values(t).some((v) => normalizeMoneyAmount(v) !== 0))
    .map(([period, t]) => ({ period, ...summarize(t) }));

  return {
    ...summarize(totals),
    operatingExpenses: normalizeMoneyAmount(totals.operatingExpenses),
    vatExcluded: true,
    saleCount: sales.length,
    expenseCount: expenses.filter((e) => expenseBalanceSheetKind(e) == null).length,
    monthly,
    revenueByCategory: nonZero(revenueByCategory),
    expensesByCategory: nonZero(expensesByCategory),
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

/** Bring recognition, stock and depreciation journals in line with the records. */
export async function repairMissingJournals(userId: string): Promise<void> {
  await syncBooksLedger(userId);
}

/** Kept for callers; mismatched expense journals are reposted by the sync. */
export async function repairExpenseDebits(_userId: string): Promise<void> {}
