import { prisma } from "../../config/database";
import {
  CHART_ACCOUNTS,
  CHART_BY_CODE,
  CHART_SECTION_ORDER,
  EQUITY_ACCOUNTS,
  RETAINED_EARNINGS_ACCOUNT,
  balanceToTrialSides,
  dashboardUsesClosingBalance,
  resolveChartAccountCode,
  type ChartAccount,
} from "../../constants/chartOfAccounts";
import { syncBooksLedger } from "../../services/booksLedgerSync";
import {
  LEDGER_BOOKS_STATUSES,
  LEDGER_REFERENCE_TYPES,
} from "../../constants/ledger";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import {
  dashboardPlPeriod,
  type LedgerPeriod,
} from "../../utils/ledgerPeriodQuery";
import {
  displayRecordNumber,
  expensePaymentDescription,
  expenseRecognitionDescription,
  reversalForDescription,
  saleCollectionDescription,
  saleRecognitionDescription,
} from "../../utils/ledgerEntryDescription";

type TxMeta = {
  id: string;
  description: string;
  transactionDate: Date;
  referenceType: string;
  referenceId: string | null;
  reversalOfId: string | null;
  status: string;
};

type RawEntry = {
  id: string;
  accountCode: string;
  debit: number;
  credit: number;
  transaction: TxMeta;
};

function decimal(n: unknown): number {
  return normalizeMoneyAmount(Number(n ?? 0));
}

function formatYmd(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dayBefore(date: Date): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() - 1);
  return d;
}

const SOURCE_TYPE_MAP: Record<string, string> = {
  [LEDGER_REFERENCE_TYPES.SALE_RECOGNITION]: "sale",
  [LEDGER_REFERENCE_TYPES.SALE_COLLECTION]: "sale",
  [LEDGER_REFERENCE_TYPES.EXPENSE_RECOGNITION]: "expense",
  [LEDGER_REFERENCE_TYPES.EXPENSE_PAYMENT]: "expense",
  [LEDGER_REFERENCE_TYPES.PAYER_RECOGNITION]: "payer",
  [LEDGER_REFERENCE_TYPES.PAYER_COLLECTION]: "payer",
  [LEDGER_REFERENCE_TYPES.BENEFICIARY_INVOICE]: "beneficiary",
  [LEDGER_REFERENCE_TYPES.BENEFICIARY_PAYMENT]: "beneficiary",
  [LEDGER_REFERENCE_TYPES.WHT_REMITTED]: "beneficiary",
  [LEDGER_REFERENCE_TYPES.LOAN_RECEIVED]: "liability",
  [LEDGER_REFERENCE_TYPES.LOAN_PRINCIPAL_PAID]: "liability",
  [LEDGER_REFERENCE_TYPES.LOAN_INTEREST_PAID]: "liability",
  [LEDGER_REFERENCE_TYPES.ASSET_PURCHASE]: "asset",
  [LEDGER_REFERENCE_TYPES.ASSET_SALE]: "asset",
  [LEDGER_REFERENCE_TYPES.ASSET_DISPOSAL]: "asset",
  [LEDGER_REFERENCE_TYPES.DEPRECIATION]: "asset",
  [LEDGER_REFERENCE_TYPES.TAX_PAID]: "tax",
  [LEDGER_REFERENCE_TYPES.SALARY_ACCRUED]: "payroll",
  [LEDGER_REFERENCE_TYPES.SALARY_PAID]: "payroll",
  [LEDGER_REFERENCE_TYPES.VAT_REMITTED]: "tax",
  [LEDGER_REFERENCE_TYPES.WHT_SUFFERED]: "tax",
  [LEDGER_REFERENCE_TYPES.INVENTORY_OPENING]: "inventory",
  [LEDGER_REFERENCE_TYPES.INVENTORY_STOCK_IN]: "inventory",
  [LEDGER_REFERENCE_TYPES.INVENTORY_STOCK_OUT]: "inventory",
  [LEDGER_REFERENCE_TYPES.INVENTORY_COGS]: "inventory",
  [LEDGER_REFERENCE_TYPES.PREPAYMENT_PAID]: "prepayment",
  [LEDGER_REFERENCE_TYPES.PREPAYMENT_RECOGNITION]: "prepayment",
  [LEDGER_REFERENCE_TYPES.PREPAYMENT_CANCEL]: "prepayment",
  [LEDGER_REFERENCE_TYPES.CASH_OPENING]: "asset",
  [LEDGER_REFERENCE_TYPES.BANK_OPENING]: "asset",
  [LEDGER_REFERENCE_TYPES.RECEIVABLE]: "asset",
};

