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
  withFilingCompletion,
} from "../services/enterpriseFilingsService";
import { filingsService } from "../../mobile/services/filingsService";
import { filingTaxTypeService } from "../services/filingTaxTypeService";
import { getTaxFilingConstants } from "../../services/taxFilingConstantsService";
import { HttpReplyError } from "../../utils/httpReplyError";
import { toEnterpriseCompletion } from "../../constants/filingReadiness";
import {
  filingWorkflowService,
  type FilingActor,
} from "../services/filingWorkflowService";

export async function getFilingsSummaryHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const linkedUserId = req.linkedUserId!;
  try {
    const data = await getFilingsSummary(linkedUserId);
    const items = await withFilingCompletion(linkedUserId, consultantClientId(req), data.items);
    sendResult(res, "Filings summary", { ...data, items });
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
    const data = await withFilingCompletion(
      linkedUserId,
      consultantClientId(req),
      await getVatReturns(linkedUserId),
    );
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
    const returns = await withFilingCompletion(
      linkedUserId,
      consultantClientId(req),
      await getTaxReturns(linkedUserId, taxType),
    );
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
    const items = await withFilingCompletion(
      linkedUserId,
      consultantClientId(req),
      await getUnfiledItems(linkedUserId),
    );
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
      clientId: consultantClientId(req),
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
    const report = await getFilingReport(
      linkedUserId,
      filingId,
      consultantClientId(req),
    );
    if (!report) {
      sendNotFound(res, "Filing not found");
      return;
    }
    sendResult(res, "Filing report", report);
  } catch {
    sendServerError(res, "Failed to get filing report");
  }
}

function consultantClientId(req: IRequest): string {
  return req.clientId || getParam(req.params, "clientId") || req.linkedUserId!;
}

/** Same payload as mobile `GET /filings/:id`, with consultant step links. */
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
    sendResult(res, "Filing", {
      ...data,
      completion: toEnterpriseCompletion(
        data.completion,
        consultantClientId(req),
        data.id,
      ),
    });
  } catch {
    sendServerError(res, "Failed to get filing");
  }
}

export function filingActorFromRequest(req: IRequest): FilingActor {
  const name = `${req.user?.firstName ?? ""} ${req.user?.lastName ?? ""}`.trim();
  return {
    clientUserId: req.linkedUserId!,
    clientId: consultantClientId(req),
    actorId: req.user?.id ?? "consultant",
    actorName: name || "consultant",
  };
}

function workflowHandler(
  action: (actor: FilingActor, filingId: string, body: unknown) => Promise<unknown>,
  successMessage: string,
  failureMessage: string,
  prepare?: (req: IRequest) => Promise<unknown>,
) {
  return async (req: IRequest, res: Response): Promise<void> => {
    try {
      const body = prepare ? await prepare(req) : req.body;
      const data = await action(
        filingActorFromRequest(req),
        getParam(req.params, "filingId"),
        body,
      );
      sendResult(res, successMessage, data);
    } catch (error) {
      if (error instanceof HttpReplyError) {
        if (error.statusCode === 404) {
          sendNotFound(res, error.message);
          return;
        }
        res.status(error.statusCode).json({
          success: false,
          status: false,
          message: error.message,
          data: error.data ?? null,
          ...(error.errorCode ? { errorCode: error.errorCode } : {}),
        });
        return;
      }
      console.error(failureMessage, error);
      sendServerError(res, failureMessage);
    }
  };
}

/** Optional multipart upload on /proof; JSON bodies pass through. */
async function proofBody(req: IRequest): Promise<unknown> {
  const file = req.file;
  if (!file?.buffer) return req.body;
  const { MEDIA_CONFIG } = await import("../../config/s3");
  const allowed = MEDIA_CONFIG.ALLOWED_FILE_TYPES as readonly string[];
  if (!allowed.includes(file.mimetype)) {
    throw new HttpReplyError(400, "File type not allowed", null, "VALIDATION_ERROR");
  }
  const { prisma } = await import("../../config/database");
  const exists = await prisma.taxPayable.count({
    where: { id: getParam(req.params, "filingId"), userId: req.linkedUserId! },
  });
  if (!exists) throw new HttpReplyError(404, "Filing not found");
  const { uploadToS3 } = await import("../../services/mediaUploadService");
  const uploaded = await uploadToS3({
    buffer: file.buffer,
    mimetype: file.mimetype,
    originalName: file.originalname || "file",
    folder: MEDIA_CONFIG.UPLOAD_FOLDERS.ENTERPRISE,
  });
  if (!uploaded) throw new HttpReplyError(500, "Upload failed. R2 may not be configured.");
  return { ...req.body, fileUrl: uploaded.url, fileName: req.body?.fileName ?? file.originalname };
}

export const completeFilingStepHandler = workflowHandler(
  filingWorkflowService.completeStep,
  "Filing step completed",
  "Failed to complete filing step",
);

export const uploadFilingProofHandler = workflowHandler(
  filingWorkflowService.uploadProof,
  "Filing proof uploaded",
  "Failed to upload filing proof",
  proofBody,
);

export const confirmFilingPaymentHandler = workflowHandler(
  filingWorkflowService.recordPayment,
  "Payment confirmed",
  "Failed to confirm payment",
);

export const markFilingCompliantHandler = workflowHandler(
  filingWorkflowService.markCompliant,
  "Filing marked compliant",
  "Failed to mark filing compliant",
);