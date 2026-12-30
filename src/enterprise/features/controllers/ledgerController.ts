import { Response } from "express";
import { IRequest } from "../../../interfaces/CustomRequest";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { outJson } from "../../../utils/renders";
import {
  sendBadRequest,
  sendNotFound,
  sendResult,
  sendServerError,
} from "../../utils/controllerHelpers";
import { featuresLedgerService } from "../services/ledgerService";

const PERIOD_ERROR = "year is required; month must be 1–12 when given";

function wantsYear(req: IRequest): boolean {
  const month = req.query.month;
  return (
    String(req.query.period ?? "").toLowerCase() === "year" ||
    ((month == null || String(month).trim() === "") && req.query.year != null)
  );
}

/** Same period rules as the trial balance: year alone means the whole year. */
function parseYearMonth(req: IRequest): { year: number; month: number | null } | null {
  const year = Number(req.query.year);
  if (wantsYear(req)) {
    return Number.isInteger(year) && year >= 2000 && year <= 2100
      ? { year, month: null }
      : null;
  }
  const month = Number(req.query.month);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  return { year, month };
}

export async function getLedger(req: IRequest, res: Response): Promise<void> {
  const clientUserId = req.linkedUserId!;
  const period = parseYearMonth(req);
  if (!period) {
    sendBadRequest(res, PERIOD_ERROR);
    return;
  }
  try {
    const data = await featuresLedgerService.getLedger(
      clientUserId,
      period.year,
      period.month,
    );
    sendResult(res, "General ledger", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json(outJson(false, error.message, null));
      return;
    }
    sendServerError(res, "Failed to fetch ledger");
  }
}

export async function getLedgerPdf(req: IRequest, res: Response): Promise<void> {
  const clientUserId = req.linkedUserId!;
  const parsed = parseYearMonth(req);
  if (!parsed) {
    sendBadRequest(res, PERIOD_ERROR);
    return;
  }
  const { year, month } = parsed;
  try {
    const { parseLedgerPeriodQuery } = await import("../../../utils/ledgerPeriodQuery");
    const { ledgerReportService } = await import(
      "../../../mobile/services/ledgerReportService"
    );
    const period = parseLedgerPeriodQuery(
      month == null ? { period: "year", year } : { period: "month", year, month },
    );
    const data = await ledgerReportService.getGeneralLedger(clientUserId, period);
    const { generateLedgerReportPdf } = await import(
      "../../../mobile/services/ledgerPdfService"
    );
    const { clientDisplayName } = await import("../services/notificationService");
    const businessName = await clientDisplayName(clientUserId);
    const totals = (data.accounts ?? []).reduce(
      (acc: { debit: number; credit: number }, account: { periodDebit?: number; periodCredit?: number }) => ({
        debit: acc.debit + Number(account.periodDebit ?? 0),
        credit: acc.credit + Number(account.periodCredit ?? 0),
      }),
      { debit: 0, credit: 0 },
    );
    const buffer = await generateLedgerReportPdf("general-ledger", {
      ...data,
      businessName,
      totals,
    } as Record<string, unknown>);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="ledger-${month == null ? year : `${year}-${String(month).padStart(2, "0")}`}.pdf"`,
    );
    res.status(200).send(buffer);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json(outJson(false, error.message, null));
      return;
    }
    sendServerError(res, "Failed to generate ledger PDF");
  }
}

const LEDGER_GROUPS = ["assets", "liabilities", "equity", "revenue", "expenses"] as const;

/**
 * GET /enterprise/clients/:clientId/financials/ledger — flat account list with
 * q / group filters, pagination, and totals across the filtered set.
 * year alone covers the whole year; with neither, the current month.
 */
export async function getClientLedgerAccounts(
  req: IRequest,
  res: Response,
): Promise<void> {
  const clientUserId = req.linkedUserId!;
  const now = new Date();
  const yearRaw = req.query.year ?? now.getUTCFullYear();
  const monthRaw = req.query.month ?? now.getUTCMonth() + 1;
  const year = Number(yearRaw);
  const month = wantsYear(req) ? null : Number(monthRaw);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    sendBadRequest(res, "year must be a valid YYYY integer");
    return;
  }
  if (month != null && (!Number.isInteger(month) || month < 1 || month > 12)) {
    sendBadRequest(res, "month must be 1–12");
    return;
  }
  const group = req.query.group ? String(req.query.group).trim().toLowerCase() : undefined;
  if (group && !(LEDGER_GROUPS as readonly string[]).includes(group)) {
    sendBadRequest(res, "group must be assets, liabilities, equity, revenue or expenses");
    return;
  }
  try {
    const data = await featuresLedgerService.getAccountList(clientUserId, year, month, {
      q: req.query.q ? String(req.query.q) : undefined,
      group,
      page: req.query.page ? Number(req.query.page) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    sendResult(res, "General ledger accounts", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json(outJson(false, error.message, null));
      return;
    }
    sendServerError(res, "Failed to fetch ledger accounts");
  }
}

export async function getLedgerAccountEntries(
  req: IRequest,
  res: Response,
): Promise<void> {
  const clientUserId = req.linkedUserId!;
  const code = String(req.params.code ?? "").trim();
  const period = parseYearMonth(req);
  if (!code) {
    sendBadRequest(res, "account code is required");
    return;
  }
  if (!period) {
    sendBadRequest(res, PERIOD_ERROR);
    return;
  }
  try {
    const data = await featuresLedgerService.getAccountEntries(
      clientUserId,
      code,
      period.year,
      period.month,
      req.query.page,
      req.query.limit,
    );
    if (!data) {
      sendNotFound(res, "Account not found");
      return;
    }
    sendResult(res, "Ledger account entries", data);
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json(outJson(false, error.message, null));
      return;
    }
    sendServerError(res, "Failed to fetch ledger account entries");
  }
}