const SOURCE_LABEL: Record<string, string> = {
  sale: "Sale",
  expense: "Expense",
  inventory: "Inventory",
  prepayment: "Prepayment",
  payroll: "Payroll",
  asset: "Asset",
  liability: "Liability",
  payer: "Payer",
  beneficiary: "Beneficiary",
  tax: "Tax",
};

function resolveSourceType(referenceType: string): string {
  return SOURCE_TYPE_MAP[referenceType] ?? "sale";
}

function isReversingJournal(tx: TxMeta): boolean {
  return (
    tx.referenceType === LEDGER_REFERENCE_TYPES.REVERSAL ||
    tx.reversalOfId != null
  );
}

async function fetchBookEntries(
  userId: string,
  opts?: { from?: Date; to?: Date },
): Promise<RawEntry[]> {
  const rows = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        userId,
        status: { in: [...LEDGER_BOOKS_STATUSES] },
        ...(opts?.from || opts?.to
          ? {
              transactionDate: {
                ...(opts.from ? { gte: opts.from } : {}),
                ...(opts.to ? { lte: opts.to } : {}),
              },
            }
          : {}),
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
          reversalOfId: true,
          status: true,
        },
      },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    accountCode: r.accountCode,
    debit: decimal(r.debit),
    credit: decimal(r.credit),
    transaction: r.transaction,
  }));
}

type ChartMovement = {
  chartCode: string;
  account: ChartAccount;
  netDebitMinusCredit: number;
  periodDebit: number;
  periodCredit: number;
};

function aggregateToChart(entries: RawEntry[]): Map<string, ChartMovement> {
  const map = new Map<string, ChartMovement>();
  for (const acct of CHART_ACCOUNTS) {
    map.set(acct.code, {
      chartCode: acct.code,
      account: acct,
      netDebitMinusCredit: 0,
      periodDebit: 0,
      periodCredit: 0,
    });
  }

  for (const entry of entries) {
    const chartCode = resolveChartAccountCode(entry.accountCode);
    if (!chartCode || !map.has(chartCode)) continue;
    const row = map.get(chartCode)!;
    row.netDebitMinusCredit = normalizeMoneyAmount(
      row.netDebitMinusCredit + entry.debit - entry.credit,
    );
    row.periodDebit = normalizeMoneyAmount(row.periodDebit + entry.debit);
    row.periodCredit = normalizeMoneyAmount(row.periodCredit + entry.credit);
  }

  return map;
}

function combineMovements(
  closing: Map<string, ChartMovement>,
  period: Map<string, ChartMovement>,
  useClosing: (account: ChartAccount) => boolean,
): Map<string, ChartMovement> {
  const combined = new Map<string, ChartMovement>();
  for (const acct of CHART_ACCOUNTS) {
    const close = closing.get(acct.code)!;
    const move = period.get(acct.code)!;
    combined.set(acct.code, {
      chartCode: acct.code,
      account: acct,
      netDebitMinusCredit: useClosing(acct)
        ? close.netDebitMinusCredit
        : move.netDebitMinusCredit,
      periodDebit: move.periodDebit,
      periodCredit: move.periodCredit,
    });
  }
  return combined;
}

function buildTrialBalanceSections(movements: Map<string, ChartMovement>) {
  const sections = CHART_SECTION_ORDER.map((section) => {
    const lines = CHART_ACCOUNTS.filter((a) => a.sectionType === section.type)
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((account) => {
        const mv = movements.get(account.code)!;
        const sides = balanceToTrialSides(account, mv.netDebitMinusCredit);
        return {
          code: account.code,
          name: account.name,
          type: account.lineType,
          debit: sides.debit,
          credit: sides.credit,
        };
      });

    const debit = normalizeMoneyAmount(lines.reduce((s, l) => s + l.debit, 0));
    const credit = normalizeMoneyAmount(
      lines.reduce((s, l) => s + l.credit, 0),
    );

    return {
      type: section.type,
      label: section.label,
      debit,
      credit,
      lines,
    };
  });

  const totals = {
    debit: normalizeMoneyAmount(sections.reduce((s, x) => s + x.debit, 0)),
    credit: normalizeMoneyAmount(sections.reduce((s, x) => s + x.credit, 0)),
  };

  return { sections, totals };
}


