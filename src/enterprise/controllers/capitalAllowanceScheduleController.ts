import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { sendResult } from "../utils/controllerHelpers";
import { replyWithError } from "../utils/replyError";
import { capitalAllowanceScheduleService } from "../services/capitalAllowanceScheduleService";

export async function getCapitalAllowanceSchedule(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await capitalAllowanceScheduleService.getSchedule(
      req.linkedUserId!,
      req.query.year,
    );
    sendResult(
      res,
      data
        ? "Capital allowance schedule retrieved"
        : "No schedule generated for this year",
      data,
    );
  } catch (error) {
    replyWithError(res, error, "Failed to get capital allowance schedule");
  }
}

export async function regenerateCapitalAllowanceSchedule(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await capitalAllowanceScheduleService.regenerate(
      req.linkedUserId!,
      req.body?.year,
    );
    sendResult(res, "Capital allowance schedule regenerated", data);
  } catch (error) {
    replyWithError(res, error, "Failed to regenerate capital allowance schedule");
  }
}
