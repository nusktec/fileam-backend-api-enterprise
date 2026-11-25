import { Response } from "express";
import { matchedData } from "express-validator";
import { IRequest } from "../../interfaces/CustomRequest";
import { sendResult, sendServerError } from "../utils/controllerHelpers";
import {
  getTaxConfiguration,
  upsertTaxConfiguration,
} from "../services/clientTaxConfigurationService";

export async function getTaxConfigurationHandler(
  req: IRequest,
  res: Response,
): Promise<void> {
  const companyId = req.companyId!;
  try {
    const data = await getTaxConfiguration(companyId, req.linkedUserId);
    sendResult(res, "Tax configuration", data);
  } catch {
    sendServerError(res, "Failed to get tax configuration");
  }
}

export async function putTaxConfiguration(
  req: IRequest,
  res: Response,
): Promise<void> {
  const companyId = req.companyId!;
  const data = matchedData(req, {
    locations: ["body"],
    includeOptionals: true,
  }) as {
    vat?: boolean;
    paye?: boolean;
    wht?: boolean;
    cit?: boolean;
    pit?: boolean;
    stampDuties?: boolean;
  };
  try {
    const config = await upsertTaxConfiguration(companyId, data);
    const full = await getTaxConfiguration(companyId, req.linkedUserId);
    sendResult(res, "Tax configuration updated", {
      ...full,
      vat: config.vat,
      paye: config.paye,
      wht: config.wht,
      cit: config.cit,
      pit: config.pit,
      stampDuties: config.stampDuties,
    });
  } catch {
    sendServerError(res, "Failed to update tax configuration");
  }
}