function sidesForNet(netDebitMinusCredit: number, normalDebit: boolean) {
  const amount = normalizeMoneyAmount(Math.abs(netDebitMinusCredit));
  if (amount === 0) return { debit: 0, credit: 0 };
  const onDebit = normalDebit ? netDebitMinusCredit >= 0 : netDebitMinusCredit > 0;
  return onDebit ? { debit: amount, credit: 0 } : { debit: 0, credit: amount };
}

/**
 * Equity for the trial balance. Ledger equity balances run to the period end.
 * Retained Earnings is the net of profit-and-loss entries dated before the
 * P&L window (prior financial years). If the books already close prior years
 * to equity, that net is zero, so nothing is counted twice.
 */
function buildEquitySection(
  closingEntries: RawEntry[],
  priorPl: Map<string, ChartMovement>,
) {
  const lines = EQUITY_ACCOUNTS.map(({ code, name, normalDebit }) => {
    const net = normalizeMoneyAmount(
      closingEntries
        .filter((e) => e.accountCode === code)
        .reduce((s, e) => s + e.debit - e.credit, 0),
    );
    const sides = sidesForNet(net, normalDebit);
    return {
      code,
      name,
      type: "equity" as const,
      debit: sides.debit,
      credit: sides.credit,
    };
  });

  let priorProfitNet = 0;
  for (const mv of priorPl.values()) {
    if (mv.account.reportClass === "profit_and_loss") {
      priorProfitNet += mv.netDebitMinusCredit;
    }
  }
  const retained = sidesForNet(normalizeMoneyAmount(priorProfitNet), false);
  lines.push({
    code: RETAINED_EARNINGS_ACCOUNT.code,
    name: RETAINED_EARNINGS_ACCOUNT.name,
    type: "equity" as const,
    debit: retained.debit,
    credit: retained.credit,
  });

  const debit = normalizeMoneyAmount(lines.reduce((s, l) => s + l.debit, 0));
  const credit = normalizeMoneyAmount(lines.reduce((s, l) => s + l.credit, 0));
  return {
    section: { type: "equity", label: "Equity", debit, credit, lines },
  };
}

function periodPayload(period: LedgerPeriod) {
  return {
    type: period.type,
    year: period.year,
    month: period.month,
    startDate: period.startDate,
    endDate: period.endDate,
  };
}

async function originalSourceMap(
  userId: string,
  entries: RawEntry[],
): Promise<Map<string, { referenceType: string; referenceId: string | null }>> {
  const ids = [
    ...new Set(
      entries
        .map((e) => e.transaction.reversalOfId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  if (ids.length === 0) return new Map();
  const originals = await prisma.ledgerTransaction.findMany({
    where: { userId, id: { in: ids } },
    select: { id: true, referenceType: true, referenceId: true },
  });
  return new Map(
    originals.map((o) => [
      o.id,
      { referenceType: o.referenceType, referenceId: o.referenceId },
    ]),
  );
}

function primaryRef(referenceId: string | null | undefined): string | null {
  if (!referenceId) return null;
  return referenceId.split(":")[0] ?? null;
}

async function loadRecordLabels(
  userId: string,
  ids: string[],
): Promise<{
  sales: Map<string, string>;
  expenses: Map<string, string>;
  assets: Map<string, string>;
  payers: Map<string, string>;
  payerTxns: Map<string, string>;
  beneficiaries: Map<string, string>;
  beneficiaryTxns: Map<string, string>;
  liabilities: Map<string, string>;
  inventory: Map<string, string>;
}> {
  const unique = [...new Set(ids.filter(Boolean))];
  const empty = {
    sales: new Map<string, string>(),
    expenses: new Map<string, string>(),
    assets: new Map<string, string>(),
    payers: new Map<string, string>(),
    payerTxns: new Map<string, string>(),
    beneficiaries: new Map<string, string>(),
    beneficiaryTxns: new Map<string, string>(),
    liabilities: new Map<string, string>(),
    inventory: new Map<string, string>(),
  };
  if (unique.length === 0) return empty;

  const [
    sales,
    expenses,
    assets,
    payers,
    payerTxns,
    beneficiaries,
    beneficiaryTxns,
    liabilities,
    inventory,
  ] = await Promise.all([
    prisma.sale.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, invoiceNumber: true },
    }),
    prisma.expense.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, expenseNumber: true },
    }),
    prisma.asset.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, assetCode: true, assetName: true },
    }),
    prisma.payer.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, name: true },
    }),
    prisma.payerTransaction.findMany({
      where: { id: { in: unique }, payer: { userId } },
      select: { id: true, payer: { select: { name: true } } },
    }),
    prisma.beneficiary.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, name: true },
    }),
    prisma.beneficiaryTransaction.findMany({
      where: { id: { in: unique }, beneficiary: { userId } },
      select: { id: true, beneficiary: { select: { name: true } } },
    }),
    prisma.registeredLiability.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, liabilityCode: true, name: true },
    }),
    prisma.inventoryItem.findMany({
      where: { userId, id: { in: unique } },
      select: { id: true, name: true },
    }),
  ]);

  return {
    sales: new Map(sales.map((s) => [s.id, s.invoiceNumber])),
    expenses: new Map(expenses.map((e) => [e.id, e.expenseNumber])),
    assets: new Map(
      assets.map((a) => [a.id, a.assetCode || a.assetName]),
    ),
    payers: new Map(payers.map((p) => [p.id, p.name])),
    payerTxns: new Map(payerTxns.map((t) => [t.id, t.payer.name])),
    beneficiaries: new Map(beneficiaries.map((b) => [b.id, b.name])),
    beneficiaryTxns: new Map(
      beneficiaryTxns.map((t) => [t.id, t.beneficiary.name]),
    ),
    liabilities: new Map(
      liabilities.map((l) => [l.id, l.liabilityCode || l.name]),
    ),
    inventory: new Map(inventory.map((i) => [i.id, i.name])),
  };
}

