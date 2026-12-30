import { prisma } from "../../../config/database";
import {
  CHART_ACCOUNTS,
  CHART_BY_CODE,
  EQUITY_ACCOUNTS,
  RETAINED_EARNINGS_ACCOUNT,
  resolveChartAccountCode,
  type ChartAccount,
} from "../../../constants/chartOfAccounts";
import { LEDGER_BOOKS_STATUSES } from "../../../constants/ledger";
import { normalizeMoneyAmount } from "../../../utils/monetaryAmount";
import { syncBooksLedger } from "../../../services/booksLedgerSync";
import {
  decimalToNumber,
  formatHHmm,
  formatYmd,
  parsePositiveInt,
  periodBounds,
} from "../utils";
import { countRecordsWithoutProof } from "../../../utils/missingProof";

type GroupName = "Assets" | "Liabilities" | "Equity" | "Income" | "Expenses";

function groupForAccount(account: ChartAccount): GroupName {
  if (account.lineType === "asset" || account.lineType === "contra_asset") return "Assets";
  if (account.lineType === "liability") return "Liabilities";
  if (account.lineType === "income") return "Income";
  return "Expenses";
}

const GROUPS: Array<{ name: GroupName; normal: "debit" | "credit" }> = [
  { name: "Assets", normal: "debit" },
  { name: "Liabilities", normal: "credit" },
  { name: "Equity", normal: "credit" },
  { name: "Income", normal: "credit" },
  { name: "Expenses", normal: "debit" },
];

const ACCOUNTS: Array<{ code: string; name: string; group: GroupName; pl: boolean }> = [
  ...CHART_ACCOUNTS.map((a) => ({
    code: a.code,
    name: a.name,
    group: groupForAccount(a),
    pl: a.reportClass === "profit_and_loss",
  })),
  ...[...EQUITY_ACCOUNTS, RETAINED_EARNINGS_ACCOUNT].map((a) => ({
    code: a.code,
    name: a.name,
    group: "Equity" as GroupName,
    pl: false,
  })),
];
const ACCOUNT_BY_CODE = new Map(ACCOUNTS.map((a) => [a.code, a]));

function accountCode(raw: string): string | null {
  const code = resolveChartAccountCode(raw);
  if (code && CHART_BY_CODE.has(code)) return code;
  return EQUITY_ACCOUNTS.some((a) => a.code === raw) ? raw : null;
}

function sourceLabel(referenceType: string | null): string {
  if (!referenceType) return "General ledger";
  const t = referenceType.toLowerCase();
  if (t.includes("asset") || t.includes("depreciation")) return "Assets";
  if (t.includes("sale") || t.includes("payer")) return "Sales";
  if (t.includes("expense") || t.includes("beneficiary")) return "Expenses";
  if (t.includes("bank") || t.includes("cash")) return "Bank reconciliation";
  if (t.includes("payroll") || t.includes("salary")) return "Payroll";
  if (t.includes("inventory")) return "Inventory";
  if (t.includes("tax") || t.includes("vat") || t.includes("wht")) return "Tax";
  return "General ledger";
}

/** A null month covers the whole year. */
function boundsFor(year: number, month: number | null) {
  if (month != null) return periodBounds(year, month);
  return {
    start: new Date(Date.UTC(year, 0, 1)),
    end: new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999)),
    period: String(year),
    periodStart: `${year}-01-01`,
    periodEnd: `${year}-12-31`,
  };
}

function sides(net: number) {
  const v = normalizeMoneyAmount(net);
  return { debit: v > 0 ? v : 0, credit: v < 0 ? -v : 0 };
}

