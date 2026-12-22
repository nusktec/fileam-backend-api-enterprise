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
    const body = (req.body ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);
    const data = await transactionDetailService.addComment(
      userId,
      String(req.params.transactionId),
      req.user!.id,
      {
        text: str(body.text),
        attachmentUrl: str(body.attachmentUrl),
        attachmentName: str(body.attachmentName),
        attachmentType: str(body.attachmentType),
      },
    );
    sendCreated(res, "Comment added", data);
  } catch (error) {
    handle(res, error, "Failed to add transaction comment");
  }
}

export async function patchTransactionCommentStatus(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.setCommentStatus(
      userId,
      String(req.params.transactionId),
      req.body.status as "open" | "resolved",
    );
    sendResult(res, "Comment status updated", data);
  } catch (error) {
    handle(res, error, "Failed to update comment status");
  }
}

export async function markTransactionCommentsRead(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.markCommentsRead(
      userId,
      String(req.params.transactionId),
    );
    sendResult(res, "Comments marked as read", data);
  } catch (error) {
    handle(res, error, "Failed to mark comments as read");
  }
}

export async function deleteTransactionComment(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const data = await transactionDetailService.deleteComment(
      userId,
      String(req.params.transactionId),
      req.user!.id,
      String(req.params.commentId),
    );
    sendResult(res, "Comment deleted", data);
  } catch (error) {
    handle(res, error, "Failed to delete comment");
  }
}

export async function patchTransactionReview(
  req: IRequest,
  res: Response,
): Promise<void> {
  const userId = linkedUserId(req);
  if (!userId) {
    sendNotFound(res, "Transaction not found");
    return;
  }
  try {
    const note =
      typeof req.body.note === "string" ? req.body.note.trim() || null : undefined;
    const data = await transactionDetailService.markReviewed(
      userId,
      String(req.params.transactionId),
      req.user!.id,
      note,
    );
    sendResult(res, "Transaction marked as reviewed", data);
  } catch (error) {
    handle(res, error, "Failed to mark transaction as reviewed");
  }
}
