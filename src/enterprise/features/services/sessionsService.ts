import { prisma } from "../../../config/database";
import { HttpReplyError } from "../../../utils/httpReplyError";
import { HttpStatusCode } from "../../../interfaces/system";
import { deviceFromUserAgent, locationFromIp } from "../utils";
import { endSession, sessionInactivityCutoff } from "../../../utils/jwt";

export const featuresSessionsService = {
  async list(userId: string, currentSessionId?: string) {
    const cutoff = sessionInactivityCutoff();
    const sessions = await prisma.token.findMany({
      where: {
        userId,
        type: "refresh",
        expiresAt: { gt: new Date() },
        // Sessions idle for 30 days are no longer active.
        OR: [
          { lastActiveAt: { gte: cutoff } },
          { lastActiveAt: null, createdAt: { gte: cutoff } },
        ],
      },
      orderBy: [{ lastActiveAt: "desc" }, { createdAt: "desc" }],
    });

    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        device: s.device || deviceFromUserAgent(s.userAgent),
        location: s.location ?? locationFromIp(s.ipAddress),
        lastActiveAt: (s.lastActiveAt ?? s.updatedAt).toISOString(),
        createdAt: s.createdAt.toISOString(),
        isCurrent: Boolean(currentSessionId && s.id === currentSessionId),
      })),
    };
  },

  async revoke(userId: string, sessionId: string, currentSessionId?: string) {
    const session = await prisma.token.findFirst({
      where: { id: sessionId, userId, type: "refresh" },
    });
    if (!session) {
      throw new HttpReplyError(HttpStatusCode.NOT_FOUND, "Session not found");
    }
    if (currentSessionId && session.id === currentSessionId) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "Cannot revoke the current session. Use logout instead.",
      );
    }

    await endSession(userId, session.id);
    return { id: session.id, revoked: true };
  },

  /** Signs out every other session for this user; the current session stays. */
  async revokeOthers(userId: string, currentSessionId?: string) {
    if (!currentSessionId) {
      throw new HttpReplyError(
        HttpStatusCode.BAD_REQUEST,
        "Current session could not be identified. Sign in again to use this.",
      );
    }
    const others = await prisma.token.findMany({
      where: {
        userId,
        type: "refresh",
        id: { not: currentSessionId },
      },
      select: { id: true },
    });
    for (const session of others) {
      await endSession(userId, session.id);
    }
    return { revoked: others.length };
  },
};
