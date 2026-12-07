import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { sendBadRequest, sendResult } from "../utils/controllerHelpers";
import { replyWithError } from "../utils/replyError";
import { getProfitabilityReport } from "../services/profitabilityReportService";

/** GET /enterprise/clients/:clientId/profitability?year= */
export async function getProfitability(
  req: IRequest,
  res: Response,
): Promise<void> {
  const raw = req.query.year;
  const year =
    raw === undefined || raw === "" ? new Date().getFullYear() : Number(raw);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    sendBadRequest(res, "year must be a valid YYYY integer");
    return;
  }
  try {
    const data = await getProfitabilityReport(req.linkedUserId!, year);
    sendResult(res, "Profitability analysis", data);
  } catch (error) {
    replyWithError(res, error, "Failed to load profitability");
  }
}
