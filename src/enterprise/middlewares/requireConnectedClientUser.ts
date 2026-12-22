import { NextFunction, Response } from "express";
import { prisma } from "../../config/database";
import { HttpStatusCode } from "../../interfaces/system";
import { IRequest, RequestUser } from "../../interfaces/CustomRequest";
import { outJson } from "../../utils/renders";

/**
 * Guard for read-only client mirrors that reuse mobile handlers.
 *
 * Requires an active consultant connection with the client (403 otherwise),
 * then switches `req.user.id` to the client's user id so the mobile handler
 * reads that client's records. The consultant's own identity is not used
 * after this point; the mirrors are read-only.
 */
export async function requireConnectedClientUser(
  req: IRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const consultantUserId = req.user?.id;
  const clientId = req.params.clientId as string;
  if (!consultantUserId) {
    res
      .status(HttpStatusCode.UNAUTHORIZED)
      .json(outJson(false, "Unauthorized", null));
    return;
  }
  try {
    const connection = await prisma.consultantConnection.findFirst({
      where: { consultantUserId, userId: clientId, status: "active" },
      select: { id: true },
    });
    if (!connection) {
      res
        .status(HttpStatusCode.FORBIDDEN)
        .json(
          outJson(false, "You do not have an active connection with this client", null),
        );
      return;
    }
    req.linkedUserId = clientId;
    req.clientId = clientId;
    req.user = { ...req.user, id: clientId } as RequestUser;
    next();
  } catch (error) {
    res
      .status(HttpStatusCode.INTERNAL_SERVER_ERROR)
      .json(outJson(false, "Failed to verify client connection", null));
  }
}
