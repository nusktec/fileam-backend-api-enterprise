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
    await upsertTaxConfiguration(companyId, data);
    const full = await getTaxConfiguration(companyId, req.linkedUserId);
    if (req.linkedUserId) {
      const { featuresAuditTrailService } = await import(
        "../features/services/auditTrailService"
      );
      const { clientDisplayName } = await import(
        "../features/services/notificationService"
      );
      await featuresAuditTrailService
        .recordEvent({
          txId: companyId,
          clientUserId: req.linkedUserId,
          clientName: await clientDisplayName(req.linkedUserId),
          amount: 0,
          actor: req.user?.id ?? "consultant",
          actorType: "CONSULTANT" as never,
          type: "tax_config_changed",
          reason: "Tax configuration updated",
          category: "EXPENSE" as never,
          transactionDate: new Date(),
        })
        .catch(() => undefined);
    }
    sendResult(res, "Tax configuration updated", full);
  } catch {
    sendServerError(res, "Failed to update tax configuration");
  }
}