export const featuresLedgerService = {
  /**
   * Same journals and basis as the trial balance: balance sheet accounts carry
   * their full history, P&L accounts open with year-to-date and earlier years
   * sit in retained earnings. `opening` and `closing` are debit minus credit.
   */
  async getLedger(clientUserId: string, year: number, month: number | null) {
    await syncBooksLedger(clientUserId);
    const bounds = boundsFor(year, month);
    const plFrom = new Date(Date.UTC(year, 0, 1));

    const [rows, proof] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where: {
          transaction: {
            userId: clientUserId,
            status: { in: [...LEDGER_BOOKS_STATUSES] },
            transactionDate: { lte: bounds.end },
          },
        },
        include: {
          transaction: { select: { referenceType: true, transactionDate: true } },
        },
        orderBy: { transaction: { transactionDate: "asc" } },
      }),
      countRecordsWithoutProof(clientUserId, { gte: bounds.start, lte: bounds.end }),
    ]);

    const totals = new Map<
      string,
      { opening: number; debits: number; credits: number; source: string | null }
    >();
    let netProfit = 0;
    for (const row of rows) {
      let code = accountCode(row.accountCode);
      if (!code) continue;
      const debit = decimalToNumber(row.debit);
      const credit = decimalToNumber(row.credit);
      const date = row.transaction.transactionDate;
      if (ACCOUNT_BY_CODE.get(code)!.pl) {
        if (date < plFrom) code = RETAINED_EARNINGS_ACCOUNT.code;
        else netProfit += credit - debit;
      }
      const cur = totals.get(code) ?? { opening: 0, debits: 0, credits: 0, source: null };
      if (date < bounds.start) {
        cur.opening += debit - credit;
      } else {
        cur.debits += debit;
        cur.credits += credit;
        cur.source ??= sourceLabel(row.transaction.referenceType);
      }
      totals.set(code, cur);
    }

    const groups = GROUPS.map(({ name, normal }) => ({
      name,
      normal,
      accounts: ACCOUNTS.filter((a) => a.group === name).flatMap((account) => {
        const t = totals.get(account.code);
        if (!t) return [];
        const opening = normalizeMoneyAmount(t.opening);
        const debits = normalizeMoneyAmount(t.debits);
        const credits = normalizeMoneyAmount(t.credits);
        if (opening === 0 && debits === 0 && credits === 0) return [];
        const closing = normalizeMoneyAmount(opening + debits - credits);
        const close = sides(closing);
        return [
          {
            code: account.code,
            name: account.name,
            source: t.source ?? "General ledger",
            opening,
            debits,
            credits,
            closing,
            closingDebit: close.debit,
            closingCredit: close.credit,
          },
        ];
      }),
    })).filter((g) => g.name !== "Equity" || g.accounts.length > 0);

    const evidenceGaps = proof.recordsWithoutProof;
    const checkedAt = new Date();
    const key = { clientUserId, year, month: month ?? 0 };
    await prisma.enterpriseLedgerIntegrityCheck.upsert({
      where: { clientUserId_year_month: key },
      create: { ...key, checkedAt, evidenceGaps },
      update: { checkedAt, evidenceGaps },
    });

    return {
      period: bounds.period,
      periodStart: bounds.periodStart,
      periodEnd: bounds.periodEnd,
      basis: "year_to_date",
      profitAndLossFrom: formatYmd(plFrom),
      netProfit: normalizeMoneyAmount(netProfit),
      integrityCheckedAt: formatHHmm(checkedAt),
      evidenceGaps,
      groups,
    };
  },

  /**
   * Flat, filterable account list for the General Ledger page. Totals are
   * summed over the filtered set (group + search), not just the current page.
   */
  async getAccountList(
    clientUserId: string,
    year: number,
    month: number | null,
    opts: { q?: string; group?: string; page?: number; limit?: number },
  ) {
    const { groups, ...meta } = await this.getLedger(clientUserId, year, month);
    const groupKey = (name: GroupName) =>
      name === "Income" ? "revenue" : name.toLowerCase();

    const all = groups.flatMap((g) =>
      g.accounts.map((a) => ({ ...a, group: groupKey(g.name) })),
    );

    const q = (opts.q ?? "").trim().toLowerCase();
    const filtered = all.filter(
      (a) =>
        (!opts.group || a.group === opts.group) &&
        (!q ||
          a.name.toLowerCase().includes(q) ||
          a.code.toLowerCase().includes(q)),
    );

    const sum = (k: "debits" | "credits" | "closingDebit" | "closingCredit") =>
      normalizeMoneyAmount(filtered.reduce((s, a) => s + a[k], 0));

    const page = parsePositiveInt(opts.page, 1);
    const limit = Math.min(parsePositiveInt(opts.limit, 50), 100);
    const start = (page - 1) * limit;

    return {
      ...meta,
      accounts: filtered.slice(start, start + limit),
      total: filtered.length,
      page,
      totalPages: Math.max(1, Math.ceil(filtered.length / limit)),
      totals: {
        debits: sum("debits"),
        credits: sum("credits"),
        closingDebit: sum("closingDebit"),
        closingCredit: sum("closingCredit"),
      },
    };
  },

  async getAccountEntries(
    clientUserId: string,
    code: string,
    year: number,
    month: number | null,
    pageRaw?: unknown,
    limitRaw?: unknown,
  ) {
    const account = ACCOUNT_BY_CODE.get(code);
    if (!account) return null;
    await syncBooksLedger(clientUserId);

    const bounds = boundsFor(year, month);
    const page = parsePositiveInt(pageRaw, 1);
    const limit = parsePositiveInt(limitRaw, 50);

    const rows = await prisma.ledgerEntry.findMany({
      where: {
        transaction: {
          userId: clientUserId,
          status: { in: [...LEDGER_BOOKS_STATUSES] },
          transactionDate: { gte: bounds.start, lte: bounds.end },
        },
      },
      include: {
        transaction: {
          select: {
            id: true,
            description: true,
            transactionDate: true,
            referenceType: true,
            referenceId: true,
          },
        },
      },
      orderBy: { transaction: { transactionDate: "asc" } },
    });

    const filtered = rows.filter((r) => accountCode(r.accountCode) === code);
    const total = filtered.length;
    const entries = filtered.slice((page - 1) * limit, page * limit).map((r) => ({
      id: r.id,
      date: formatYmd(r.transaction.transactionDate),
      description: r.transaction.description,
      reference: r.transaction.referenceId ?? r.transaction.id,
      debit: decimalToNumber(r.debit),
      credit: decimalToNumber(r.credit),
      source: sourceLabel(r.transaction.referenceType),
    }));

    return {
      accountCode: account.code,
      accountName: account.name,
      entries,
      pagination: { total, page, limit },
    };
  },
};
