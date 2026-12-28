import { prisma } from "../../../config/database";
import { PERCENT } from "../../../constants/percentages";
import { decimalToNumber } from "../utils";

export type TaxOptimizeStrategy = {
  id: string;
  title: string;
  estimatedSaving: number;
};

export const featuresTaxOptimizerService = {
  async getSnapshot(clientUserId: string, year?: number) {
    const y = year && Number.isFinite(year) ? year : new Date().getUTCFullYear();
    const start = new Date(Date.UTC(y, 0, 1));
    const end = new Date(Date.UTC(y, 11, 31));

    const [sales, expenses, assumptions, taxPayables] = await Promise.all([
      prisma.sale.findMany({
        where: {
          userId: clientUserId,
          undoAt: null,
          saleDate: { gte: start, lte: end },
        },
        select: { totalAmount: true, vatAmount: true },
      }),
      prisma.expense.findMany({
        where: {
          userId: clientUserId,
          undoAt: null,
          expenseDate: { gte: start, lte: end },
        },
        select: { totalAmount: true, isDeductible: true },
      }),
      prisma.clientTaxAssumptions.findUnique({ where: { clientUserId } }),
      prisma.taxPayable.findMany({
        where: { userId: clientUserId },
        select: { totalPayable: true, taxType: true },
      }).catch(() => [] as Array<{ totalPayable: unknown; taxType: string }>),
    ]);

    const { getClientBooksForYear } = await import("../../services/clientBooksService");
    const { incomeTaxForYear, resolveClientTaxProfile } = await import("../../services/clientTaxProfile");
    const books = await getClientBooksForYear(clientUserId, y);
    const profile = await resolveClientTaxProfile(clientUserId);
    const incomeTax = await incomeTaxForYear(clientUserId, y);
    const annualRevenue = books.revenue;
    const annualExpenses = books.expenses;
    const citRatePercent = profile.citRate;
    const deductibleExpenses = annualExpenses;
    const currentTaxLiability = Math.round(incomeTax.amount);

    const strategies: TaxOptimizeStrategy[] = [];
    const latestJob = await prisma.enterpriseTaxOptimizeJob.findFirst({
      where: { clientUserId, year: y, status: "complete" },
      orderBy: { completedAt: "desc" },
    });
    const jobResult = latestJob?.result as { strategies?: TaxOptimizeStrategy[] } | null;
    if (Array.isArray(jobResult?.strategies)) {
      strategies.push(...jobResult.strategies);
    }
    if (assumptions?.msmeExemptionEligible && currentTaxLiability > 0) {
      strategies.push({
        id: "msme",
        title: "MSME exemption",
        estimatedSaving: currentTaxLiability,
      });
    }

    const potentialSavings = strategies.reduce(
      (s, strategy) => s + strategy.estimatedSaving,
      0,
    );
    const newTaxLiability = Math.max(0, currentTaxLiability - potentialSavings);

    return {
      annualRevenue: Math.round(annualRevenue),
      annualExpenses: Math.round(annualExpenses),
      deductibleExpenses: Math.round(deductibleExpenses),
      citRate: citRatePercent,
      currentTaxLiability,
      potentialSavings,
      newTaxLiability,
      totalStrategies: strategies.length,
      strategies,
    };
  },
};
