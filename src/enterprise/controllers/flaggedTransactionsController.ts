import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import { HttpReplyError } from "../../utils/httpReplyError";
import { outJson } from "../../utils/renders";
import { sendResult, sendServerError } from "../utils/controllerHelpers";
import { flaggedTransactionsService } from "../features/services/flaggedTransactionsService";
import type { FlaggedStatus, FlaggedTag } from "../../constants/flaggedTransactions";

function handle(res: Response, error: unknown, fallback: string): void {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return;
  }
  sendServerError(res, fallback);
}

export async function listFlaggedTransactions(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const q = req.query as Record<string, string | undefined>;
    const data = await flaggedTransactionsService.list(getAuthUserId(req), {
      clientId: q.clientId,
      status: q.status as FlaggedStatus | undefined,
      tag: q.tag as FlaggedTag | undefined,
      q: q.q?.trim() || undefined,
      page: q.page ? Number(q.page) : undefined,
      limit: q.limit ? Number(q.limit) : undefined,
    });
    sendResult(res, "Flagged transactions", data);
  } catch (error) {
    handle(res, error, "Failed to list flagged transactions");
  }
}

export async function updateFlaggedTransaction(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const body = req.body as {
      status?: FlaggedStatus;
      resolutionNote?: string | null;
      read?: boolean;
    };
    const data = await flaggedTransactionsService.update(
      getAuthUserId(req),
      String(req.params.id),
      body,
    );
    sendResult(res, "Flagged transaction updated", data);
  } catch (error) {
    handle(res, error, "Failed to update flagged transaction");
  }
}
