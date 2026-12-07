import { specBacklogService } from "./specBacklogService";
import { buildLedgerBalanceSheet } from "./ledgerBalanceSheet";

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Profitability analysis for the Profitability page. All figures come from the
 * ledger and recorded books; nothing is hardcoded.
 *
 * expenses = costOfSales + operatingExpenses + adminExpenses + otherExpenses,
 * which equals revenue − netProfit. otherExpenses holds interest, D&A and
 * income tax; adminExpenses is the salary/wage share of operating expenses.
 */
export async function getProfitabilityReport(
  clientUserId: string,
  year?: number,
) {
  const overview = await specBacklogService.profitabilityOverview(clientUserId, year);
  const b = overview.breakdown;
  const balanceSheet = await buildLedgerBalanceSheet(
    clientUserId,
    new Date(Date.UTC(overview.year, 11, 31)),
  );

  const adminExpenses = Math.min(b.salaries, b.operatingExpenses);
  const operatingExpenses = Math.round(b.operatingExpenses - adminExpenses);
  const otherExpenses = Math.round(
    b.interestExpense + b.depreciationAmortisation + b.taxExpense,
  );
  const expenses = Math.round(
    b.costOfSales + operatingExpenses + adminExpenses + otherExpenses,
  );

  const totalAssets = balanceSheet.assets.totalAssets;
  const totalLiabilities = balanceSheet.liabilities.totalLiabilities;
  const totalEquity = balanceSheet.equity.totalEquity;

  return {
    year: overview.year,
    healthScore: overview.summary.healthScore,
    revenue: b.revenue,
    expenses,
    netProfit: b.netProfit,
    profitMargin: overview.summary.profitMargin,
    costStructure: {
      costOfSales: b.costOfSales,
      operatingExpenses,
      adminExpenses,
      otherExpenses,
    },
    expenseBreakdown: overview.costStructure.slice(0, 10).map((c) => ({
      category: c.category,
      amount: c.amount,
      percentOfRevenue: c.percent,
    })),
    indicators: {
      grossProfitMargin:
        b.revenue > 0 ? round1((b.grossProfit / b.revenue) * 100) : 0,
      operatingProfitMargin:
        b.revenue > 0 ? round1((b.ebit / b.revenue) * 100) : 0,
      returnOnAssets:
        totalAssets > 0 ? round1((b.netProfit / totalAssets) * 100) : null,
      debtToEquityRatio:
        totalEquity > 0 ? round2(totalLiabilities / totalEquity) : null,
    },
  };
}
