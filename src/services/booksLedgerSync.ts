import { randomUUID } from "crypto";
import type { Asset, Expense, LedgerEntry, LedgerTransaction, Sale } from "@prisma/client";
import { prisma } from "../config/database";
import { computeAssetDepreciation } from "../constants/assetDepreciation";
import {
  ASSET_EVENT_STATUS,
  ASSET_STATUS,
  CONSULTANT_REVIEW_STATUS,
  isAssetInReviewStatus,
  normalizeDepreciationMethod,
} from "../constants/assets";
import { CHART_BY_CODE, resolveChartAccountCode } from "../constants/chartOfAccounts";
import { INVENTORY_SALE_STATUS } from "../constants/inventory";
import {
  LEDGER_ACCOUNTS,
  LEDGER_ACCOUNT_NAMES,
  LEDGER_REFERENCE_TYPES as REF,
  LEDGER_STATUS,
  type LedgerEntryDraft,
} from "../constants/ledger";
import {
  expenseBalanceSheetKind,
  fixedAssetLedgerCode,
} from "../constants/ledgerPostingRules";
import { SALE_STATUS } from "../constants/salePaymentRules";
import { normalizeMoneyAmount as money } from "../utils/monetaryAmount";
import { ledgerPostingService } from "./ledgerPostingService";
import { ledgerService } from "./ledgerService";

type Journal = LedgerTransaction & { entries: LedgerEntry[] };

const n = (v: unknown) => (v == null ? 0 : Number(v));
const day = (d: Date) => d.toISOString().slice(0, 10);
const primary = (ref: string | null) => (ref ?? "").split(":")[0] ?? "";

function chartOf(code: string) {
  const chart = resolveChartAccountCode(code);
  return chart ? CHART_BY_CODE.get(chart) : undefined;
}

function draft(code: string, debit: number, credit: number): LedgerEntryDraft {
  return {
    accountCode: code,
    accountName: LEDGER_ACCOUNT_NAMES[code] ?? CHART_BY_CODE.get(code)?.name ?? code,
    debit: money(debit),
    credit: money(credit),
  };
}

function isLive(r: { status: string; undoAt: Date | null }) {
  return (
    r.undoAt == null &&
    r.status !== SALE_STATUS.VOIDED &&
    r.status !== SALE_STATUS.REVERSED
  );
}

function plNet(j: Journal): number {
  return money(
    j.entries.reduce(
      (s, e) =>
        chartOf(e.accountCode)?.reportClass === "profit_and_loss"
          ? s + n(e.debit) - n(e.credit)
          : s,
      0,
    ),
  );
}

/** Records whose ledger effect is posted by the module that created them. */
export type ShadowRecords = {
  saleIds: Set<string>;
  expenseIds: Set<string>;
  /** `${type}|${ref}` of the owning journal → the mirrored record. */
  byJournal: Map<string, { kind: "sale" | "expense"; id: string }>;
};

