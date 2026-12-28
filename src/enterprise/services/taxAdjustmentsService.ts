import { prisma } from "../../config/database";
import { HttpReplyError } from "../../utils/httpReplyError";
import { normalizeMoneyAmount } from "../../utils/monetaryAmount";
import {
  amendmentWindowStatus,
  isAmendmentWindowOpen,
} from "./amendmentWindow";
import { citFilingService } from "../../mobile/services/citFilingService";

/** "Adjustments" is step 4 of the 9-step filing stepper. */
const ADJUSTMENTS_STEP_ID = 4;
const WINDOW_CLOSED_MESSAGE = "Amendment window closed for this tax year";

function parseTaxYear(raw: unknown): number {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1000 || n > 9999) {
    throw new HttpReplyError(400, "taxYear must be a valid YYYY integer");
  }
  return n;
}

function requireText(raw: unknown, field: string): string {
  const v = typeof raw === "string" ? raw.trim() : "";
  if (!v) throw new HttpReplyError(400, `${field} is required`);
  return v;
}

async function consultantName(userId: string): Promise<string> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      firstName: true,
      lastName: true,
      organizationName: true,
      email: true,
    },
  });
  const name = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim();
  return name || user?.organizationName || user?.email || "Consultant";
}

function mapAdjustment(row: {
  id: string;
  type: string;
  category: string;
  description: string;
  amount: unknown;
  reason: string;
  taxYear: number;
  source: string;
  status: string;
  evidenceFileUrl: string | null;
  createdBy: string;
  createdAt: Date;
}) {
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    description: row.description,
    amount: normalizeMoneyAmount(Number(row.amount)),
    reason: row.reason,
    taxYear: row.taxYear,
    source: row.source,
    status: row.status,
    evidenceFileUrl: row.evidenceFileUrl,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
  };
}

