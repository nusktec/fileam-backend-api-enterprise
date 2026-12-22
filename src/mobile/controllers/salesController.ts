import { Response } from "express";
import { matchedData } from "express-validator";
import { outJson } from "../../utils/renders";
import { HttpStatusCode } from "../../interfaces/system";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import { salesService } from "../services/salesService";
import { saleUndoService } from "../services/saleUndoService";
import {
  flagRecordForConsultantReview,
  readFlagNote,
} from "../services/consultantReviewService";
import { HttpReplyError } from "../../utils/httpReplyError";
import { resolveCustomerFields } from "../../utils/directoryResolver";
import { monetaryAmountLimitMessage } from "../../utils/monetaryAmount";
import type { SaleUndoReason } from "../../constants/recordUndo";

function replySaleError(res: Response, error: unknown): boolean {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return true;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: string }).code === "P2000"
  ) {
    res
      .status(HttpStatusCode.BAD_REQUEST)
      .json(outJson(false, monetaryAmountLimitMessage("Amount"), null));
    return true;
  }
  return false;
}

export const listSales = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const status = (req.query.status as string) || "all";
    const pagination = req.pagination;
    const data = await salesService.list(userId, status, {
      page: pagination?.page,
      limit: pagination?.limit,
      sortOrder: pagination?.sortOrder,
      dateFrom: pagination?.dateFrom,
      dateTo: pagination?.dateTo,
    });
    res.status(HttpStatusCode.OK).json(outJson(true, "Sales retrieved", data));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to retrieve sales", null));
  }
};

export const getSaleById = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const sale = await salesService.getById(userId, saleId!);
    if (!sale) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Sale details retrieved", sale));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to retrieve sale", null));
  }
};

export const getSaleDetails = getSaleById;

export const downloadSaleInvoice = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const { generatePdfForDocument } = await import(
      "../services/evidenceVaultPdfService"
    );
    const result = await generatePdfForDocument(userId, `sale-${saleId!}`);
    if (!result) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found or invoice unavailable", null));
      return;
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${result.filename}"`,
    );
    res.setHeader("Content-Length", result.buffer.length);
    res.status(HttpStatusCode.OK).send(result.buffer);
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to download invoice", null));
  }
};

export const createSale = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const b = req.body ?? {};
    const {
      amount,
      description,
      category,
      paymentType,
      date,
      invoiceDueDate,
      vatableIncome,
      vatInclusive,
      serviceIncome,
      itemName,
      receiptUrl,
    } = b;
    const customerFields = await resolveCustomerFields(userId, b);
    const sale = await salesService.create(userId, {
      amount: Number(amount),
      description,
      category,
      customerName: customerFields.customerName ?? undefined,
      customerId: customerFields.customerId ?? undefined,
      itemName:
        itemName != null && String(itemName).trim() !== ""
          ? String(itemName).trim()
          : undefined,
      receiptUrl:
        receiptUrl != null && String(receiptUrl).trim() !== ""
          ? String(receiptUrl).trim()
          : undefined,
      paymentType,
      date,
      bankCode: b.bankCode != null ? String(b.bankCode).trim() || null : undefined,
      invoiceDueDate:
        invoiceDueDate != null && String(invoiceDueDate).trim() !== ""
          ? String(invoiceDueDate)
          : invoiceDueDate === null
            ? null
            : undefined,
      invoiceAmountPaid:
        (req.body as { invoiceAmountPaid?: unknown }).invoiceAmountPaid,
      vatableIncome: Boolean(vatableIncome),
      vatInclusive: Boolean(vatInclusive),
      serviceIncome: serviceIncome !== false,
      vatTag: b.vatTag != null ? String(b.vatTag) : undefined,
    });
    if (!sale) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "User not found", null));
      return;
    }
    res.status(HttpStatusCode.CREATED).json(outJson(true, "Sale added", sale));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to add sale", null));
  }
};

export const bulkCreateSales = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const items = (req.body?.items ?? req.body?.sales) as unknown;
    if (!Array.isArray(items)) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, "Body must include items (array of sales)", null));
      return;
    }
    const normalized = await Promise.all(
      items.map(async (raw: Record<string, unknown>) => {
        const customerFields = await resolveCustomerFields(userId, raw);
        return {
          amount: Number(raw.amount),
          description: String(raw.description ?? ""),
          category:
            raw.category != null ? String(raw.category) : undefined,
          paymentType:
            raw.paymentType != null && String(raw.paymentType).trim() !== ""
              ? String(raw.paymentType).trim()
              : undefined,
          date: String(raw.date ?? ""),
          invoiceDueDate:
            raw.invoiceDueDate != null && String(raw.invoiceDueDate).trim() !== ""
              ? String(raw.invoiceDueDate)
              : raw.invoiceDueDate === null
                ? null
                : undefined,
          invoiceAmountPaid: raw.invoiceAmountPaid,
          vatableIncome: Boolean(raw.vatableIncome),
          vatInclusive: Boolean(raw.vatInclusive),
          serviceIncome: raw.serviceIncome !== false,
          vatTag: raw.vatTag != null ? String(raw.vatTag) : undefined,
          customerName: customerFields.customerName ?? undefined,
          customerId: customerFields.customerId ?? undefined,
          itemName:
            raw.itemName != null && String(raw.itemName).trim() !== ""
              ? String(raw.itemName).trim()
              : undefined,
          receiptUrl:
            raw.receiptUrl != null && String(raw.receiptUrl).trim() !== ""
              ? String(raw.receiptUrl).trim()
              : undefined,
        };
      }),
    );
    const result = await salesService.bulkCreate(userId, normalized);
    if (!result) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "User not found", null));
      return;
    }
    res
      .status(HttpStatusCode.CREATED)
      .json(outJson(true, `${result.created} sales added`, result));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to bulk add sales", null));
  }
};

