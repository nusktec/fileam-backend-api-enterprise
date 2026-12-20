import { Response } from "express";
import { outJson } from "../../utils/renders";
import { HttpStatusCode } from "../../interfaces/system";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import { HttpReplyError } from "../../utils/httpReplyError";
import { salesService } from "../../mobile/services/salesService";
import { expensesService } from "../../mobile/services/expensesService";
import {
  resolveCustomerFields,
  resolveSupplierFields,
} from "../../utils/directoryResolver";
import { monetaryAmountLimitMessage } from "../../utils/monetaryAmount";
import { normalizeExpenseClass } from "../../constants/expenseClass";
import { sendNotFound } from "../utils/controllerHelpers";

function replyWriteError(res: Response, error: unknown): boolean {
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

/**
 * POST /enterprise/:clientId/sales (and /enterprise/clients/:clientId/sales)
 * Mirrors POST /mobile/sales on behalf of the linked client, recording the
 * consultant as createdById.
 */
export async function createClientSale(
  req: IRequest,
  res: Response,
): Promise<void> {
  const clientUserId = req.linkedUserId;
  if (!clientUserId) {
    sendNotFound(res, "Client user account not found.");
    return;
  }
  try {
    const consultantUserId = getAuthUserId(req);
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
    const customerFields = await resolveCustomerFields(clientUserId, b);
    const sale = await salesService.create(clientUserId, {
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
      bankCode:
        b.bankCode != null ? String(b.bankCode).trim() || null : undefined,
      invoiceDueDate:
        invoiceDueDate != null && String(invoiceDueDate).trim() !== ""
          ? String(invoiceDueDate)
          : invoiceDueDate === null
            ? null
            : undefined,
      invoiceAmountPaid: (b as { invoiceAmountPaid?: unknown })
        .invoiceAmountPaid,
      vatableIncome: Boolean(vatableIncome),
      vatInclusive: Boolean(vatInclusive),
      serviceIncome: serviceIncome !== false,
      vatTag: b.vatTag != null ? String(b.vatTag) : undefined,
      createdById: consultantUserId,
    });
    if (!sale) {
      sendNotFound(res, "Client user not found");
      return;
    }
    res.status(HttpStatusCode.CREATED).json(outJson(true, "Sale added", sale));
  } catch (error) {
    if (replyWriteError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to add sale", null));
  }
}

/**
 * POST /enterprise/:clientId/expenses (and /enterprise/clients/:clientId/expenses)
 * Mirrors POST /mobile/expenses on behalf of the linked client, recording the
 * consultant as createdById.
 */
export async function createClientExpense(
  req: IRequest,
  res: Response,
): Promise<void> {
  const clientUserId = req.linkedUserId;
  if (!clientUserId) {
    sendNotFound(res, "Client user account not found.");
    return;
  }
  try {
    const consultantUserId = getAuthUserId(req);
    const b = req.body ?? {};
    const {
      amount,
      description,
      category,
      expenseType,
      date,
      vatInclusive,
      vatAmount,
      receiptUrl,
      paymentType,
      invoiceDueDate,
    } = b;
    const supplierFields = await resolveSupplierFields(clientUserId, b);
    const expense = await expensesService.create(clientUserId, {
      amount: Number(amount),
      description,
      category,
      expenseType,
      date,
      vatInclusive: Boolean(vatInclusive),
      vatAmount: vatAmount != null ? Number(vatAmount) : undefined,
      receiptUrl,
      paymentType:
        paymentType != null && String(paymentType).trim() !== ""
          ? String(paymentType).trim()
          : undefined,
      invoiceDueDate:
        invoiceDueDate != null && String(invoiceDueDate).trim() !== ""
          ? String(invoiceDueDate)
          : invoiceDueDate === null
            ? null
            : undefined,
      invoiceAmountPaid:
        b.invoiceAmountPaid != null ? b.invoiceAmountPaid : undefined,
      bankCode:
        b.bankCode != null ? String(b.bankCode).trim() || null : undefined,
      class: normalizeExpenseClass(b.class),
      isDeductible:
        b.isDeductible !== undefined ? Boolean(b.isDeductible) : undefined,
      purchaseOrigin:
        b.purchaseOrigin != null ? String(b.purchaseOrigin) : undefined,
      purchaseKind:
        b.purchaseKind != null ? String(b.purchaseKind) : undefined,
      vatTag: b.vatTag != null ? String(b.vatTag) : undefined,
      supplierName: supplierFields.supplierName ?? undefined,
      supplierId: supplierFields.supplierId ?? undefined,
      createdById: consultantUserId,
    });
    res
      .status(HttpStatusCode.CREATED)
      .json(outJson(true, "Expense added", expense));
  } catch (error) {
    if (replyWriteError(res, error)) return;
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to add expense", null));
  }
}
