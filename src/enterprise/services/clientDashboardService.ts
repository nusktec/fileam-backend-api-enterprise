import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../config/database";
import { PERCENT } from "../../constants/percentages";
import { storedClientCitRate } from "./clientCitRate";
import { buildTaxGuidanceLines, buildTaxPersonaGuidancePayload } from "../../constants/taxPersona";

function decimalToNumber(d: Decimal | null | undefined): number {
  if (d == null) return 0;
  return Number(d);
}

type DashboardPayable = {
  totalPayable: Decimal;
  payments: Array<{ amountPaid: Decimal }>;
  status: string;
  submittedAt: Date | null;
  filingDueDate: Date;
  periodYear: number;
  periodMonth: number;
};

/** Shared by the client dashboard and the enterprise home total. */
function evaluateDashboardPayable(p: DashboardPayable, today: Date) {
  const totalPayable = decimalToNumber(p.totalPayable);
  const totalPaid = p.payments.reduce(
    (s, r) => s + decimalToNumber(r.amountPaid),
    0,
  );
  const due = new Date(p.filingDueDate);
  due.setHours(0, 0, 0, 0);

  let status: "Pending" | "Overdue" | "Filed" = "Pending";
  if (p.status === "paid" || totalPaid >= totalPayable || p.submittedAt) {
    status = "Filed";
  } else if (due < today) {
    status = "Overdue";
  }

  const taxDueThisMonth =
    p.periodYear === today.getFullYear() &&
    p.periodMonth === today.getMonth() + 1 &&
    status !== "Filed"
      ? totalPayable - totalPaid
      : 0;
  return { totalPayable, status, taxDueThisMonth };
}

/** Same figure as `metricData.taxDueThisMonth`, summed over the given clients. */
export async function sumClientsTaxDueThisMonth(
  linkedUserIds: string[],
): Promise<number> {
  const ids = [...new Set(linkedUserIds)];
  if (ids.length === 0) return 0;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const payables = await prisma.taxPayable.findMany({
    where: {
      userId: { in: ids },
      periodYear: today.getFullYear(),
      periodMonth: today.getMonth() + 1,
    },
    include: { payments: { where: { status: "completed" } } },
  });
  return payables.reduce(
    (sum, p) => sum + evaluateDashboardPayable(p, today).taxDueThisMonth,
    0,
  );
}

