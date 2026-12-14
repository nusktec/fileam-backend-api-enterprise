import { Response } from "express";
import { outJson } from "../../utils/renders";
import { HttpStatusCode } from "../../interfaces/system";
import { IRequest } from "../../interfaces/CustomRequest";
import { getAuthUserId } from "../../utils/authHelpers";
import { HttpReplyError } from "../../utils/httpReplyError";
import { transactionCommentsService } from "../services/transactionCommentsService";

function paramId(req: IRequest): string {
  const raw = req.params.id;
  return Array.isArray(raw) ? raw[0]! : raw!;
}

function reply(res: Response, error: unknown, fallback: string): void {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return;
  }
  res.status(HttpStatusCode.INTERNAL_SERVER_ERROR).json(outJson(false, fallback, null));
}

export async function listTransactionComments(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await transactionCommentsService.list(getAuthUserId(req), {
      status: req.query.status ? String(req.query.status) : "all",
      page: req.pagination?.page,
      limit: req.pagination?.limit,
    });
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Transaction comments", data));
  } catch (error) {
    reply(res, error, "Failed to list transaction comments");
  }
}

export async function getTransactionComment(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await transactionCommentsService.getThread(
      getAuthUserId(req),
      paramId(req),
    );
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Transaction comment", data));
  } catch (error) {
    reply(res, error, "Failed to load transaction comment");
  }
}

export async function listTransactionCommentMessages(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const page = req.query.page ? Number(req.query.page) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const data = await transactionCommentsService.listMessages(
      getAuthUserId(req),
      paramId(req),
      { page, limit },
    );
    res.status(HttpStatusCode.OK).json(outJson(true, "Messages", data));
  } catch (error) {
    reply(res, error, "Failed to load messages");
  }
}

export async function replyTransactionComment(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await transactionCommentsService.reply(
      getAuthUserId(req),
      paramId(req),
      req.body ?? {},
    );
    res.status(HttpStatusCode.OK).json(outJson(true, "Comment sent", data));
  } catch (error) {
    reply(res, error, "Failed to send comment");
  }
}

export async function resolveTransactionComment(
  req: IRequest,
  res: Response,
): Promise<void> {
  try {
    const data = await transactionCommentsService.resolve(
      getAuthUserId(req),
      paramId(req),
    );
    res
      .status(HttpStatusCode.OK)
      .json(outJson(true, "Comment resolved", data));
  } catch (error) {
    reply(res, error, "Failed to resolve comment");
  }
}
