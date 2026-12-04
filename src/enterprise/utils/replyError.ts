import { Response } from "express";
import { HttpReplyError } from "../../utils/httpReplyError";
import { outJson } from "../../utils/renders";
import { sendServerError } from "./controllerHelpers";

/** Passes HttpReplyError status codes through unchanged (incl. 422); anything else is a 500. */
export function replyWithError(
  res: Response,
  error: unknown,
  fallback: string,
): void {
  if (error instanceof HttpReplyError) {
    res.status(error.statusCode).json(outJson(false, error.message, null));
    return;
  }
  sendServerError(res, fallback);
}