function ledgerDescriptionForEntry(
  sourceType: string,
  referenceType: string,
  referenceId: string | null,
  isReversal: boolean,
  labels: Awaited<ReturnType<typeof loadRecordLabels>>,
): string | null {
  const id = primaryRef(referenceId);
  if (!id) return null;

  const saleNo = labels.sales.get(id);
  const expNo = labels.expenses.get(id);
  const assetNo = labels.assets.get(id);
  const payerName = labels.payerTxns.get(id) ?? labels.payers.get(id);
  const benName =
    labels.beneficiaryTxns.get(id) ?? labels.beneficiaries.get(id);
  const liabName = labels.liabilities.get(id);
  const invName = labels.inventory.get(id);

  if (sourceType === "sale" && saleNo) {
    if (isReversal) return reversalForDescription("sale", saleNo);
    if (referenceType.includes("COLLECTION")) {
      return saleCollectionDescription(saleNo);
    }
    return saleRecognitionDescription(saleNo);
  }
  if (sourceType === "expense" && expNo) {
    if (isReversal) return reversalForDescription("expense", expNo);
    if (referenceType.includes("PAYMENT")) {
      return expensePaymentDescription(expNo);
    }
    return expenseRecognitionDescription(expNo);
  }
  if (sourceType === "asset" && assetNo) {
    if (isReversal) return reversalForDescription("asset", assetNo);
    if (referenceType === LEDGER_REFERENCE_TYPES.DEPRECIATION) return null;
    return `Asset purchase — ${assetNo}`;
  }
  if (sourceType === "payer" && payerName) {
    if (isReversal) return reversalForDescription("payer", payerName);
    return `Payer income — ${payerName}`;
  }
  if (sourceType === "beneficiary" && benName) {
    if (isReversal) return reversalForDescription("beneficiary", benName);
    return `Beneficiary payment — ${benName}`;
  }
  if (sourceType === "liability" && liabName) {
    if (isReversal) return reversalForDescription("liability", liabName);
    return `Liability — ${liabName}`;
  }
  if (sourceType === "inventory" && invName) {
    if (isReversal) return reversalForDescription("inventory", invName);
    return `Inventory — ${invName}`;
  }
  if (sourceType === "payroll") {
    if (isReversal) return reversalForDescription("payroll", id);
    return `Payroll accrual — ${displayRecordNumber(id)}`;
  }
  if (sourceType === "tax") {
    if (isReversal) return reversalForDescription("tax", id);
    return `Tax payment — ${displayRecordNumber(id)}`;
  }
  return null;
}

