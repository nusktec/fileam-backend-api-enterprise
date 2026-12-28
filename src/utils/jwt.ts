import jwt from "jsonwebtoken";
import crypto from "crypto";
import { prisma } from "../config/database";

export interface TokenPayload {
  userId: string;
  type?: "access" | "refresh";
  /** Refresh-token row id — identifies the active session. */
  sid?: string;
}

export const generateAccessToken = (
  userId: string,
  sessionId?: string,
): string => {
  return jwt.sign(
    {
      userId,
      type: "access",
      ...(sessionId ? { sid: sessionId } : {}),
    },
    process.env.JWT_SECRET!,
    {
      expiresIn: "1d",
    },
  );
};

export const generateRefreshToken = (): string => {
  return crypto.randomBytes(64).toString("hex");
};

export const verifyToken = (token: string): TokenPayload => {
  return jwt.verify(token, process.env.JWT_SECRET!) as TokenPayload;
};

export type RefreshTokenMeta = {
  device?: string | null;
  location?: string | null;
  userAgent?: string | null;
  ipAddress?: string | null;
};

export const saveRefreshToken = async (
  userId: string,
  refreshToken: string,
  expiresIn: number = 7 * 24 * 60 * 60 * 1000,
  meta?: RefreshTokenMeta,
): Promise<{ id: string }> => {
  const expiresAt = new Date(Date.now() + expiresIn);
  const now = new Date();
  const row = await prisma.token.create({
    data: {
      userId,
      token: refreshToken,
      type: "refresh",
      expiresAt,
      device: meta?.device ?? null,
      location: meta?.location ?? null,
      userAgent: meta?.userAgent ?? null,
      ipAddress: meta?.ipAddress ?? null,
      lastActiveAt: now,
    },
  });
  return { id: row.id };
};

/** Same signature check as verifyToken, but accepts an expired token. */
export const verifyTokenIgnoringExpiry = (token: string): TokenPayload => {
  return jwt.verify(token, process.env.JWT_SECRET!, {
    ignoreExpiration: true,
  }) as TokenPayload;
};

/** Refresh sessions unused for this long are treated as ended. */
export const SESSION_INACTIVITY_DAYS = 30;

/** Earliest `lastActiveAt` still considered active. */
export const sessionInactivityCutoff = (now: Date = new Date()): Date =>
  new Date(now.getTime() - SESSION_INACTIVITY_DAYS * 24 * 60 * 60 * 1000);

/** Access tokens live 1 day (see generateAccessToken). */
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Ends a session on the server: deletes its refresh token and denylists the
 * session id so access tokens carrying that `sid` stop working immediately.
 */
export const endSession = async (
  userId: string,
  sessionId: string,
): Promise<void> => {
  await prisma.token.deleteMany({
    where: { id: sessionId, userId, type: "refresh" },
  });
  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_MS);
  await prisma.revokedSession.upsert({
    where: { sid: sessionId },
    create: { sid: sessionId, userId, expiresAt },
    update: { expiresAt },
  });
  await prisma.revokedSession.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
};

export const isSessionRevoked = async (sessionId: string): Promise<boolean> => {
  const row = await prisma.revokedSession.findUnique({
    where: { sid: sessionId },
    select: { sid: true },
  });
  if (row) return true;
  const session = await prisma.token.findFirst({
    where: { id: sessionId, type: "refresh" },
    select: { lastActiveAt: true, createdAt: true, expiresAt: true },
  });
  if (!session) return true;
  if (session.expiresAt.getTime() <= Date.now()) return true;
  const last = session.lastActiveAt ?? session.createdAt;
  return last.getTime() < sessionInactivityCutoff().getTime();
};

export const revokeRefreshToken = async (
  refreshToken: string,
  userId: string,
): Promise<void> => {
  await prisma.token.deleteMany({
    where: { token: refreshToken, userId, type: "refresh" },
  });
};