export async function loadShadowRecords(
  userId: string,
  sales: Array<Pick<Sale, "id" | "assetSaleId">>,
  expenses: Array<Pick<Expense, "id" | "inventoryItemId" | "purchaseKind" | "description">>,
): Promise<ShadowRecords> {
  const out: ShadowRecords = {
    saleIds: new Set(),
    expenseIds: new Set(),
    byJournal: new Map(),
  };
  const links: Array<{ type: string; ref: string; kind: "sale" | "expense"; id: string }> = [];
  for (const s of sales) {
    if (s.assetSaleId) links.push({ type: REF.ASSET_SALE, ref: s.assetSaleId, kind: "sale", id: s.id });
  }
  if (expenses.length === 0 && links.length === 0) return out;
  const writeOffs = expenses.filter(
    (e) =>
      e.inventoryItemId ||
      (e.purchaseKind === "inventory_item" &&
        e.description.startsWith("Inventory adjustment out:")),
  );
  if (writeOffs.length) {
    const posted = await prisma.ledgerTransaction.count({
      where: { userId, referenceType: REF.INVENTORY_STOCK_OUT },
    });
    if (posted > 0) for (const e of writeOffs) out.expenseIds.add(e.id);
  }
  const [repayments, prepayments] = expenses.length === 0 ? [[], []] : await Promise.all([
    prisma.liabilityRepayment.findMany({
      where: { userId },
      select: { id: true, interestExpenseId: true, principalExpenseId: true },
    }),
    prisma.prepaymentScheduleItem.findMany({
      where: { prepayment: { userId }, expenseId: { not: null } },
      select: { id: true, expenseId: true },
    }),
  ]);
  const link = (type: string, ref: string, id: string | null) => {
    if (id) links.push({ type, ref, kind: "expense", id });
  };
  for (const r of repayments) {
    link(REF.LOAN_INTEREST_PAID, `${r.id}:interest`, r.interestExpenseId);
    link(REF.LOAN_PRINCIPAL_PAID, r.id, r.principalExpenseId);
  }
  for (const p of prepayments) link(REF.PREPAYMENT_RECOGNITION, p.id, p.expenseId);
  if (links.length === 0) return out;

  // Older records predate module journals and keep their own recognition.
  const owners = await prisma.ledgerTransaction.findMany({
    where: {
      userId,
      referenceType: { in: [...new Set(links.map((l) => l.type))] },
      referenceId: { in: links.map((l) => l.ref) },
    },
    select: { referenceType: true, referenceId: true },
  });
  const owned = new Set(owners.map((o) => `${o.referenceType}|${o.referenceId}`));
  for (const l of links) {
    const key = `${l.type}|${l.ref}`;
    if (!owned.has(key)) continue;
    (l.kind === "sale" ? out.saleIds : out.expenseIds).add(l.id);
    out.byJournal.set(key, { kind: l.kind, id: l.id });
  }
  return out;
}

async function attempt(label: string, fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (err) {
    console.error(`[books-sync] ${label}:`, err instanceof Error ? err.message : err);
  }
}

async function dropJournals(ids: string[]) {
  if (ids.length) await prisma.ledgerTransaction.deleteMany({ where: { id: { in: ids } } });
}

async function postSale(userId: string, sale: Sale) {
  try {
    await ledgerPostingService.postSaleRecognition(userId, sale);
  } catch {
    await ledgerPostingService.postSaleRecognition(userId, sale, prisma, {
      postInvoiceCollections: false,
    });
  }
}

async function postExpense(userId: string, expense: Expense) {
  try {
    await ledgerPostingService.postExpenseRecognition(userId, expense);
  } catch {
    // Unsupported payment type or missing bank: hold it in payables.
    const net = n(expense.amount);
    const vat = Math.max(0, money(n(expense.totalAmount) - net));
    await ledgerPostingService.postExpenseRecognition(userId, {
      ...expense,
      vatAmount: vat,
      totalAmount: money(net + vat),
      paymentType: "Invoice",
      invoiceAmountPaid: null,
      settlementBankCode: null,
    });
  }
}

