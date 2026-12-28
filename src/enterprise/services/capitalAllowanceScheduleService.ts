import { prisma } from "../../config/database";
import {
  ASSET_STATUS,
  CONSULTANT_REVIEW_STATUS,
} from "../../constants/assets";
import { HttpReplyError } from "../../utils/httpReplyError";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import {
  amendmentWindowCloses,
  isAmendmentWindowOpen,
} from "./amendmentWindow";

/** CITA pools with initial (IA) and annual (AA) allowance rates. */
const POOLS = {
  "Motor Vehicle": { iaRate: 0.5, aaRate: 0.25 },
  "Office Equipment": { iaRate: 0.5, aaRate: 0.25 },
  "Industrial Building": { iaRate: 0.15, aaRate: 0.1 },
  "Plant & Machinery": { iaRate: 0.5, aaRate: 0.25 },
} as const;

type PoolName = keyof typeof POOLS;

/** Registered asset type → CITA pool. Land does not qualify. */
const ASSET_TYPE_TO_POOL: Record<string, PoolName> = {
  VEHICLE: "Motor Vehicle",
  COMPUTER_IT: "Office Equipment",
  FURNITURE: "Office Equipment",
  SOFTWARE_LICENSES: "Office Equipment",
  OTHER_ASSET: "Office Equipment",
  MACHINERY: "Plant & Machinery",
  BUILDING: "Industrial Building",
};

const COMPUTATION_BASIS =
  "NRS CITA Schedule 2 — pooled cost method with 50% IA in year of acquisition and annual AA on reducing TWDV";

type ScheduleRow = {
  assetId: string;
  assetName: string;
  pool: PoolName;
  cost: number;
  openingTWDV: number;
  iaRate: number;
  ia: number;
  aaRate: number;
  annualAllowance: number;
  closingTWDV: number;
};

type StoredSchedule = {
  taxYear: number;
  qualifyingAssets: number;
  qualifyingCost: number;
  allowanceGenerated: number;
  schedule: ScheduleRow[];
  totals: {
    cost: number;
    openingTWDV: number;
    ia: number;
    annualAllowance: number;
    closingTWDV: number;
  };
  computationBasis: string;
};

function money(v: number): number {
  return normalizeMoneyAmount(v);
}

export function parseTaxYear(raw: unknown): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (
    typeof n !== "number" ||
    !Number.isInteger(n) ||
    n < 1000 ||
    n > 9999
  ) {
    throw new HttpReplyError(400, "year must be a valid YYYY integer");
  }
  if (n > new Date().getUTCFullYear()) {
    throw new HttpReplyError(400, "year cannot be a future year");
  }
  return n;
}

/** Rolls TWDV forward from the year of acquisition to the requested year. */
function rowForAsset(
  asset: { assetCode: string; assetName: string; assetType: string; purchaseDate: Date; purchaseCost: unknown },
  pool: PoolName,
  year: number,
): ScheduleRow | null {
  const purchaseYear = asset.purchaseDate.getUTCFullYear();
  if (purchaseYear > year) return null;

  const cost = money(Number(asset.purchaseCost));
  const { iaRate, aaRate } = POOLS[pool];

  let opening = cost;
  for (let y = purchaseYear; y < year; y++) {
    const ia = y === purchaseYear ? money(cost * iaRate) : 0;
    const aa = money((opening - ia) * aaRate);
    opening = money(opening - ia - aa);
  }

  const isAcquisitionYear = purchaseYear === year;
  const ia = isAcquisitionYear ? money(cost * iaRate) : 0;
  const annualAllowance = money((opening - ia) * aaRate);
  const closingTWDV = money(opening - ia - annualAllowance);

  return {
    assetId: asset.assetCode,
    assetName: asset.assetName,
    pool,
    cost,
    openingTWDV: opening,
    iaRate: isAcquisitionYear ? iaRate : 0,
    ia,
    aaRate,
    annualAllowance,
    closingTWDV,
  };
}

