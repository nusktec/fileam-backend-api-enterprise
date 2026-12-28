import { Response } from "express";
import { parseDateRangeQuery } from "../../utils/dateRangeQuery";
import { matchedData } from "express-validator";
import { IRequest } from "../../interfaces/CustomRequest";
import { getParam } from "../utils/paramHelpers";
import {
  sendNotFound,
  sendResult,
  sendCreated,
  sendServerError,
  sendBadRequest,
  sendForbidden,
} from "../utils/controllerHelpers";
import { sendPaginated } from "../../utils/responseHelpers";
import {
  getUnfiledItems,
  listFilings,
  getFilingReport,
  createFiling,
  getFilingsSummary,
  getVatReturns,
  getTaxReturns,
  submitClientVatReturn,
} from "../services/enterpriseFilingsService";
import { filingsService } from "../../mobile/services/filingsService";
import { filingTaxTypeService } from "../services/filingTaxTypeService";
import { getTaxFilingConstants } from "../../services/taxFilingConstantsService";
import { HttpReplyError } from "../../utils/httpReplyError";

export async function getFilingsSummaryHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  try {
    const data = await getFilingsSummary(linkedUserId);
    sendResult(res, "Filings summary", data);
  } catch {
    sendServerError(res, "Failed to get filings summary");
  }
}

export async function getVatReturnsHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  try {
    const data = await getVatReturns(linkedUserId);
    sendResult(res, "VAT returns", data);
  } catch {
    sendServerError(res, "Failed to get VAT returns");
  }
}

export async function getTaxReturnsHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const raw = req.query.taxType as string | undefined;
  const taxType = raw?.trim() ? raw.trim().toUpperCase() : null;
  try {
    if (taxType) {
      const ok = await filingTaxTypeService.isActiveCode(taxType);
      if (!ok) {
        sendBadRequest(
          res,
          "Invalid or inactive taxType; use GET .../filings/tax-types",
        );
        return;
      }
    }
    const returns = await getTaxReturns(linkedUserId, taxType);
    sendResult(res, "Tax returns", {
      returns,
      taxTypeFilter: taxType,
    });
  } catch {
    sendServerError(res, "Failed to get tax returns");
  }
}

export async function getFilingsConstantsHandler(
  _req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await getTaxFilingConstants();
    sendResult(res, "Filings constants", data);
  } catch {
    sendServerError(res, "Failed to load filings constants");
  }
}

async function submitClientFilingReturnForType(
  req: IRequest,
  res: Response,
  taxType: "WHT" | "CIT" | "PAYE" | "PIT",
  successMessage: string,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const data = matchedData(req, {
    locations: ["body"],
    includeOptionals: true,
  }) as {
    periodYear: number;
    periodMonth: number;
    amount: number;
    paymentStatus?: string;
    dueDate?: string;
    receiptUrl?: string;
    documentUrl?: string;
    evidenceVaultId?: string;
    stateOfOperation?: string;
    vatRegistrationNumber?: string;
    submissionReference?: string;
  };
  try {
    const { assertConsultantFilingAuthorized } = await import(
      "../../utils/consultantClientAccess"
    );
    const auth = await assertConsultantFilingAuthorized(
      req.user!.id,
      linkedUserId,
    );
    if (!auth.ok) {
      sendForbidden(
        res,
        auth.reason === "filing_not_authorized"
          ? "Client has not authorized filing"
          : "Client is not connected to this consultant.",
      );
      return;
    }
    const result = await createFiling(linkedUserId, {
      taxType,
      periodYear: Number(data.periodYear),
      periodMonth: Number(data.periodMonth),
      amount: Number(data.amount),
      paymentStatus:
        data.paymentStatus === "paid" ? "paid" : "not_paid",
      dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      stateOfOperation: data.stateOfOperation,
      vatRegistrationNumber: data.vatRegistrationNumber,
      submissionReference:
        data.submissionReference ??
        (req.body as { submissionReference?: string })?.submissionReference,
    });
    if (!result) {
      sendNotFound(res, "Failed to submit return");
      return;
    }
    const { featuresAuditTrailService } = await import(
      "../features/services/auditTrailService"
    );
    const { clientDisplayName } = await import(
      "../features/services/notificationService"
    );
    await featuresAuditTrailService
      .recordEvent({
        txId: String((result as { id?: string }).id ?? `${taxType}-${data.periodYear}`),
        clientUserId: linkedUserId,
        clientName: await clientDisplayName(linkedUserId),
        amount: Number(data.amount),
        actor: req.user?.id ?? "consultant",
        actorType: "consultant",
        type: "filing_submitted",
        reason: `${taxType} return submitted`,
        category: "Expense",
        transactionDate: new Date(),
      })
      .catch(() => undefined);
    sendCreated(res, successMessage, result);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
      return;
    }
    sendServerError(res, "Failed to submit return");
  }
}