async function syncRecognition(
  userId: string,
  journals: Journal[],
  sales: Sale[],
  expenses: Expense[],
  shadows: ShadowRecords,
) {
  const group = (type: string) => {
    const map = new Map<string, Journal[]>();
    for (const j of journals) {
      if (j.referenceType !== type || j.status !== LEDGER_STATUS.POSTED) continue;
      const id = primary(j.referenceId);
      map.set(id, [...(map.get(id) ?? []), j]);
    }
    return map;
  };

  const reconcile = async (
    posted: Map<string, Journal[]>,
    records: Array<{
      id: string;
      live: boolean;
      shadow: boolean;
      date: Date;
      expected: number;
      post: (() => Promise<void>) | null;
      debitCode?: string;
    }>,
  ) => {
    for (const r of records) {
      const list = posted.get(r.id) ?? [];
      if (r.shadow) {
        await dropJournals(list.map((j) => j.id));
        continue;
      }
      if (!r.live) {
        for (const j of list) {
          await attempt(r.id, () =>
            ledgerService.reverse(userId, j.id, "Reversal", j.transactionDate),
          );
        }
        continue;
      }
      if (list.length > 1) await dropJournals(list.slice(1).map((j) => j.id));
      const j = list[0];
      if (!j) {
        if (r.post) await attempt(r.id, r.post);
        continue;
      }
      if (Math.abs(plNet(j) - r.expected) >= 0.005) {
        await dropJournals([j.id]);
        if (r.post) await attempt(r.id, r.post);
        continue;
      }
      if (day(j.transactionDate) !== day(r.date)) {
        await prisma.ledgerTransaction.update({
          where: { id: j.id },
          data: { transactionDate: r.date },
        });
      }
      if (r.debitCode) {
        for (const e of j.entries) {
          if (
            (e.accountCode === LEDGER_ACCOUNTS.EXPENSE ||
              e.accountCode === LEDGER_ACCOUNTS.COGS) &&
            e.accountCode !== r.debitCode
          ) {
            await prisma.ledgerEntry.update({
              where: { id: e.id },
              data: {
                accountCode: r.debitCode,
                accountName: LEDGER_ACCOUNT_NAMES[r.debitCode] ?? r.debitCode,
              },
            });
          }
        }
      }
    }
  };

  await reconcile(
    group(REF.SALE_RECOGNITION),
    sales.map((s) => {
      const postable = n(s.totalAmount) > 0 && n(s.amount) > 0;
      return {
        id: s.id,
        live: isLive(s),
        shadow: shadows.saleIds.has(s.id),
        date: s.saleDate,
        expected: postable ? -money(n(s.amount)) : 0,
        post: postable ? () => postSale(userId, s) : null,
      };
    }),
  );
  await reconcile(
    group(REF.EXPENSE_RECOGNITION),
    expenses.map((e) => {
      const bs = expenseBalanceSheetKind(e) != null;
      const postable = n(e.totalAmount) > 0;
      return {
        id: e.id,
        live: isLive(e),
        shadow: shadows.expenseIds.has(e.id),
        date: e.expenseDate,
        expected: postable && !bs ? money(n(e.amount)) : 0,
        post: postable && !bs ? () => postExpense(userId, e) : null,
        debitCode:
          (e.expenseType ?? "").toUpperCase() === "COGS"
            ? LEDGER_ACCOUNTS.COGS
            : LEDGER_ACCOUNTS.EXPENSE,
      };
    }),
  );
}

async function stockIsCapitalised(userId: string, itemIds: string[], journals: Journal[]) {
  const refs = (type: string) =>
    new Set(
      journals
        .filter((j) => j.referenceType === type && j.status === LEDGER_STATUS.POSTED)
        .map((j) => j.referenceId ?? ""),
    );
  const opening = refs(REF.INVENTORY_OPENING);
  const missing = itemIds.filter((id) => !opening.has(id));
  if (missing.length === 0) return true;
  const stockIn = [...refs(REF.INVENTORY_STOCK_IN)];
  if (stockIn.length === 0) return false;
  const moves = await prisma.inventoryMovement.findMany({
    where: { userId, id: { in: stockIn }, inventoryItemId: { in: missing } },
    select: { inventoryItemId: true },
  });
  const covered = new Set(moves.map((m) => m.inventoryItemId));
  return missing.every((id) => covered.has(id));
}

