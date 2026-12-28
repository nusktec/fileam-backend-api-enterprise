import { prisma } from "../../config/database";

/**
 * Stored client CIT rate in percentage points, or null when the client
 * has not saved tax assumptions.
 */
export async function storedClientCitRate(opts: {
  clientUserId?: string | null;
  companyId?: string | null;
}): Promise<number | null> {
  if (opts.clientUserId) {
    const row = await prisma.clientTaxAssumptions.findUnique({
      where: { clientUserId: opts.clientUserId },
      select: { applicationCitRate: true },
    });
    if (row) return row.applicationCitRate;
  }
  if (opts.companyId) {
    const row = await prisma.clientTaxAssumptions.findFirst({
      where: { companyId: opts.companyId },
      select: { applicationCitRate: true },
      orderBy: { updatedAt: "desc" },
    });
    if (row) return row.applicationCitRate;
  }
  return null;
}

/**
 * Client CIT rate in percentage points from classification:
 * individuals 0, small companies 0, other companies 30.
 */
export async function clientApplicationCitRate(opts: {
  clientUserId?: string | null;
  companyId?: string | null;
}): Promise<number> {
  let userId = opts.clientUserId ?? null;
  if (!userId && opts.companyId) {
    const company = await prisma.company.findUnique({
      where: { id: opts.companyId },
      select: { linkedUserId: true },
    });
    userId = company?.linkedUserId ?? null;
  }
  if (userId) {
    const { classifiedCitRate } = await import("./clientTaxProfile");
    return classifiedCitRate(userId);
  }
  return 0;
}