export async function submitClientWhtReturnHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  await submitClientFilingReturnForType(
    req,
    res,
    "WHT",
    "WHT return submitted",
  );
}

export async function submitClientCitReturnHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  await submitClientFilingReturnForType(
    req,
    res,
    "CIT",
    "CIT return submitted",
  );
}

export async function submitClientPayeReturnHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  await submitClientFilingReturnForType(
    req,
    res,
    "PAYE",
    "PAYE return submitted",
  );
}

export async function submitClientPitReturnHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  await submitClientFilingReturnForType(
    req,
    res,
    "PIT",
    "PIT return submitted",
  );
}

export async function getUnfiledItemsHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  try {
    const items = await getUnfiledItems(linkedUserId);
    sendResult(res, "Unfiled items", items);
  } catch {
    sendServerError(res, "Failed to get unfiled items");
  }
}

export async function listFilingsHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const status = req.query.status as string | undefined;
  const page = req.query.page ? Number(req.query.page) : 1;
  const limit = req.query.limit ? Number(req.query.limit) : 20;
  const dr = parseDateRangeQuery(req.query as Record<string, unknown>);
  if (!dr.ok) {
    sendBadRequest(res, dr.message);
    return;
  }
  try {
    const result = await listFilings(linkedUserId, {
      page,
      limit,
      status,
      dateFrom: dr.range.dateFrom,
      dateTo: dr.range.dateTo,
    });
    sendPaginated(
      res,
      "Filings",
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  } catch {
    sendServerError(res, "Failed to list filings");
  }
}

export async function createFilingHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const data = matchedData(req, {
    locations: ["body"],
    includeOptionals: true,
  }) as {
    taxType: string;
    periodYear: number;
    periodMonth: number;
    amount: number;
    paymentStatus?: string;
    dueDate?: string;
    receiptUrl?: string;
    documentUrl?: string;
    evidenceVaultId?: string;
    stateOfOperation?: string;
    vatRegistrationNumber?: string;
    submissionReference?: string;
  };
  const taxType = (data.taxType ?? "").trim().toUpperCase();
  try {
    const { assertConsultantFilingAuthorized } = await import(
      "../../utils/consultantClientAccess"
    );
    const auth = await assertConsultantFilingAuthorized(
      req.user!.id,
      linkedUserId,
    );
    if (!auth.ok) {
      sendForbidden(
        res,
        auth.reason === "filing_not_authorized"
          ? "Client has not authorized filing"
          : "Client is not connected to this consultant.",
      );
      return;
    }
    const result = await createFiling(linkedUserId, {
      taxType,
      periodYear: Number(data.periodYear),
      periodMonth: Number(data.periodMonth),
      amount: Number(data.amount),
      paymentStatus:
        data.paymentStatus === "paid" ? "paid" : "not_paid",
      dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      stateOfOperation: data.stateOfOperation,
      vatRegistrationNumber: data.vatRegistrationNumber,
      submissionReference:
        data.submissionReference ??
        (req.body as { submissionReference?: string })?.submissionReference,
    });
    if (!result) {
      sendNotFound(res, "Failed to create filing");
      return;
    }
    sendCreated(res, "Filing created", result);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
      return;
    }
    sendServerError(res, "Failed to create filing");
  }
}