async function syncInventoryCogs(userId: string, journals: Journal[], sales: Sale[]) {
  const invSales = await prisma.inventorySale.findMany({
    where: { userId },
    include: { lines: true },
  });
  if (invSales.length === 0) return;
  const saleById = new Map(sales.map((s) => [s.id, s]));
  const posted = new Map(
    journals
      .filter((j) => j.referenceType === REF.INVENTORY_COGS && j.status === LEDGER_STATUS.POSTED)
      .map((j) => [j.referenceId ?? "", j]),
  );
  for (const inv of invSales) {
    const j = posted.get(inv.id);
    const linked = inv.linkedSaleId ? saleById.get(inv.linkedSaleId) : undefined;
    const live = inv.status !== INVENTORY_SALE_STATUS.REVERSED && (!linked || isLive(linked));
    if (!live) {
      if (j) {
        await attempt(inv.id, () =>
          ledgerService.reverse(userId, j.id, "Reversal", j.transactionDate),
        );
      }
      continue;
    }
    const date = linked?.saleDate ?? inv.soldAt;
    if (!j) {
      // Only backfill when the revenue and the stock behind it are on the books.
      if (!linked) continue;
      const itemIds = inv.lines.map((l) => l.inventoryItemId);
      if (!(await stockIsCapitalised(userId, itemIds, journals))) continue;
      const cost = money(inv.lines.reduce((s, l) => s + n(l.unitCost) * n(l.quantity), 0));
      await attempt(inv.id, () =>
        ledgerPostingService.postInventoryCogs(userId, inv.id, cost, date),
      );
    } else if (day(j.transactionDate) !== day(date)) {
      await prisma.ledgerTransaction.update({
        where: { id: j.id },
        data: { transactionDate: date },
      });
    }
  }
}

function depInput(a: Asset) {
  return {
    purchaseCost: n(a.purchaseCost),
    purchaseDate: a.purchaseDate,
    depreciationMethod: a.depreciationMethod,
    usefulLife: a.usefulLife,
    residualValue: a.residualValue != null ? n(a.residualValue) : null,
    depreciationRate: a.depreciationRate != null ? n(a.depreciationRate) : null,
    totalEstimatedUnit: a.totalEstimatedUnit != null ? n(a.totalEstimatedUnit) : null,
    unitProduced: a.unitProduced != null ? n(a.unitProduced) : null,
  };
}

function depAccounts(assetType: string) {
  const asset = fixedAssetLedgerCode(assetType);
  const accum = `16${asset.slice(2)}`;
  return {
    asset,
    accum: CHART_BY_CODE.has(accum) ? accum : "1680",
    expense: assetType === "SOFTWARE_LICENSES" ? "6250" : "6240",
  };
}

/** Monthly charges from the month after purchase through `until`. */
function monthlyCharges(a: Asset, until: Date) {
  const input = depInput(a);
  const charges: Array<{ key: string; date: Date; amount: number }> = [];
  const y = a.purchaseDate.getUTCFullYear();
  const m = a.purchaseDate.getUTCMonth();
  const limit = a.usefulLife && a.usefulLife > 0 ? a.usefulLife * 12 : 1200;
  let prev = 0;
  for (let i = 1; i <= limit; i++) {
    const end = new Date(Date.UTC(y, m + i + 1, 0));
    if (end > until) break;
    const acc = computeAssetDepreciation({ ...input, asOf: end }).accumulatedDepreciation;
    const amount = money(acc - prev);
    prev = acc;
    if (amount > 0) charges.push({ key: day(end).slice(0, 7), date: end, amount });
    else if (i > 1 && acc > 0) break;
    else if (acc === 0 && i > 12) break;
  }
  return charges;
}

function awaitingApproval(a: Asset) {
  return (
    isAssetInReviewStatus(a.status) ||
    (a.assignToConsultant && a.consultantReviewStatus !== CONSULTANT_REVIEW_STATUS.APPROVED)
  );
}

