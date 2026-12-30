import { prisma } from "../../config/database";
import {
  buildTaxPersonaGuidancePayload,
  type ApplicableTaxFlags,
} from "../../constants/taxPersona";
import {
  CIT_RATE_SMALL_COMPANY_PERCENT,
  CIT_RATE_STANDARD_PERCENT,
  CIT_TURNOVER_THRESHOLD_NGN,
  PERCENT,
} from "../../constants/percentages";
import { pitFilingService } from "../../mobile/services/pitFilingService";
import { last12MonthSalesExVat } from "./clientBooksService";
import { getClientBooksForYear } from "./clientBooksService";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import { isPayeApplicable, userHasPayroll } from "../../utils/payeApplicability";

export type ClientTaxProfile = {
  persona: string | null;
  registration: string | null;
  isCompany: boolean;
  applicableTaxes: ApplicableTaxFlags;
  vatStatus: "Registered" | "Unregistered" | "Pending";
  vatClassification: string;
  citClassification: "NOT_APPLICABLE" | "SMALL_COMPANY" | "STANDARD";
  citRate: number;
  citApplicable: boolean;
  pitApplicable: boolean;
  turnover: number;
  hasPayroll: boolean;
};

export { userHasPayroll };

/** Companies pay CIT; everyone else pays PIT. */
export function isCompanyTaxpayer(
  guidance: ReturnType<typeof buildTaxPersonaGuidancePayload>,
  business: { businessType?: string | null; rcNumber?: string | null } | null,
): boolean {
  return (
    guidance.solopreneurRegistration === "LIMITED_COMPANY" ||
    (business?.businessType ?? "").toLowerCase().includes("limited") ||
    Boolean(business?.rcNumber && guidance.applicableTaxes.cit)
  );
}

export async function resolveClientTaxProfile(
  userId: string,
): Promise<ClientTaxProfile> {
  const [user, business, hasPayroll, turnoverPack] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { taxPersona: true, solopreneurRegistration: true },
    }),
    prisma.business.findFirst({
      where: { userId },
      orderBy: { updatedAt: "desc" },
      select: { vatStatus: true, businessType: true, rcNumber: true },
    }),
    userHasPayroll(userId),
    last12MonthSalesExVat(userId),
  ]);

  const guidance = buildTaxPersonaGuidancePayload(
    user?.taxPersona,
    user?.solopreneurRegistration,
  );
  const flags: ApplicableTaxFlags = { ...guidance.applicableTaxes };
  flags.paye = isPayeApplicable(flags.paye, hasPayroll);

  const isCompany = isCompanyTaxpayer(guidance, business);

  if (isCompany) {
    flags.cit = true;
    flags.pit = false;
  } else {
    flags.cit = false;
    flags.pit = true;
  }

  const turnover = turnoverPack.total;
  let citClassification: ClientTaxProfile["citClassification"] = "NOT_APPLICABLE";
  let citRate = 0;
  if (flags.cit) {
    if (turnover < CIT_TURNOVER_THRESHOLD_NGN) {
      citClassification = "SMALL_COMPANY";
      citRate = CIT_RATE_SMALL_COMPANY_PERCENT;
    } else {
      citClassification = "STANDARD";
      citRate = CIT_RATE_STANDARD_PERCENT;
    }
  }

  const vatRaw = (business?.vatStatus ?? "").trim().toLowerCase();
  const vatStatus: ClientTaxProfile["vatStatus"] =
    vatRaw === "registered"
      ? "Registered"
      : vatRaw === "unregistered"
        ? "Unregistered"
        : turnover >= CIT_TURNOVER_THRESHOLD_NGN
          ? "Registered"
          : vatRaw
            ? "Pending"
            : "Unregistered";

  return {
    persona: guidance.taxPersona,
    registration: guidance.solopreneurRegistration,
    isCompany,
    applicableTaxes: flags,
    vatStatus,
    vatClassification: vatStatus,
    citClassification,
    citRate,
    citApplicable: flags.cit,
    pitApplicable: flags.pit,
    turnover,
    hasPayroll,
  };
}

export async function classifiedCitRate(userId: string): Promise<number> {
  const profile = await resolveClientTaxProfile(userId);
  return profile.citRate;
}

export async function mobilePitFigures(userId: string, year: number) {
  const calc = await pitFilingService.getCalculation(userId, year);
  const computation = (calc.computation ?? {}) as Record<string, unknown>;
  const bands = Array.isArray(calc.bands) ? calc.bands : [];
  return {
    year,
    grossIncome: Number(computation.grossIncome ?? 0),
    capitalAllowance: Number(computation.capitalAllowance ?? 0),
    totalReliefs: Number(computation.totalReliefs ?? 0),
    chargeableIncome: Number(computation.chargeableIncome ?? 0),
    bands,
    pitLiability: Number(computation.pitLiability ?? 0),
    payeCredits: Number(computation.payeCredits ?? 0),
    whtCredits: Number(computation.whtCredits ?? 0),
    remainingPayable: Number(computation.remainingPayable ?? 0),
    computation,
    dueDate: calc.dueDate,
  };
}

export async function incomeTaxForYear(userId: string, year: number) {
  const profile = await resolveClientTaxProfile(userId);
  if (profile.citApplicable) {
    const books = await getClientBooksForYear(userId, year);
    const amount = normalizeMoneyAmount(
      Math.max(0, books.profit) * (profile.citRate / PERCENT),
    );
    return { type: "CIT" as const, amount, rate: profile.citRate };
  }
  const pit = await mobilePitFigures(userId, year);
  return {
    type: "PIT" as const,
    amount: pit.remainingPayable,
    rate: 0,
    pit,
  };
}

export function taxTypesManagedFromFlags(flags: ApplicableTaxFlags): string[] {
  const out: string[] = [];
  if (flags.vat) out.push("VAT");
  if (flags.wht) out.push("WHT");
  if (flags.paye) out.push("PAYE");
  if (flags.pit) out.push("PIT");
  if (flags.cit) out.push("CIT");
  return out;
}
