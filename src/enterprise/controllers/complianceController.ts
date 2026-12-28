import { Response } from "express";
import { outJson } from "../../utils/renders";
import { HttpStatusCode } from "../../interfaces/system";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import * as complianceService from "../services/complianceService";

export const getComplianceStats = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  try {
    const consultantUserId = getAuthUserId(req);
    const clientId =
      typeof req.query.clientId === "string" && req.query.clientId.trim()
        ? req.query.clientId.trim()
        : undefined;
    const stats = await complianceService.getComplianceStats(
      consultantUserId,
      clientId,
    );
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Compliance stats retrieved", stats));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to get compliance stats", null));
  }
};

/** Parses an optional integer query param. Returns undefined when absent, null when invalid. */
function intParam(raw: unknown, min: number): number | undefined | null {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) return null;
  return n;
}

function pageParams(req: IRequest): {
  page?: number;
  limit?: number;
} | null {
  const page = intParam(req.query.page, 1);
  const limit = intParam(req.query.limit, 1);
  if (page === null || limit === null) return null;
  return { page, limit };
}

export const getUpcomingDeadlines = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  const days = intParam(req.query.days, 0);
  const paging = pageParams(req);
  if (days === null || !paging) {
    res
      .status(HttpStatusCode.BAD_REQUEST)
      .json(
        outJson(
          false,
          "days must be an integer ≥ 0; page and limit must be integers ≥ 1",
          null,
        ),
      );
    return;
  }
  try {
    const consultantUserId = getAuthUserId(req);
    const data = await complianceService.getUpcomingDeadlines(consultantUserId, {
      days,
      ...paging,
    });
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Upcoming deadlines retrieved", data));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to get upcoming deadlines", null));
  }
};

export const getOverdueDeadlines = async (
  req: IRequest,
  res: Response,
): Promise<void> => {
  const paging = pageParams(req);
  if (!paging) {
    res
      .status(HttpStatusCode.BAD_REQUEST)
      .json(outJson(false, "page and limit must be integers ≥ 1", null));
    return;
  }
  try {
    const consultantUserId = getAuthUserId(req);
    const data = await complianceService.getOverdueDeadlines(
      consultantUserId,
      paging,
    );
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Overdue deadlines retrieved", data));
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to get overdue deadlines", null));
  }
};
