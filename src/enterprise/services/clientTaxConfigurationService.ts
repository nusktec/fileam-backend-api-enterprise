import { prisma } from "../../config/database";
import { clientApplicationCitRate } from "./clientCitRate";

export type TaxConfigurationUpdate = {
  vat?: boolean;
  paye?: boolean;
  wht?: boolean;
  cit?: boolean;
  pit?: boolean;
  stampDuties?: boolean;
};

export async function getTaxConfiguration(
  companyId: string,
  linkedUserId?: string | null,
) {
  const [config, assumptions] = await Promise.all([
    prisma.clientTaxConfiguration.findUnique({ where: { companyId } }),
    linkedUserId
      ? prisma.clientTaxAssumptions.findUnique({
          where: { clientUserId: linkedUserId },
        })
      : prisma.clientTaxAssumptions.findFirst({
          where: { companyId },
          orderBy: { updatedAt: "desc" },
        }),
  ]);
  const applicationCitRate = await clientApplicationCitRate({
    clientUserId: linkedUserId ?? undefined,
    companyId,
  });

  return {
    vat: config?.vat ?? false,
    paye: config?.paye ?? false,
    wht: config?.wht ?? false,
    cit: config?.cit ?? false,
    pit: config?.pit ?? false,
    stampDuties: config?.stampDuties ?? false,
    vatRegistrationStatus:
      assumptions?.vatRegistrationStatus ?? "not-registered",
    applicationCitRate,
    msmeExemptionEligible: assumptions?.msmeExemptionEligible ?? false,
  };
}

export async function upsertTaxConfiguration(
  companyId: string,
  data: TaxConfigurationUpdate,
) {
  return prisma.clientTaxConfiguration.upsert({
    where: { companyId },
    create: {
      companyId,
      vat: data.vat ?? false,
      paye: data.paye ?? false,
      wht: data.wht ?? false,
      cit: data.cit ?? false,
      pit: data.pit ?? false,
      stampDuties: data.stampDuties ?? false,
    },
    update: {
      ...(data.vat !== undefined && { vat: data.vat }),
      ...(data.paye !== undefined && { paye: data.paye }),
      ...(data.wht !== undefined && { wht: data.wht }),
      ...(data.cit !== undefined && { cit: data.cit }),
      ...(data.pit !== undefined && { pit: data.pit }),
      ...(data.stampDuties !== undefined && { stampDuties: data.stampDuties }),
    },
  });
}
