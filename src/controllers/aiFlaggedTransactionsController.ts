import { Response } from "express";
import { IRequest } from "../interfaces/CustomRequest";
import { HttpStatusCode } from "../interfaces/system";
import { HttpReplyError } from "../utils/httpReplyError";
import { outJson } from "../utils/renders";
import {
  flaggedTransactionsService,
  parseIngestBatch,
} from "../enterprise/features/services/flaggedTransactionsService";

/**
 * POST /api/v1/ai/flagged-transactions
 * Called by the AI service when a client sends flagged transactions (or
 * auto-export does). Body: { items: [{ transactionId, name, description?,
 * date, amount, type, tags, clientNote?, sentAt? }] }.
 */
export async function ingestFlaggedTransactions(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const clientId = req.aiClientId!;
    const items = parseIngestBatch((req.body as { items?: unknown })?.items);
    const result = await flaggedTransactionsService.ingest(clientId, items);
    res
      .status(HttpStatusCode.CREATED)
      .json(outJson(true, "Flagged transactions received", result));
  } catch (error) {
    if (error instanceof HttpReplyError) {
      res.status(error.statusCode).json(outJson(false, error.message, null));
      return;
    }
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to store flagged transactions", null));
  }
}
