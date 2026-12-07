import { Response } from "express";
import { IRequest } from "../../interfaces/CustomRequest";
import { HttpReplyError } from "../../utils/httpReplyError";
import { outJson } from "../../utils/renders";
import {
  sendCreated,
  sendNotFound,
  sendResult,
  sendServerError,
} from "../utils/controllerHelpers";
import { transactionDetailService } from "../services/transactionDetailService";

function linkedUserId(req: IRequest): string | null {
  return req.linkedUserId ?? null;
}

function handle(res: Response, error: unknown, fallback: string): void {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return;
  }
  sendServerError(res, fallback);
}

export async function getTransactionDetail(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.getDetail(
      userId,
      String(req.params.transactionId),
    );
    sendResult(res, "Transaction detail", data);
  } catch (error) {
    handle(res, error, "Failed to get transaction detail");
  }
}

export async function getTransactionComments(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.getComments(
      userId,
      String(req.params.transactionId),
    );
    sendResult(res, "Transaction comments", data);
  } catch (error) {
    handle(res, error, "Failed to get transaction comments");
  }
}

export async function getTransactionEvidence(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.getEvidence(
      userId,
      String(req.params.transactionId),
    );
    sendResult(res, "Transaction evidence", data);
  } catch (error) {
    handle(res, error, "Failed to get transaction evidence");
  }
}

export async function getTransactionAuditLog(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.getAuditLog(
      userId,
      String(req.params.transactionId),
    );
    sendResult(res, "Transaction audit log", data);
  } catch (error) {
    handle(res, error, "Failed to get transaction audit log");
  }
}

export async function postTransactionComment(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.addComment(
      userId,
      String(req.params.transactionId),
      req.user!.id,
      String(req.body.text).trim(),
    );
    sendCreated(res, "Comment added", data);
  } catch (error) {
    handle(res, error, "Failed to add transaction comment");
  }
}
