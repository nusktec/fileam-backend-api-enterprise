import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { sendCreated, sendResult } from "../utils/controllerHelpers";
import { replyWithError } from "../utils/replyError";
import { taxAdjustmentsService } from "../services/taxAdjustmentsService";

export async function listTaxAdjustments(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await taxAdjustmentsService.list(
      req.linkedUserId!,
      req.query.taxYear,
    );
    sendResult(res, "Tax adjustments retrieved", data);
  } catch (error) {
    replyWithError(res, error, "Failed to list tax adjustments");
  }
}

export async function createTaxAdjustment(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await taxAdjustmentsService.create(
      req.linkedUserId!,
      req.user!.id,
      req.body ?? {},
    );
    sendCreated(res, "Adjustment created", data);
  } catch (error) {
    replyWithError(res, error, "Failed to create adjustment");
  }
}

export async function confirmTaxAdjustment(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await taxAdjustmentsService.confirm(
      req.linkedUserId!,
      String(req.params.adjId),
    );
    sendResult(res, "Adjustment confirmed", data);
  } catch (error) {
    replyWithError(res, error, "Failed to confirm adjustment");
  }
}

export async function reviewTaxAdjustments(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await taxAdjustmentsService.review(
      req.linkedUserId!,
      req.user!.id,
      req.body ?? {},
    );
    sendResult(res, "Tax adjustments marked as reviewed", data);
  } catch (error) {
    replyWithError(res, error, "Failed to mark tax adjustments as reviewed");
  }
}

export async function getTaxAdjustmentYear(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await taxAdjustmentsService.yearSummary(
      req.linkedUserId!,
      req.params.year,
    );
    sendResult(res, "Tax adjustments for year", data);
  } catch (error) {
    replyWithError(res, error, "Failed to load tax adjustments");
  }
}

export async function getAmendmentWindow(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = taxAdjustmentsService.amendmentWindow(req.params.year);
    sendResult(res, "Amendment window", data);
  } catch (error) {
    replyWithError(res, error, "Failed to load amendment window");
  }
}