export async function getClientDashboard(linkedUserId: string) {
  const company = await prisma.company.findUnique({
    where: { linkedUserId },
    select: { id: true, ownerId: true },
  });
  const companyId = company?.id;

  const consultantConnectionPromise =
    company?.ownerId != null
      ? prisma.consultantConnection.findFirst({
          where: {
            consultantUserId: company.ownerId,
            userId: linkedUserId,
            status: "active",
          },
          select: { filingAuthorization: true },
        })
      : Promise.resolve(null);

  const [user, business, thresholdStatus, payables, taxConfig, consultantConnection] =
    await Promise.all([
    prisma.user.findUnique({
      where: { id: linkedUserId },
      select: {
        organizationName: true,
        firstName: true,
        lastName: true,
        taxPersona: true,
        solopreneurRegistration: true,
      },
    }),
    prisma.business.findFirst({ where: { userId: linkedUserId } }),
    companyId
      ? prisma.enterpriseThresholdStatus.findUnique({
          where: { companyId },
        })
      : null,
    prisma.taxPayable.findMany({
      where: { userId: linkedUserId },
      include: { payments: { where: { status: "completed" } } },
      orderBy: [{ periodYear: "desc" }, { periodMonth: "desc" }],
    }),
    companyId
      ? prisma.clientTaxConfiguration.findUnique({
          where: { companyId },
        })
      : null,
    consultantConnectionPromise,
  ]);

  if (!user) return null;

  const businessName =
    business?.name ??
    user.organizationName ??
    (`${user.firstName} ${user.lastName}`.trim() || "Unknown");

  const vatRequired =
    thresholdStatus?.status === "above" ||
    (business?.vatStatus ?? "").toLowerCase() === "registered";

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const thisMonth = today.getMonth() + 1;
  const thisYear = today.getFullYear();

  let taxDueThisMonth = 0;
  let filingsCompleted = 0;
  let filingInProgress = 0;

  const taxObligations: Array<{
    taxType: string;
    dueDate: Date;
    amount: number;
    status: "Pending" | "Overdue" | "Filed";
  }> = [];

  const breakdown: Record<string, number> = {
    total: 0,
    CIT: 0,
    VAT: 0,
    WHT: 0,
    PAYE: 0,
    PIT: 0,
  };

  for (const p of payables) {
    const evaluated = evaluateDashboardPayable(p, today);
    const { totalPayable, status } = evaluated;
    if (status === "Filed") filingsCompleted++;
    else filingInProgress++;

    taxObligations.push({
      taxType: p.taxType,
      dueDate: p.filingDueDate,
      amount: totalPayable,
      status,
    });

    taxDueThisMonth += evaluated.taxDueThisMonth;

    const key = p.taxType in breakdown ? p.taxType : "total";
    if (key in breakdown) {
      breakdown[key as keyof typeof breakdown] += totalPayable;
    }
    breakdown.total += totalPayable;
  }

  const { getClientFinancialSummary } = await import("./clientDataHelper");
  const { taxComputationService } = await import("../../mobile/services/taxComputationService");
  const summary = await getClientFinancialSummary(linkedUserId);
  const comp = await taxComputationService.getForPeriod(
    linkedUserId,
    thisYear,
    thisMonth,
  );

  if (taxConfig?.vat ?? true) {
    breakdown.VAT = comp.vat.netVatPayable;
  }
  if (taxConfig?.cit ?? true) {
    const { resolveClientTaxProfile } = await import("./clientTaxProfile");
    const citProfile = await resolveClientTaxProfile(linkedUserId);
    breakdown.CIT = citProfile.citApplicable
      ? Math.max(0, summary.netProfit) * (citProfile.citRate / PERCENT)
      : 0;
  }
  if (taxConfig?.wht ?? true) {
    breakdown.WHT = comp.wht.estimatedWhtDeducted;
  }
  if (taxConfig?.paye ?? false) {
    const { employeesService } = await import("../../mobile/services/employeesService");
    const obligations = await employeesService.getObligations(linkedUserId);
    breakdown.PAYE = obligations.paye.amount;
  }
  if (taxConfig?.pit ?? false) {
    breakdown.PIT = comp.pit.estimatedAnnualPit / 12;
  }

  const { resolveClientTaxProfile, mobilePitFigures } = await import("./clientTaxProfile");
  const profile = await resolveClientTaxProfile(linkedUserId);
  if (!profile.citApplicable) breakdown.CIT = 0;
  if (profile.pitApplicable) {
    const pit = await mobilePitFigures(linkedUserId, thisYear);
    breakdown.PIT = pit.remainingPayable;
  } else {
    breakdown.PIT = 0;
  }
  if (profile.applicableTaxes.paye) {
    const { employeesService } = await import("../../mobile/services/employeesService");
    const obligations = await employeesService.getObligations(linkedUserId);
    breakdown.PAYE = obligations.paye.amount;
  }

  const taxPersonaGuidance = buildTaxPersonaGuidancePayload(
    user.taxPersona,
    user.solopreneurRegistration,
  );
  taxPersonaGuidance.applicableTaxes = profile.applicableTaxes;
  taxPersonaGuidance.taxes = buildTaxGuidanceLines(profile.applicableTaxes);

  return {
    businessName,
    status: vatRequired ? "VAT required" : "VAT not required",
    filingAuthorization: consultantConnection?.filingAuthorization ?? null,
    metricData: {
      taxDueThisMonth,
      filingsCompleted,
      filingInProgress,
    },
    taxObligations,
    taxBreakdownByType: breakdown,
    taxPersonaGuidance,
  };
}