export const taxAdjustmentsService = {
  async list(clientUserId: string, taxYearRaw?: unknown) {
    const hasYear =
      taxYearRaw != null && String(taxYearRaw).trim() !== "";
    const rows = await prisma.taxAdjustment.findMany({
      where: {
        clientUserId,
        ...(hasYear ? { taxYear: parseTaxYear(taxYearRaw) } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    return { adjustments: rows.map(mapAdjustment), total: rows.length };
  },

  async create(
    clientUserId: string,
    consultantUserId: string,
    body: Record<string, unknown>,
  ) {
    const type = typeof body.type === "string" ? body.type.trim() : "";
    if (type !== "addition" && type !== "deduction") {
      throw new HttpReplyError(400, "type must be addition or deduction");
    }
    const category = requireText(body.category, "category");
    const description = requireText(body.description, "description");
    const reason = requireText(body.reason, "reason");

    const amount = typeof body.amount === "number" ? body.amount : NaN;
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new HttpReplyError(400, "amount must be a positive number");
    }

    const taxYear = parseTaxYear(body.taxYear);
    if (!isAmendmentWindowOpen(taxYear)) {
      throw new HttpReplyError(422, WINDOW_CLOSED_MESSAGE);
    }

    const evidenceFileUrl =
      typeof body.evidenceFileUrl === "string" && body.evidenceFileUrl.trim()
        ? body.evidenceFileUrl.trim()
        : null;

    const row = await prisma.taxAdjustment.create({
      data: {
        clientUserId,
        type,
        category,
        description,
        amount: normalizeMoneyAmount(amount),
        reason,
        taxYear,
        source: "manual",
        status: "confirmed",
        evidenceFileUrl,
        createdBy: await consultantName(consultantUserId),
      },
    });

    await prisma.taxAdjustmentReview.deleteMany({
      where: { clientUserId, taxYear },
    });

    const { featuresAuditTrailService } = await import(
      "../features/services/auditTrailService"
    );
    const { clientDisplayName } = await import(
      "../features/services/notificationService"
    );
    await featuresAuditTrailService
      .recordEvent({
        txId: row.id,
        clientUserId,
        clientName: await clientDisplayName(clientUserId),
        amount: Number(row.amount),
        actor: consultantUserId,
        actorType: "consultant",
        type: "adjustment_added",
        reason: reason,
        category: type === "addition" ? "Income" : "Expense",
        transactionDate: new Date(),
      })
      .catch(() => undefined);

    return {
      id: row.id,
      type: row.type,
      category: row.category,
      taxYear: row.taxYear,
      source: row.source,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  },

  /** Amendment window status for a tax year (CITA 2-year window). */
  amendmentWindow(taxYearRaw: unknown) {
    const taxYear = parseTaxYear(taxYearRaw);
    return {
      year: taxYear,
      ...amendmentWindowStatus(taxYear),
      rule: "CITA 2-year amendment window",
    };
  },

  /**
   * Year summary: confirmed manual adjustments rolled into profit before tax,
   * assessable profit and the CIT-computed final taxable profit. Pending
   * suggestions are listed but not counted in the totals.
   */
  async yearSummary(clientUserId: string, taxYearRaw: unknown) {
    const taxYear = parseTaxYear(taxYearRaw);
    const [rows, review] = await Promise.all([
      prisma.taxAdjustment.findMany({
        where: { clientUserId, taxYear },
        orderBy: { createdAt: "desc" },
      }),
      prisma.taxAdjustmentReview.findUnique({
        where: { clientUserId_taxYear: { clientUserId, taxYear } },
      }),
    ]);
    const confirmed = rows.filter((r) => r.status === "confirmed");
    const sumOf = (type: string) =>
      normalizeMoneyAmount(
        confirmed
          .filter((r) => r.type === type)
          .reduce((s, r) => s + Number(r.amount), 0),
      );
    const totalAddbacks = sumOf("addition");
    const totalDeductions = sumOf("deduction");
    const netAdjustment = normalizeMoneyAmount(totalAddbacks - totalDeductions);

    const { getClientBooksForYear } = await import("./clientBooksService");
    const books = await getClientBooksForYear(clientUserId, taxYear);
    const cit = await citFilingService.getCalculation(clientUserId, taxYear);
    const computation = cit.computation;
    const profitBeforeTax = normalizeMoneyAmount(books.profit);

    return {
      year: taxYear,
      adjustments: rows.map(mapAdjustment),
      total: rows.length,
      profitBeforeTax,
      totalAddbacks,
      totalDeductions,
      netAdjustment,
      assessableProfit: normalizeMoneyAmount(profitBeforeTax + netAdjustment),
      finalTaxableProfit: normalizeMoneyAmount(computation.chargeableProfit),
      reviewedAt: review?.reviewedAt.toISOString() ?? null,
      reviewedBy: review?.reviewedBy ?? null,
    };
  },

  async confirm(clientUserId: string, adjustmentId: string) {
    const row = await prisma.taxAdjustment.findFirst({
      where: { id: adjustmentId, clientUserId },
    });
    if (!row) throw new HttpReplyError(404, "Adjustment not found");
    if (row.source !== "ai_suggestion" || row.status !== "pending") {
      throw new HttpReplyError(
        400,
        "Only pending AI-suggested adjustments can be confirmed",
      );
    }
    if (!isAmendmentWindowOpen(row.taxYear)) {
      throw new HttpReplyError(422, WINDOW_CLOSED_MESSAGE);
    }
    const updated = await prisma.taxAdjustment.update({
      where: { id: row.id },
      data: { status: "confirmed" },
    });
    return { id: updated.id, status: updated.status };
  },

  /**
   * Marks the adjustments step reviewed for a tax year and completes step 4
   * ("Adjustments") on the client's CIT filing(s) for that year.
   */
  async review(
    clientUserId: string,
    consultantUserId: string,
    body: Record<string, unknown>,
  ) {
    const taxYear = parseTaxYear(body.taxYear);
    const note =
      typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;
    const reviewedBy = await consultantName(consultantUserId);
    const reviewedAt = new Date();

    await prisma.taxAdjustmentReview.upsert({
      where: { clientUserId_taxYear: { clientUserId, taxYear } },
      create: { clientUserId, taxYear, note, reviewedBy, reviewedAt },
      update: { note, reviewedBy, reviewedAt },
    });

    const filings = await prisma.taxPayable.findMany({
      where: { userId: clientUserId, taxType: "CIT", periodYear: taxYear },
      select: { id: true },
    });
    for (const filing of filings) {
      await prisma.enterpriseFilingPreparationStep.upsert({
        where: {
          filingId_stepId: { filingId: filing.id, stepId: ADJUSTMENTS_STEP_ID },
        },
        create: {
          filingId: filing.id,
          clientUserId,
          stepId: ADJUSTMENTS_STEP_ID,
          status: "complete",
          note,
          completedAt: reviewedAt,
          completedBy: reviewedBy,
        },
        update: {
          status: "complete",
          note,
          completedAt: reviewedAt,
          completedBy: reviewedBy,
        },
      });
    }

    const { featuresAuditTrailService } = await import(
      "../features/services/auditTrailService"
    );
    const { clientDisplayName } = await import(
      "../features/services/notificationService"
    );
    await featuresAuditTrailService
      .recordEvent({
        txId: `${clientUserId}:${taxYear}`,
        clientUserId,
        clientName: await clientDisplayName(clientUserId),
        amount: 0,
        actor: consultantUserId,
        actorType: "consultant",
        type: "adjustment_reviewed",
        reason: note ?? "Tax adjustments reviewed",
        category: "Expense",
        transactionDate: reviewedAt,
      })
      .catch(() => undefined);

    return { reviewedAt: reviewedAt.toISOString(), reviewedBy };
  },
};