export async function submitClientVatReturnHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const data = matchedData(req, {
    locations: ["body"],
    includeOptionals: true,
  }) as {
    periodYear: number;
    periodMonth: number;
    amount: number;
    paymentStatus?: string;
    dueDate?: string;
    receiptUrl?: string;
    documentUrl?: string;
    evidenceVaultId?: string;
    stateOfOperation?: string;
    vatRegistrationNumber?: string;
    submissionReference?: string;
  };
  try {
    const { assertConsultantFilingAuthorized } = await import(
      "../../utils/consultantClientAccess"
    );
    const auth = await assertConsultantFilingAuthorized(
      req.user!.id,
      linkedUserId,
    );
    if (!auth.ok) {
      sendForbidden(
        res,
        auth.reason === "filing_not_authorized"
          ? "Client has not authorized filing"
          : "Client is not connected to this consultant.",
      );
      return;
    }
    const result = await submitClientVatReturn(linkedUserId, {
      periodYear: Number(data.periodYear),
      periodMonth: Number(data.periodMonth),
      amount: Number(data.amount),
      paymentStatus:
        data.paymentStatus === "paid" ? "paid" : "not_paid",
      dueDate: data.dueDate ? new Date(data.dueDate) : undefined,
      receiptUrl: data.receiptUrl,
      documentUrl: data.documentUrl,
      evidenceVaultId: data.evidenceVaultId,
      stateOfOperation: data.stateOfOperation,
      vatRegistrationNumber: data.vatRegistrationNumber,
      submissionReference:
        data.submissionReference ??
        (req.body as { submissionReference?: string })?.submissionReference,
    });
    if (!result) {
      sendNotFound(res, "Failed to submit VAT return");
      return;
    }
    const { featuresAuditTrailService } = await import(
      "../features/services/auditTrailService"
    );
    const { clientDisplayName } = await import(
      "../features/services/notificationService"
    );
    await featuresAuditTrailService
      .recordEvent({
        txId: String((result as { id?: string }).id ?? `VAT-${data.periodYear}`),
        clientUserId: linkedUserId,
        clientName: await clientDisplayName(linkedUserId),
        amount: Number(data.amount),
        actor: req.user?.id ?? "consultant",
        actorType: "consultant",
        type: "filing_submitted",
        reason: "VAT return submitted",
        category: "Expense",
        transactionDate: new Date(),
      })
      .catch(() => undefined);
    sendCreated(res, "VAT return submitted", result);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
      return;
    }
    sendServerError(res, "Failed to submit VAT return");
  }
}

export async function listFilingTaxTypesHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const includeInactive = req.query.includeInactive === "true";
    const taxTypes = await filingTaxTypeService.listForApi(includeInactive);
    sendResult(res, "Filing tax types", { taxTypes });
  } catch {
    sendServerError(res, "Failed to list filing tax types");
  }
}

export async function updateFilingTaxTypesHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const data = matchedData(req, {
    locations: ["body"],
    includeOptionals: true,
  }) as {
    options: Array<{
      id: string;
      label?: string;
      sortOrder?: number;
      isActive?: boolean;
    }>;
  };
  try {
    await filingTaxTypeService.bulkUpdate(data.options);
    const taxTypes = await filingTaxTypeService.listForApi(true);
    sendResult(res, "Filing tax types updated", { taxTypes });
  } catch {
    sendServerError(res, "Failed to update filing tax types");
  }
}

export async function getFilingReportHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  try {
    const report = await getFilingReport(linkedUserId, filingId);
    if (!report) {
      sendNotFound(res, "Filing not found");
      return;
    }
    sendResult(res, "Filing report", report);
  } catch {
    sendServerError(res, "Failed to get filing report");
  }
}

/** Same payload as mobile `GET /filings/:id` — timeline, completion, attachments. */
export async function getFilingByIdHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  try {
    const data = await filingsService.getById(linkedUserId, filingId);
    if (!data) {
      sendNotFound(res, "Filing not found");
      return;
    }
    sendResult(res, "Filing", data);
  } catch {
    sendServerError(res, "Failed to get filing");
  }
}