async function syncAssets(userId: string, journals: Journal[]) {
  const assets = await prisma.asset.findMany({
    where: { userId },
    include: {
      sales: { where: { status: ASSET_EVENT_STATUS.LIVE } },
      disposals: { where: { status: ASSET_EVENT_STATUS.LIVE } },
    },
  });
  const posted = journals.filter((j) => j.status === LEDGER_STATUS.POSTED);
  const existingDep = new Map(
    posted
      .filter((j) => j.referenceType === REF.DEPRECIATION && j.referenceId?.includes(":dep:"))
      .map((j) => [j.referenceId!, j]),
  );
  const keep = new Set<string>();
  const newTx: Array<{
    id: string;
    userId: string;
    referenceType: string;
    referenceId: string;
    description: string;
    transactionDate: Date;
    status: string;
  }> = [];
  const newEntries: Array<LedgerEntryDraft & { transactionId: string }> = [];

  const now = new Date();
  const yearEnd = new Date(Date.UTC(now.getUTCFullYear(), 11, 31));
  const uopPosted = assets.some(
    (a) => normalizeDepreciationMethod(a.depreciationMethod) === "UNIT_OF_PRODUCTION",
  )
    ? await prisma.unitAttributionProductionRecord.findMany({
        where: { unitAttribution: { userId } },
        select: { id: true, unitAttribution: { select: { assetId: true } } },
      })
    : [];
  const depRefs = new Set(
    posted.filter((j) => j.referenceType === REF.DEPRECIATION).map((j) => j.referenceId),
  );
  const hasUopJournals = new Set(
    uopPosted.filter((r) => depRefs.has(r.id)).map((r) => r.unitAttribution.assetId),
  );

  for (const a of assets) {
    const purchase = posted.find(
      (j) => j.referenceType === REF.ASSET_PURCHASE && j.referenceId === a.id,
    );
    if (awaitingApproval(a)) {
      if (purchase) await dropJournals([purchase.id]);
      continue;
    }
    const accounts = depAccounts(a.assetType);
    if (purchase) {
      const debit = purchase.entries.find((e) => n(e.debit) > 0);
      if (debit && debit.accountCode !== accounts.asset) {
        await prisma.ledgerEntry.update({
          where: { id: debit.id },
          data: { accountCode: accounts.asset, accountName: draft(accounts.asset, 0, 0).accountName },
        });
      }
    } else if (
      a.status === ASSET_STATUS.ACTIVE &&
      a.consultantReviewStatus === CONSULTANT_REVIEW_STATUS.APPROVED
    ) {
      await attempt(a.id, () =>
        ledgerPostingService.postAssetPurchase(userId, a.id, n(a.purchaseCost), a.purchaseDate),
      );
    }

    if (a.consultantReviewStatus !== CONSULTANT_REVIEW_STATUS.APPROVED) continue;
    const sale = a.status === ASSET_STATUS.SOLD ? a.sales[0] : undefined;
    const disposal = a.status === ASSET_STATUS.DISPOSED ? a.disposals[0] : undefined;
    if (a.status !== ASSET_STATUS.ACTIVE && !sale && !disposal) continue;

    const exit = sale?.saleDate ?? disposal?.disposalDate;
    let until = yearEnd;
    if (exit) {
      until = new Date(Date.UTC(exit.getUTCFullYear(), exit.getUTCMonth() + 1, 0));
    }
    let charges: Array<{ key: string; date: Date; amount: number }>;
    if (normalizeDepreciationMethod(a.depreciationMethod) === "UNIT_OF_PRODUCTION") {
      if (hasUopJournals.has(a.id)) continue;
      const amount = computeAssetDepreciation(depInput(a)).accumulatedDepreciation;
      const date = exit ?? a.purchaseDate;
      charges = amount > 0 ? [{ key: "uop", date, amount }] : [];
    } else {
      charges = monthlyCharges(a, until).map((c) =>
        exit && c.date > exit ? { ...c, date: exit } : c,
      );
    }

    for (const c of charges) {
      const ref = `${a.id}:dep:${c.key}`;
      const j = existingDep.get(ref);
      if (
        j &&
        plNet(j) === c.amount &&
        day(j.transactionDate) === day(c.date) &&
        j.entries.some((e) => e.accountCode === accounts.accum)
      ) {
        keep.add(ref);
        continue;
      }
      const id = randomUUID();
      newTx.push({
        id,
        userId,
        referenceType: REF.DEPRECIATION,
        referenceId: ref,
        description: `Depreciation ${c.key === "uop" ? "" : c.key + " "}— ${a.assetCode || a.assetName}`,
        transactionDate: c.date,
        status: LEDGER_STATUS.POSTED,
      });
      newEntries.push(
        { transactionId: id, ...draft(accounts.expense, c.amount, 0) },
        { transactionId: id, ...draft(accounts.accum, 0, c.amount) },
      );
    }

    if (exit) {
      const refId = (sale ?? disposal)!.id;
      const type = sale ? REF.ASSET_SALE : REF.ASSET_DISPOSAL;
      const j = posted.find((x) => x.referenceType === type && x.referenceId === refId);
      if (!j) continue;
      const cost = money(n(a.purchaseCost));
      const accum = money(charges.reduce((s, c) => s + c.amount, 0));
      const proceeds = sale ? money(n(sale.salePrice)) : 0;
      const diff = money(proceeds - (cost - accum));
      const entries = [
        proceeds > 0 ? draft(LEDGER_ACCOUNTS.BANK, proceeds, 0) : null,
        accum > 0 ? draft(accounts.accum, accum, 0) : null,
        diff < 0 ? draft(LEDGER_ACCOUNTS.LOSS_ON_DISPOSAL, -diff, 0) : null,
        diff > 0 ? draft(LEDGER_ACCOUNTS.GAIN_ON_DISPOSAL, 0, diff) : null,
        draft(accounts.asset, 0, cost),
      ].filter((e): e is LedgerEntryDraft => e != null);
      const sig = (rows: Array<{ accountCode: string; debit: unknown; credit: unknown }>) =>
        rows.map((e) => `${e.accountCode}/${n(e.debit)}/${n(e.credit)}`).sort().join();
      if (cost > 0 && sig(entries) !== sig(j.entries)) {
        await prisma.$transaction([
          prisma.ledgerEntry.deleteMany({ where: { transactionId: j.id } }),
          prisma.ledgerEntry.createMany({
            data: entries.map((e) => ({ ...e, transactionId: j.id })),
          }),
        ]);
      }
    }
  }

  const stale = [...existingDep].filter(([ref]) => !keep.has(ref)).map(([, j]) => j.id);
  if (stale.length || newTx.length) {
    await prisma.$transaction([
      prisma.ledgerTransaction.deleteMany({ where: { id: { in: stale } } }),
      prisma.ledgerTransaction.createMany({ data: newTx }),
      prisma.ledgerEntry.createMany({ data: newEntries }),
    ]);
  }
}