async function computeSchedule(
  clientUserId: string,
  year: number,
): Promise<StoredSchedule> {
  const assets = await prisma.asset.findMany({
    where: {
      userId: clientUserId,
      consultantReviewStatus: CONSULTANT_REVIEW_STATUS.APPROVED,
      status: ASSET_STATUS.ACTIVE,
      purchaseDate: { lte: new Date(Date.UTC(year, 11, 31)) },
    },
    orderBy: [{ purchaseDate: "asc" }, { assetName: "asc" }],
  });

  const schedule: ScheduleRow[] = [];
  for (const asset of assets) {
    const pool = ASSET_TYPE_TO_POOL[asset.assetType.trim().toUpperCase()];
    if (!pool) continue;
    const row = rowForAsset(asset, pool, year);
    if (row) schedule.push(row);
  }

  const totals = schedule.reduce(
    (t, r) => ({
      cost: money(t.cost + r.cost),
      openingTWDV: money(t.openingTWDV + r.openingTWDV),
      ia: money(t.ia + r.ia),
      annualAllowance: money(t.annualAllowance + r.annualAllowance),
      closingTWDV: money(t.closingTWDV + r.closingTWDV),
    }),
    { cost: 0, openingTWDV: 0, ia: 0, annualAllowance: 0, closingTWDV: 0 },
  );

  return {
    taxYear: year,
    qualifyingAssets: schedule.length,
    qualifyingCost: totals.cost,
    allowanceGenerated: money(totals.ia + totals.annualAllowance),
    schedule,
    totals,
    computationBasis: COMPUTATION_BASIS,
  };
}

/** Capital allowances actually claimed in the client's CIT computation for the year. */
async function utilisedInCit(
  clientUserId: string,
  year: number,
): Promise<number> {
  const row = await prisma.taxPayable.findFirst({
    where: { userId: clientUserId, taxType: "CIT", periodYear: year },
    select: { computation: true },
  });
  const comp = row?.computation;
  if (!comp || typeof comp !== "object" || Array.isArray(comp)) return 0;
  const claimed = Number((comp as Record<string, unknown>).capitalAllowancesClaimed);
  return Number.isFinite(claimed) ? money(Math.max(0, claimed)) : 0;
}

export const capitalAllowanceScheduleService = {
  async getSchedule(clientUserId: string, yearRaw: unknown) {
    const year = parseTaxYear(yearRaw);
    let stored = await prisma.capitalAllowanceSchedule.findUnique({
      where: { clientUserId_taxYear: { clientUserId, taxYear: year } },
    });
    if (!stored) {
      await this.regenerate(clientUserId, year).catch(() => undefined);
      stored = await prisma.capitalAllowanceSchedule.findUnique({
        where: { clientUserId_taxYear: { clientUserId, taxYear: year } },
      });
    }
    if (!stored) return null;

    const base = stored.payload as unknown as StoredSchedule;
    const utilised = await utilisedInCit(clientUserId, year);
    return {
      taxYear: base.taxYear,
      summary: {
        qualifyingAssets: base.qualifyingAssets,
        qualifyingCost: base.qualifyingCost,
        allowanceGenerated: base.allowanceGenerated,
        utilisedInCIT: utilised,
      },
      carriedForward: money(Math.max(0, base.allowanceGenerated - utilised)),
      schedule: base.schedule,
      totals: base.totals,
      computationBasis: base.computationBasis,
      amendmentWindowOpen: isAmendmentWindowOpen(year),
      amendmentWindowCloses: amendmentWindowCloses(year),
    };
  },

  async regenerate(clientUserId: string, yearRaw: unknown) {
    const year = parseTaxYear(yearRaw);
    if (!isAmendmentWindowOpen(year)) {
      throw new HttpReplyError(422, "Amendment window closed for this tax year");
    }

    const computed = await computeSchedule(clientUserId, year);
    if (computed.qualifyingAssets === 0) {
      throw new HttpReplyError(422, "No qualifying assets found for this tax year");
    }

    const regeneratedAt = new Date();
    await prisma.capitalAllowanceSchedule.upsert({
      where: { clientUserId_taxYear: { clientUserId, taxYear: year } },
      create: {
        clientUserId,
        taxYear: year,
        payload: computed as unknown as object,
        regeneratedAt,
      },
      update: { payload: computed as unknown as object, regeneratedAt },
    });

    return {
      taxYear: year,
      qualifyingAssets: computed.qualifyingAssets,
      allowanceGenerated: computed.allowanceGenerated,
      regeneratedAt: regeneratedAt.toISOString(),
    };
  },
};