export const updateSale = async (req: IRequest, res: Response): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const body = matchedData(req, {
      locations: ["body"],
      includeOptionals: true,
    }) as Record<string, unknown>;
    const keys = Object.keys(body).filter(
      (k) => body[k] !== undefined && k !== "",
    );
    if (keys.length === 0) {
      res
        .status(HttpStatusCode.BAD_REQUEST)
        .json(outJson(false, "Provide at least one field to update", null));
      return;
    }
    const b = req.body ?? {};
    const customerName = b.customerName ?? b.Customer_name;
    const customerId = b.customerId ?? b.Customer_id;
    const itemName = b.itemName;
    const receiptUrl = b.receiptUrl;
    const updated = await salesService.update(userId, saleId!, {
      description: body.description as string | undefined,
      itemName:
        itemName !== undefined
          ? itemName === null || String(itemName).trim() === ""
            ? null
            : String(itemName).trim()
          : undefined,
      receiptUrl:
        receiptUrl !== undefined
          ? receiptUrl === null || String(receiptUrl).trim() === ""
            ? null
            : String(receiptUrl).trim()
          : undefined,
      category: body.category as string | undefined,
      customerName:
        customerName !== undefined
          ? customerName === null || String(customerName).trim() === ""
            ? null
            : String(customerName).trim()
          : undefined,
      customerId:
        customerId !== undefined
          ? customerId === null || String(customerId).trim() === ""
            ? null
            : String(customerId).trim()
          : undefined,
      amount: body.amount != null ? Number(body.amount) : undefined,
      paymentType: body.paymentType as string | undefined,
      date: body.date as string | undefined,
      invoiceDueDate:
        body.invoiceDueDate !== undefined
          ? body.invoiceDueDate == null ||
            String(body.invoiceDueDate).trim() === ""
            ? null
            : String(body.invoiceDueDate)
          : undefined,
      invoiceAmountPaid:
        body.invoiceAmountPaid != null ? body.invoiceAmountPaid : undefined,
      vatableIncome:
        body.vatableIncome !== undefined
          ? Boolean(body.vatableIncome)
          : undefined,
      vatInclusive:
        body.vatInclusive !== undefined
          ? Boolean(body.vatInclusive)
          : undefined,
      serviceIncome:
        body.serviceIncome !== undefined
          ? Boolean(body.serviceIncome)
          : undefined,
      vatTag:
        body.vatTag !== undefined ? String(body.vatTag) : undefined,
      status: body.status as string | undefined,
    });
    if (!updated) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res.status(HttpStatusCode.OK).json(outJson(true, "Sale updated", updated));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to update sale", null));
  }
};

export const markInvoicePaid = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const updated = await salesService.markInvoicePaid(userId, saleId!);
    if (!updated) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res.status(HttpStatusCode.OK).json(outJson(true, "Sale marked paid", updated));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to mark sale paid", null));
  }
};

export const updateSalePaymentStatus = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const body = matchedData(req, {
      locations: ["body"],
      includeOptionals: true,
    }) as { status: string; bankCode?: string | null };
    const updated = await salesService.confirmPaymentStatus(
      userId,
      saleId!,
      body.status,
      body.bankCode,
    );
    if (!updated) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Sale payment status updated", updated));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to update sale payment status", null));
  }
};

export const deleteSale = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const ok = await salesService.deleteForUser(userId, saleId!);
    if (!ok) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res.status(HttpStatusCode.OK).json(outJson(true, "Sale deleted", null));
  } catch {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to delete sale", null));
  }
};

export const getSaleUndoCheck = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const result = await saleUndoService.getUndoCheck(userId, saleId!);
    if (!result) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Sale undo check", result));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to check sale undo", null));
  }
};

export const undoSale = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const body = matchedData(req, { locations: ["body"] }) as {
      reason: string;
    };
    const result = await saleUndoService.undo(
      userId,
      saleId!,
      body.reason as SaleUndoReason,
    );
    if (!result) {
      res
        .status(HttpStatusCode.NOT_FOUND)
        .json(outJson(false, "Sale not found", null));
      return;
    }
    res.status(HttpStatusCode.OK).json(outJson(true, "Sale undone", result));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to undo sale", null));
  }
};


export const flagSaleForReview = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const userId = getAuthUserId(req);
    const saleId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id;
    const result = await flagRecordForConsultantReview({
      kind: "sale",
      userId,
      recordId: saleId!,
      note: readFlagNote(req.body),
    });
    res.status(HttpStatusCode.OK).json(outJson(true, result.message, null));
  } catch (error) {
    if (replySaleError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to flag sale for review", null));
  }
};