export const ledgerReportService = {
  async getDashboard(userId: string) {
    await syncBooksLedger(userId);
    const plWindow = dashboardPlPeriod();
    const [asAtEntries, ytdEntries] = await Promise.all([
      fetchBookEntries(userId, { to: plWindow.end }),
      fetchBookEntries(userId, { from: plWindow.start, to: plWindow.end }),
    ]);

    const combined = combineMovements(
      aggregateToChart(asAtEntries),
      aggregateToChart(ytdEntries),
      dashboardUsesClosingBalance,
    );
    const { sections, totals } = buildTrialBalanceSections(combined);
    return {
      asAt: plWindow.asAt,
      totals,
      sections: sections.map(({ lines: _lines, ...rest }) => rest),
    };
  },

  /**
   * Trial balance as at the period end. Balance sheet accounts are running
   * balances up to the end date. Revenue and expenses run from the start of the
   * financial year (January) to the end date, so a month balances the same way
   * the year does (a month used to show only that month's profit).
   */
  async getTrialBalance(userId: string, period: LedgerPeriod) {
    await syncBooksLedger(userId);
    const plFrom = new Date(Date.UTC(period.year, 0, 1));
    const priorTo = new Date(plFrom.getTime() - 1);
    const [bsClosingEntries, plPeriodEntries, priorPlEntries] =
      await Promise.all([
        fetchBookEntries(userId, { to: period.end }),
        fetchBookEntries(userId, { from: plFrom, to: period.end }),
        fetchBookEntries(userId, { to: priorTo }),
      ]);

    const combined = combineMovements(
      aggregateToChart(bsClosingEntries),
      aggregateToChart(plPeriodEntries),
      (account) => account.reportClass === "balance_sheet",
    );
    const built = buildTrialBalanceSections(combined);
    const equity = buildEquitySection(
      bsClosingEntries,
      aggregateToChart(priorPlEntries),
    );
    const sections = [...built.sections, equity.section];
    const totals = {
      debit: normalizeMoneyAmount(built.totals.debit + equity.section.debit),
      credit: normalizeMoneyAmount(built.totals.credit + equity.section.credit),
    };
    const difference = normalizeMoneyAmount(totals.debit - totals.credit);
    let profit = 0;
    for (const mv of combined.values()) {
      if (mv.account.reportClass === "profit_and_loss") profit -= mv.netDebitMinusCredit;
    }
    return {
      period: periodPayload(period),
      basis: "year_to_date",
      profitAndLossFrom: formatYmd(plFrom),
      netProfit: normalizeMoneyAmount(profit),
      balanced: difference === 0,
      difference,
      totals,
      sections,
    };
  },

  async getGeneralLedger(userId: string, period: LedgerPeriod) {
    await syncBooksLedger(userId);
    const beforeStart = dayBefore(period.start);
    const [openingEntries, periodEntries] = await Promise.all([
      fetchBookEntries(userId, { to: beforeStart }),
      fetchBookEntries(userId, { from: period.start, to: period.end }),
    ]);

    // Same basis as the trial balance: P&L accounts open with year-to-date.
    const plFrom = new Date(Date.UTC(period.year, 0, 1));
    const openingMap = aggregateToChart(openingEntries);
    const ytdOpening = aggregateToChart(
      openingEntries.filter((e) => e.transaction.transactionDate >= plFrom),
    );
    const priorOpening = aggregateToChart(
      openingEntries.filter((e) => e.transaction.transactionDate < plFrom),
    );
    const openingFor = (account: ChartAccount) =>
      (account.reportClass === "profit_and_loss" ? ytdOpening : openingMap).get(
        account.code,
      )!.netDebitMinusCredit;
    const originals = await originalSourceMap(userId, periodEntries);
    const labelIds = periodEntries.flatMap((e) => {
      const reversing = isReversingJournal(e.transaction);
      const origin = e.transaction.reversalOfId
        ? originals.get(e.transaction.reversalOfId)
        : undefined;
      const refId = reversing
        ? (origin?.referenceId ?? e.transaction.referenceId)
        : e.transaction.referenceId;
      const id = primaryRef(refId);
      return id ? [id] : [];
    });
    const labels = await loadRecordLabels(userId, labelIds);

    const entriesByChart = new Map<string, RawEntry[]>();
    for (const entry of periodEntries) {
      const chartCode = resolveChartAccountCode(entry.accountCode);
      if (!chartCode || !CHART_BY_CODE.has(chartCode)) continue;
      const list = entriesByChart.get(chartCode) ?? [];
      list.push(entry);
      entriesByChart.set(chartCode, list);
    }

    const accounts = CHART_ACCOUNTS.filter((account) => {
      const listed = entriesByChart.get(account.code) ?? [];
      const periodDebit = listed.reduce((s, e) => s + e.debit, 0);
      const periodCredit = listed.reduce((s, e) => s + e.credit, 0);
      const openingNet = openingFor(account);
      return (
        openingNet !== 0 ||
        periodDebit > 0 ||
        periodCredit > 0 ||
        listed.length > 0
      );
    })
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((account) => {
        const listed = (entriesByChart.get(account.code) ?? []).slice().sort(
          (a, b) => {
            const dt =
              a.transaction.transactionDate.getTime() -
              b.transaction.transactionDate.getTime();
            if (dt !== 0) return dt;
            return a.id.localeCompare(b.id);
          },
        );
        const periodDebit = normalizeMoneyAmount(
          listed.reduce((s, e) => s + e.debit, 0),
        );
        const periodCredit = normalizeMoneyAmount(
          listed.reduce((s, e) => s + e.credit, 0),
        );
        const openingNet = openingFor(account);
        const closingNet = openingNet + periodDebit - periodCredit;
        const openingSides = balanceToTrialSides(account, openingNet);
        const closingSides = balanceToTrialSides(account, closingNet);

        const entries = listed.map((e) => {
          const reversing = isReversingJournal(e.transaction);
          const origin = e.transaction.reversalOfId
            ? originals.get(e.transaction.reversalOfId)
            : undefined;
          const sourceType = resolveSourceType(
            reversing && origin
              ? origin.referenceType
              : e.transaction.referenceType,
          );
          const sourceId = reversing
            ? (origin?.referenceId ?? e.transaction.referenceId)
            : e.transaction.referenceId;
          const described = ledgerDescriptionForEntry(
            sourceType,
            reversing && origin
              ? origin.referenceType
              : e.transaction.referenceType,
            sourceId,
            reversing,
            labels,
          );
          return {
            id: e.id,
            date: formatYmd(e.transaction.transactionDate),
            description: described ?? e.transaction.description,
            source: SOURCE_LABEL[sourceType] ?? "Sale",
            sourceType,
            sourceId,
            isReversal: reversing,
            debit: e.debit,
            credit: e.credit,
          };
        });

        return {
          code: account.code,
          name: account.name,
          type: account.lineType as string,
          openingDebit: openingSides.debit,
          openingCredit: openingSides.credit,
          periodDebit,
          periodCredit,
          closingDebit: closingSides.debit,
          closingCredit: closingSides.credit,
          entries,
        };
      });

    let priorNet = 0;
    for (const mv of priorOpening.values()) {
      if (mv.account.reportClass === "profit_and_loss") priorNet += mv.netDebitMinusCredit;
    }
    for (const eq of [...EQUITY_ACCOUNTS, RETAINED_EARNINGS_ACCOUNT]) {
      const listed = periodEntries.filter((e) => e.accountCode === eq.code);
      const openingNet = normalizeMoneyAmount(
        eq.code === RETAINED_EARNINGS_ACCOUNT.code
          ? priorNet
          : openingEntries
              .filter((e) => e.accountCode === eq.code)
              .reduce((s, e) => s + e.debit - e.credit, 0),
      );
      if (openingNet === 0 && listed.length === 0) continue;
      const periodDebit = normalizeMoneyAmount(listed.reduce((s, e) => s + e.debit, 0));
      const periodCredit = normalizeMoneyAmount(listed.reduce((s, e) => s + e.credit, 0));
      const o = sidesForNet(openingNet, eq.normalDebit);
      const c = sidesForNet(openingNet + periodDebit - periodCredit, eq.normalDebit);
      accounts.push({
        code: eq.code,
        name: eq.name,
        type: "equity",
        openingDebit: o.debit,
        openingCredit: o.credit,
        periodDebit,
        periodCredit,
        closingDebit: c.debit,
        closingCredit: c.credit,
        entries: listed.map((e) => {
          const reversing = isReversingJournal(e.transaction);
          const origin = e.transaction.reversalOfId
            ? originals.get(e.transaction.reversalOfId)
            : undefined;
          const sourceType = resolveSourceType(
            origin?.referenceType ?? e.transaction.referenceType,
          );
          return {
            id: e.id,
            date: formatYmd(e.transaction.transactionDate),
            description: e.transaction.description,
            source: SOURCE_LABEL[sourceType] ?? "Sale",
            sourceType,
            sourceId: e.transaction.referenceId,
            isReversal: reversing,
            debit: e.debit,
            credit: e.credit,
          };
        }),
      });
    }

    return {
      period: periodPayload(period),
      basis: "year_to_date",
      profitAndLossFrom: formatYmd(plFrom),
      accounts,
    };
  },
};
