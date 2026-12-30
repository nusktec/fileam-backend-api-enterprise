import { NextFunction, Request, Response } from "express";
import {
  normalizeSignedFileUrlsInPlace,
  scanForFileUrls,
  serializeWithMaskedFileUrls,
  serializeWithSignedFileUrls,
} from "../utils/signedFileUrl";

function sendJson(res: Response, json: string): Response {
  if (!res.get("Content-Type")) res.set("Content-Type", "application/json");
  return res.send(json);
}

/**
 * Keeps canonical bucket URLs inside the backend:
 * - request bodies: signed links echoed by clients become canonical URLs again
 * - JSON responses: canonical bucket URLs become short-lived signed links
 * Services keep working with canonical URLs.
 */
export function signedFileUrlMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  normalizeSignedFileUrlsInPlace(req.body);

  const originalJson = res.json.bind(res);
  let pending = false;

  res.json = ((body?: unknown) => {
    if (pending) return res;
    if (body === null || (typeof body !== "object" && typeof body !== "string")) {
      return originalJson(body);
    }
    // Throws synchronously on unserialisable bodies, like res.json.
    const { json, keys } = scanForFileUrls(body);
    if (json === undefined) return originalJson(body);
    if (keys.size === 0) return sendJson(res, json);
    if (res.statusCode >= 400) {
      // Error bodies can echo caller input; never mint links from them.
      return sendJson(res, serializeWithMaskedFileUrls(body));
    }
    pending = true;
    serializeWithSignedFileUrls(body, keys)
      .catch((err) => {
        console.error("Failed to sign file URLs:", err instanceof Error ? err.message : err);
        return serializeWithMaskedFileUrls(body);
      })
      .then((out) => {
        pending = false;
        if (!res.headersSent) sendJson(res, out ?? json);
      })
      .catch(next);
    return res;
  }) as Response["json"];

  next();
}
