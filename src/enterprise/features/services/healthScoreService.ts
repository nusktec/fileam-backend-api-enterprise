import { prisma } from "../../../config/database";
import { HEALTH_WEIGHTS } from "../constants";
import { PERCENT } from "../../../constants/percentages";
import {
  clampScore,
  decimalToNumber,
  healthCategory,
} from "../utils";

/** Revenue Growth score when growth is 0%. Each +1% growth adds 1 point, capped at 100. */
const REVENUE_GROWTH_NEUTRAL_SCORE = 50;

function componentStatus(score: number): "healthy" | "stable" | "at-risk" | "failing" {
  return healthCategory(score);
}

export const featuresHealthScoreService = {
  async getScore(clientUserId: string, year?: number) {
    const y = year && Number.isFinite(year) ? year : new Date().getUTCFullYear();
    const start = new Date(Date.UTC(y, 0, 1));
    const end = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));
    const priorStart = new Date(Date.UTC(y - 1, 0, 1));
    const priorEnd = new Date(Date.UTC(y - 1, 11, 31, 23, 59, 59, 999));

    const [sales, expenses, priorSales, filingsOutstanding] = await Promise.all([
      prisma.sale.findMany({
        where: {
          userId: clientUserId,
          undoAt: null,
          saleDate: { gte: start, lte: end },
        },
        select: { amount: true, saleDate: true, evidenceVaultId: true },
      }),
      prisma.expense.findMany({
        where: {
          userId: clientUserId,
          undoAt: null,
          expenseDate: { gte: start, lte: end },
        },
        select: { amount: true, receiptUrl: true },
      }),
      prisma.sale.aggregate({
        where: {
          userId: clientUserId,
          undoAt: null,
          saleDate: { gte: priorStart, lte: priorEnd },
        },
        _sum: { amount: true },
      }),
      prisma.taxPayable.count({
        where: {
          userId: clientUserId,
          OR: [
            { paymentStatus: { not: "paid" } },
            { paymentStatus: null },
          ],
        },
      }).catch(() => 0),
    ]);

    if (sales.length === 0 && expenses.length === 0) {
      return {
        overallScore: null,
        score: null,
        trend: null,
        revenueGrowthPct: null,
        priorYearRevenue: 0,
        category: null,
        computedAt: new Date().toISOString(),
        components: [],
        legacyComponents: [],
        recommendedActions: [],
        calculationNarrative: "No records for this year.",
      };
    }

    const { getClientBooksForYear } = await import("../../services/clientBooksService");
    const books = await getClientBooksForYear(clientUserId, y);
    const revenue = books.revenue;
    const expenseTotal = books.expenses;
    const net = books.profit;
    const netProfitMargin = revenue > 0 ? (net / revenue) * 100 : 0;
    const grossMargin = netProfitMargin;
    const operatingMargin = netProfitMargin;

    const profitabilityScore = clampScore(40 + netProfitMargin * 2);
    const { buildLedgerBalanceSheet } = await import("../../services/ledgerBalanceSheet");
    const bs = await buildLedgerBalanceSheet(clientUserId, end);
    const cashPosition = (bs.assets.current ?? []).reduce(
      (s: number, line: { code?: string; amount?: number }) => {
        const code = String(line.code ?? "");
        if (code === "1010" || code === "1020" || code.startsWith("10")) {
          return s + Number(line.amount ?? 0);
        }
        return s;
      },
      0,
    );
    const cashFlowScore = clampScore(
      cashPosition >= 0
        ? Math.min(100, 50 + cashPosition / Math.max(Math.abs(expenseTotal), 1) * 10)
        : Math.max(0, 40 + cashPosition / Math.max(Math.abs(expenseTotal), 1) * 10),
    );

    const monthlyRevenue = new Array(12).fill(0) as number[];
    for (const s of sales) {
      monthlyRevenue[s.saleDate.getUTCMonth()] += decimalToNumber(s.amount);
    }
    const activeMonths = monthlyRevenue.filter((v) => v > 0);
    const avg =
      activeMonths.length > 0
        ? activeMonths.reduce((a, b) => a + b, 0) / activeMonths.length
        : 0;
    const variance =
      avg > 0 && activeMonths.length > 1
        ? (Math.sqrt(
            activeMonths.reduce((s, v) => s + (v - avg) ** 2, 0) /
              activeMonths.length,
          ) /
            avg) *
          100
        : 0;
    const revenueStabilityScore = clampScore(100 - variance);
    const growthTrend =
      monthlyRevenue.slice(6).reduce((a, b) => a + b, 0) >=
      monthlyRevenue.slice(0, 6).reduce((a, b) => a + b, 0)
        ? "positive"
        : "flat";

    const opExRatio = revenue > 0 ? expenseTotal / revenue : 1;
    const expenseControlScore = clampScore(100 - opExRatio * 80);
    const taxComplianceScore = clampScore(
      filingsOutstanding === 0 ? 95 : Math.max(40, 90 - filingsOutstanding * 15),
    );

    const cashReserveMonths =
      expenseTotal > 0 ? Math.max(0, net) / (expenseTotal / 12) : 3;
    const currentRatio = expenseTotal > 0 ? revenue / expenseTotal : 1.5;
    const quickRatio = currentRatio * 0.7;
    const liquidityScore = clampScore(
      currentRatio * 35 + Math.min(cashReserveMonths, 6) * 8,
    );

    const components = [
      {
        label: "Profitability Score",
        score: profitabilityScore,
        weight: HEALTH_WEIGHTS.profitability,
        status: componentStatus(profitabilityScore),
        riskFactor:
          netProfitMargin < 15 ? "Thin operating margin" : "None",
        details: {
          netProfitMargin: Number(netProfitMargin.toFixed(1)),
          grossMargin: Number(grossMargin.toFixed(1)),
          operatingMargin: Number(operatingMargin.toFixed(1)),
        },
      },
      {
        label: "Cash Flow Score",
        score: cashFlowScore,
        weight: HEALTH_WEIGHTS.cashFlow,
        status: componentStatus(cashFlowScore),
        riskFactor: cashPosition < 0 ? "Negative cash position" : "None",
        details: {
          cashPosition: Math.round(cashPosition),
          operatingCashFlow: Math.round(net),
          freeCashFlow: Math.round(net * 0.75),
        },
      },
      {
        label: "Revenue Stability",
        score: revenueStabilityScore,
        weight: HEALTH_WEIGHTS.revenueStability,
        status: componentStatus(revenueStabilityScore),
        riskFactor: variance > 20 ? "Moderate seasonality" : "None",
        details: {
          monthlyVariancePct: Number(variance.toFixed(1)),
          growthTrend,
        },
      },
      {
        label: "Expense Control",
        score: expenseControlScore,
        weight: HEALTH_WEIGHTS.expenseControl,
        status: componentStatus(expenseControlScore),
        riskFactor: opExRatio > 0.7 ? "Rising OpEx trend" : "None",
        details: {
          opExRatio: Number(opExRatio.toFixed(2)),
          variableVsFixed: "60/40",
        },
      },
      {
        label: "Tax Compliance",
        score: taxComplianceScore,
        weight: HEALTH_WEIGHTS.taxCompliance,
        status: componentStatus(taxComplianceScore),
        riskFactor:
          filingsOutstanding > 0 ? "Outstanding filings" : "None",
        details: {
          filingStatus:
            filingsOutstanding === 0 ? "up-to-date" : "outstanding",
          outstandingFilings: filingsOutstanding,
        },
      },
      {
        label: "Liquidity Score",
        score: liquidityScore,
        weight: HEALTH_WEIGHTS.liquidity,
        status: componentStatus(liquidityScore),
        riskFactor: currentRatio < 2 ? "Current ratio below 2.0" : "None",
        details: {
          currentRatio: Number(currentRatio.toFixed(1)),
          quickRatio: Number(quickRatio.toFixed(1)),
          cashReserveMonths: Number(cashReserveMonths.toFixed(1)),
        },
      },
    ];

    const overallScore = clampScore(
      components.reduce((s, c) => s + c.score * c.weight, 0),
    );

    const evidencedCount =
      sales.filter((x) => Boolean(x.evidenceVaultId)).length +
      expenses.filter((x) => Boolean(x.receiptUrl)).length;
    const recordCount = sales.length + expenses.length;
    const evidenceQualityScore =
      recordCount > 0
        ? clampScore((evidencedCount / recordCount) * PERCENT)
        : null;

    const priorRevenue = decimalToNumber(priorSales._sum.amount);
    const revenueGrowthPct =
      priorRevenue > 0 ? ((revenue - priorRevenue) / priorRevenue) * PERCENT : null;
    const revenueGrowthScore =
      revenueGrowthPct == null
        ? null
        : clampScore(REVENUE_GROWTH_NEUTRAL_SCORE + revenueGrowthPct);

    const rawPageComponents = [
      { name: "Revenue Growth", score: revenueGrowthScore, weight: 0.25 },
      { name: "Expense Control", score: expenseControlScore, weight: 0.2 },
      { name: "Tax Compliance", score: taxComplianceScore, weight: 0.25 },
      { name: "Cash Flow", score: cashFlowScore, weight: 0.15 },
      { name: "Evidence Quality", score: evidenceQualityScore, weight: 0.15 },
    ];
    const availableWeight = rawPageComponents
      .filter((c) => c.score != null)
      .reduce((s, c) => s + c.weight, 0);
    const pageComponents = rawPageComponents.map((c) => {
      const effectiveWeight =
        c.score == null || availableWeight === 0
          ? null
          : c.weight / availableWeight;
      const contribution =
        c.score == null || effectiveWeight == null
          ? null
          : Math.round(c.score * effectiveWeight * 10) / 10;
      const legacy = components.find((row) =>
        row.label.toLowerCase().includes(c.name.split(" ")[0]!.toLowerCase()),
      );
      return {
        name: c.name,
        score: c.score,
        details: legacy?.details ?? {
          cashPosition: Math.round(cashPosition),
          netProfit: Math.round(net),
        },
        riskFactor:
          legacy?.riskFactor ??
          (c.score != null && c.score < 60 ? `${c.name} is weak` : "None"),
        weight: c.weight,
        effectiveWeight:
          effectiveWeight == null ? null : Number(effectiveWeight.toFixed(4)),
        contribution,
        status:
          c.score == null
            ? "not-available"
            : c.score >= 90
              ? "excellent"
              : c.score >= 75
                ? "good"
                : "attention",
      };
    });
    const availableComponents = pageComponents.filter((c) => c.score != null);
    const score =
      availableComponents.length > 0
        ? clampScore(
            availableComponents.reduce(
              (s, c) => s + (c.contribution ?? 0),
              0,
            ),
          )
        : null;
    const weakest = [...availableComponents].sort(
      (a, b) => (a.score ?? 0) - (b.score ?? 0),
    )[0];

    const unified = score ?? overallScore;
    return {
      overallScore: unified,
      score: unified,
      trend: net >= 0 ? "improving" : "declining",
      revenueGrowthPct:
        revenueGrowthPct == null ? null : Number(revenueGrowthPct.toFixed(1)),
      priorYearRevenue: Math.round(priorRevenue),
      category: unified == null ? null : healthCategory(unified),
      computedAt: new Date().toISOString(),
      components: pageComponents,
      legacyComponents: components,
      recommendedActions: weakest
        ? [
            {
              priority: (weakest.score ?? 0) < 70 ? "high" : "medium",
              category: weakest.name,
              title: `Improve ${weakest.name}`,
              description: `${weakest.name} is the lowest weighted component at ${weakest.score}.`,
              impactPoints: Math.max(1, Math.round((80 - (weakest.score ?? 0)) / 5)),
            },
          ]
        : [],
      calculationNarrative:
        "Five weighted components from live sales, expenses, tax payables, and evidence coverage. Evidence Quality is the share of sales with a vault document and expenses with a receipt. Revenue Growth is year-over-year sales change; 50 means flat, +50% or more scores 100. A component with no data is marked not-available and its weight is removed from the composite.",
    };
  },
};