async function run(userId: string) {
  const [sales, expenses, journals] = await Promise.all([
    prisma.sale.findMany({ where: { userId } }),
    prisma.expense.findMany({ where: { userId } }),
    prisma.ledgerTransaction.findMany({
      where: { userId, status: LEDGER_STATUS.POSTED, referenceType: { not: REF.REVERSAL } },
      include: { entries: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const shadows = await loadShadowRecords(userId, sales, expenses);
  await attempt("recognition", () => syncRecognition(userId, journals, sales, expenses, shadows));
  await attempt("cogs", () => syncInventoryCogs(userId, journals, sales));
  await attempt("assets", () => syncAssets(userId, journals));
}

const inFlight = new Map<string, Promise<void>>();
const queued = new Map<string, Promise<void>>();

/**
 * Brings the ledger in line with live sales, expenses, inventory sales and
 * approved assets, so the P&L, trial balance and ledger read the same journals.
 */
export function syncBooksLedger(userId: string): Promise<void> {
  const running = inFlight.get(userId);
  if (running) {
    // The running pass may have read before this caller's change.
    let next = queued.get(userId);
    if (!next) {
      next = running.then(() => {
        queued.delete(userId);
        return syncBooksLedger(userId);
      });
      queued.set(userId, next);
    }
    return next;
  }
  const p = run(userId)
    .catch((err) => console.error("[books-sync]", err))
    .finally(() => inFlight.delete(userId));
  inFlight.set(userId, p);
  return p;
}