async function workspacePathForFiling(
  linkedUserId: string,
  filingId: string,
): Promise<{ path: "vat" | "wht" | "pit" | "cit"; taxType: string } | null> {
  const { prisma } = await import("../../config/database");
  const row = await prisma.taxPayable.findFirst({
    where: { id: filingId, userId: linkedUserId },
    select: { taxType: true },
  });
  if (!row) return null;
  const path = row.taxType.trim().toLowerCase();
  if (path === "vat" || path === "wht" || path === "pit" || path === "cit") {
    return { path, taxType: row.taxType };
  }
  return null;
}

export async function completeFilingStepHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  const step = Number(req.body?.step ?? req.body?.currentStep);
  try {
    const ws = await workspacePathForFiling(linkedUserId, filingId);
    if (!ws) {
      sendNotFound(res, "Filing not found");
      return;
    }
    const { filingWorkspaceService } = await import(
      "../../mobile/services/filingWorkspaceService"
    );
    const completed = Array.isArray(req.body?.completedSteps)
      ? req.body.completedSteps
      : Number.isFinite(step)
        ? Array.from({ length: step }, (_, i) => i + 1)
        : undefined;
    const data = await filingWorkspaceService.update(linkedUserId, ws.path, {
      id: filingId,
      currentStep: Number.isFinite(step) ? step : undefined,
      completedSteps: completed,
    });
    sendResult(res, "Filing step completed", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    sendServerError(res, "Failed to complete filing step");
  }
}

export async function uploadFilingProofHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  try {
    const ws = await workspacePathForFiling(linkedUserId, filingId);
    if (!ws) {
      sendNotFound(res, "Filing not found");
      return;
    }
    const { filingWorkspaceService } = await import(
      "../../mobile/services/filingWorkspaceService"
    );
    const data = await filingWorkspaceService.update(linkedUserId, ws.path, {
      id: filingId,
      submissionProofUrl: req.body?.submissionProofUrl ?? req.body?.proofUrl,
      submissionProofName: req.body?.submissionProofName,
      paymentReceiptUrl: req.body?.paymentReceiptUrl,
      paymentReceiptName: req.body?.paymentReceiptName,
    });
    sendResult(res, "Filing proof uploaded", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    sendServerError(res, "Failed to upload filing proof");
  }
}

export async function confirmFilingPaymentHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  const rrr = String(req.body?.rrr ?? "").trim();
  const amount = Number(req.body?.amount);
  const date = String(req.body?.date ?? "").trim();
  if (!rrr || !Number.isFinite(amount) || !date) {
    sendBadRequest(res, "rrr, amount and date are required");
    return;
  }
  try {
    const ws = await workspacePathForFiling(linkedUserId, filingId);
    if (!ws) {
      sendNotFound(res, "Filing not found");
      return;
    }
    const { filingWorkspaceService } = await import(
      "../../mobile/services/filingWorkspaceService"
    );
    const data = await filingWorkspaceService.update(linkedUserId, ws.path, {
      id: filingId,
      rrr,
      paymentReceiptUrl: req.body?.paymentReceiptUrl,
    });
    sendResult(res, "Payment confirmed", { ...data, amount, date, rrr });
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    sendServerError(res, "Failed to confirm payment");
  }
}

export async function markFilingCompliantHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  const filingId = getParam(req.params, "filingId");
  try {
    const { filingWorkspaceService } = await import(
      "../../mobile/services/filingWorkspaceService"
    );
    const data = await filingWorkspaceService.completeFiling(
      linkedUserId,
      filingId,
      {
        rrr: req.body?.rrr,
        paymentReceiptUrl: req.body?.paymentReceiptUrl,
        submissionProofUrl: req.body?.submissionProofUrl,
      },
    );
    sendResult(res, "Filing marked compliant", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    sendServerError(res, "Failed to mark filing compliant");
  }
}
