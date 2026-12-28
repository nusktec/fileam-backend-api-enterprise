import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { HttpStatusCode } from "../../interfaces/system";
import { HttpReplyError } from "../../utils/httpReplyError";
import { outJson } from "../../utils/renders";
import { parseLedgerPeriodQuery } from "../../utils/ledgerPeriodQuery";
import { ledgerReportService } from "../../mobile/services/ledgerReportService";
import { generateLedgerReportPdf } from "../../mobile/services/ledgerPdfService";
import { clientDisplayName } from "../features/services/notificationService";

function handle(res: Response, error: unknown): void {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return;
  }
  res
    .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
    .json(outJson(false, "Failed to load trial balance", null));
}

/**
 * Same calculation and response shape as GET /mobile/ledger/trial-balance,
 * for the connected client (req.linkedUserId).
 */
export async function getClientTrialBalance(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const clientUserId = req.linkedUserId!;
    const period = parseLedgerPeriodQuery(req.query);
    const { repairExpenseDebits, repairMissingJournals } = await import("../services/clientBooksService");
    await repairMissingJournals(clientUserId).catch(() => undefined);
    await repairExpenseDebits(clientUserId).catch(() => undefined);
    const data = await ledgerReportService.getTrialBalance(clientUserId, period);
    const { prisma } = await import("../../config/database");
    const stages = await prisma.enterprisePipelineStage.findMany({
      where: { clientUserId, pipelineStage: { not: "FINALIZED" } },
      select: { recordId: true },
    });
    res
      .status(HttpStatusCode.OK)
      .json(
        outJson(true, "Trial balance retrieved", {
          ...data,
          unfinalizedCount: stages.length,
        }),
      );
  } catch (error) {
    handle(res, error);
  }
}

export async function getClientTrialBalancePdf(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const clientUserId = req.linkedUserId!;
    const period = parseLedgerPeriodQuery(req.query);
    const data = await ledgerReportService.getTrialBalance(clientUserId, period);
    const pdf = await generateLedgerReportPdf("trial-balance", {
      ...data,
      businessName: await clientDisplayName(clientUserId),
    });
    const label =
      period.type === "month"
        ? `${period.year}-${String(period.month).padStart(2, "0")}`
        : String(period.year);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="trial-balance-${label}.pdf"`,
    );
    res.status(HttpStatusCode.OK).send(pdf);
  } catch (error) {
    handle(res, error);
  }
}
